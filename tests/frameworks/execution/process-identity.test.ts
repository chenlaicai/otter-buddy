import { describe, expect, it } from "vitest";
import {
  killProcessGroup,
  makeSyncRunner,
  posixReadProcessStart,
  win32ReadProcessStart,
  type SyncRunner,
} from "@frameworks/execution/process-identity";

/**
 * 进程身份令牌与进程组终止的平台单测（runner 全注入，Windows 分支在 macOS 上可测）：
 * 平台差异收口在 readProcessStart / killProcessGroup，台账回收与孤儿 watch 持有
 * 单一平台无关路径——本文件的断言即两平台语义对齐的契约。
 */

const runner = (status: number | null, stdout = "", stderr = ""): SyncRunner => () => ({ status, stdout, stderr });

describe("posixReadProcessStart", () => {
  it("lstart 解析为 ISO（同一 instant 的规范化形式）；失败/空输出 → null", () => {
    // 期望值动态取自同一解析路径的 ISO 形态——断言的是「解析+规范化」而非字面量（时区无关）
    const expected = new Date("Mon Dec  1 12:00:00 2025").toISOString();
    expect(posixReadProcessStart(runner(0, "Mon Dec  1 12:00:00 2025\n"), 42)).toBe(expected);
    expect(posixReadProcessStart(runner(1), 42)).toBeNull();
    expect(posixReadProcessStart(runner(0, "  \n"), 42)).toBeNull();
  });
});

describe("win32ReadProcessStart", () => {
  it("Ticks 纯数字透传（平台内自洽格式）；非数字/失败 → null", () => {
    expect(win32ReadProcessStart(runner(0, "133700000000000000\n"), 42)).toBe("133700000000000000");
    expect(win32ReadProcessStart(runner(0, "not-a-number\n"), 42)).toBeNull();
    expect(win32ReadProcessStart(runner(1, ""), 42)).toBeNull();
  });

  it("调用形态：powershell -NoProfile -NonInteractive，按 pid 查询", () => {
    let captured: { cmd: string; args: readonly string[] } | null = null;
    const run: SyncRunner = (cmd: string, args: readonly string[]) => { captured = { cmd, args }; return { status: 0, stdout: "1337\n", stderr: "" }; };
    expect(win32ReadProcessStart(run, 4242)).toBe("1337");
    expect(captured!.cmd).toBe("powershell.exe");
    expect(captured!.args[0]).toBe("-NoProfile");
    expect(captured!.args[1]).toBe("-NonInteractive");
    expect(captured!.args[3]).toContain("4242");
  });
});

describe("killProcessGroup", () => {
  it("win32：taskkill /F /T /PID——exit 0 → signaled", () => {
    let captured: { cmd: string; args: readonly string[] } | null = null;
    const run: SyncRunner = (cmd: string, args: readonly string[]) => { captured = { cmd, args }; return { status: 0, stdout: "", stderr: "" }; };
    expect(killProcessGroup(4242, { platform: "win32", run })).toEqual({ status: "signaled" });
    expect(captured!.cmd).toBe("taskkill");
    expect(captured!.args).toEqual(["/F", "/T", "/PID", "4242"]);
  });

  it("win32：exit 128 / not found → process_not_found（ESRCH 等价）", () => {
    expect(killProcessGroup(4242, { platform: "win32", run: runner(128) })).toEqual({ status: "process_not_found" });
    expect(killProcessGroup(4242, { platform: "win32", run: runner(1, "", "ERROR: The process \"4242\" not found.") }))
      .toEqual({ status: "process_not_found" });
  });

  it("win32：其他失败 → signal_failed（附输出）", () => {
    const r = killProcessGroup(4242, { platform: "win32", run: runner(1, "", "Access is denied.") });
    expect(r.status).toBe("signal_failed");
    expect(r.error).toContain("Access is denied.");
  });

  it("POSIX：killFn 收到 -pid（组语义）；ESRCH → process_not_found；其他 throw → signal_failed", () => {
    const killed: Array<number> = [];
    // platform 显式注入：不锁的话在 windows runner 上默认走 win32 分支（taskkill 真实执行）
    const ok = killProcessGroup(4242, { platform: "linux" as NodeJS.Platform, killFn: (pid) => { killed.push(pid); } });
    expect(ok).toEqual({ status: "signaled" });
    expect(killed).toEqual([-4242]); // 负 pid = 进程组
    const esrch = killProcessGroup(4242, { platform: "linux" as NodeJS.Platform, killFn: () => { throw Object.assign(new Error("no process"), { code: "ESRCH" }); } });
    expect(esrch).toEqual({ status: "process_not_found" });
    const denied = killProcessGroup(4242, { platform: "linux" as NodeJS.Platform, killFn: () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); } });
    expect(denied.status).toBe("signal_failed");
    expect(denied.error).toBe("denied");
  });
});

describe("makeSyncRunner（生产 runner 超时上界，真实 spawnSync）", () => {
  it("命令超过 timeout 被截断：status null、不无限等待；消费侧两路降级安全", () => {
    // 真实子进程验证截断行为（生产 defaultRunner 即 makeSyncRunner(30s) 同构造）——
    // 超时后 spawnSync 返回 status=null：读身份降级 null（不可读既有语义）、
    // 树杀降级 signal_failed（调用方既有降级短路），消费侧行为已由上方注入用例锁死
    const run = makeSyncRunner(500);
    const start = Date.now();
    const result = run("node", ["-e", "setTimeout(() => {}, 30000)"]);
    const elapsed = Date.now() - start;
    expect(result.status).toBeNull();
    expect(elapsed).toBeLessThan(10_000); // 远小于被测命令的 30s = 截断生效（CI 慢机余量到 10s）
  });
});
