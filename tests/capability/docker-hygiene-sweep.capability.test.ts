/**
 * 能力测试：docker-hygiene-sweep 的删除集过滤与安全边界（PATH-stub docker）。
 *
 * 不依赖真 docker daemon——在 PATH 前置一个记录调用、按参数返回罐头输出的
 * fake docker shim，直接跑真实脚本验证：
 *   ① 命名卷（docker_dclab-data / cpa-* 等有主）永不在删除集——即使 dangling
 *   ② 卷按「连续观察 dangling 超龄」删除（sightings 状态）——创建时间不等于
 *      闲置时长，首次观察一律不删；重新挂载过的从状态剔除（ghost 剪枝）
 *   ③ 容器按真实退出时间 State.FinishedAt 判定——刚退出的调试容器有窗口
 *   ④ 单个删除失败不中断整体、退出码仍为 0 且失败落日志
 *   ⑤ --dry-run 零副作用：不删对象、不写日志、不写 sightings
 *   ⑥ 严格参数白名单：拼写错误（--dry-rnu）退出 1 且零 docker 调用
 *   ⑦ 真实运行写 JSON 行日志与 sightings（日报「上次清扫」探针的数据源）
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(
  new URL("../../scripts/host/docker-hygiene-sweep.mjs", import.meta.url),
);
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_FAIL = "f".repeat(64);
const HEX_YOUNG = "c".repeat(64);
const HEX_GHOST = "e".repeat(64);
const DAY_MS = 86_400_000;

/** fake docker：把每次调用追加到 $DOCKER_CALLS，按参数返回罐头输出 */
const SHIM = `#!/bin/sh
echo "$@" >> "$DOCKER_CALLS"
case "$*" in
  "version --format {{.Server.Version}}") echo "27.0.0"; exit 0 ;;
  "volume ls --filter dangling=true -q")
    echo "${HEX_A}"; echo "${HEX_B}"; echo "${HEX_FAIL}"; echo "${HEX_YOUNG}"
    echo "docker_dclab-data"; echo "cpa-7ff8abf291"
    exit 0 ;;
  "volume rm ${HEX_FAIL}") echo "no such volume" >&2; exit 1 ;;
  volume\\ rm\\ *) exit 0 ;;
  "ps -a --filter name=echoagent-test- --filter status=exited --format {{.ID}}|{{.Names}}")
    printf 'c111|echoagent-test-mysql-x\\nc222|echoagent-test-redis-y\\n'
    exit 0 ;;
  inspect\\ *)
    OLD=$(date -u -v-30d +%Y-%m-%dT%H:%M:%SZ)
    NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    printf '['; first=1
    for a in "$@"; do
      [ "$a" = "inspect" ] && continue
      ts="$NOW"; [ "$a" = "c111" ] && ts="$OLD"
      [ $first -eq 0 ] && printf ','; first=0
      printf '{"Id":"%s","State":{"FinishedAt":"%s"}}' "$a" "$ts"
    done
    printf ']\\n'
    exit 0 ;;
  rm\\ *) exit 0 ;;
  "builder prune --filter until=168h -f") echo "Total reclaimed space: 1.2GB"; exit 0 ;;
  *) echo "unexpected docker args: $*" >&2; exit 3 ;;
esac
`;

let tmp: string;
let callsFile: string;
let env: NodeJS.ProcessEnv;

function run(args: string[]): string {
  return execFileSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
}

function runExpectFail(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
}

function calls(): string {
  return fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8") : "";
}

function resetCalls() {
  if (fs.existsSync(callsFile)) fs.unlinkSync(callsFile);
}

function statePath(dir: string): string {
  return path.join(dir, "docker-hygiene-seen.json");
}

function readState(dir: string): { volumes: Record<string, string> } {
  return JSON.parse(fs.readFileSync(statePath(dir), "utf8"));
}

function readLog(dir: string) {
  const logs = fs.readdirSync(dir).filter((f) => f.startsWith("docker-hygiene-"));
  return fs
    .readFileSync(path.join(dir, logs[0]), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-sweep-"));
  const fakeBin = path.join(tmp, "bin");
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, "docker"), SHIM, { mode: 0o755 });
  callsFile = path.join(tmp, "calls.txt");
  env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, DOCKER_CALLS: callsFile };
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("docker-hygiene-sweep 删除集过滤与安全边界（PATH-stub docker）", () => {
  it("--dry-run 零副作用：不删对象、不写日志、不写 sightings", () => {
    const dir = path.join(tmp, "dry");
    resetCalls();
    const out = run(["--dry-run", "--log-dir", dir]);
    const c = calls();
    expect(c).not.toMatch(/^volume rm /m);
    expect(c).not.toMatch(/^rm c/m);
    expect(c).not.toContain("builder prune --filter");
    expect(out).toContain("dry-run");
    expect(out).toContain("首次观察");
    expect(out).toContain("echoagent-test-mysql-x"); // FinishedAt 超龄，演练可见
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("严格参数白名单：--dry-rnu 退出 1 且零 docker 调用", () => {
    resetCalls();
    const r = runExpectFail(["--dry-rnu", "--log-dir", path.join(tmp, "x")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("未知参数");
    expect(calls()).toBe("");
  });

  it("两轮实跑：首轮全部按首次观察不删，状态老化后次轮才删；ghost 剪枝", () => {
    const dir = path.join(tmp, "real");
    // 首轮：全部首次观察——任何卷都不删，哪怕创建时间未知
    resetCalls();
    run(["--log-dir", dir]);
    const c1 = calls();
    expect(c1).not.toMatch(/^volume rm /m);
    expect(c1).toMatch(/^rm c111$/m); // FinishedAt 超龄的容器首轮即可删
    expect(c1).not.toMatch(/^rm c222$/m); // 刚退出的保留
    expect(c1).toContain("builder prune --filter until=168h -f");
    expect(c1).not.toMatch(/^volume rm docker_dclab-data$/m);
    const st1 = readState(dir);
    expect(Object.keys(st1.volumes).sort()).toEqual(
      [HEX_A, HEX_B, HEX_FAIL, HEX_YOUNG].sort(),
    );
    const log1 = readLog(dir);
    expect(log1[0].volumes.firstSighting).toBe(4);
    expect(log1[0].volumes.removed).toBe(0);
    expect(log1[0].containers.removed).toBe(1);
    expect(log1[0].containers.tooYoung).toBe(1);

    // 老化 sightings：A/B/FAIL 观察满 30 天，YOUNG 仍新，ghost 已不在 dangling 列表
    const old = new Date(Date.now() - 30 * DAY_MS).toISOString();
    const now = new Date().toISOString();
    fs.writeFileSync(
      statePath(dir),
      JSON.stringify({
        volumes: {
          [HEX_A]: old,
          [HEX_B]: old,
          [HEX_FAIL]: old,
          [HEX_YOUNG]: now,
          [HEX_GHOST]: old,
        },
      }),
    );
    resetCalls();
    run(["--log-dir", dir]);
    const c2 = calls();
    expect(c2).toContain(`volume rm ${HEX_A}`);
    expect(c2).toContain(`volume rm ${HEX_B}`);
    expect(c2).toContain(`volume rm ${HEX_FAIL}`);
    expect(c2).not.toContain(`volume rm ${HEX_YOUNG}`);
    expect(c2).not.toContain(`volume rm ${HEX_GHOST}`);
    const st2 = readState(dir);
    expect(st2.volumes[HEX_A]).toBeUndefined(); // 已删从状态移除
    expect(st2.volumes[HEX_B]).toBeUndefined();
    expect(st2.volumes[HEX_GHOST]).toBeUndefined(); // ghost 剪枝
    expect(st2.volumes[HEX_YOUNG]).toBe(now); // 未超龄保留计时
    expect(st2.volumes[HEX_FAIL]).toBe(old); // 失败保留待下轮
    const log2 = readLog(dir);
    expect(log2[1].volumes.removed).toBe(2);
    expect(log2[1].volumes.failed.length).toBe(1);
    expect(log2[1].volumes.tooYoung).toBe(1);
  });
});
