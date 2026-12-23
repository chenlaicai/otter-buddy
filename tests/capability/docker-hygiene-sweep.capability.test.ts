/**
 * 能力测试：docker-hygiene-sweep 的删除集过滤与安全边界（PATH-stub docker）。
 *
 * 不依赖真 docker daemon——在 PATH 前置一个记录调用、按参数返回罐头输出的
 * fake docker shim，直接跑真实脚本验证：
 *   ① 命名卷（docker_dclab-data / cpa-* 等有主）永不在删除集——即使它处于 dangling 状态
 *   ② 超龄才删：未超龄的匿名卷/退出容器保守保留（给事后调试与保留数据留窗口）；
 *      时间不可解析一律不删
 *   ③ 单个删除失败不中断整体、退出码仍为 0 且失败落日志
 *   ④ --dry-run 零副作用：不删对象、也不写日志（「上次清扫」探针只看真实运行）
 *   ⑤ 严格参数白名单：拼写错误（--dry-rnu）退出 1 且零 docker 调用，
 *      防「以为在演练实际真删」
 *   ⑥ 仅删 exited 的 echoagent-test-* 容器；builder prune 带 until=168h
 *   ⑦ 真实运行写 JSON 行日志（日报「上次清扫时间」探针的数据源）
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

/** fake docker：把每次调用追加到 $DOCKER_CALLS，按参数返回罐头输出 */
const SHIM = `#!/bin/sh
echo "$@" >> "$DOCKER_CALLS"
case "$*" in
  "version --format {{.Server.Version}}") echo "27.0.0"; exit 0 ;;
  "volume ls --filter dangling=true -q")
    echo "${HEX_A}"; echo "${HEX_B}"; echo "${HEX_FAIL}"; echo "${HEX_YOUNG}"
    echo "docker_dclab-data"; echo "cpa-7ff8abf291"
    exit 0 ;;
  volume\\ inspect\\ *)
    OLD=$(date -u -v-30d +%Y-%m-%dT%H:%M:%SZ)
    NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    printf '['; first=1
    for a in "$@"; do
      case "$a" in volume|inspect) continue ;; esac
      ts="$OLD"; [ "$a" = "${HEX_YOUNG}" ] && ts="$NOW"
      [ $first -eq 0 ] && printf ','; first=0
      printf '{"Name":"%s","CreatedAt":"%s"}' "$a" "$ts"
    done
    printf ']\\n'
    exit 0 ;;
  "volume rm ${HEX_FAIL}") echo "no such volume" >&2; exit 1 ;;
  volume\\ rm\\ *) exit 0 ;;
  "ps -a --filter name=echoagent-test- --filter status=exited --format {{.ID}}|{{.Names}}|{{.CreatedAt}}")
    OLD=$(date -u -v-30d +%Y-%m-%dT%H:%M:%SZ)
    NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    printf 'c111|echoagent-test-mysql-x|%s\\nc222|echoagent-test-redis-y|%s\\n' "$OLD" "$NOW"
    exit 0 ;;
  rm\\ *) exit 0 ;;
  "builder prune --filter until=168h -f") echo "Total reclaimed space: 1.2GB"; exit 0 ;;
  *) echo "unexpected docker args: $*" >&2; exit 3 ;;
esac
`;

let tmp: string;
let callsFile: string;
let logDir: string;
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

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-sweep-"));
  const fakeBin = path.join(tmp, "bin");
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, "docker"), SHIM, { mode: 0o755 });
  callsFile = path.join(tmp, "calls.txt");
  logDir = path.join(tmp, "logs");
  env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, DOCKER_CALLS: callsFile };
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("docker-hygiene-sweep 删除集过滤与安全边界（PATH-stub docker）", () => {
  it("--dry-run 零副作用：只列清单，不删对象也不写日志", () => {
    resetCalls();
    const out = run(["--dry-run", "--log-dir", logDir]);
    const c = calls();
    expect(c).not.toMatch(/^volume rm /m);
    expect(c).not.toMatch(/^rm c/m);
    expect(c).not.toContain("builder prune --filter");
    expect(out).toContain("dry-run");
    expect(out).toContain(HEX_A.slice(0, 12));
    // 演练不污染「上次清扫」探针的数据源
    expect(fs.existsSync(logDir)).toBe(false);
  });

  it("严格参数白名单：--dry-rnu 退出 1 且零 docker 调用", () => {
    resetCalls();
    const r = runExpectFail(["--dry-rnu", "--log-dir", logDir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("未知参数");
    expect(calls()).toBe("");
  });

  it("实跑：命名卷/未超龄对象保守保留，单卷失败不中断，日志可审计", () => {
    resetCalls();
    const out = run(["--log-dir", logDir]);
    const c = calls();
    // 超龄匿名卷被删（含失败的那个也尝试了）
    expect(c).toContain(`volume rm ${HEX_A}`);
    expect(c).toContain(`volume rm ${HEX_B}`);
    expect(c).toContain(`volume rm ${HEX_FAIL}`);
    // 未超龄匿名卷保守保留
    expect(c).not.toContain(`volume rm ${HEX_YOUNG}`);
    // 命名卷永不在删除集——即使 dangling
    expect(c).not.toMatch(/^volume rm docker_dclab-data$/m);
    expect(c).not.toMatch(/^volume rm cpa-7ff8abf291$/m);
    // 超龄 exited 容器被删，未超龄保留
    expect(c).toMatch(/^rm c111$/m);
    expect(c).not.toMatch(/^rm c222$/m);
    // builder prune 带 until=168h
    expect(c).toContain("builder prune --filter until=168h -f");
    expect(out).toContain("完成");
    // JSON 行日志：失败与保守保留都可见、可审计
    const logs = fs.readdirSync(logDir).filter((f) => f.startsWith("docker-hygiene-"));
    expect(logs.length).toBe(1);
    const lines = fs
      .readFileSync(path.join(logDir, logs[0]), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const last = lines[lines.length - 1];
    expect(last.volumes.removed).toBe(2);
    expect(last.volumes.failed.length).toBe(1);
    expect(last.volumes.tooYoung).toBe(1);
    expect(last.containers.removed).toBe(1);
    expect(last.containers.tooYoung).toBe(1);
    expect(last.skippedNamedVolumes).toContain("docker_dclab-data");
    expect(last.builderPrune.ok).toBe(true);
    expect(typeof last.durationMs).toBe("number");
  });
});
