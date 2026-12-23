/**
 * F20261223schof 调度器守卫——重跑守卫三入口先验 + 连败守卫（拍板②）+ 结算降级。
 *
 * 覆盖方案验收断言：
 * - assertAutoRerunAllowed 先验顺序：句柄旗标 → 证据可读性（读失败 fail-closed+healing）→ 持久 reason
 * - TargetMachineOfflineError 绕过重试链；无证据普通失败走原重试链（对照锁定）
 * - 离线/结果未确认不计连败（failure_reason 非空 → 不 increment consecutiveFailures）
 * - 结算降级：成功写被条件化拒绝 → failed + settlement_unconfirmed
 */
import { describe, it, expect, vi } from "vitest";
import { SchedulerService, TargetMachineOfflineError, type CronParser } from "@usecases/scheduler/scheduler-service";
import type { ScheduledTask, ScheduledTaskExecution } from "@entities/scheduled-task/scheduled-task";
import type { Logger } from "@usecases/ports/logger";

const mockLogger: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(() => mockLogger),
};

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task-1",
    conversationId: "conv-1",
    name: "每日问候",
    scheduleType: "cron",
    cron: "0 9 * * *",
    triggerAt: null,
    timezone: "Asia/Shanghai",
    body: "早上好！",
    description: null,
    executorRole: "大獭",
    talkingStonePassedTo: [],
    senderId: "system",
    status: "active",
    consecutiveFailures: 0,
    lastTriggeredAt: null,
    restartBeforeInvoke: false,
    timeoutMinutes: null,
    executorType: "agent",
    targetMachineId: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    ...overrides,
  };
}

function executionFixture(overrides: Partial<ScheduledTaskExecution> = {}): ScheduledTaskExecution {
  return {
    id: "exec-1",
    taskId: "task-1",
    triggeredAt: "2026-12-23T08:00:00Z",
    completedAt: "2026-12-23T08:05:00Z",
    status: "failed",
    errorMessage: "x",
    messageId: null,
    attemptMachineId: "connector-abcd1234",
    failureReason: null,
    settledAt: "2026-12-23T08:05:00Z",
    ...overrides,
  };
}

/** 最小 taskRepo mock（守卫测试面）；方法缺口用 vi.fn 补 */
function makeTaskRepo(overrides: Record<string, unknown> = {}) {
  return {
    getById: vi.fn(async () => makeTask()),
    getExecutions: vi.fn(async () => [] as ScheduledTaskExecution[]),
    getExecutionById: vi.fn(async () => null),
    mergeExecutionEvidence: vi.fn(async () => {}),
    settleExecution: vi.fn(async () => true),
    updateExecutionStatus: vi.fn(async () => {}),
    createExecution: vi.fn(async () => {}),
    incrementConsecutiveFailures: vi.fn(async () => 1),
    resetConsecutiveFailures: vi.fn(async () => {}),
    claimTask: vi.fn(async () => true),
    updateStatus: vi.fn(async () => {}),
    getRunningExecutions: vi.fn(async () => []),
    getAllActive: vi.fn(async () => []),
    getAll: vi.fn(async () => []),
    ...overrides,
  } as never;
}

function makeService(taskRepo: unknown, extras: Record<string, unknown> = {}) {
  const healingEvents: Array<Record<string, unknown>> = [];
  const svc = new SchedulerService({
    taskRepo: taskRepo as never,
    convRepo: {
      getById: vi.fn(async () => ({ id: "conv-1", status: "active" })),
      getActiveParticipants: vi.fn(async () => [{ otterId: "otter-1", role: "大獭" }]),
    } as never,
    sendEntry: {
      createSystemEntry: vi.fn(async () => ({ entry: { id: "anchor-1", body: "x", sequenceNum: 1, createdAt: "2026-12-23T09:00:00Z", senderName: "scheduler:每日问候" } })),
    } as never,
    entryRepo: {
      getEntriesAfter: vi.fn(async () => []),
      getUnreadEntries: vi.fn(async () => []),
    } as never,
    agentInvokePort: {
      invokeConversation: vi.fn(async () => ({ status: "completed" })),
    } as never,
    cronParser: { getNextTime: vi.fn(() => new Date("2026-12-24T09:00:00Z")) } as CronParser,
    logger: mockLogger,
    healingRepo: { create: vi.fn(async (e: Record<string, unknown>) => { healingEvents.push(e); }) } as never,
    ...extras,
  });
  return { svc, healingEvents };
}

describe("assertAutoRerunAllowed（重跑守卫三入口先验）", () => {
  it("句柄旗标命中 → 抛 TargetMachineOfflineError（O(1) 快通道）", async () => {
    const repo = makeTaskRepo();
    const { svc } = makeService(repo);
    const task = makeTask();
    // 模拟证据句柄 record 置位旗标（经 createEvidenceHandle 同语义）
    (svc as unknown as { unprovableEvidenceTasks: Set<string> }).unprovableEvidenceTasks.add(task.id);
    await expect(
      (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask): Promise<void> }).assertAutoRerunAllowed(task),
    ).rejects.toThrow(TargetMachineOfflineError);
  });

  it("证据读失败 → fail-closed 抛 + healing 落账（可读性先验）", async () => {
    const repo = makeTaskRepo({
      getExecutions: vi.fn(async () => { throw new Error("db locked"); }),
    });
    const { svc, healingEvents } = makeService(repo);
    const task = makeTask();
    const err = await (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask): Promise<void> })
      .assertAutoRerunAllowed(task).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TargetMachineOfflineError);
    expect((err as TargetMachineOfflineError).reason).toBe("evidence_unreadable");
    expect(healingEvents.some(e => e.description?.toString().includes("重跑守卫证据读失败"))).toBe(true);
  });

  it("持久 reason 命中（上一笔有 target_machine_offline）→ 抛，绕过重试链", async () => {
    const repo = makeTaskRepo({
      getExecutions: vi.fn(async () => [executionFixture({ failureReason: "target_machine_offline" })]),
    });
    const { svc } = makeService(repo);
    const err = await (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask, ex?: string): Promise<void> })
      .assertAutoRerunAllowed(makeTask(), "exec-current").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TargetMachineOfflineError);
    expect((err as TargetMachineOfflineError).reason).toBe("target_machine_offline");
  });

  it("对照锁定：无证据普通失败 → 放行（原重试链不变）", async () => {
    const repo = makeTaskRepo({
      getExecutions: vi.fn(async () => [executionFixture({ failureReason: null })]),
    });
    const { svc } = makeService(repo);
    await expect(
      (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask): Promise<void> }).assertAutoRerunAllowed(makeTask()),
    ).resolves.toBeUndefined();
  });

  it("reconcile_stale 不挡重跑（对账语义≠不可证；本笔 id 排除自身）", async () => {
    const repo = makeTaskRepo({
      getExecutions: vi.fn(async () => [executionFixture({ id: "exec-stale", failureReason: "reconcile_stale" })]),
    });
    const { svc } = makeService(repo);
    await expect(
      (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask): Promise<void> }).assertAutoRerunAllowed(makeTask()),
    ).resolves.toBeUndefined();
  });
});

describe("连败守卫（拍板②：离线/结果未确认不计连败）", () => {
  it("failure_reason 非空的失败 → 不 increment consecutiveFailures", async () => {
    const repo = makeTaskRepo({
      getExecutionById: vi.fn(async () => executionFixture({ failureReason: "action_result_unknown" })),
    });
    const { svc } = makeService(repo);
    await (svc as unknown as {
      handleExecutionFailure(eid: string, tid: string, err: unknown): Promise<void>;
    }).handleExecutionFailure("exec-1", "task-1", new Error("结果未知"));
    expect((repo as { incrementConsecutiveFailures: ReturnType<typeof vi.fn> }).incrementConsecutiveFailures).not.toHaveBeenCalled();
  });

  it("对照：无证据普通失败 → 照常 increment（原语义不变）", async () => {
    const repo = makeTaskRepo({
      getExecutionById: vi.fn(async () => executionFixture({ failureReason: null })),
    });
    const { svc } = makeService(repo);
    await (svc as unknown as {
      handleExecutionFailure(eid: string, tid: string, err: unknown): Promise<void>;
    }).handleExecutionFailure("exec-1", "task-1", new Error("普通失败"));
    expect((repo as { incrementConsecutiveFailures: ReturnType<typeof vi.fn> }).incrementConsecutiveFailures).toHaveBeenCalledTimes(1);
  });
});

describe("结算降级（正向完成证明缺失）", () => {
  it("成功写被条件化拒绝（行已有证据）→ 降级 failed + settlement_unconfirmed + 抛 TargetMachineOfflineError", async () => {
    const repo = makeTaskRepo({
      settleExecution: vi.fn(async (_id: string, updates: { status: string }) => updates.status !== "completed"),
    });
    const { svc } = makeService(repo);
    const err = await (svc as unknown as {
      completeExecution(eid: string, cid: string, mid: string | null): Promise<void>;
    }).completeExecution("exec-1", "conv-1", "anchor-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TargetMachineOfflineError);
    expect((err as TargetMachineOfflineError).reason).toBe("settlement_unconfirmed");
    // settlement_unconfirmed 证据落账 + failed 结算
    expect((repo as { mergeExecutionEvidence: ReturnType<typeof vi.fn> }).mergeExecutionEvidence)
      .toHaveBeenCalledWith("exec-1", "settlement_unconfirmed", null);
    expect((repo as { settleExecution: ReturnType<typeof vi.fn> }).settleExecution)
      .toHaveBeenCalledWith("exec-1", expect.objectContaining({ status: "failed" }));
  });

  it("成功写通过（无证据）→ 正常 completed，不抛", async () => {
    const repo = makeTaskRepo();
    const { svc } = makeService(repo);
    await expect(
      (svc as unknown as { completeExecution(eid: string, cid: string, mid: string | null): Promise<void> })
        .completeExecution("exec-1", "conv-1", "anchor-1"),
    ).resolves.toBeUndefined();
    expect((repo as { settleExecution: ReturnType<typeof vi.fn> }).settleExecution)
      .toHaveBeenCalledWith("exec-1", expect.objectContaining({ status: "completed", settledAt: expect.any(String) }));
  });
});
