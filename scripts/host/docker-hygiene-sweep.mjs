#!/usr/bin/env node
/**
 * docker-hygiene-sweep.mjs — 主机 docker 卫生定时清扫
 *
 * 删除集（引用计数 + 名字形态 + 超龄 三重机械条件，非语义猜测）：
 *   1. 0 引用匿名卷：dangling=true 且名字形如 64 位 hex 且创建时间超龄
 *      （命名卷永不删——docker_dclab-data 等有主，全量 prune 会误删）
 *   2. exited 的 echoagent-test-* 容器且退出时间超龄（名称前缀 + status + 超龄）
 *   3. 超龄构建缓存：docker builder prune --filter until=<age>
 *
 * 永不做：docker volume prune（含命名卷）、image prune、动 running 容器、
 * 动非匹配前缀容器、动未超龄对象（给事后调试/保留留窗口）。
 *
 * 用法（严格参数白名单，未知参数直接报错退出 1）：
 *   node docker-hygiene-sweep.mjs [--dry-run] [--quiet] [--log-dir <dir>] [--min-age-days <n>]
 *   --dry-run        只列将删清单，零副作用（不删对象、也不写日志）
 *   --quiet          只写日志不打印
 *   --log-dir <dir>  日志目录，默认 <真实用户home>/.otter/host-logs（JSON 行，逐条可审计）
 *   --min-age-days n 超龄阈值（默认 7 天），作用于卷/容器/构建缓存
 * 退出码：0 = 跑完（单对象失败记录继续）；1 = docker 不可达/参数错误
 */
import { execFileSync, execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const ANON_VOLUME_RE = /^[0-9a-f]{64}$/;
const CONTAINER_PREFIX = "echoagent-test-";
const DOCKER_TIMEOUT_MS = 60_000;
const DAY_MS = 86_400_000;

function usage(exitCode, msg) {
  const text =
    "用法: node docker-hygiene-sweep.mjs [--dry-run] [--quiet] [--log-dir <dir>] [--min-age-days <n>]";
  if (msg) console.error(`参数错误: ${msg}`);
  console.error(text);
  process.exit(exitCode);
}

// 严格参数解析：白名单校验，拼写错误（如 --dry-rnu）直接拒绝，
// 防止「以为在 dry-run 实际真删」的误操作。
const args = process.argv.slice(2);
let dryRun = false;
let quiet = false;
let logDir = null;
let minAgeDays = 7;
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--dry-run") dryRun = true;
  else if (a === "--quiet") quiet = true;
  else if (a === "--log-dir") {
    const v = args[i + 1];
    if (!v || v.startsWith("--")) usage(1, "--log-dir 缺值");
    logDir = v;
    i += 1;
  } else if (a === "--min-age-days") {
    const v = args[i + 1];
    if (!v || !/^\d+$/.test(v) || Number(v) < 1) usage(1, "--min-age-days 需为正整数");
    minAgeDays = Number(v);
    i += 1;
  } else {
    usage(1, `未知参数 ${a}`);
  }
}

function realHome() {
  // launchd 以真实用户身份运行时 homedir 即真 home；獭 connector 沙箱会把
  // HOME 指向 hub-connector-home，优先按 /Users/<USER> 取真实 home。
  if (process.env.USER) {
    const candidate = path.join("/Users", process.env.USER);
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* 继续用 homedir */
    }
  }
  return os.homedir();
}

if (!logDir) logDir = path.join(realHome(), ".otter", "host-logs");
const minAgeMs = minAgeDays * DAY_MS;
const builderCacheUntil = `${minAgeDays * 24}h`;

function out(...parts) {
  if (!quiet) console.log(...parts);
}

function docker(argsList, timeoutMs = DOCKER_TIMEOUT_MS) {
  return execFileSync("docker", argsList, {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function dockerAsync(argsList, timeoutMs = DOCKER_TIMEOUT_MS) {
  const { stdout } = await execFileP("docker", argsList, {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return stdout.trim();
}

function dockerReachable() {
  try {
    docker(["version", "--format", "{{.Server.Version}}"], 15_000);
    return true;
  } catch {
    return false;
  }
}

// 时间解析失败一律保守不删（宁可留垃圾不可误删），并计数上报。
function olderThanMinAge(isoText, nowMs) {
  const t = Date.parse(isoText ?? "");
  if (Number.isNaN(t)) return { eligible: false, reason: "unparseable" };
  return nowMs - t >= minAgeMs
    ? { eligible: true }
    : { eligible: false, reason: "too-young" };
}

function listDanglingAnonymousVolumes(nowMs) {
  const raw = docker(["volume", "ls", "--filter", "dangling=true", "-q"]);
  if (!raw) return { eligible: [], tooYoung: 0, unparseable: 0, skippedNamed: [] };
  const names = raw.split("\n").filter(Boolean);
  const anonymous = names.filter((n) => ANON_VOLUME_RE.test(n));
  const skippedNamed = names.filter((n) => !ANON_VOLUME_RE.test(n));
  if (anonymous.length === 0) return { eligible: [], tooYoung: 0, unparseable: 0, skippedNamed };
  // 批量取创建时间做超龄过滤
  const createdAt = new Map();
  for (let i = 0; i < anonymous.length; i += 50) {
    const chunk = anonymous.slice(i, i + 50);
    try {
      const inspected = JSON.parse(docker(["volume", "inspect", ...chunk], 120_000));
      for (const v of inspected) createdAt.set(v.Name, v.CreatedAt ?? null);
    } catch {
      // inspect 失败的整批保守不删
      for (const n of chunk) createdAt.set(n, null);
    }
  }
  const eligible = [];
  let tooYoung = 0;
  let unparseable = 0;
  for (const name of anonymous) {
    const verdict = olderThanMinAge(createdAt.get(name), nowMs);
    if (verdict.eligible) eligible.push(name);
    else if (verdict.reason === "unparseable") unparseable += 1;
    else tooYoung += 1;
  }
  return { eligible, tooYoung, unparseable, skippedNamed };
}

function listExitedTestContainers(nowMs) {
  const raw = docker([
    "ps",
    "-a",
    "--filter",
    `name=${CONTAINER_PREFIX}`,
    "--filter",
    "status=exited",
    "--format",
    "{{.ID}}|{{.Names}}|{{.CreatedAt}}",
  ]);
  if (!raw) return { eligible: [], tooYoung: 0, unparseable: 0 };
  const eligible = [];
  let tooYoung = 0;
  let unparseable = 0;
  for (const line of raw.split("\n").filter(Boolean)) {
    const [id, name, createdAt] = line.split("|");
    if (!name || !name.startsWith(CONTAINER_PREFIX)) continue;
    const verdict = olderThanMinAge(createdAt, nowMs);
    if (verdict.eligible) eligible.push({ id, name });
    else if (verdict.reason === "unparseable") unparseable += 1;
    else tooYoung += 1;
  }
  return { eligible, tooYoung, unparseable };
}

function orbstackImgGiB() {
  // <home>/Library/Group Containers/<team>.orbstack/data/data.img.raw，稀疏文件按已分配块计
  const base = path.join(realHome(), "Library", "Group Containers");
  try {
    for (const entry of fs.readdirSync(base)) {
      if (!entry.endsWith(".orbstack")) continue;
      const img = path.join(base, entry, "data", "data.img.raw");
      try {
        const st = fs.statSync(img);
        const blocks = st.blocks ?? 0; // 512 字节块
        return Math.round((blocks * 512) / 2 ** 30);
      } catch {
        /* 继续找下一个 */
      }
    }
  } catch {
    /* 目录不存在 */
  }
  return null;
}

function dfAvailGiB() {
  try {
    const raw = execFileSync("df", ["-g", "/System/Volumes/Data"], {
      encoding: "utf8",
    });
    const line = raw.trim().split("\n").pop() ?? "";
    const fields = line.trim().split(/\s+/);
    const avail = Number(fields[3]);
    return Number.isFinite(avail) ? avail : null;
  } catch {
    return null;
  }
}

async function main() {
  const startedAt = Date.now();
  if (!dockerReachable()) {
    console.error("[sweep] docker daemon 不可达，退出");
    process.exit(1);
  }

  const result = {
    ts: new Date().toISOString(),
    minAgeDays,
    volumes: { candidates: 0, removed: 0, tooYoung: 0, unparseable: 0, failed: [] },
    containers: { candidates: 0, removed: 0, tooYoung: 0, unparseable: 0, failed: [] },
    skippedNamedVolumes: [],
    builderPrune: { ran: false, ok: false, until: builderCacheUntil, tail: "" },
    imgGiB: null,
    dfAvailGiB: null,
    durationMs: 0,
  };

  // 1. 超龄匿名悬空卷
  const vols = listDanglingAnonymousVolumes(startedAt);
  result.volumes.candidates = vols.eligible.length;
  result.volumes.tooYoung = vols.tooYoung;
  result.volumes.unparseable = vols.unparseable;
  result.skippedNamedVolumes = vols.skippedNamed;
  out(
    `[sweep] 超龄匿名悬空卷 ${vols.eligible.length} 个` +
      `（未超龄 ${vols.tooYoung}、时间不可解析保守保留 ${vols.unparseable}、跳过命名卷 ${vols.skippedNamed.length}）`,
  );
  for (const name of vols.eligible) {
    if (dryRun) {
      out(`  [dry-run] 将删卷 ${name.slice(0, 12)}`);
      continue;
    }
    try {
      await dockerAsync(["volume", "rm", name]);
      result.volumes.removed += 1;
    } catch (e) {
      result.volumes.failed.push({ name: name.slice(0, 12), error: String(e).slice(0, 200) });
      out(`  [warn] 删卷失败 ${name.slice(0, 12)}（继续）`);
    }
  }

  // 2. 超龄 exited echoagent-test-* 容器
  const containers = listExitedTestContainers(startedAt);
  result.containers.candidates = containers.eligible.length;
  result.containers.tooYoung = containers.tooYoung;
  result.containers.unparseable = containers.unparseable;
  out(
    `[sweep] 超龄 exited ${CONTAINER_PREFIX}* 容器 ${containers.eligible.length} 个` +
      `（未超龄 ${containers.tooYoung}、时间不可解析保守保留 ${containers.unparseable}）`,
  );
  for (const c of containers.eligible) {
    if (dryRun) {
      out(`  [dry-run] 将删容器 ${c.name}`);
      continue;
    }
    try {
      await dockerAsync(["rm", c.id]);
      result.containers.removed += 1;
    } catch (e) {
      result.containers.failed.push({ name: c.name, error: String(e).slice(0, 200) });
      out(`  [warn] 删容器失败 ${c.name}（继续）`);
    }
  }

  // 3. 超龄构建缓存
  if (dryRun) {
    out(`  [dry-run] 将执行 docker builder prune --filter until=${builderCacheUntil}`);
  } else {
    result.builderPrune.ran = true;
    try {
      const tail = await dockerAsync(
        ["builder", "prune", "--filter", `until=${builderCacheUntil}`, "-f"],
        300_000,
      );
      result.builderPrune.ok = true;
      result.builderPrune.tail = tail.split("\n").pop() ?? "";
      out(`[sweep] builder prune: ${result.builderPrune.tail}`);
    } catch (e) {
      result.builderPrune.tail = String(e).slice(0, 200);
      out("  [warn] builder prune 失败（继续）");
    }
  }

  result.imgGiB = orbstackImgGiB();
  result.dfAvailGiB = dfAvailGiB();
  result.durationMs = Date.now() - startedAt;

  out(
    `[sweep] ${dryRun ? "dry-run " : ""}完成：卷 ${result.volumes.removed}/${result.volumes.candidates}、` +
      `容器 ${result.containers.removed}/${result.containers.candidates}、` +
      `镜像 ${result.imgGiB ?? "?"}GiB、可用 ${result.dfAvailGiB ?? "?"}GiB、耗时 ${result.durationMs}ms`,
  );

  // dry-run 零副作用：不写日志。只有真实运行才追加 JSON 行——
  // 日报「上次清扫时间」探针以此区分真实清扫与演练。
  if (!dryRun) {
    fs.mkdirSync(logDir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    const logFile = path.join(logDir, `docker-hygiene-${day}.log`);
    fs.appendFileSync(logFile, `${JSON.stringify(result)}\n`);
    out(`[sweep] 日志 ${logFile}`);
  }
}

main().catch((e) => {
  console.error(`[sweep] 未捕获异常：${e}`);
  process.exit(1);
});
