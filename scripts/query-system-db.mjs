#!/usr/bin/env node
/**
 * 系统 SQLite 只读查询入口（F20261203qdbro）。
 *
 * 用途：海獭在 hub 本机查系统库（连带资源/表结构/计数核对等诊断场景）。
 *   node scripts/query-system-db.mjs "SELECT sql FROM sqlite_master WHERE name = 'entries'"
 *
 * 安全模型（机械托底，不依赖调用者自觉）：
 *   - 路径不猜：库绝对路径由**运行中的服务**自报（GET /api/settings 的 dbPathAbsolute，
 *     服务进程内 path.resolve，与服务打开的库同一 cwd）。拿不到/非绝对/缺字段即报错退出，
 *     不回退解析 config、不扫描目录。
 *   - 鉴权复用既有本机声明式身份通道（X-Otter-User-Id/-Role 头，来源闸限回环直连）。
 *     传输用裸 node:http——不经环境代理、不跟随重定向，身份头不出本站。
 *   - 只读：better-sqlite3 { readonly: true, fileMustExist: true }——不存在即报错且
 *     不创建任何文件；写语句被引擎层 SQLITE_READONLY 拒绝。
 *   - SQL 面：仅 SELECT/WITH/EXPLAIN 单语句（形状早错是 UX 层，真实边界在 readonly 连接）；
 *     行数硬上限 1000（超出截断并标 truncated）。要更少行请自己在 SQL 里写 LIMIT。
 *
 * 边界：服务停机即不可用（证明不了权威路径就拒绝）；端口仅用于寻址不构成实例身份；
 * 无 CLI 覆盖参数——正式调用无法偏离「问服务、开它说的那份库」。
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { Buffer } from "node:buffer";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PORT = 3000;
const MAX_ROWS = 1000;
const FETCH_TIMEOUT_MS = 3000;
const IDENTITY_HEADERS = { "X-Otter-User-Id": "otter-db-inspect", "X-Otter-User-Role": "admin" };

export class QueryDbError extends Error {}

/** 定位服务端口（仅寻址用，不构成实例身份）：config.yaml server.port。
 *  缺文件/非法 YAML/显式非法端口 → 抛错不发请求（认不准就停，不猜缺省）；
 *  有效配置显式省略端口 → 沿用服务同款缺省 3000（config-service.ts 同值）。 */
export function readServerPort(repoRoot = REPO_ROOT) {
  const configPath = path.join(repoRoot, "config", "config.yaml");
  if (!fs.existsSync(configPath)) {
    throw new QueryDbError(`配置文件不存在：${configPath}——无法定位服务端口，不猜缺省、不发请求`);
  }
  let doc;
  try {
    doc = parseDocument(fs.readFileSync(configPath, "utf-8"));
  } catch (e) {
    throw new QueryDbError(`配置 YAML 解析失败（${e instanceof Error ? e.message : String(e)}），不猜缺省、不发请求`);
  }
  // yaml parseDocument 默认不抛错，语法错误收在 doc.errors——必须显式检查
  if (doc.errors.length > 0) {
    throw new QueryDbError(`配置 YAML 解析失败（${doc.errors[0].message}），不猜缺省、不发请求`);
  }
  const port = doc.getIn(["server", "port"]);
  if (port === undefined || port === null) return DEFAULT_PORT;
  if (typeof port === "number" && Number.isInteger(port) && port > 0) return port;
  throw new QueryDbError(`配置 server.port 非法（${String(port)}），不猜缺省、不发请求`);
}

/** 独立回环 agent（N1 修复）：Node ≥24.5 起 globalAgent 在启用环境代理支持时会读取代理配置
 *  （NODE_USE_ENV_PROXY 等，doc/api/http.md），裸 http.request 缺省走 globalAgent。
 *  显式传自建 agent 不继承代理——身份头永不出本站。不随 globalAgent 语义漂移。 */
const LOOPBACK_AGENT = new http.Agent();

/** 裸 node:http GET：显式独立 agent（不读代理环境变量）、不自动跟随重定向（3xx 由调用方当失败） */
export function httpGetLoopback(port, urlPath, timeoutMs = FETCH_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: urlPath, method: "GET", headers: IDENTITY_HEADERS, timeout: timeoutMs, agent: LOOPBACK_AGENT },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }));
      },
    );
    req.on("timeout", () => req.destroy(new QueryDbError(`请求超时（${timeoutMs}ms）`)));
    req.on("error", (e) => reject(e));
    req.end();
  });
}

/** 向运行中的服务取权威库绝对路径。拿不到即抛错——证明不了同源就不读任何库。 */
export async function fetchAuthoritativeDbPath(port, httpGet = httpGetLoopback) {
  let res;
  try {
    res = await httpGet(port, "/api/settings");
  } catch (e) {
    throw new QueryDbError(`无法从运行服务取得权威库路径：连接失败（${e instanceof Error ? e.message : String(e)}）。服务在运行吗？`);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new QueryDbError(`无法从运行服务取得权威库路径：GET /api/settings 返回 HTTP ${res.status}（不做回退，不读任何库）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    throw new QueryDbError("无法从运行服务取得权威库路径：响应不是合法 JSON");
  }
  const abs = parsed?.dbPathAbsolute;
  if (typeof abs !== "string" || abs.length === 0) {
    throw new QueryDbError("运行服务的 /api/settings 缺少 dbPathAbsolute 字段——服务版本过旧（需含 F20261203qdbro 投影字段），拒绝回退解析相对路径");
  }
  if (!path.isAbsolute(abs)) {
    throw new QueryDbError(`服务自报的 dbPathAbsolute 不是绝对路径（${abs}），拒绝打开`);
  }
  return abs;
}

const READONLY_SQL = /^\s*(?:select|with|explain)\b/i;

/** 打开只读连接：不存在即抛错且不创建任何文件（原生模块延到此处动态加载——前面的检查失败时不引入重依赖） */
export async function openReadonly(dbPath) {
  if (!fs.existsSync(dbPath)) {
    throw new QueryDbError(`库文件不存在：${dbPath}——未创建任何文件（服务自报的路径与实际不符？）`);
  }
  const { default: Database } = await import("better-sqlite3");
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

/** 执行只读查询：SELECT/WITH/EXPLAIN 单语句，行数硬上限 MAX_ROWS */
export function runReadonlyQuery(db, sql, maxRows = MAX_ROWS) {
  if (!READONLY_SQL.test(sql)) {
    throw new QueryDbError("仅允许只读查询（SELECT/WITH/EXPLAIN 开头的单条语句）");
  }
  const stmt = db.prepare(sql); // 多语句在此机械抛错
  const rows = [];
  let truncated = false;
  for (const row of stmt.iterate()) {
    if (rows.length >= maxRows) { truncated = true; break; }
    rows.push(row);
  }
  return { rowCount: rows.length, truncated, rows };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].startsWith("-")) {
    throw new QueryDbError(
      '用法：node scripts/query-system-db.mjs "<SQL>"——仅接受一条 SELECT/WITH/EXPLAIN；无路径/端口/身份覆盖参数',
    );
  }
  const port = readServerPort();
  const dbPath = await fetchAuthoritativeDbPath(port);
  const db = await openReadonly(dbPath);
  try {
    const result = runReadonlyQuery(db, args[0]);
    console.log(JSON.stringify({ db: dbPath, ...result }, null, 2));
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(e instanceof QueryDbError ? `错误：${e.message}` : `错误（${e?.constructor?.name ?? "Error"}）：${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
