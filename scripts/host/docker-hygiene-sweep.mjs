#!/usr/bin/env node
/**
 * docker-hygiene-sweep.mjs — 主机 docker 卫生定时清扫
 *
 * 删除集（机械条件，非语义猜测）：
 *   1. 匿名悬空卷：dangling=true + 名字形如 64 位 hex + **已被连续观察到
 *      dangling 超龄**（sightings 状态文件记录首次观察时间；Docker 不提供
 *      「何时变为 dangling」，创建时间不等于闲置时长，只看创建时间会把
 *      「创建很旧但刚被释放的卷」立即误删）。重新被挂载的卷从状态剔除，
 *      下次再变 dangling 重新计时。
 *   2. exited 的 echoagent-test-* 容器：名称前缀 + status + **退出时间超龄**
 *      （docker inspect State.FinishedAt 是真退出时间；创建时间不等于退出时间）。
 *   3. 超龄构建缓存：docker builder prune --filter until=<age>。
 *
 * 永不做：docker volume prune（含命名卷）、image prune、动 running 容器、
 * 动非匹配前缀容器、动未超龄对象。时间不可解析一律保守不删。
 *
 * 用法（严格参数白名单，未知参数直接报错退出 1）：
 *   node docker-hygiene-sweep.mjs [--dry-run] [--quiet] [--log-dir <dir>] [--min-age-days <n>]
 *   --dry-run        只列将删清单，零副作用（不删对象、不写日志、不写 sightings）
 *   --quiet          只写日志不打印
 *   --log-dir <dir>  日志与 sightings 目录，默认 <真实用户home>/.otter/host-logs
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
const STATE_FILE = "docker-hygiene-seen.json";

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

// sightings：记录每个悬空卷首次被观察到 dangling 的时间。
// 读失败视为空状态（保守：全部按首次观察，不删）。
function loadSeen() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(logDir, STATE_FILE), "utf8"));
    if (raw && typeof raw === "object" && raw.volumes && typeof raw.volumes === "object") {
      return raw;
    }
  } catch {
    /* 无状态文件或损坏 */
  }
  return { volumes: {} };
}

function saveSeen(seen) {
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, STATE_FILE),
    `${JSON.stringify({ volumes: seen.volumes }, null, 2)}\n`,
  );
}

function listDanglingAnonymousVolumes() {
  const raw = docker(["volume", "ls", "--filter", "dangling=true", "-q"]);
  if (!raw) return { anonymous: [], skippedNamed: [] };
  const names = raw.split("\n").filter(Boolean);
  return {
    anonymous: names.filter((n) => ANON_VOLUME_RE.test(n)),
    skippedNamed: names.filter((n) => !ANON_VOLUME_RE.test(n)),
  };
}

function listExitedTestContainers() {
  const raw = docker([
    "ps",
    "-a",
    "--filter",
    `name=${CONTAINER_PREFIX}`,
    "--filter",
    "status=exited",
    "--format",
    "{{.ID}}|{{.Names}}",
  ]);
  if (!raw) return [];
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [id, name] = line.split("|");
      return { id, name };
    })
    .filter((c) => c.id && c.name && c.name.startsWith(CONTAINER_PREFIX));
}

// docker inspect 取真实退出时间 State.FinishedAt；inspect 失败/时间不可解析
// 一律保守不删并计数。
function inspectFinishedAt(ids) {
  const finishedAt = new Map();
  if (ids.length === 0) return finishedAt;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    try {
      const inspected = JSON.parse(docker(["inspect", ...chunk], 120_000));
      for (const c of inspected) finishedAt.set(c.Id ?? "", c.State?.FinishedAt ?? null);
    } catch {
      for (const id of chunk) finishedAt.set(id, null);
    }
  }
  return finishedAt;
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
    volumes: { eligible: 0, removed: 0, firstSighting: 0, tooYoung: 0, failed: [] },
    containers: { eligible: 0, removed: 0, tooYoung: 0, unparseable: 0, failed: [] },
    skippedNamedVolumes: [],
    builderPrune: { ran: false, ok: false, until: builderCacheUntil, tail: "" },
    imgGiB: null,
    dfAvailGiB: null,
    durationMs: 0,
  };

  // 1. 匿名悬空卷：sightings 观察超龄才删
  const vols = listDanglingAnonymousVolumes();
  result.skippedNamedVolumes = vols.skippedNamed;
  const seen = loadSeen();
  const eligibleVols = [];
  for (const name of vols.anonymous) {
    const firstSeenIso = seen.volumes[name];
    if (!firstSeenIso) {
      seen.volumes[name] = new Date(startedAt).toISOString();
      result.volumes.firstSighting += 1;
      continue;
    }
    const t = Date.parse(firstSeenIso);
    if (Number.isNaN(t)) {
      // 状态损坏：重置为本次观察，保守不删
      seen.volumes[name] = new Date(startedAt).toISOString();
      result.volumes.firstSighting += 1;
      continue;
    }
    if (startedAt - t >= minAgeMs) eligibleVols.push(name);
    else result.volumes.tooYoung += 1;
  }
  // 重新被挂载/已消失的卷从状态剔除（再变 dangling 重新计时）
  for (const name of Object.keys(seen.volumes)) {
    if (!vols.anonymous.includes(name)) delete seen.volumes[name];
  }
  result.volumes.eligible = eligibleVols.length;
  out(
    `[sweep] 匿名悬空卷 ${vols.anonymous.length} 个：` +
      `观察超龄可删 ${eligibleVols.length}、首次观察 ${result.volumes.firstSighting}、` +
      `观察未超龄 ${result.volumes.tooYoung}（跳过命名卷 ${vols.skippedNamed.length}）`,
  );
  for (const name of eligibleVols) {
    if (dryRun) {
      out(`  [dry-run] 将删卷 ${name.slice(0, 12)}（首次观察 ${seen.volumes[name]}）`);
      continue;
    }
    try {
      await dockerAsync(["volume", "rm", name]);
      result.volumes.removed += 1;
      delete seen.volumes[name];
    } catch (e) {
      result.volumes.failed.push({ name: name.slice(0, 12), error: String(e).slice(0, 200) });
      out(`  [warn] 删卷失败 ${name.slice(0, 12)}（继续）`);
    }
  }

  // 2. exited 的 echoagent-test-* 容器：按真实退出时间超龄判定
  const containers = listExitedTestContainers();
  const finishedAt = inspectFinishedAt(containers.map((c) => c.id));
  const eligibleContainers = [];
  for (const c of containers) {
    const t = Date.parse(finishedAt.get(c.id) ?? "");
    if (Number.isNaN(t)) {
      result.containers.unparseable += 1;
      continue;
    }
    if (startedAt - t >= minAgeMs) eligibleContainers.push(c);
    else result.containers.tooYoung += 1;
  }
  result.containers.eligible = eligibleContainers.length;
  out(
    `[sweep] exited ${CONTAINER_PREFIX}* 容器 ${containers.length} 个：` +
      `退出超龄可删 ${eligibleContainers.length}、未超龄 ${result.containers.tooYoung}、` +
      `时间不可解析保守保留 ${result.containers.unparseable}`,
  );
  for (const c of eligibleContainers) {
    if (dryRun) {
      out(`  [dry-run] 将删容器 ${c.name}（退出 ${finishedAt.get(c.id)}）`);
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
    `[sweep] ${dryRun ? "dry-run " : ""}完成：卷 ${result.volumes.removed}/${result.volumes.eligible}、` +
      `容器 ${result.containers.removed}/${result.containers.eligible}、` +
      `镜像 ${result.imgGiB ?? "?"}GiB、可用 ${result.dfAvailGiB ?? "?"}GiB、耗时 ${result.durationMs}ms`,
  );

  // dry-run 零副作用：不写日志、不写 sightings。
  // 仅真实运行落盘——日报「上次清扫时间」探针以此区分真实清扫与演练。
  if (!dryRun) {
    try {
      saveSeen(seen);
    } catch (e) {
      out(`  [warn] sightings 落盘失败（下轮全部按首次观察，保守不删）：${String(e).slice(0, 120)}`);
    }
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
