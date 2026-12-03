/**
 * query-system-db.mjs 验收测试（F20261203qdbro）。
 *
 * 机械断言：权威路径链（服务自报绝对路径）/ 同名两库不错读 / 授权失败三态 /
 * 非直连传输（重定向不跟随、代理不出站）/ 不存在即错不建文件（11/26、12/1 回归钉）/
 * 只读拒绝写 / 行数上限 / CLI 零覆盖参数。
 *
 * 全部在 os.tmpdir() 临时库 + 本机回环 fixture HTTP 服务上跑，不碰活库。
 *
 * lint-tests:allow-ddl —— 本文件的 CREATE TABLE 建的是任意 scratch fixture 库
 *（同名两库/路径机械性/行数上限用），故意非生产 schema；createTestDb 防漂移
 * 的立法意图（测试生产 schema）不适用于此。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import {
  fetchAuthoritativeDbPath,
  openReadonly,
  runReadonlyQuery,
  readServerPort,
  httpGetLoopback,
  QueryDbError,
} from "../../scripts/query-system-db.mjs";

vi.setConfig({ testTimeout: 20_000 });

const SCRIPT = path.resolve(__dirname, "../../scripts/query-system-db.mjs");

let tmpRoot: string;
let server: http.Server;
let port: number;
let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
let seenHeaders: http.IncomingHttpHeaders | undefined;

function makeDb(absPath: string, marker: string): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const db = new Database(absPath);
  db.exec("CREATE TABLE t(marker TEXT)");
  db.prepare("INSERT INTO t VALUES (?)").run(marker);
  db.close();
}

beforeAll(async () => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qdbro-test-")));
  server = http.createServer((req, res) => {
    seenHeaders = req.headers;
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  seenHeaders = undefined;
  handler = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ dbPathAbsolute: path.join(tmpRoot, "main.db") }));
  };
});

describe("权威路径链（fetchAuthoritativeDbPath）", () => {
  it("正例：服务自报绝对路径 → 返回该路径", async () => {
    const p = await fetchAuthoritativeDbPath(port);
    expect(p).toBe(path.join(tmpRoot, "main.db"));
  });

  it("401 / 403 → 报错且不读任何库", async () => {
    for (const status of [401, 403]) {
      handler = (_req, res) => { res.writeHead(status); res.end("{}"); };
      await expect(fetchAuthoritativeDbPath(port)).rejects.toThrow(`HTTP ${status}`);
    }
  });

  it("服务不可达 → 报错且不读任何库", async () => {
    const closed = await new Promise<number>((r) => {
      const s = http.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => r(p));
      });
    });
    await expect(fetchAuthoritativeDbPath(closed)).rejects.toThrow(QueryDbError);
  });

  it("缺 dbPathAbsolute 字段（旧服务）→ 报错「服务版本过旧」，不回退相对路径", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ dbPath: "./data/otter-buddy.db" }));
    };
    await expect(fetchAuthoritativeDbPath(port)).rejects.toThrow("服务版本过旧");
  });

  it("dbPathAbsolute 为相对路径 → 拒绝", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ dbPathAbsolute: "./data/otter-buddy.db" }));
    };
    await expect(fetchAuthoritativeDbPath(port)).rejects.toThrow("不是绝对路径");
  });

  it("302 重定向 → 不跟随，当失败报错", async () => {
    handler = (_req, res) => {
      res.writeHead(302, { Location: "http://evil.example.com/api/settings" });
      res.end();
    };
    await expect(fetchAuthoritativeDbPath(port)).rejects.toThrow("HTTP 302");
  });

  it("环境代理在场 → 仍直连回环，身份头到达 fixture（不出站）", async () => {
    process.env.http_proxy = "http://127.0.0.1:1";
    process.env.https_proxy = "http://127.0.0.1:1";
    try {
      const p = await fetchAuthoritativeDbPath(port);
      expect(p).toBe(path.join(tmpRoot, "main.db"));
      expect(seenHeaders?.["x-otter-user-id"]).toBe("otter-db-inspect");
      expect(seenHeaders?.["x-otter-user-role"]).toBe("admin");
    } finally {
      delete process.env.http_proxy;
      delete process.env.https_proxy;
    }
  });

  it("哨兵：请求不触碰 globalAgent（显式独立 agent，Node ≥24.5 环境代理支持也不继承）", async () => {
    // addRequest 不在 Agent 公共类型上（内部方法）——哨兵正是要拦内部调用
    const globalAgent = http.globalAgent as unknown as { addRequest: (...args: unknown[]) => void };
    const spy = vi.spyOn(globalAgent, "addRequest").mockImplementation(() => {
      throw new Error("globalAgent 被调用——代理继承风险");
    });
    try {
      const p = await fetchAuthoritativeDbPath(port);
      expect(p).toBe(path.join(tmpRoot, "main.db"));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("2xx 但非 JSON → 报错且不回显响应正文", async () => {
    const MARKER = "sensitive-body-marker-7f3a";
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(MARKER);
    };
    await expect(fetchAuthoritativeDbPath(port)).rejects.toThrow("不是合法 JSON");
    await expect(fetchAuthoritativeDbPath(port)).rejects.not.toThrow(MARKER);
  });

  it("httpGetLoopback 超时 → 报错", async () => {
    handler = () => { /* 永不响应 */ };
    await expect(httpGetLoopback(port, "/api/settings", 200)).rejects.toThrow("超时");
  });
});

describe("只读打开与查询（openReadonly / runReadonlyQuery）", () => {
  it("同名两库：服务自报 dirB → 读到 dirB 数据，dirA 零接触", async () => {
    const a = path.join(tmpRoot, "dirA", "data", "otter-buddy.db");
    const b = path.join(tmpRoot, "dirB", "data", "otter-buddy.db");
    makeDb(a, "A");
    makeDb(b, "B");
    const aMtime = fs.statSync(a).mtimeMs;
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ dbPathAbsolute: b }));
    };
    const p = await fetchAuthoritativeDbPath(port);
    const db = await openReadonly(p);
    const r = runReadonlyQuery(db, "SELECT marker FROM t");
    db.close();
    expect(r.rows).toEqual([{ marker: "B" }]);
    expect(fs.statSync(a).mtimeMs).toBe(aMtime);
  });

  it("目标不存在 → 报错且不创建文件（含 11/26 通配符字面形态）", async () => {
    const missing = path.join(tmpRoot, "data", "otter-buddy.sqlite");
    await expect(openReadonly(missing)).rejects.toThrow("库文件不存在");
    expect(fs.existsSync(missing)).toBe(false);
    const glob = path.join(tmpRoot, "data", "*.sqlite*");
    await expect(openReadonly(glob)).rejects.toThrow("库文件不存在");
    expect(fs.existsSync(glob)).toBe(false);
  });

  it("readonly 连接上写语句被引擎层拒绝（SQLITE_READONLY）", async () => {
    const p = path.join(tmpRoot, "rw.db");
    makeDb(p, "x");
    const db = await openReadonly(p);
    expect(() => db.prepare("INSERT INTO t VALUES ('y')").run()).toThrow(/READONLY/i);
    db.close();
  });

  it("形状早错：INSERT / PRAGMA / 多语句 → 拒绝", async () => {
    const p = path.join(tmpRoot, "shape.db");
    makeDb(p, "x");
    const db = await openReadonly(p);
    expect(() => runReadonlyQuery(db, "INSERT INTO t VALUES ('y')")).toThrow("仅允许只读查询");
    expect(() => runReadonlyQuery(db, "PRAGMA table_info(t)")).toThrow("仅允许只读查询");
    expect(() => runReadonlyQuery(db, "SELECT 1; SELECT 2")).toThrow();
    // 表结构内省的正道：sqlite_master / pragma_table_info 表值函数
    const s = runReadonlyQuery(db, "SELECT sql FROM sqlite_master WHERE name = 't'");
    expect(s.rowCount).toBe(1);
    const cols = runReadonlyQuery(db, "SELECT name FROM pragma_table_info('t')");
    expect(cols.rows).toEqual([{ name: "marker" }]);
    db.close();
  });

  it("行数硬上限：1500 行 → 截断 1000 + truncated；SQL 自带 LIMIT 不截断", async () => {
    const p = path.join(tmpRoot, "big.db");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const w = new Database(p);
    w.exec("CREATE TABLE nums(n INTEGER)");
    const ins = w.prepare("INSERT INTO nums VALUES (?)");
    for (let i = 0; i < 1500; i++) ins.run(i);
    w.close();
    const db = await openReadonly(p);
    const r = runReadonlyQuery(db, "SELECT n FROM nums");
    expect(r.rowCount).toBe(1000);
    expect(r.truncated).toBe(true);
    const r2 = runReadonlyQuery(db, "SELECT n FROM nums LIMIT 5");
    expect(r2.rowCount).toBe(5);
    expect(r2.truncated).toBe(false);
    db.close();
  });
});

describe("端口定位与 CLI 面", () => {
  it("readServerPort：显式端口用之；省略回缺省 3000；缺文件/非法 YAML/非法端口报错", () => {
    const fake = path.join(tmpRoot, "repo");
    fs.mkdirSync(path.join(fake, "config"), { recursive: true });
    fs.writeFileSync(path.join(fake, "config", "config.yaml"), "server:\n  port: 3456\n");
    expect(readServerPort(fake)).toBe(3456);
    // 有效配置显式省略端口 → 服务同款缺省
    fs.writeFileSync(path.join(fake, "config", "config.yaml"), "database:\n  path: ./x.db\n");
    expect(readServerPort(fake)).toBe(3000);
    // 缺文件 / 非法 YAML / 显式非法端口 → 抛错不发请求
    expect(() => readServerPort(path.join(tmpRoot, "no-such-repo"))).toThrow("配置文件不存在");
    fs.writeFileSync(path.join(fake, "config", "config.yaml"), "server: [unclosed");
    expect(() => readServerPort(fake)).toThrow("解析失败");
    fs.writeFileSync(path.join(fake, "config", "config.yaml"), "server:\n  port: abc\n");
    expect(() => readServerPort(fake)).toThrow("非法");
  });

  it("CLI：未知覆盖参数 / 无参数 → 非零退出（在任何网络访问之前）", () => {
    const r1 = spawnSync(process.execPath, [SCRIPT, "--db=/tmp/x"], { encoding: "utf-8" });
    expect(r1.status).toBe(1);
    expect(r1.stderr).toContain("无路径/端口/身份覆盖参数");
    const r2 = spawnSync(process.execPath, [SCRIPT], { encoding: "utf-8" });
    expect(r2.status).toBe(1);
  });
});
