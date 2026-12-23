/**
 * 调度器守卫——重跑守卫三入口先验 + 连败守卫（拍板②）+ 结算降级。
 *
 * 覆盖方案验收断言：
 * - assertAutoRerunAllowed 先验顺序：句柄旗标 → 证据可读性（读失败 fail-closed+healing）→ 持久 reason
 * - TargetMachineOfflineError 绕过重试链；无证据普通失败走原重试链（对照锁定）
 * - 离线/结果未确认不计连败（failure_reason 非空 → 不 increment consecutiveFailures）
 * - 结算降级：成功写被条件化拒绝 → failed + settlement_unconfirmed
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

/** 最小 taskRepo mock（守卫测试面）——状态化 store（lint：断言终态行为而非调用参数）。 */
function makeTaskRepo(overrides: Record<string, unknown> = {}) {
  const executions = new Map<string, ScheduledTaskExecution>();
  const state = { consecutiveFailures: 0 };
  return {
    executions,
    state,
    getById: vi.fn(async () => makeTask()),
    getExecutions: vi.fn(async () => [...executions.values()].reverse()),
    getExecutionById: vi.fn(async (id: string) => executions.get(id) ?? null),
    mergeExecutionEvidence: vi.fn(async (id: string, reason: string, machineId: string | null) => {
      const e = executions.get(id);
      if (!e) return;
      // 严重度只升不降（与真库对齐）：unknown(3)>offline(2)>unconfirmed(1)>stale(0)
      const sev = (r: string | null) =>
        r === 'action_result_unknown' ? 3 : r === 'target_machine_offline' ? 2 : r === 'settlement_unconfirmed' ? 1 : 0;
      if (sev(reason) > sev(e.failureReason)) e.failureReason = reason as ScheduledTaskExecution["failureReason"];
      if (!e.attemptMachineId) e.attemptMachineId = machineId;
    }),
    settleExecution: vi.fn(async (id: string, updates: Partial<ScheduledTaskExecution>) => {
      const e = executions.get(id);
      if (!e) return false;
      if (updates.status === 'completed' && e.failureReason) return false;
      Object.assign(e, updates);
      return true;
    }),
    updateExecutionStatus: vi.fn(async () => {}),
    createExecution: vi.fn(async () => {}),
    incrementConsecutiveFailures: vi.fn(async () => ++state.consecutiveFailures),
    resetConsecutiveFailures: vi.fn(async () => { state.consecutiveFailures = 0; }),
    claimTask: vi.fn(async () => true),
    updateStatus: vi.fn(async () => {}),
    getRunningExecutions: vi.fn(async () => []),
    getAllActive: vi.fn(async () => []),
    getAll: vi.fn(async () => []),
    ...overrides,
  };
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
  it("句柄旗标命中（executionId 归属）→ 抛 TargetMachineOfflineError（O(1) 快通道）", async () => {
    const repo = makeTaskRepo();
    repo.executions.set("exec-prev", executionFixture({ id: "exec-prev", failureReason: null }));
    const { svc } = makeService(repo);
    const task = makeTask();
    // 模拟证据句柄 record 置位旗标（写失败被吞时 DB 无 reason，旗标是唯一线索）
    (svc as unknown as { unprovableExecutions: Set<string> }).unprovableExecutions.add("exec-prev");
    await expect(
      (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask): Promise<void> }).assertAutoRerunAllowed(task),
    ).rejects.toThrow(TargetMachineOfflineError);
  });

  it("S2 回归：上一笔旗标不误伤同笔 quota fallback（旗标按 executionId 归属，不串轮）", async () => {
    const repo = makeTaskRepo();
    // 本笔 B 行在库（真实场景同笔行必在）；旧执行 A 有旗标——A 的旗标不得串到 B 的同笔重跑
    repo.executions.set("exec-B", executionFixture({ id: "exec-B", status: "running", failureReason: null, completedAt: null, settledAt: null }));
    const { svc } = makeService(repo);
    const task = makeTask();
    (svc as unknown as { unprovableExecutions: Set<string> }).unprovableExecutions.add("exec-A");
    await expect(
      (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask, rerunOf?: string): Promise<void> })
        .assertAutoRerunAllowed(task, "exec-B"),
    ).resolves.toBeUndefined();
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
    const repo = makeTaskRepo();
    repo.executions.set("exec-1", executionFixture({ failureReason: "target_machine_offline" }));
    const { svc } = makeService(repo);
    // 上一笔路径：previousExecutionId（第三参）锚定触发本次重试的那笔
    const err = await (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask, rerunOf?: string, prev?: string): Promise<void> })
      .assertAutoRerunAllowed(makeTask(), undefined, "exec-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TargetMachineOfflineError);
    expect((err as TargetMachineOfflineError).reason).toBe("target_machine_offline");
  });

  it("对照锁定：无证据普通失败 → 放行（原重试链不变）", async () => {
    const repo = makeTaskRepo();
    repo.executions.set("exec-1", executionFixture({ failureReason: null }));
    const { svc } = makeService(repo);
    await expect(
      (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask): Promise<void> }).assertAutoRerunAllowed(makeTask()),
    ).resolves.toBeUndefined();
  });

  it("reconcile_stale 不挡重跑（对账语义≠不可证；本笔 id 排除自身）", async () => {
    const repo = makeTaskRepo();
    repo.executions.set("exec-stale", executionFixture({ id: "exec-stale", failureReason: "reconcile_stale" }));
    const { svc } = makeService(repo);
    await expect(
      (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask): Promise<void> }).assertAutoRerunAllowed(makeTask()),
    ).resolves.toBeUndefined();
  });
});

describe("连败守卫（拍板②：离线/结果未确认不计连败）", () => {
  it("failure_reason 非空的失败 → 不 increment consecutiveFailures", async () => {
    const repo = makeTaskRepo();
    repo.executions.set("exec-1", executionFixture({ failureReason: "action_result_unknown" }));
    const { svc } = makeService(repo);
    await (svc as unknown as {
      handleExecutionFailure(eid: string, tid: string, err: unknown): Promise<void>;
    }).handleExecutionFailure("exec-1", "task-1", new Error("结果未知"));
    expect(repo.state.consecutiveFailures).toBe(0);
  });

  it("对照：无证据普通失败 → 照常 increment（原语义不变）", async () => {
    const repo = makeTaskRepo();
    repo.executions.set("exec-1", executionFixture({ failureReason: null }));
    const { svc } = makeService(repo);
    await (svc as unknown as {
      handleExecutionFailure(eid: string, tid: string, err: unknown): Promise<void>;
    }).handleExecutionFailure("exec-1", "task-1", new Error("普通失败"));
    expect(repo.state.consecutiveFailures).toBe(1);
  });
});

describe("R4 证据不可核 fail-closed 与绑定 once 过期保留", () => {
  it("R4-1：指定笔查不到执行行 → fail-closed 禁跑（已开始但证据查不到不得自动重跑）", async () => {
    const repo = makeTaskRepo(); // 库中无 exec-ghost 行
    const { svc } = makeService(repo);
    const err = await (svc as unknown as {
      assertAutoRerunAllowed(t: ScheduledTask, rerunOf?: string, prev?: string): Promise<void>;
    }).assertAutoRerunAllowed(makeTask(), undefined, "exec-ghost").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TargetMachineOfflineError);
    expect((err as TargetMachineOfflineError).reason).toBe("evidence_unreadable");
  });

  it("R4-2：绑定 once 过期装载有执行历史一律保留——手动成功不当预定槽证明（最新正向完成也保留）", async () => {
    const repo = makeTaskRepo();
    const state = { deleted: false };
    (repo as Record<string, unknown>).delete = vi.fn(async () => { state.deleted = true; });
    // 预定槽失败后手动运行成功（最新行正向完成）——绑定 once 不得据它删除
    repo.executions.set("exec-manual", executionFixture({ id: "exec-manual", status: "completed", failureReason: null }));
    const { svc } = makeService(repo);
    await (svc as unknown as {
      deleteOnceIfProvenSuccess(t: ScheduledTask, ctx: string, eid?: string): Promise<void>;
    }).deleteOnceIfProvenSuccess(makeTask({ targetMachineId: "connector-abcd1234" }), "expired-load");
    expect(state.deleted).toBe(false);
  });

  it("R4-2 对照：未绑定 once 过期装载最新正向完成 → 删（存量行为不变）", async () => {
    const repo = makeTaskRepo();
    const state = { deleted: false };
    (repo as Record<string, unknown>).delete = vi.fn(async () => { state.deleted = true; });
    repo.executions.set("exec-ok", executionFixture({ id: "exec-ok", status: "completed", failureReason: null }));
    const { svc } = makeService(repo);
    await (svc as unknown as {
      deleteOnceIfProvenSuccess(t: ScheduledTask, ctx: string, eid?: string): Promise<void>;
    }).deleteOnceIfProvenSuccess(makeTask(), "expired-load");
    expect(state.deleted).toBe(true);
  });
});

describe("R3 once 重试锚定与清理失败解耦", () => {
  it("R3-1：等待窗内独立运行不得盖过原失败证据——守卫锚定 previousExecutionId 而非最新", async () => {
    const repo = makeTaskRepo();
    // 原失败 A（有离线证据）；等待窗内独立手动运行 B（无证据，时间上更新）
    repo.executions.set("exec-A", executionFixture({ id: "exec-A", failureReason: "target_machine_offline" }));
    repo.executions.set("exec-B", executionFixture({ id: "exec-B", status: "completed", failureReason: null }));
    const { svc } = makeService(repo);
    // 锚定 A（触发本次重试的那笔）→ 拦；若错用「最新」=B 会放行（回归锁）
    await expect(
      (svc as unknown as {
        assertAutoRerunAllowed(t: ScheduledTask, rerunOf?: string, prev?: string): Promise<void>;
      }).assertAutoRerunAllowed(makeTask(), undefined, "exec-A"),
    ).rejects.toThrow(TargetMachineOfflineError);
  });

  it("R3-1 对照：previousExecutionId 无证据 → 放行（独立运行不背锅）", async () => {
    const repo = makeTaskRepo();
    repo.executions.set("exec-A", executionFixture({ id: "exec-A", failureReason: null }));
    const { svc } = makeService(repo);
    await expect(
      (svc as unknown as {
        assertAutoRerunAllowed(t: ScheduledTask, rerunOf?: string, prev?: string): Promise<void>;
      }).assertAutoRerunAllowed(makeTask(), undefined, "exec-A"),
    ).resolves.toBeUndefined();
  });

  it("R3-2b：过期装载历史查询异常 → fail-closed 保留（不得当「从未执行」级联清历史）", async () => {
    const repo = makeTaskRepo({
      getExecutions: vi.fn(async () => { throw new Error("db read failed"); }),
    });
    const state = { deleted: false };
    (repo as Record<string, unknown>).delete = vi.fn(async () => { state.deleted = true; });
    const { svc } = makeService(repo);
    // 查询异常上抛（调用点只 log），且不删
    await expect(
      (svc as unknown as {
        deleteOnceIfProvenSuccess(t: ScheduledTask, ctx: string, eid?: string): Promise<void>;
      }).deleteOnceIfProvenSuccess(makeTask(), "expired-load"),
    ).rejects.toThrow("db read failed");
    expect(state.deleted).toBe(false);
  });
});

describe("S3 once 删除守卫（按本次 executionId 精确判定）", () => {
  function makeDeletableRepo() {
    const repo = makeTaskRepo();
    const state = { deleted: false };
    (repo as Record<string, unknown>).delete = vi.fn(async () => { state.deleted = true; });
    return { repo, state };
  }

  it("本次 executionId 正向完成（completed+settledAt）→ 删除", async () => {
    const { repo, state } = makeDeletableRepo();
    repo.executions.set("exec-new", executionFixture({ id: "exec-new", status: "completed", failureReason: null }));
    const { svc } = makeService(repo);
    await (svc as unknown as {
      deleteOnceIfProvenSuccess(t: ScheduledTask, ctx: string, eid?: string): Promise<void>;
    }).deleteOnceIfProvenSuccess(makeTask(), "trigger-success", "exec-new");
    expect(state.deleted).toBe(true);
  });

  it("S3 核心：本次 executionId 未正向完成 → 保留（任务另有旧成功行也不删——旧成功不当当前槽成功）", async () => {
    const { repo, state } = makeDeletableRepo();
    // 旧手动成功行（正向完成）
    repo.executions.set("exec-old", executionFixture({ id: "exec-old", status: "completed", failureReason: null }));
    // 本次执行失败（离线证据）
    repo.executions.set("exec-new", executionFixture({ id: "exec-new", status: "failed", failureReason: "target_machine_offline" }));
    const { svc } = makeService(repo);
    await (svc as unknown as {
      deleteOnceIfProvenSuccess(t: ScheduledTask, ctx: string, eid?: string): Promise<void>;
    }).deleteOnceIfProvenSuccess(makeTask(), "trigger-success", "exec-new");
    expect(state.deleted).toBe(false);
  });

  it("过期装载：无执行记录 → 直接删（存量行为不变——未绑定 once 从未触发就过期）", async () => {
    const { repo, state } = makeDeletableRepo();
    const { svc } = makeService(repo);
    await (svc as unknown as {
      deleteOnceIfProvenSuccess(t: ScheduledTask, ctx: string, eid?: string): Promise<void>;
    }).deleteOnceIfProvenSuccess(makeTask(), "expired-load");
    expect(state.deleted).toBe(true);
  });

  it("过期装载：有执行记录且非正向完成 → 保留（失败/未确认历史不随级联消失）", async () => {
    const { repo, state } = makeDeletableRepo();
    repo.executions.set("exec-failed", executionFixture({ id: "exec-failed", status: "failed", failureReason: "reconcile_stale" }));
    const { svc } = makeService(repo);
    await (svc as unknown as {
      deleteOnceIfProvenSuccess(t: ScheduledTask, ctx: string, eid?: string): Promise<void>;
    }).deleteOnceIfProvenSuccess(makeTask(), "expired-load");
    expect(state.deleted).toBe(false);
  });
});

describe("S2 反例（真实调用序列：证据写失败不得穿透成功与重跑）", () => {
  /** 真实序列：createEvidenceHandle → record（merge 写失败被闸/waiter 吞）→ 旗标必须已置 */
  it("证据写失败被吞 → 句柄旗标仍置位（先置后写）→ completeExecution 不报成功", async () => {
    const repo = makeTaskRepo();
    // 写失败一次性模拟（闸/waiter 吞错的现场）：首次抛，后续恢复——
    // 结算降级路径会再写 settlement_unconfirmed，恒抛 mock 会让降级写本身炸穿（非被测行为）
    const origMerge = repo.mergeExecutionEvidence;
    let mergeThrown = false;
    repo.mergeExecutionEvidence = vi.fn(async (executionId: string, reason: string, attemptMachineId: string | null) => {
      if (!mergeThrown) { mergeThrown = true; throw new Error("db write failed"); }
      return origMerge(executionId, reason, attemptMachineId);
    }) as never;
    (repo as ReturnType<typeof makeTaskRepo>).executions.set("exec-1", executionFixture({ failureReason: null }));
    const { svc } = makeService(repo);
    const task = makeTask();
    const handle = (svc as unknown as {
      createEvidenceHandle(t: ScheduledTask, eid: string): { record(r: string, m: string | null): Promise<void>; hasUnprovableEvidence: boolean };
    }).createEvidenceHandle(task, "exec-1");
    // 闸/waiter 同款吞错：写失败被 catch，但旗标先置必须已生效
    await handle.record("action_result_unknown", "connector-abcd1234").catch(() => {});
    expect(handle.hasUnprovableEvidence).toBe(true);

    // 模型正常结束走到结算——句柄旗标拦下成功写（不等 SQL 条件化——行内无 reason）
    const err = await (svc as unknown as {
      completeExecution(eid: string, cid: string, mid: string | null, h?: unknown): Promise<void>;
    }).completeExecution("exec-1", "conv-1", "anchor-1", handle).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TargetMachineOfflineError);
    expect((err as TargetMachineOfflineError).reason).toBe("settlement_unconfirmed");
  });

  it("证据写失败后 quota fallback 重跑 → 守卫旗标拦下（不重跑）", async () => {
    const repo = makeTaskRepo({
      mergeExecutionEvidence: vi.fn(async () => { throw new Error("db write failed"); }),
    });
    const { svc } = makeService(repo);
    const task = makeTask();
    const handle = (svc as unknown as {
      createEvidenceHandle(t: ScheduledTask, eid: string): { record(r: string, m: string | null): Promise<void> };
    }).createEvidenceHandle(task, "exec-1");
    await handle.record("action_result_unknown", "connector-abcd1234").catch(() => {});
    // 同笔 execution 的 quota fallback 重跑先验——旗标（taskId 级）拦下
    await expect(
      (svc as unknown as { assertAutoRerunAllowed(t: ScheduledTask, ex?: string): Promise<void> })
        .assertAutoRerunAllowed(task, "exec-1"),
    ).rejects.toThrow(TargetMachineOfflineError);
  });

  it("对照：证据写成功 → 句柄旗标置位且 DB 行有 reason（写成功≠不可证豁免）", async () => {
    const repo = makeTaskRepo();
    (repo as ReturnType<typeof makeTaskRepo>).executions.set("exec-1", executionFixture({ failureReason: null }));
    const { svc } = makeService(repo);
    const task = makeTask();
    const handle = (svc as unknown as {
      createEvidenceHandle(t: ScheduledTask, eid: string): { record(r: string, m: string | null): Promise<void>; hasUnprovableEvidence: boolean };
    }).createEvidenceHandle(task, "exec-1");
    await handle.record("action_result_unknown", "connector-abcd1234");
    expect(handle.hasUnprovableEvidence).toBe(true);
    expect((repo as ReturnType<typeof makeTaskRepo>).executions.get("exec-1")!.failureReason).toBe("action_result_unknown");
  });
});

describe("结算降级（正向完成证明缺失）", () => {
  it("成功写被条件化拒绝（行已有证据）→ 降级 failed + settlement_unconfirmed + 抛 TargetMachineOfflineError", async () => {
    const repo = makeTaskRepo();
    // 行内已有证据（闸曾拒绝）——成功写条件化将拒绝；降级后 reason 只升不降
    repo.executions.set("exec-1", executionFixture({ failureReason: "target_machine_offline" }));
    const { svc } = makeService(repo);
    const err = await (svc as unknown as {
      completeExecution(eid: string, cid: string, mid: string | null): Promise<void>;
    }).completeExecution("exec-1", "conv-1", "anchor-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TargetMachineOfflineError);
    expect((err as TargetMachineOfflineError).reason).toBe("settlement_unconfirmed");
    // 终态行为断言：failed 结算 + 先到 reason 不被 settlement_unconfirmed 覆盖 + settled_at 落账
    const exec = repo.executions.get("exec-1")!;
    expect(exec.status).toBe("failed");
    expect(exec.failureReason).toBe("target_machine_offline");
    expect(exec.settledAt).not.toBeNull();
  });

  it("成功写通过（无证据）→ 正常 completed，不抛", async () => {
    const repo = makeTaskRepo();
    repo.executions.set("exec-1", executionFixture({ failureReason: null }));
    const { svc } = makeService(repo);
    await expect(
      (svc as unknown as { completeExecution(eid: string, cid: string, mid: string | null): Promise<void> })
        .completeExecution("exec-1", "conv-1", "anchor-1"),
    ).resolves.toBeUndefined();
    const exec = repo.executions.get("exec-1")!;
    expect(exec.status).toBe("completed");
    expect(exec.settledAt).not.toBeNull();
  });
});

describe("R5 前驱身份传递（真实 timer/catch 路径，S2 终稿）", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** 真实计时器路径 harness：scheduleNext → setTimeout → triggerTask → catch → 重试链。
   *  首次 invoke 给在途 running 行落 unknown 证据后以指定形态拒绝；后续 invoke 成功（独立 B）。
   *  盒子通道（TriggerFailureContext）生效与否只能靠这条真路径验证——helper 手传 id 不算数。 */
  function makeOnceTimerHarness(firstRejection: () => unknown) {
    const triggerAt = new Date(Date.now() + 1_000).toISOString();
    const task = makeTask({
      scheduleType: "once",
      cron: "",
      triggerAt,
      targetMachineId: "connector-8058362b",
      talkingStonePassedTo: ["otter-1"], // 最小装配无 otterRepo → legacy 解析出口读此字段
    });
    const taskState = { status: "active" as string, deleted: false };
    const repo = makeTaskRepo();
    repo.getById = vi.fn(async () => ({ ...task, status: taskState.status })) as never;
    repo.createExecution = vi.fn(async (row: ScheduledTaskExecution) => {
      repo.executions.set(row.id, { ...row });
    }) as never;
    repo.updateExecutionStatus = vi.fn(async (id: string, updates: Partial<ScheduledTaskExecution>) => {
      const e = repo.executions.get(id);
      if (e) Object.assign(e, updates);
    }) as never;
    (repo as Record<string, unknown>).updateStatusForActiveOnceSlot = vi.fn(async (id: string, slot: string, next: string) => {
      if (id === task.id && slot === triggerAt && taskState.status === "active") {
        taskState.status = next;
        return true;
      }
      return false;
    }) as never;
    (repo as Record<string, unknown>).delete = vi.fn(async () => { taskState.deleted = true; });
    let invokeCalls = 0;
    const agentInvokePort = {
      invokeConversation: vi.fn(async () => {
        invokeCalls += 1;
        if (invokeCalls > 1) return { status: "completed" };
        // 首发：闸/waiter 语义下证据已先于终态落账（action_result_unknown），随后以指定形态拒绝
        const running = [...repo.executions.values()].find(e => e.status === "running");
        if (running) await repo.mergeExecutionEvidence(running.id, "action_result_unknown", "connector-8058362b");
        return Promise.reject(firstRejection());
      }),
    };
    const { svc } = makeService(repo, { agentInvokePort });
    (svc as unknown as { scheduleNext(t: ScheduledTask): void }).scheduleNext(task);
    return { svc, repo, taskState };
  }

  it("S2 终：已开始后以非 Error 原始值拒绝 + 等待窗内独立 B 成功 → 重试锚定本笔被拦（不拿 B 授权）", async () => {
    const { svc, repo, taskState } = makeOnceTimerHarness(() => "non-error-rejection");
    await vi.advanceTimersByTimeAsync(1_000); // A 已开始后以非 Error 拒绝，进 65s 重试等待窗
    expect(repo.executions.size).toBe(1);
    // 等待窗内独立手动运行 B 成功（较新的正向完成行——历史猜测会选中它）
    await (svc as unknown as { trigger(id: string): Promise<unknown> }).trigger("task-1");
    expect(repo.executions.size).toBe(2);
    // 重试点：守卫锚定触发本次重试的 A（有 unknown 证据）→ 拦下；
    // 旧实现（error 挂属性）在非 Error 拒绝下丢前驱 → 拿 B 放行跑出第三笔（回归锁）
    await vi.advanceTimersByTimeAsync(65_000);
    expect(repo.executions.size).toBe(2);
    expect(taskState.status).toBe("error");
    // A 行终态：failed + unknown 证据保留（守卫拦截的依据）；B 行正向完成不受影响
    const [execA, execB] = [...repo.executions.values()];
    expect(execA.status).toBe("failed");
    expect(execA.failureReason).toBe("action_result_unknown");
    expect(execB.status).toBe("completed");
    (svc as unknown as { stop(): void }).stop();
  });

  it("S2 终：已开始后抛冻结 Error → 原错不被掩盖、前驱不丢（守卫仍锚定本笔拦下）", async () => {
    const frozen = Object.freeze(new Error("冻结错误"));
    const { svc, repo, taskState } = makeOnceTimerHarness(() => frozen);
    await vi.advanceTimersByTimeAsync(1_000);
    // 原错原样落到 A 行 errorMessage——旧实现向冻结 Error 挂属性在严格模式抛 TypeError
    // 掩盖原错（errorMessage 会变成 TypeError 信息而非「冻结错误」）
    const [execA] = [...repo.executions.values()];
    expect(execA.errorMessage).toBe("冻结错误");
    await (svc as unknown as { trigger(id: string): Promise<unknown> }).trigger("task-1");
    await vi.advanceTimersByTimeAsync(65_000);
    expect(repo.executions.size).toBe(2);
    expect(taskState.status).toBe("error");
    (svc as unknown as { stop(): void }).stop();
  });

  it("S2 终对照：确知未发起（execution 行未建立）→ 守卫查最新 finished 合法，重试照常放行", async () => {
    const triggerAt = new Date(Date.now() + 1_000).toISOString();
    const task = makeTask({
      scheduleType: "once",
      cron: "",
      triggerAt,
      targetMachineId: "connector-8058362b",
      talkingStonePassedTo: ["otter-1"],
    });
    const taskState = { status: "active" as string, deleted: false };
    const repo = makeTaskRepo();
    repo.getById = vi.fn(async () => ({ ...task, status: taskState.status })) as never;
    repo.createExecution = vi.fn()
      .mockRejectedValueOnce(new Error("db down")) // 首发：行未建立 = 确知未发起
      .mockImplementation(async (row: ScheduledTaskExecution) => {
        repo.executions.set(row.id, { ...row });
      }) as never;
    (repo as Record<string, unknown>).updateStatusForActiveOnceSlot = vi.fn(async () => true) as never;
    (repo as Record<string, unknown>).delete = vi.fn(async () => { taskState.deleted = true; });
    const agentInvokePort = { invokeConversation: vi.fn(async () => ({ status: "completed" })) };
    const { svc } = makeService(repo, { agentInvokePort });
    (svc as unknown as { scheduleNext(t: ScheduledTask): void }).scheduleNext(task);
    await vi.advanceTimersByTimeAsync(1_000 + 65_000); // 首发未发起 → 65s 后重试成功
    expect(repo.executions.size).toBe(1);
    expect(taskState.deleted).toBe(true); // 重试成功 + 正向证明 → 删除（存量语义不变）
    (svc as unknown as { stop(): void }).stop();
  });
});
