import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const GRAY_DIR = path.resolve("deploy/ecs/gray");
const HUB_UNIT = readFileSync(path.join(GRAY_DIR, "otter-buddy-gray.service"), "utf8");
const CONNECTOR_UNIT = readFileSync(path.join(GRAY_DIR, "otter-buddy-gray-connector.service"), "utf8");
const SWITCH_SCRIPT = path.join(GRAY_DIR, "switch-executor-isolation.sh");
const SWITCH_SOURCE = readFileSync(SWITCH_SCRIPT, "utf8");

function directives(source: string): string[] {
  return source.split("\n").map(line => line.trim()).filter(line => line.length > 0 && !line.startsWith("#"));
}

describe("灰度执行器隔离部署资产", () => {
  it("两个 unit 使用同一 release 占位，Hub 严格外部模式，connector 不继承凭据或 managed watch", () => {
    for (const source of [HUB_UNIT, CONNECTOR_UNIT]) {
      expect(source).toContain("WorkingDirectory=@RELEASE_ROOT@");
      expect(source).toContain("@RELEASE_ROOT@/dist/src/");
    }
    expect(directives(HUB_UNIT)).toContain("Environment=OTTER_HUB_CONNECTOR_MODE=external");
    expect(directives(CONNECTOR_UNIT).some(line => line.startsWith("EnvironmentFile="))).toBe(false);
    expect(directives(CONNECTOR_UNIT).some(line => line.includes("--managed"))).toBe(false);
    expect(directives(CONNECTOR_UNIT)).toContain("Environment=HOME=/var/lib/otter-buddy-gray/data/hub-connector-home");
    expect(directives(CONNECTOR_UNIT)).toContain("ExecStart=/opt/node24/bin/node @RELEASE_ROOT@/dist/src/connector/main.js --hub http://127.0.0.1:13100 --workspace-root /var/lib/otter-buddy-gray/data");
  });

  it("执行器与 Hub 使用各自独立的内存、CPU 和 tasks 预算", () => {
    expect(directives(HUB_UNIT)).toEqual(expect.arrayContaining(["MemoryHigh=440M", "MemoryMax=650M", "MemorySwapMax=320M", "CPUQuota=100%", "TasksMax=128"]));
    expect(directives(CONNECTOR_UNIT)).toEqual(expect.arrayContaining(["MemoryHigh=320M", "MemoryMax=384M", "MemorySwapMax=0", "CPUQuota=50%", "TasksMax=128", "KillMode=control-group"]));
  });

  it("切换入口只预检/渲染/安装/切换，不复制构建传输发布管线", () => {
    expect(SWITCH_SOURCE).not.toMatch(/npm run build|rsync|\bscp\b|\bssh\b|systemctl edit/);
    expect(SWITCH_SOURCE).toContain("release-preflight.mjs");
    expect(SWITCH_SOURCE).toContain("OTTER_HUB_CONNECTOR_MODE=external");
    expect(SWITCH_SOURCE).toContain("--require-online");
    expect(SWITCH_SOURCE).toContain('[ "$CURRENT_MODE" = managed ] || [ "$CURRENT_MODE" = external ]');
    expect(SWITCH_SOURCE).toContain('if [ -n "$MANAGED_PID" ]');
    expect(SWITCH_SOURCE).toContain("/run/systemd/system.control/$unit.d");
    expect(SWITCH_SOURCE).toContain('RUNNING_HUB_MODE=$(tr');
    expect(SWITCH_SOURCE).toContain('[ "$RUNNING_HUB_MODE" = external ]');
    expect(SWITCH_SOURCE).toContain('HUB_CONNECTOR_CHILDREN=0');
    expect(SWITCH_SOURCE).toContain('[ "$HUB_CONNECTOR_CHILDREN" = 0 ]');
    expect(SWITCH_SOURCE).toContain('connector_running || fail');
    expect(SWITCH_SOURCE).toContain('RUNNING_CONNECTOR_HOME=$(tr');
    expect(SWITCH_SOURCE).toContain('UNIT_BACKUP_DIR=$(mktemp -d');
    expect(SWITCH_SOURCE).toContain('-p FragmentPath --value');
    expect(SWITCH_SOURCE).toContain('trap - EXIT');
  });

  it("shell 与 Node 入口语法有效，缺参数在任何副作用前退出", () => {
    expect(spawnSync("bash", ["-n", SWITCH_SCRIPT], { encoding: "utf8" }).status).toBe(0);
    expect(spawnSync(process.execPath, ["--check", path.join(GRAY_DIR, "release-preflight.mjs")], { encoding: "utf8" }).status).toBe(0);
    const usage = spawnSync("bash", [SWITCH_SCRIPT], { encoding: "utf8" });
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain("只切换灰度托管方式");
  });
});
