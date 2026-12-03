/**
 * 彻底切换：熔断与重试路径测试（invoke 状态机语义）。
 *
 * 覆盖（原 circuit-break/rate-limit/guard-bounce 测试族的存活语义）：
 * - 首次退化（无 healingRepo）：降级 abort 终态
 * - 熔断启用（healingRepo + sendSystem）：首次退化 → 熔断重启 + 全新 invoke
 * - 熔断上限：session 由熔断创建（2h 内）再退化 → abort 终态 + 系统通知
 * - rate_limit：api_error 识别为配额耗尽 → healing 落账 + 系统告警 + invoke failed
 * - guard bounce（bash_safety 二拦）：回发重试（计数上限由 healing_events 记录）
 */

import { describe, it, expect, vi } from "vitest";
import { AgentInvoker } from "@interface-adapters/agent-runtime/agent-invoker";
import { healingAlertRegistry } from "@usecases/healing/healing-alert-registry";
import type { SdkInvokePort } from "@usecases/ports/sdk-invoke-port";
import type { QueryMessage } from "@usecases/conversation/query-message";
import type { ManageSession } from "@usecases/otter/manage-session";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { OtterSession } from "@entities/otter/otter-session";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import type { HealingEvent } from "@entities/healing/healing-event";
import type { ModelPoolLike } from "@usecases/ports/model-pool-like";
import { createTestLogger } from "../helpers/logger";
import { mockSendEntry } from "../helpers/mock-send-entry";

function mockQueryMessage(): QueryMessage {
  return { getMessageById: async () => null, getMessages: async () => [], getLastMessageBySenderType: async () => null } as unknown as QueryMessage;
}
function makeSession(overrides: Partial<OtterSession> = {}): OtterSession {
  return {
    id: "sess-1", otterId: "otter-1", status: "active",
    previousSessionId: null, startedAt: "2026-08-05T00:00:00Z",
    archivedAt: null, archiveReason: null, isNegativeCase: false,
    summary: null, modelAlias: null,
    ...overrides,
  };
}
function mockManageSession(overrides?: Partial<ManageSession>): ManageSession {
  return {
    getActiveSession: overrides?.getActiveSession ?? (async () => null),
    createSession: async (otterId: string) => makeSession({ id: "sess-backfill", otterId }),
    restartSession: overrides?.restartSession ?? (async (otterId: string) => makeSession({ id: "sess-new", otterId })),
  } as unknown as ManageSession;
}
function mockQueryOtter(): QueryOtter {
  return {
    getById: async (id: string) => ({ id, name: "Test Otter", type: "small", status: "active", role: null, parentOtterId: null, createdAt: "2026-07-16T00:00:00Z", dissolvedAt: null }),
  } as unknown as QueryOtter;
}
function mockHealingRepo(seed: HealingEvent[] = []) {
  const events = [...seed];
  return {
    events,
    repo: {
      create: async (event: HealingEvent) => { events.push(event); },
      findRecentByOtter: async (otterId: string, errorType: string, limit = 10) =>
        events.filter(e => e.otterId === otterId && e.errorType === errorType).slice(-limit).reverse(),
      findOpen: async () => [],
      findAll: async () => [],
    } as unknown as HealingEventRepository,
  };
}

function makeInvoker(
  sdk: SdkInvokePort,
  sendEntry: ReturnType<typeof mockSendEntry>,
  opts?: { manageSession?: ManageSession; healingRepo?: HealingEventRepository; modelPool?: ModelPoolLike },
): AgentInvoker {
  return new AgentInvoker(
    sdk, mockQueryMessage(), opts?.manageSession ?? mockManageSession(), mockQueryOtter(), createTestLogger(),
    undefined, undefined, undefined, undefined,
    opts?.healingRepo,
    undefined, undefined, undefined, undefined, undefined, undefined,
    sendEntry,
    { getInvokeEvents: async () => [] } as never,
    undefined, undefined, undefined, undefined,
    opts?.modelPool,
  );
}

describe("AgentInvoker 熔断与重试（F20260913ctlv：invoke 状态机）", () => {
  it("首次退化（无 healingRepo）：降级 abort 终态，不熔断", async () => {
    const sendEntry = mockSendEntry();
    const sdk = {
      invoke: async () => Object.assign({ text: "" }, { _guardAbortReason: "degenerate_output" }),
      abort: () => {}, getInternalAbortReason: () => undefined,
    } as unknown as SdkInvokePort;
    const invoker = makeInvoker(sdk, sendEntry);

    const events: { event: string; data: Record<string, unknown> }[] = [];
    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi", senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    });

    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("aborted");
    // 无熔断重启（invoke 只有一个）
    expect(sendEntry.store.invokes.size).toBe(1);
  });

  it("首次退化（healingRepo 注入）：熔断 → restart + 全新 invoke（二段 invoke）", async () => {
    const sendEntry = mockSendEntry();
    let restarts = 0;
    const manageSession = mockManageSession({
      restartSession: async (otterId: string) => { restarts++; return makeSession({ id: `sess-rb-${restarts}`, otterId }); },
    });
    const healing = mockHealingRepo();
    let calls = 0;
    const sdk = {
      invoke: async () => {
        calls++;
        // 第二段（熔断重启后全新 invoke）正常 yield
        const tokenUsageDelta = calls >= 2 ? { input: 20, output: 10 } : { input: 10, output: 5 };
        if (calls >= 2) return { text: "", tokenUsageDelta };
        return Object.assign({ text: "", tokenUsageDelta }, { _guardAbortReason: "degenerate_output" });
      },
      abort: () => {}, getInternalAbortReason: () => undefined,
    } as unknown as SdkInvokePort;
    // 全新 invoke 的 yield 模拟：第二段 invoke 查询时置 completed
    const wrappedEntry = mockSendEntry();
    Object.assign(wrappedEntry.store, sendEntry.store);
    wrappedEntry.getInvokeById = async (id: string) => {
      const invoke = sendEntry.store.invokes.get(id) ?? null;
      if (invoke && calls >= 2) {
        invoke.status = "completed";
        invoke.talkingStonePassedTo = ["user-1"];
      }
      return invoke;
    };
    const invoker = makeInvoker(sdk, wrappedEntry as never, { manageSession, healingRepo: healing.repo });

    const result = await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi", senderId: "user-1",
    });

    expect(restarts).toBe(1);
    expect(result.tokenUsageDelta).toMatchObject({ input: 30, output: 15 });
    expect(result.tokenUsageComplete).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
    // circuit_break healing 事件已落账
    expect(healing.events.some(e => e.errorType === "circuit_break")).toBe(true);
    // degenerate 事件已落账
    expect(healing.events.some(e => e.errorType === "degenerate")).toBe(true);
  });

  it("熔断恢复段无计量：保留前段已知和，completeness=false 跨递归边界不丢", async () => {
    const sendEntry = mockSendEntry();
    const manageSession = mockManageSession({
      restartSession: async (otterId: string) => makeSession({ id: "sess-partial", otterId }),
    });
    const healing = mockHealingRepo();
    let calls = 0;
    const sdk = {
      invoke: async () => {
        calls++;
        if (calls >= 2) return { text: "" };
        return Object.assign({ text: "", tokenUsageDelta: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 } }, { _guardAbortReason: "degenerate_output" });
      },
      abort: () => {}, getInternalAbortReason: () => undefined,
    } as unknown as SdkInvokePort;
    const wrappedEntry = mockSendEntry();
    Object.assign(wrappedEntry.store, sendEntry.store);
    wrappedEntry.getInvokeById = async (id: string) => {
      const invoke = sendEntry.store.invokes.get(id) ?? null;
      if (invoke && calls >= 2) invoke.status = "completed";
      return invoke;
    };
    const invoker = makeInvoker(sdk, wrappedEntry as never, { manageSession, healingRepo: healing.repo });
    const result = await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi", senderId: "user-1",
    });
    expect(calls).toBe(2);
    expect(result.tokenUsageDelta).toMatchObject({ input: 10, output: 5, cacheRead: 2, cacheWrite: 1 });
    expect(result.tokenUsageComplete).toBe(false);
  });

  it("熔断上限：session 由熔断创建（2h 内）再退化 → abort 终态 + 系统通知", async () => {
    const sendEntry = mockSendEntry();
    const cbSession = makeSession({ id: "sess-cb", startedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() });
    const manageSession = mockManageSession({ getActiveSession: async () => cbSession });
    const healing = mockHealingRepo([{
      id: "he-cb", messageId: "", conversationId: "conv-1", otterId: "otter-1",
      errorType: "circuit_break", severity: "medium", description: "",
      suggestion: "", context: { newSessionId: "sess-cb" }, status: "open",
      resolution: null, createdAt: new Date().toISOString(), resolvedAt: null,
    }]);
    const sdk = {
      invoke: async () => Object.assign({ text: "" }, { _guardAbortReason: "degenerate_output" }),
      abort: () => {}, getInternalAbortReason: () => undefined,
    } as unknown as SdkInvokePort;
    const invoker = makeInvoker(sdk, sendEntry, { manageSession, healingRepo: healing.repo });

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi", senderId: "user-1",
    });

    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("aborted");
    // 上限系统通知已发
    expect(sendEntry.store.systemBodies.some(b => b.includes("熔断上限"))).toBe(true);
  });

  it("rate_limit（配额耗尽）：healing 落账 severity:low + 系统告警 + invoke failed + 不入 C3", async () => {
    const sendEntry = mockSendEntry();
    const healing = mockHealingRepo();
    // 搭档 11-19 边界拍板：配额耗终态降级 low、落地即 resolved、不入 C3 高警队列
    const c3Spy = vi.spyOn(healingAlertRegistry, "enqueue");
    try {
    const sdk = {
      invoke: async () => { throw Object.assign(new Error("429 Too Many Requests. quota exhausted, resets at 2026-09-11T00:00:00Z"), {}); },
      abort: () => {}, getInternalAbortReason: () => undefined,
    } as unknown as SdkInvokePort;
    const invoker = makeInvoker(sdk, sendEntry, { healingRepo: healing.repo });

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi", senderId: "user-1",
    });

    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("failed");
    expect(healing.events.some(e => e.errorType === "rate_limit")).toBe(true);
    const rlEvents = healing.events.filter(e => e.errorType === "rate_limit");
    expect(rlEvents.length).toBeGreaterThan(0);
    expect(rlEvents.every(e => e.severity === "low"), "配额耗终态应降级 low（不再进 high 通道）").toBe(true);
    expect(rlEvents.every(e => e.status === "resolved"), "配额耗终态落地即 resolved（不进 open 消费面：每日分析/消费即处置链）").toBe(true);
    expect(rlEvents.every(e => {
      const r = e.resolution as { action?: string; decidedBy?: string; notes?: string } | null;
      return r?.action === "no_action" && r?.decidedBy === "user" && (r?.notes?.length ?? 0) > 0;
    }), "born-resolved 需带处置语义 resolution（no_action/user/notes）").toBe(true);
    expect(sendEntry.store.systemBodies.some(b => b.includes("限流") || b.includes("配额"))).toBe(true);
    expect(c3Spy, "配额耗尽不入 C3 高警队列（大獭告警通道不消费）").not.toHaveBeenCalled();
    } finally {
      c3Spy.mockRestore();
    }
  });

  it("content_filter 首次失败：落 high 事件并换备用模型续跑一次", async () => {
    const sendEntry = mockSendEntry();
    const healing = mockHealingRepo();
    const restartModels: Array<string | undefined> = [];
    let activeModel = "glm";
    const manageSession = mockManageSession({
      getActiveSession: async () => makeSession({ modelAlias: activeModel }),
      restartSession: async (otterId: string, _summary?: string | null, modelAlias?: string) => {
        restartModels.push(modelAlias);
        activeModel = modelAlias ?? activeModel;
        return makeSession({ id: "sess-content-filter", otterId, modelAlias: modelAlias ?? null });
      },
    });
    const modelPool = {
      getDefaultAlias: () => "glm",
      setDefaultAlias: () => {},
      hasModel: (alias: string) => ["glm", "kimi"].includes(alias),
      getModelInfos: () => [
        { alias: "glm", provider: "zai", model: "glm" },
        { alias: "kimi", provider: "moonshot", model: "kimi" },
      ],
      describeModels: () => [{ alias: "glm" }, { alias: "kimi" }],
    };
    let calls = 0;
    const modelsSeen: string[] = [];
    const sdk = {
      invoke: async () => {
        calls++;
        modelsSeen.push(activeModel);
        if (calls === 1) throw Object.assign(new Error("LLM API error: Unhandled stop reason: content_filter"), { _modelAlias: "glm", _tokenUsageDelta: { input: 10, output: 5 } });
        return { text: "", tokenUsageDelta: { input: 20, output: 10 } };
      },
      abort: () => {}, getInternalAbortReason: () => undefined,
    } as unknown as SdkInvokePort;
    const wrappedEntry = mockSendEntry();
    Object.assign(wrappedEntry.store, sendEntry.store);
    wrappedEntry.getInvokeById = async (id: string) => {
      const invoke = sendEntry.store.invokes.get(id) ?? null;
      if (invoke && calls >= 2) invoke.status = "completed";
      return invoke;
    };
    const invoker = makeInvoker(sdk, wrappedEntry as never, { manageSession, healingRepo: healing.repo, modelPool });

    const result = await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "继续写作", senderId: "user-1",
    });

    expect(calls).toBe(2);
    expect(restartModels).toEqual(["kimi"]);
    expect(modelsSeen).toEqual(["glm", "kimi"]);
    expect(result.tokenUsageDelta).toMatchObject({ input: 30, output: 15 });
    expect(healing.events.some(e => e.errorType === "content_filter" && e.severity === "high")).toBe(true);
    expect(sendEntry.store.systemBodies.some(b => b.includes("content_filter") && b.includes("kimi"))).toBe(true);
  });

  it("bash_safety 二拦（retry 后再犯）：guard bounce 回发或升级，invoke 进入终态", async () => {
    const sendEntry = mockSendEntry();
    const healing = mockHealingRepo();
    const sdk = {
      invoke: async () => {
        return Object.assign({ text: "" }, { _guardAbortReason: "bash_safety:danger_command" });
      },
      abort: () => {}, getInternalAbortReason: () => undefined,
    } as unknown as SdkInvokePort;
    const invoker = makeInvoker(sdk, sendEntry, { healingRepo: healing.repo });

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi", senderId: "user-1",
    });

    // 二拦终态：invoke aborted（bounce 耗尽升级）
    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(["aborted", "failed"]).toContain(invoke.status);
    // guard bounce 流程观测留痕（guard_bounce_flow 独立口径）
    expect(healing.events.some(e => e.errorType === "guard_bounce_flow")).toBe(true);
  });
});
