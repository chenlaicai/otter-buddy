/**
 * V2：wait 工具行为测试。
 *
 * 验证方案「L2：wait 工具」execute 实现：
 * - seconds ∈ [5,600]（<5 / >600 拒绝）
 * - 带 until 时 seconds ≤ 560（预算裕量；561 拒绝）
 * - until 显式选择执行机、复用 Bash 守卫，connector 接受 argv 及取消信号
 * - until 禁元字符/单双引号（③）
 * - until 立即探测，非零在 seconds 总预算内每 10s 重试；
 *   成功/超时返回真实探测次数，abort 清理计时器；安全校验在首次执行前完成
 * - 回显 reason / 缺省附轻提示
 * - 注册进全獭工具集
 *
 * connector 的动作/输出用 fake 驱动；中枢 execFile 是不能命中的探针。
 * sleep 用 fake timers 推进（wait 工具内 setTimeout）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { ActionRunOptions, ActionRunner } from "@usecases/ports/execution-machine";
import type { ShellExecActionResult } from "@entities/execution/connector-protocol";
import { otterInvokeStorage } from "@entities/execution/otter-invoke-context";

const execFileMock = vi.fn();
vi.mock("node:child_process", () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";

const MACHINE = "demo-probe-node";
const OFFLINE = "demo-offline-node";
type ProbeCall = [action: { type: "shell.exec"; input: { command: string[] } }, machine: string, options: ActionRunOptions];
const probe = vi.fn<(...call: ProbeCall) => Promise<ShellExecActionResult>>();
const runner = { run: probe } as unknown as ActionRunner;

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    client: {} as ToolContext["client"],
    otterId: "otter-1", otterType: "big", conversationId: "conv-1", currentMessageId: "msg-1",
    listExecutionMachines: async () => ({ machines: [
      { id: MACHINE, name: "online fixture", online: true, lastSeenAt: null },
      { id: OFFLINE, name: "offline fixture", online: false, lastSeenAt: null },
    ] }),
    checkWaitProbeCommand: () => undefined,
    ...overrides,
  };
}

function findWait(overrides?: Partial<ToolContext>) {
  const tool = createTools(makeCtx(overrides), undefined, undefined, runner).find((t) => t.name === "wait");
  expect(tool, "wait 应注册进工具集").toBeDefined();
  return tool!;
}

function completeProbe(options: ActionRunOptions, exitCode: number, stdout = "", stderr = "") {
  if (stdout) options.onOutput?.(stdout, { stream: "stdout" });
  if (stderr) options.onOutput?.(stderr, { stream: "stderr" });
  return { exitCode };
}

it("工具描述引导等 CI / 服务 / 状态使用 until，并明确一次调用内轮询", () => {
  const tool = findWait();
  expect(tool.description).toMatch(/^等待的原语：/);
  expect(tool.description).toContain("Steer 原轮生效");
  expect(tool.description).toContain("超过 600 秒的长等待可多次调用续接");
  expect(tool.description).toContain("等 CI 变绿、服务启动、状态就绪");
  expect(tool.description).toContain("每 10 秒重试");
  expect(tool.parameters).toMatchObject({
    properties: {
      machine: { description: expect.stringContaining("仅带非空 until 时必填") },
      until: { description: expect.stringContaining("等 CI / 服务 / 状态就用它") },
    },
  });
  // 设备工作区必须写明仓库；就绪须读普通表格，不改用 --json 或 --watch。
  const untilDesc = (tool.parameters as { properties: { until: { description: string } } }).properties.until.description;
  // 旧描述「带过滤需求请让命令自身支持（如 gh pr checks --json）」是假绿陷阱，必须已删
  expect(untilDesc).not.toContain("带过滤需求请让命令自身支持");
  expect(untilDesc).toContain("machine");
  expect(untilDesc).toContain("--repo owner/name");
  expect(untilDesc).toContain("至少一项 pass，其余仅 pass/skipping");
  expect(untilDesc).toContain("exit 8 有 pending");
  expect(untilDesc).toContain("勿加 --json");
  expect(untilDesc).toContain("不可加 --watch");
  expect(untilDesc).toContain("确认检查未通过（含取消）或 exit 0 但表格不足以确认时提前终止");
});

/** 推进无 until 的固定时长 wait；条件等待用例按自身预算推进。 */
async function runWait(tool: ReturnType<typeof findWait>, params: Record<string, unknown>) {
  const execPromise = tool.execute("t1", params);
  // 让 execute 走到 await setTimeout（微任务冲刷）
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(600_000);
  return execPromise;
}

function mockProbeSequence(failCode: number, failStderr: string, successStdout: string, failTimes: number) {
  let attempts = 0;
  probe.mockImplementation(async (_action, _machine, opts) => {
    attempts += 1;
    return attempts <= failTimes
      ? completeProbe(opts, failCode, "", failStderr)
      : completeProbe(opts, 0, successStdout);
  });
}

function mockProbeAlwaysFail(code: number, stderr: string) {
  probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, code, "", stderr));
}

beforeEach(() => {
  vi.useFakeTimers();
  execFileMock.mockReset();
  probe.mockReset();
});

afterEach(() => {
  expect(execFileMock.mock.calls).toEqual([]);
  vi.useRealTimers();
});

describe("wait 角色边界", () => {
  it("small 型只看到计时参数和逐次检查提示，不被引导使用 until", () => {
    const tool = findWait({ otterType: "small" });
    expect(tool.description).toContain("用 bash 做一次短检查");
    expect(tool.description).not.toMatch(/\b(?:machine|until)\b/);
    expect(tool.parameters).not.toHaveProperty("properties.until");
    expect(tool.parameters).not.toHaveProperty("properties.machine");
    expect(tool.parameters).toHaveProperty("properties.seconds");
  });

  it.each(["small", undefined] as const)("非 big 类型（%s）即使给了有效机器，传 until 也明确拒止，不下发探针", async (otterType) => {
    const tool = findWait({ otterType });
    // 安全失败用例：即便角色校验丢失，也只会命中受控 mock。
    mockProbeSequence(1, "pending", "ready", 0);
    const result = await tool.execute("t1", { seconds: 5, until: "test -d .", machine: MACHINE });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("条件探针仅大獭可用");
    expect(result.content[0].text).toContain("纯计时 wait");
    expect(probe).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("small 型纯计时保留等待和 reason 回显，不启动子进程", async () => {
    const tool = findWait({ otterType: "small" });
    const result = await runWait(tool, { seconds: 5, reason: "等服务启动" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("等待原因：等服务启动");
    expect(result.content[0].text).toContain("已等待 5 秒");
    expect(probe).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe("F20260928slan wait 工具", () => {
  it("seconds=5 边界正常返回 + 回显 reason", async () => {
    const tool = findWait();
    const result = await runWait(tool, { seconds: 5, reason: "等 CI 跑完" });
    const text = result.content[0].text;
    expect(text).toContain("等待原因：等 CI 跑完");
    expect(text).toContain("已等待 5 秒");
  });

  it("seconds=3 拒绝，指向命令内的短等待", async () => {
    const tool = findWait();
    const result = await tool.execute("t1", { seconds: 3 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("5-600");
    expect(result.content[0].text).toContain("数秒内的短等待无需本工具，可在命令内直接用 sleep");
  });

  it("seconds=601 拒绝（>600 per-event 熔断窗）", async () => {
    const tool = findWait();
    const result = await tool.execute("t1", { seconds: 601 });
    expect(result.isError).toBe(true);
  });

  it("带 until 时 seconds=561 拒绝（D6 预算裕量：>560）", async () => {
    const tool = findWait();
    const result = await tool.execute("t1", { seconds: 561, machine: MACHINE, until: "gh pr checks" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("560");
  });

  it("带 until 时 seconds=560 边界放行", async () => {
    const tool = findWait();
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 0, "check\tpass\t0\n"));
    const result = await tool.execute("t1", { seconds: 560, machine: MACHINE, until: "gh pr checks" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("苏醒检查");
  });

  it("until 含管道 `|` 拒绝（禁 shell 元字符）", async () => {
    const tool = findWait();
    const result = await tool.execute("t1", { seconds: 10, machine: MACHINE, until: "gh pr checks | grep pending" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("管道");
  });

  it("until 含单引号拒绝（D4③ 引号显式拒绝）", async () => {
    const tool = findWait();
    const result = await tool.execute("t1", { seconds: 10, machine: MACHINE, until: "sh -c 'echo hi'" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("引号");
  });

  it("until 持续非零（非 1，如命令行用法错 exit 2）时在 seconds 预算内重试，超时返回最后一次错误且不留计时器", async () => {
    const tool = findWait();
    mockProbeAlwaysFail(2, "some stderr detail");
    const execPromise = tool.execute("t1", { seconds: 15, machine: MACHINE, until: "gh pr checks" });
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await execPromise;
    expect(result.isError).toBeUndefined();
    const text = result.content[0].text;
    expect(text).toContain("until 条件未通过（共 2 次探测");
    expect(text).toContain("exit code 2");
    expect(text).toContain("some stderr detail");
    expect(text).toContain("条件等待预算：15 秒");
    expect(text).toContain("仅确认仍在等待时再增大 seconds");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("缺 reason 附轻提示（A2 牵引力，不增强制）", async () => {
    const tool = findWait();
    const result = await runWait(tool, { seconds: 5 });
    const text = result.content[0].text;
    expect(text).toContain("未填");
    expect(text).toContain("无交代的等待");
    expect(text).toContain("已等待 5 秒");
  });

  it.each([
    [undefined, "缺少必选参数 machine"], ["unknown", "不在机器池"], [OFFLINE, "当前离线"],
  ])("不允许无效机器 %s，无回落", async (machine, reason) => {
    const result = await findWait().execute("t1", { seconds: 5, until: "node --version", machine });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(reason);
    expect(probe.mock.calls).toEqual([]);
  });

  it("恢复链只能在原机器执行条件探针", async () => {
    const result = await otterInvokeStorage.run({
      otterId: "otter-1", otterPromptConfig: undefined, identityPrefix: "", requiredExecutionMachineIds: [OFFLINE],
    }, () => findWait().execute("t1", { seconds: 5, until: "node --version", machine: MACHINE }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("只允许原执行机");
    expect(probe.mock.calls).toEqual([]);
  });

  it.each([undefined, () => "guard fixture denial"])("缺安全门或被拒止都不会下发动作", async checkWaitProbeCommand => {
    const result = await findWait({ checkWaitProbeCommand }).execute("t1", { seconds: 5, machine: MACHINE, until: "node --version" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(checkWaitProbeCommand ? "guard fixture denial" : "未装配");
    expect(probe.mock.calls).toEqual([]);
  });

  it("机器快照还未返回时被取消，不会迟发探针", async () => {
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const provider = makeCtx().listExecutionMachines!;
    const tool = findWait({ listExecutionMachines: async () => { await pause; return provider(); } });
    const controller = new AbortController();
    const result = tool.execute("t1", { seconds: 5, machine: MACHINE, until: "node --version" }, controller.signal);
    const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.mock.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("连接端未确认结果时停止本次条件等待，不重试未结算动作", async () => {
    probe.mockRejectedValue(new Error("test connector unavailable"));
    const result = await findWait().execute("t1", { seconds: 30, machine: MACHINE, until: "node --version" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("条件未确认");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("输出过大立即取消动作，不把截断片段分类为成功", async () => {
    let abortedBeforeResult = false;
    probe.mockImplementation(async (_action, _machine, opts) => {
      const result = completeProbe(opts, 0, "x".repeat(1024 * 1024 + 1));
      abortedBeforeResult = opts.abortSignal?.aborted === true;
      return result;
    });
    const result = await findWait().execute("t1", { seconds: 30, machine: MACHINE, until: "node --version" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("1 MiB");
    expect(abortedBeforeResult).toBe(true);
  });

  it("until 命令执行成功把输出返回（苏醒检查「好了」路径）", async () => {
    const tool = findWait();
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 0, "check\tpass\t1s\n"));
    const result = await tool.execute("t1", { seconds: 5, machine: MACHINE, until: "gh pr checks", reason: "等 CI" });
    const text = result.content[0].text;
    expect(text).toContain("苏醒检查");
    expect(text).toContain("check\tpass\t1s");
    expect(text).toContain("第 1 次探测");
  });

  it("成功输出返回上下文仍截断为 2048 字符", async () => {
    const tool = findWait();
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 0, "x".repeat(5000)));
    const result = await tool.execute("t1", { seconds: 5, machine: MACHINE, until: "node --version" });
    const text = result.content[0].text;
    expect(text).toContain("x".repeat(2048));
    expect(text).not.toContain("x".repeat(2049));
  });


  it("轮询间隔内 abort 会停止等待且不发起下一次探测", async () => {
    const tool = findWait();
    mockProbeAlwaysFail(8, "pending");
    const controller = new AbortController();
    const execPromise = tool.execute("t1", { seconds: 30, machine: MACHINE, until: "gh pr checks 1604" }, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(execPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("探测子进程执行中 abort 会透传 signal 并中断 wait", async () => {
    const tool = findWait();
    let childSignal: AbortSignal | undefined;
    probe.mockImplementation((_action, _machine, opts) => {
      childSignal = opts.abortSignal;
      // 模拟连接掉线前还没有结算回执；用户无需等回执即可结束等待。
      return new Promise(() => {});
    });
    const controller = new AbortController();
    const execPromise = tool.execute("t1", { seconds: 30, machine: MACHINE, until: "gh pr checks 1604" }, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(childSignal?.aborted).toBe(false);
    controller.abort();
    expect(childSignal?.aborted).toBe(true);
    await expect(execPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("命令替换在首次执行前拒绝，不进入轮询", async () => {
    const tool = findWait();
    probe.mockResolvedValue({ exitCode: 0 });
    const result = await tool.execute("t1", { seconds: 30, machine: MACHINE, until: "gh pr checks $(id)" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("变量替换");
    expect(probe.mock.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("沿用 until 既有进程终止类输入拒止", () => {
    it("until 含 pkill 特征名 → 拦（不再走 null 旁路）", async () => {
      const tool = findWait();
      const result = await tool.execute("t1", { seconds: 5, reason: "等 CI", machine: MACHINE, until: "p" + ["k","i","l","l"].join("") + " -f otter-buddy" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("不支持进程终止类命令");
    });
    it("until 含 killall node → 拦", async () => {
      const tool = findWait();
      const result = await tool.execute("t1", { seconds: 5, reason: "等 CI", machine: MACHINE, until: "killa" + "ll node" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("不支持进程终止类命令");
    });
    it("until 含间接 kill（$(cat pid 文件)）→ 拦", async () => {
      const tool = findWait();
      const result = await tool.execute("t1", { seconds: 5, reason: "等 CI", machine: MACHINE, until: "k" + "ill $(cat .otter-buddy.pid)" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("不支持进程终止类命令");
    });
    it("N1 硬化：until 含 kill + 无关字面量 PID（V1 降级链会放行的形态）→ 拦", async () => {
      const tool = findWait();
      // pid 文件存在且真链路下，kill 12345 与 mainPid(42877) 无关——主链本会放行；
      // fail-closed 一律拒（until 零合法 kill 形态）
      const result = await tool.execute("t1", { seconds: 5, reason: "等 CI", machine: MACHINE, until: "k" + "ill 12345" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("不支持进程终止类命令");
    });
  });
});

describe("gh pr checks 表格与退出码分类", () => {
  const passedCheck = "check\tpass\t1m\thttps://example.invalid/job/2\n";
  const failedCheck = "check\tfail\t9s\thttps://example.invalid/job/1\n";
  const ghUntil = { seconds: 25, machine: MACHINE, until: "gh pr checks 1604" };

  it("四个 pass 和一个被取消的 guard-macos（exit 0）不能报就绪", async () => {
    const stdout = [
      "check\tpass\t5m27s\thttps://github.com/chenlaicai/otter-buddy/actions/runs/49538729932/job/152521897293\t\n",
      "e2e\tpass\t3m50s\thttps://github.com/chenlaicai/otter-buddy/actions/runs/49538729932/job/152521897430\t\n",
      "golden-selftest\tpass\t9s\thttps://github.com/chenlaicai/otter-buddy/actions/runs/49538729932/job/152521897204\t\n",
      "windows-connector\tpass\t2m17s\thttps://github.com/chenlaicai/otter-buddy/actions/runs/49538729932/job/152521896696\t\n",
      "guard-macos\tfail\t15m2s\thttps://github.com/chenlaicai/otter-buddy/actions/runs/49538729932/job/152521897281\t\n",
    ].join("");
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 0, stdout));
    const resultPromise = findWait().execute("t1", {
      seconds: 60, machine: MACHINE, until: "gh pr checks 2211 --repo chenlaicai/otter-buddy",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const text = (await resultPromise).content[0].text;
    expect(text).not.toContain("until 条件通过");
    expect(text).toContain("until 条件未通过");
    expect(text).toContain("第 1 次探测");
    expect(text).toContain("guard-macos\tfail");
    expect(text).toContain("https://github.com/chenlaicai/otter-buddy/actions/runs/49538729932/job/152521897281");
    expect(text).toContain("可能取消");
    expect(probe.mock.calls.map(([action]) => action.input.command)).toEqual([
      ["gh", "pr", "checks", "2211", "--repo", "chenlaicai/otter-buddy"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gh pr checks 真实业务失败（stdout 表格 + stderr 空）立即终止轮询，不盲等满预算", async () => {
    const tool = findWait();
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 1, failedCheck));
    const execPromise = tool.execute("t1", { seconds: 300, machine: MACHINE, until: "gh pr checks 1604", reason: "等 CI 变绿" });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const result = await execPromise;
    const text = result.content[0].text;
    expect(text).toContain("确认 CI 失败，已停止轮询");
    // 只探测一次就终止：报文只报告第 1 次，且轮询已收尾不留计时器
    expect(text).toContain("第 1 次探测确认");
    expect(text).toContain("未通过的 check（gh pr checks 输出）");
    expect(text).toContain("check\tfail");
    expect(text).toContain("https://example.invalid/job/1");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("check 名含空格（Build Web Frontend<TAB>fail）仍正确 fail-fast——TAB 分列不受名字空格干扰", async () => {
    const tool = findWait();
    probe.mockImplementation(async (_action, _machine, opts) =>
      completeProbe(opts, 1, "Build Web Frontend\tfail\t5m\thttps://example.invalid/job/9\n"));
    const execPromise = tool.execute("t1", { seconds: 300, machine: MACHINE, until: "gh pr checks 1604", reason: "等 CI 变绿" });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await execPromise;
    const text = result.content[0].text;
    expect(text).toContain("确认 CI 失败，已停止轮询");
    expect(text).toContain("Build Web Frontend");
    expect(text).toContain("https://example.invalid/job/9");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("非 pr checks 子命令（gh pr view 123）exit 1 + stderr 空不判终态，预算内重试", async () => {
    const tool = findWait();
    // stdout 构造出 TSV fail 行也会因 argv 不是 pr checks 而不触发 fail-fast
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 1, failedCheck));
    const execPromise = tool.execute("t1", { seconds: 25, machine: MACHINE, until: "gh pr view 123", reason: "等 view 就绪" });
    await vi.advanceTimersByTimeAsync(25_000);
    const result = await execPromise;
    expect(result.content[0].text).toContain("until 条件未通过（共 3 次探测");
    expect(result.content[0].text).not.toContain("确认 CI 失败");
  });

  it.each(["probe fixture: network connection refused", "GraphQL: query failed"])(
    "gh pr checks 错误 %s 不判终态，预算内重试后可成功", async (error) => {
    const tool = findWait();
    let calls = 0;
    probe.mockImplementation(async (_action, _machine, opts) => {
      calls += 1;
      return calls < 3
        ? completeProbe(opts, 1, failedCheck, error)
        : completeProbe(opts, 0, passedCheck);
    });
    const execPromise = tool.execute("t1", { seconds: 300, machine: MACHINE, until: "gh pr checks 1604", reason: "等 CI 变绿" });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await execPromise;
    // transport 错误重试后成功——不提前终止
    expect(result.content[0].text).toContain("until 条件通过");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gh pr checks NONE（stdout 无 bucket 行）不判终态，重试到预算耗尽", async () => {
    const tool = findWait();
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 1, "no checks reported on 'main'"));
    const execPromise = tool.execute("t1", { seconds: 25, machine: MACHINE, until: "gh pr checks 1604", reason: "等 CI 注册" });
    await vi.advanceTimersByTimeAsync(25_000);
    const result = await execPromise;
    // NONE 形态：stdout 无 bucket 行 → 不判终态，重试到预算耗尽后返回超时报文
    expect(result.content[0].text).toContain("until 条件未通过（共 3 次探测");
    expect(result.content[0].text).not.toContain("确认 CI 失败");
  });

  it("Review-1640 反例：文件探活 exit 1（未就绪可恢复）不判终态，第 3 次探测成功", async () => {
    const tool = findWait();
    mockProbeSequence(1, "", "file ready", 2);
    const execPromise = tool.execute("t1", { seconds: 60, machine: MACHINE, until: "test -f /tmp/ready-flag", reason: "等文件出现" });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await execPromise;
    expect(result.content[0].text).toContain("until 条件通过");
    expect(result.content[0].text).toContain("file ready");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("非 gh 命令持续 exit 1 到预算耗尽返回超时报文（不提前终止）", async () => {
    const tool = findWait();
    mockProbeAlwaysFail(1, "not found");
    const execPromise = tool.execute("t1", { seconds: 25, machine: MACHINE, until: "test -f /tmp/never" });
    await vi.advanceTimersByTimeAsync(25_000);
    const result = await execPromise;
    expect(result.content[0].text).toContain("until 条件未通过（共 3 次探测");
    expect(result.content[0].text).not.toContain("确认 CI 失败");
  });

  it("CI pending（gh 约定 exit 8）后在同一次 wait 内重试，第三次成功并返回实际耗时", async () => {
    const tool = findWait();
    // gh pr checks 裸命令三态约定：8 = checks pending（gh ≥2.89 实测语义）
    mockProbeSequence(8, "pending", passedCheck, 2);
    const execPromise = tool.execute("t1", { seconds: 30, machine: MACHINE, until: "gh pr checks 1604", reason: "等 CI 变绿" });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await execPromise;
    expect(result.content[0].text).toContain("第 3 次探测，已等待 20 秒");
    expect(result.content[0].text).toContain(passedCheck.trim());
    const [action, machine] = probe.mock.calls[0]!;
    expect(machine).toBe(MACHINE);
    expect(action).toMatchObject({
      type: "shell.exec", input: { command: ["gh", "pr", "checks", "1604"], conversationId: "conv-1", toolCallId: "t1" },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("有 pending 与取消同时出现（exit 8）仍重试，之后可通过", async () => {
    probe.mockImplementationOnce(async (_action, _machine, opts) =>
      completeProbe(opts, 8, "Build Web\tpending\t0\t\n" + failedCheck));
    probe.mockImplementationOnce(async (_action, _machine, opts) => completeProbe(opts, 0, passedCheck));
    const resultPromise = findWait().execute("t1", ghUntil);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await resultPromise).content[0].text).toContain("until 条件通过（第 2 次探测，已等待 10 秒）");
  });

  it("可读取 CRLF、带空格名称及空可选列；pass 加 skipping 仍就绪", async () => {
    probe.mockImplementation(async (_action, _machine, opts) =>
      completeProbe(opts, 0, "Build Web Frontend\tpass\t1m2.25s\t\t\r\nDocs build\tskipping\t0\t\r\n"));
    const result = await findWait().execute("t1", ghUntil);
    expect(result.content[0].text).toContain("until 条件通过");
    expect(result.content[0].text).toContain("Docs build\tskipping");
  });

  it.each([
    ["空输出", ""],
    ["全跳过", "Docs build\tskipping\t0\t\t\n"],
    ["自由文本", "CI green\n"],
    ["JSON", '[{"name":"check","bucket":"pass"}]\n'],
    ["TTY 表格", "✓ Build Web Frontend  30s  https://example.invalid/job/2\n"],
    ["混合未知状态", passedCheck + "Extra\tother\t0\n"],
    ["混合非表格", passedCheck + "warning: invalid output\n"],
    ["空检查名", passedCheck + "\tpass\t0\n"],
    ["无 elapsed", passedCheck + "Extra\tpass\t\n"],
    ["截尾", passedCheck + "Extra\tpass\t0"],
    ["与 pending 矛盾", passedCheck + "Extra\tpending\t0\n"],
  ])("exit 0 但 %s：不把此次探测当就绪", async (_label, stdout) => {
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 0, stdout));
    const resultPromise = findWait().execute("t1", ghUntil);
    await vi.advanceTimersByTimeAsync(25_000);
    const text = (await resultPromise).content[0].text;
    expect(text).toContain("until 条件未确认（第 1 次探测");
    expect(text).not.toContain("until 条件通过");
  });

  it("exit 1 但只出现 pass 行时不把非零退出当业务失败", async () => {
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, 1, passedCheck));
    const resultPromise = findWait().execute("t1", ghUntil);
    await vi.advanceTimersByTimeAsync(25_000);
    const text = (await resultPromise).content[0].text;
    expect(text).toContain("共 3 次探测");
    expect(text).toContain("条件等待总预算耗尽");
    expect(text).not.toContain("确认 CI 失败");
  });

  it("收到省略计数时，即使剩余检查全 pass 也不能报就绪", async () => {
    probe.mockImplementation(async (_action, _machine, opts) => {
      opts.onOutput?.(passedCheck, { stream: "stdout", skipped: { bytes: 42, newlines: 1, endsWithNewline: true } });
      return { exitCode: 0 };
    });
    const resultPromise = findWait().execute("t1", ghUntil);
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await resultPromise).content[0].text).toContain("until 条件未确认");
  });

  it.each(["fail", "cancel"])("在 2 KiB 摘要以外识别并回显 %s 行", async (bucket) => {
    const stdout = passedCheck.repeat(80) + `Guard macOS\t${bucket}\t0\thttps://example.invalid/job/late\t\n`;
    probe.mockImplementation(async (_action, _machine, opts) => {
      opts.onOutput?.(stdout.slice(0, 2048), { stream: "stdout" });
      return completeProbe(opts, 0, stdout.slice(2048));
    });
    const resultPromise = findWait().execute("t1", ghUntil);
    await vi.advanceTimersByTimeAsync(25_000);
    const text = (await resultPromise).content[0].text;
    expect(text).toContain("until 条件未通过（第 1 次探测");
    expect(text).toContain(`Guard macOS\t${bucket}`);
    expect(text).toContain("https://example.invalid/job/late");
    expect(text).not.toContain(passedCheck.trim());
  });

  it("pending（exit 8）重试后转为真实业务失败时，立即终止并报告最后一次探测", async () => {
    const tool = findWait();
    let first = true;
    probe.mockImplementation(async (_action, _machine, opts) => {
      const reply = first ? completeProbe(opts, 8, "", "pending") : completeProbe(opts, 1, failedCheck);
      first = false;
      return reply;
    });
    const execPromise = tool.execute("t1", { seconds: 300, machine: MACHINE, until: "gh pr checks 1604" });
    // 第一次探测（pending）后进入 10s 间隔；推进 10s 触发第二次探测（业务失败）即终止
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await execPromise;
    const text = result.content[0].text;
    expect(text).toContain("确认 CI 失败，已停止轮询");
    expect(text).toContain("第 2 次探测确认");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("条件等待的截止回执", () => {
  it.each([
    { seconds: 60, advanceMs: 30_000, limitedBy: "单次探测上限（30 秒）" },
    { seconds: 30, advanceMs: 30_000, limitedBy: "条件等待总预算耗尽" },
    { seconds: 5, advanceMs: 5_000, limitedBy: "条件等待总预算耗尽" },
  ])("未收到进程回执时报告真正到达的截止：$limitedBy（预算 $seconds 秒）", async ({ seconds, advanceMs, limitedBy }) => {
    let finish!: (result: ShellExecActionResult) => void;
    probe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const resultPromise = findWait().execute("t1", { seconds, machine: MACHINE, until: "gh pr checks 123 --repo demo/repo" });
    await vi.advanceTimersByTimeAsync(advanceMs);
    const result = await resultPromise;
    expect(result.isError).toBe(true);
    expect(probe.mock.calls.map(([, machine]) => machine)).toEqual([MACHINE]);
    expect(probe.mock.calls[0]![2].abortSignal?.aborted).toBe(true);
    expect(result.content[0].text).toContain(limitedBy);
    expect(result.content[0].text).toContain("未确认结果，不继续轮询");
    expect(result.content[0].text).not.toContain("确认 CI 失败");
    finish({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probe.mock.calls.map(([, machine]) => machine)).toEqual([MACHINE]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("区分最后一次有回执的未就绪与最新一次没有回执", async () => {
    let finish!: (result: ShellExecActionResult) => void;
    probe.mockResolvedValueOnce({ exitCode: 8 });
    probe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const resultPromise = findWait().execute("t1", { seconds: 15, machine: MACHINE, until: "gh pr checks 123 --repo demo/repo" });
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await resultPromise;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("条件未确认：条件等待总预算耗尽");
    expect(result.content[0].text).toContain("未确认结果，不继续轮询");
    expect(result.content[0].text).toContain("最后一次有回执的结果");
    expect(result.content[0].text).toContain("exit code 8");
    expect(result.content[0].text).not.toContain("确认 CI 失败");
    expect(probe.mock.calls[1]![2].abortSignal?.aborted).toBe(true);
    finish({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probe.mock.calls.map(([, machine]) => machine)).toEqual([MACHINE, MACHINE]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("收到 pending 退出后耗尽总预算，明确区分于未确认回执", async () => {
    mockProbeAlwaysFail(8, "pending fixture");
    const resultPromise = findWait().execute("t1", { seconds: 15, machine: MACHINE, until: "gh pr checks 123 --repo demo/repo" });
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await resultPromise;
    expect(result.isError).toBeUndefined();
    expect(probe.mock.calls.map(([, machine]) => machine)).toEqual([MACHINE, MACHINE]);
    expect(result.content[0].text).toContain("条件等待总预算耗尽");
    expect(result.content[0].text).toContain("exit code 8");
    expect(result.content[0].text).not.toContain("条件未确认");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("gh pr checks 普通表格的描述与长输出", () => {
  const ghUntil = { seconds: 25, machine: MACHINE, until: "gh pr checks 1604" };

  it.each([1, 0])("检查描述含 TAB 时，exit %i 仍一次返回未通过及链接", async (exitCode) => {
    const stdout = "external-check\tfail\t0\thttps://example.invalid/job\tBuild\tfailed\n" + "check\tpass\t1m\thttps://example.invalid/job/2\n";
    probe.mockImplementation(async (_action, _machine, opts) => completeProbe(opts, exitCode, stdout));
    const resultPromise = findWait().execute("t1", ghUntil);
    await vi.advanceTimersByTimeAsync(25_000);
    const text = (await resultPromise).content[0].text;
    expect(text).toContain("until 条件未通过（第 1 次探测");
    expect(text).toContain(exitCode === 1 ? "确认 CI 失败" : "可能取消");
    expect(text).toContain("external-check\tfail\t0\thttps://example.invalid/job");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("合法长 CI 表格仍就绪，成功回执恰为前 2048 字符", async () => {
    const stdout = Array.from({ length: 70 }, (_, i) => `Build shard ${i}\tpass\t1s\thttps://example.invalid/job/${i}\n`).join("")
      + "Docs build\tskipping\t0\t\n";
    expect(stdout.length).toBeGreaterThan(2048);
    probe.mockImplementation(async (_action, _machine, opts) => {
      opts.onOutput?.(stdout.slice(0, 701), { stream: "stdout" });
      opts.onOutput?.(stdout.slice(701, 2048), { stream: "stdout" });
      return completeProbe(opts, 0, stdout.slice(2048));
    });
    const result = await findWait().execute("t1", ghUntil);
    const text = result.content[0].text;
    const prefix = "until 条件通过（第 1 次探测，已等待 0 秒）。\n苏醒检查（gh）输出：";
    expect(text).toContain(prefix);
    expect(text.slice(text.indexOf(prefix) + prefix.length)).toBe(stdout.slice(0, 2048));
  });
});
