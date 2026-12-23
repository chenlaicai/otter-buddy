#!/usr/bin/env node
/**
 * docker-hygiene-sweep.mjs — 主机 docker 卫生定时清扫（F20261223dskhg M1）
 *
 * 删除集（双条件机械判定，引用计数 + 名字形态，非语义猜测）：
 *   1. 0 引用匿名卷：`docker volume ls --filter dangling=true -q` 中名字形如 64 位 hex 的
 *      （命名卷永不在删除集——docker_dclab-data 等有主，全量 prune 会误删）
 *   2. exited 的 echoagent-test-* 容器（名称前缀 + status 双条件；运行中的一律不动）
 *   3. 超 7 天构建缓存：`docker builder prune --filter until=168h -f`
 *
 * 永不做：docker volume prune（含命名卷）、image prune、动 running 容器、动非匹配前缀容器。
 *
 * 用法：
 *   node docker-hygiene-sweep.mjs [--dry-run] [--log-dir <dir>] [--quiet]
 *   --dry-run  只列将删清单，零副作用
 *   --log-dir  日志目录，默认 ~/.otter/host-logs（JSON 行，逐条可审计）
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
const BUILDER_CACHE_UNTIL = "168h";
const DOCKER_TIMEOUT_MS = 60_000;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const quiet = args.includes("--quiet");
const logDirIdx = args.indexOf("--log-dir");
const logDir =
  logDirIdx !== -1 && args[logDirIdx + 1]
    ? args[logDirIdx + 1]
    : path.join(os.homedir(), ".otter", "host-logs");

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
    .filter((c) => c.name && c.name.startsWith(CONTAINER_PREFIX));
}

function homeCandidates() {
  // launchd 以真实用户身份运行时 homedir 即真 home；獭 connector 沙箱会把
  // HOME 指向 hub-connector-home，兜底按 /Users/<USER> 推导真实 home。
  const homes = [os.homedir()];
  if (process.env.USER) homes.push(path.join("/Users", process.env.USER));
  return [...new Set(homes)];
}

function orbstackImgGiB() {
  // <home>/Library/Group Containers/<team>.orbstack/data/data.img.raw，稀疏文件按已分配块计
  for (const home of homeCandidates()) {
    const base = path.join(home, "Library", "Group Containers");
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
      /* 目录不存在，试下一个 home */
    }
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
    dryRun,
    volumes: { candidates: 0, removed: 0, failed: [] },
    containers: { candidates: 0, removed: 0, failed: [] },
    skippedNamedVolumes: [],
    builderPrune: { ran: false, ok: false, tail: "" },
    imgGiB: null,
    dfAvailGiB: null,
    durationMs: 0,
  };

  // 1. 匿名悬空卷
  const vols = listDanglingAnonymousVolumes();
  result.volumes.candidates = vols.anonymous.length;
  result.skippedNamedVolumes = vols.skippedNamed;
  out(`[sweep] 悬空卷 ${vols.anonymous.length} 个匿名（跳过命名卷 ${vols.skippedNamed.length} 个）`);
  for (const name of vols.anonymous) {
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

  // 2. exited 的 echoagent-test-* 容器
  const containers = listExitedTestContainers();
  result.containers.candidates = containers.length;
  out(`[sweep] exited ${CONTAINER_PREFIX}* 容器 ${containers.length} 个`);
  for (const c of containers) {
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
    out(`  [dry-run] 将执行 docker builder prune --filter until=${BUILDER_CACHE_UNTIL}`);
  } else {
    result.builderPrune.ran = true;
    try {
      const tail = await dockerAsync(
        ["builder", "prune", "--filter", `until=${BUILDER_CACHE_UNTIL}`, "-f"],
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

  fs.mkdirSync(logDir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const logFile = path.join(logDir, `docker-hygiene-${day}.log`);
  fs.appendFileSync(logFile, `${JSON.stringify(result)}\n`);

  out(
    `[sweep] ${dryRun ? "dry-run " : ""}完成：卷 ${result.volumes.removed}/${result.volumes.candidates}、` +
      `容器 ${result.containers.removed}/${result.containers.candidates}、` +
      `镜像 ${result.imgGiB ?? "?"}GiB、可用 ${result.dfAvailGiB ?? "?"}GiB、耗时 ${result.durationMs}ms`,
  );
  out(`[sweep] 日志 ${logFile}`);
}

main().catch((e) => {
  console.error(`[sweep] 未捕获异常：${e}`);
  process.exit(1);
});
