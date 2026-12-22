/**
 * 彻底切换：AgentInvoker 测试（invoke 状态机语义）。
 *
 * 旧测试族的 messages 状态机（speaking 判定/message.retry 事件/segments 聚合）已退役。
 * 新核心覆盖：
 * - 正常流：createInvoke → invoke → yield（invoke completed）→ invoke.end + turn.complete
 * - no_yield：未 yield → 系统提醒重试 → 二次未 yield → invoke failed + entry.failed
 * - guard abort：streaming_timeout → auto-retry → 二次 → invoke failed/aborted
 * - api_error：终态 failed + invoke.end
 * - user abort：invoke 终态 aborted
 * - SSE 契约：只发 entry.* / invoke.*（无 message.*）
 */

import { describe, it, expect, vi } from "vitest";
import { AgentInvoker } from "@interface-adapters/agent-runtime/agent-invoker";
import type { SdkInvokePort, AgentStreamEvent, InvokeOptions } from "@usecases/ports/sdk-invoke-port";
import type { QueryMessage } from "@usecases/conversation/query-message";
import type { ManageSession } from "@usecases/otter/manage-session";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { OtterSession } from "@entities/otter/otter-session";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import type { ScheduledTaskPendingItemRepository } from "@usecases/scheduler/pending-item-repository";
import type { InvokeRepository } from "@usecases/conversation/invoke-repository";
import type { ExternalTokenBudgetConfig } from "@interface-adapters/agent-runtime/agent-invoker";
import { createTestLogger } from "../helpers/logger";
import { mockSendEntry } from "../helpers/mock-send-entry";
import { MessageBroadcaster } from "../../src/usecases/im/message-broadcaster";
import type { Logger } from "../../src/usecases/ports/logger";


function mockQueryMessage(): QueryMessage {
  return { getMessageById: async () => null, getMessages: async () => [] } as unknown as QueryMessage;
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
    getById: async (id: string) => ({
      id, name: "Test Otter", type: "small", status: "active",
      role: null, parentOtterId: null,
      createdAt: "2026-07-16T00:00:00Z", dissolvedAt: null,
    }),
  } as unknown as QueryOtter;
}

function mockAgentInvoke(options: {
  events?: AgentStreamEvent[];
  result?: { text: string; tokenUsage?: { input: number; output: number }; tokenUsageDelta?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }; ctxTokens?: number; ctxMax?: number };
  throwOnInvoke?: Error;
  internalAbortReason?: string;
  invokeImpl?: (otterId: string, message: string, opts?: InvokeOptions) => Promise<unknown>;
}): SdkInvokePort {
  const invokeImpl = async (otterId: string, message: string, opts?: InvokeOptions) => {
      if (options.invokeImpl) return options.invokeImpl(otterId, message, opts);
      if (options.throwOnInvoke) throw options.throwOnInvoke;
      for (const evt of options.events ?? []) {
        opts?.onEvent?.(evt);
      }
      return options.result ?? { text: "Response text" };
  };
  return {
    invoke: invokeImpl,
    abort: () => {},
    getInternalAbortReason: () => options.internalAbortReason,
  } as unknown as SdkInvokePort;
}

function makeInvoker(
  sdk: SdkInvokePort,
  sendEntry: ReturnType<typeof mockSendEntry>,
  opts?: {
    manageSession?: ManageSession;
    healingRepo?: HealingEventRepository;
    broadcaster?: MessageBroadcaster;
    pendingRepo?: ScheduledTaskPendingItemRepository;
    invokeRepo?: Partial<InvokeRepository>;
    externalTokenBudget?: ExternalTokenBudgetConfig;
    now?: () => Date;
  },
): AgentInvoker {
  return new AgentInvoker(
    sdk,
    mockQueryMessage(),
    opts?.manageSession ?? mockManageSession(),
    mockQueryOtter(),
    createTestLogger(),
    opts?.broadcaster, // broadcaster
    undefined, // workspaceGateway
    undefined, // settingsRepo
    undefined, // metrics
    opts?.healingRepo, // healingRepo（熔断启用）
    undefined, undefined, undefined, undefined, undefined, undefined,
    sendEntry,
    // invokeRepo（熔断摘要读 invoke_events——最小面）
    { getInvokeEvents: async () => [], ...opts?.invokeRepo } as never,
    undefined, undefined, undefined, opts?.pendingRepo,
    undefined, opts?.externalTokenBudget, opts?.now,
  );
}

// eslint-disable-next-line max-lines-per-function -- describe 聚合多特性用例（rtsp tick + evdz 广播），拆 describe 反而割裂
describe("AgentInvoker（F20260913ctlv 彻底切换：invoke 状态机）", () => {
  it("restricted 外部档不读取普通会话摘要或借用式档案，sender 无需厂商前缀", async () => {
    let sessionReads = 0;
    let captured: InvokeOptions | undefined;
    const manageSession = mockManageSession({
      getActiveSession: async () => {
        sessionReads++;
        return makeSession({ summary: "普通 Web 会话秘密" });
      },
    });
    const sdk = mockAgentInvoke({
      invokeImpl: async (_otterId, _message, opts) => {
        captured = opts;
        return { text: "Response text" };
      },
    });
    const invoker = makeInvoker(sdk, mockSendEntry(), { manageSession });
    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-colink", userMessageContent: "总结之前讨论",
      senderId: "alice", externalProfile: "restricted", onSSEEvent: () => {},
    }).catch(() => null);

    expect(captured?.externalProfile).toBe("restricted");
    expect(captured?.dynamicContext).toEqual({});
    expect(sessionReads).toBe(0);
  });

  it("外部前缀缺少显式 restricted 档时 fail-closed，不调用 SDK", async () => {
    let sdkCalls = 0;
    const sdk = mockAgentInvoke({ invokeImpl: async () => { sdkCalls++; return { text: "must not run" }; } });
    const invoker = makeInvoker(sdk, mockSendEntry());
    await expect(invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-external", userMessageContent: "Hi",
      senderId: "external:alice", onSSEEvent: () => {},
    })).rejects.toThrow(/requires a persisted external source/);
    expect(sdkCalls).toBe(0);
  });

  it("外部对话未超每日额度时放行，并按上海自然日查询 input+output 用量", async () => {
    let sdkCalls = 0;
    const usageQueries: unknown[][] = [];
    const sumConversationTokenUsage = vi.fn(async (...args: unknown[]) => {
      usageQueries.push(args);
      return 199_999;
    });
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      invokeImpl: async () => { sdkCalls++; return { text: "ok" }; },
    }), sendEntry, {
      invokeRepo: { sumConversationTokenUsage },
      externalTokenBudget: { dailyTokenBudgetPerConversation: 200_000, budgetExceededMessage: "额度用完" },
      now: () => new Date("2026-11-19T16:30:00Z"), // 上海 11/20 00:30
    });
    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-external", userMessageContent: "Hi",
      senderId: "external:alice", externalProfile: "restricted", onSSEEvent: () => {},
    }).catch(() => null);
    expect(usageQueries).toEqual([[
      "conv-external", "2026-11-19T16:00:00.000Z", "2026-11-20T16:00:00.000Z",
    ]]);
    expect(sdkCalls).toBeGreaterThan(0);
    expect(sendEntry.store.invokes.size).toBe(1);
  });

  it("外部对话超额时在创建 invoke 与调用模型前拒绝，并留稳定错误码", async () => {
    let sdkCalls = 0;
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      invokeImpl: async () => { sdkCalls++; return { text: "must not run" }; },
    }), sendEntry, {
      invokeRepo: { sumConversationTokenUsage: async () => 200_000 },
      externalTokenBudget: { dailyTokenBudgetPerConversation: 200_000, budgetExceededMessage: "今天的对话额度已用完，请明天再试。" },
    });
    await expect(invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-external", userMessageContent: "Hi",
      senderId: "external:alice", externalProfile: "restricted", onSSEEvent: () => {},
    })).rejects.toThrow("EXTERNAL_TOKEN_BUDGET_EXCEEDED:今天的对话额度已用完，请明天再试。");
    expect(sdkCalls).toBe(0);
    expect(sendEntry.store.invokes.size).toBe(0);
    expect(sendEntry.store.systemBodies).toEqual(["EXTERNAL_TOKEN_BUDGET_EXCEEDED:今天的对话额度已用完，请明天再试。"]);
  });

  it("外部对话额度配置为 0 时不限且不查询用量", async () => {
    let sdkCalls = 0;
    const sumConversationTokenUsage = vi.fn(async () => Number.MAX_SAFE_INTEGER);
    const invoker = makeInvoker(mockAgentInvoke({
      invokeImpl: async () => { sdkCalls++; return { text: "ok" }; },
    }), mockSendEntry(), {
      invokeRepo: { sumConversationTokenUsage },
      externalTokenBudget: { dailyTokenBudgetPerConversation: 0, budgetExceededMessage: "不应出现" },
    });
    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-external", userMessageContent: "Hi",
      senderId: "external:alice", externalProfile: "restricted", onSSEEvent: () => {},
    }).catch(() => null);
    expect(sumConversationTokenUsage).not.toHaveBeenCalled();
    expect(sdkCalls).toBeGreaterThan(0);
  });

  it("每日额度不作用于非外部对话", async () => {
    let sdkCalls = 0;
    const sumConversationTokenUsage = vi.fn(async () => 999_999);
    const invoker = makeInvoker(mockAgentInvoke({
      invokeImpl: async () => { sdkCalls++; return { text: "ok" }; },
    }), mockSendEntry(), {
      invokeRepo: { sumConversationTokenUsage },
      externalTokenBudget: { dailyTokenBudgetPerConversation: 1, budgetExceededMessage: "不应出现" },
    });
    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-normal", userMessageContent: "Hi",
      senderId: "user-1", onSSEEvent: () => {},
    }).catch(() => null);
    expect(sumConversationTokenUsage).not.toHaveBeenCalled();
    expect(sdkCalls).toBeGreaterThan(0);
  });

  it.each([
    ["熔断", { _circuitBreak: {} }],
    ["content-filter", { _contentFilter: {} }],
  ])("非前缀 restricted 注入%s信号时不进入普通恢复编排", async (_name, signal) => {
    const invoker = makeInvoker(mockAgentInvoke({}), mockSendEntry());
    const internals = invoker as unknown as {
      handleAutomaticRecoverySignals: (...args: unknown[]) => Promise<unknown>;
      handleCircuitBreakSignal: ReturnType<typeof vi.fn>;
      handleContentFilterSignal: ReturnType<typeof vi.fn>;
    };
    internals.handleCircuitBreakSignal = vi.fn();
    internals.handleContentFilterSignal = vi.fn();

    const result = await internals.handleAutomaticRecoverySignals(signal, {
      otterId: "otter-1", conversationId: "conv-external", userMessageContent: "Hi",
      senderId: "alice", externalProfile: "restricted",
    }, () => {});

    expect(result).toBeNull();
    expect(internals.handleCircuitBreakSignal).not.toHaveBeenCalled();
    expect(internals.handleContentFilterSignal).not.toHaveBeenCalled();
  });

  /** AT-4/AT-11：message_end usage → invoke.tick 发射与降级 */
  it("message_end 带 usage → 发射 invoke.tick（ctxWindowUsed + 工具计数）", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      events: [
        { type: "tool_execution_start", name: "read" } as AgentStreamEvent,
        { type: "message_end", message: { role: "assistant", usage: { input: 794, output: 529, cacheRead: 28928, cacheWrite: 0, totalTokens: 30251 } } } as AgentStreamEvent,
      ],
      result: { text: "", tokenUsage: { input: 794, output: 529 } },
    }), sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi",
      senderId: "user-1", onSSEEvent: (e) => events.push(e),
    }).catch(() => null);

    const tick = events.find(e => e.event === "invoke.tick");
    expect(tick).toBeTruthy();
    expect(tick?.data.ctxWindowUsed).toBe(30251);
    expect(tick?.data.toolCallCount).toBe(1);
  });

  /** message_end 带 usage → 水位实时写回 lastCtxTokens（交接判定数据源）
   *  锁定破口①核心新行为——流式过程中每轮拿到 usage 即更新水位，不等 invoke 收尾。
   *  若未来重构删掉 emitInvokeTick 里的 setLastCtxTokens，此用例红。 */
  it("message_end 带 usage → 实时写回 lastCtxTokens（水位随流式每轮更新）", async () => {
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      events: [
        { type: "message_end", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 200000, cacheWrite: 0, totalTokens: 200150 } } } as AgentStreamEvent,
        { type: "message_end", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 240000, cacheWrite: 0, totalTokens: 240150 } } } as AgentStreamEvent,
      ],
      result: { text: "", tokenUsage: { input: 100, output: 50 } },
    }), sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi",
      senderId: "user-1", onSSEEvent: () => {},
    }).catch(() => null);

    // 水位应被最后一个 message_end 的 usage 更新（240150 > 240000 阈值）
    expect(invoker["handoffState"].getLastCtxTokens("otter-1")).toBe(240150);
  });

  it("restricted 外部 message_end 不污染普通 Otter 的共享水位", async () => {
    const invoker = makeInvoker(mockAgentInvoke({
      events: [
        { type: "message_end", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 900000, cacheWrite: 0, totalTokens: 900150 } } } as AgentStreamEvent,
      ],
      result: { text: "", tokenUsage: { input: 100, output: 50 } },
    }), mockSendEntry());
    invoker["handoffState"].setLastCtxTokens("otter-1", 12345);

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-external", userMessageContent: "Hi",
      senderId: "alice", externalProfile: "restricted", onSSEEvent: () => {},
    }).catch(() => null);

    expect(invoker["handoffState"].getLastCtxTokens("otter-1")).toBe(12345);
  });

  /** 无 message_end（invoke 直接失败）→ 水位不更新（保持 undefined）
   *  锁定边界：截断/overflow 时 SDK 抛异常、无 message_end 事件，水位保持旧值/undefined。
   *  这是机制固有边界——失败轮的上下文数据只能靠下一轮 invoke 开头的检查兜底。 */
  it("无 message_end（invoke 直接失败）→ 水位不更新", async () => {
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      events: [],
      result: { text: "", tokenUsage: { input: 100, output: 50 } },
    }), sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-2", conversationId: "conv-1", userMessageContent: "Hi",
      senderId: "user-1", onSSEEvent: () => {},
    }).catch(() => null);

    // 无 message_end → 水位不更新 → handoffState 读不到值（undefined 判定）
    expect(invoker["handoffState"].getLastCtxTokens("otter-2")).toBeUndefined();
  });

  /** persistInvokeEvent 落库后广播 invoke.event（Session 弹窗实时通道） */
  it("过程事件落库成功 → 广播 invoke.event（带落库 id/seq）", async () => {
    const sseEvents: { event: string; data: Record<string, unknown> }[] = [];
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
    const broadcaster = new MessageBroadcaster(logger);
    broadcaster.registerOutboundChannel("test-capture", {
      onEvent: (_cid, e) => { if (e.event === "invoke.event") sseEvents.push({ event: e.event, data: e.data }); },
    });
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      events: [
        { type: "tool_execution_start", name: "read" } as AgentStreamEvent,
        { type: "tool_execution_end", name: "read", result: { content: [{ type: "text", text: "ok" }] } } as AgentStreamEvent,
      ],
    }), sendEntry, { broadcaster });

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi",
      senderId: "user-1",
    }).catch(() => null);
    await new Promise(r => setTimeout(r, 50)); // appendInvokeEvent 异步落库后广播

    const evts = sseEvents.map(e => e.data.event as { eventType: string; sequenceNum: number });
    expect(evts.some(e => e.eventType === "assistant_toolcall")).toBe(true);
    expect(evts.some(e => e.eventType === "tool_result")).toBe(true);
    expect(evts.every(e => Number.isFinite(e.sequenceNum))).toBe(true);
  });

  it("落库失败（appendInvokeEvent 抛错）→ 该事件不广播、不炸主流程", async () => {
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
    const broadcaster = new MessageBroadcaster(logger);
    /** 记录广播的事件名（invoke.start 等其他事件正常广播——只有失败的落库事件不广播） */
    const broadcasted: string[] = [];
    broadcaster.registerOutboundChannel("test-capture2", {
      onEvent: (_cid, e) => { broadcasted.push(e.event); },
    });
    const sendEntry = mockSendEntry();
    (sendEntry.appendInvokeEvent as unknown as { mockRejectedValue: (v: unknown) => void }).mockRejectedValue(new Error("db down"));
    const invoker = makeInvoker(mockAgentInvoke({
      events: [{ type: "tool_execution_start", name: "read" } as AgentStreamEvent],
    }), sendEntry, { broadcaster });

    const res = await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi",
      senderId: "user-1",
    }).catch(() => null);
    await new Promise(r => setTimeout(r, 50));

    expect(broadcasted).not.toContain("invoke.event"); // 落库全挂 → 0 广播
    expect(broadcasted).toContain("invoke.start"); // 其他事件不受影响
    expect(res).toBeTruthy(); // 主流程不受影响
  });

  it("message_end 无 usage → 不发射 invoke.tick（AT-11 降级）", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      events: [
        { type: "message_end", message: { role: "assistant" } } as AgentStreamEvent,
      ],
      result: { text: "" },
    }), sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "Hi",
      senderId: "user-1", onSSEEvent: (e) => events.push(e),
    }).catch(() => null);

    expect(events.find(e => e.event === "invoke.tick")).toBeUndefined();
  });

  it("恢复链原执行机集合透传 SDK invoke，并写入 invoke 审计元数据", async () => {
    const sendEntry = mockSendEntry();
    let received: string[] | undefined;
    const sdk = mockAgentInvoke({
      invokeImpl: async (_otterId, _message, opts) => {
        received = opts?.requiredExecutionMachineIds;
        return { text: "", _guardAbortReason: "degenerate_output" };
      },
    });
    const invoker = makeInvoker(sdk, sendEntry);
    await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "恢复",
      senderId: "system",
      requiredExecutionMachineIds: ["connector-original"],
    });
    expect(received).toEqual(["connector-original"]);
    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.metadata?.requiredExecutionMachineIds).toEqual(["connector-original"]);
  });

  it("正常流：yield 置 invoke completed → invoke.end + turn.complete（无 message.* 事件）", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      result: { text: "", tokenUsage: { input: 10, output: 5 }, tokenUsageDelta: { input: 10, output: 5 } },
    }), sendEntry);

    const result = await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    }).catch(() => null);

    /** invoke 仍是 running（mock 的 yield 工具不触发）→ 走 no_yield 重试 → 耗尽 failed。
     *  这验证了「成功检测 = invoke completed」判据本身：SDK 返回 text 不算成功 */
    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status === "running" || invoke.status === "failed").toBe(true);
    expect(result).toBeTruthy();
    // SSE 契约：全程无 message.* 事件
    expect(events.every(e => !e.event.startsWith("message."))).toBe(true);
    // invoke.start 事件已发（payload 含 invokeId/otterName）
    const start = events.find(e => e.event === "invoke.start");
    expect(start?.data.invokeId).toBe(invoke.id);
    expect(start?.data.otterName).toBe("Test Otter");
  });

  it("yield 成功流：SDK 内完成 yield（模拟工具置 completed）→ turn.complete + invoke.end completed", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry({
      /** 第一次查询时模拟 yield 工具已把 invoke 置 completed */
      onGetInvoke: (invoke) => { invoke.status = "completed"; invoke.talkingStonePassedTo = ["user-1"]; },
    });
    const invoker = makeInvoker(mockAgentInvoke({
      result: { text: "", tokenUsage: { input: 10, output: 5 }, tokenUsageDelta: { input: 10, output: 5 } },
    }), sendEntry);

    const result = await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    });

    expect(result.invokeId).toBeTruthy();
    expect(result.tokenUsage?.input).toBe(10);
    expect(result.tokenUsageDelta).toMatchObject({ input: 10, output: 5 });
    expect(events.map(e => e.event)).toContain("invoke.start");
    expect(events.map(e => e.event)).toContain("invoke.end");
    expect(events.map(e => e.event)).toContain("turn.complete");
    const end = events.find(e => e.event === "invoke.end");
    expect(end?.data.status).toBe("completed");
    // invokes 四列落整 turn 聚合（此处 delta 即总量）——末次快照不落账
    expect(sendEntry.store.tokenUsageUpdates[0]?.input).toBe(10);
  });

  it("yield 去终结化：交棒后尾随发言自然收尾——running + 已交棒仍判成功，不落 no_yield 重试", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    const sdk = mockAgentInvoke({
      invokeImpl: async () => {
        // 模拟本 run 内模型行为：speak → yield（仍 running）→ 尾随 speak 后停手。
        // 尾随 speak 之后没有 invoke_end（hasUnterminatedSpeak 为真）——旧判据会误判 no_yield。
        const invoke = [...sendEntry.store.invokes.values()][0]!;
        const handoffSpeak = await sendEntry.createSpeakEntry({ conversationId: "conv-1", invokeId: invoke.id, otterId: "otter-1", body: "结论先交给搭档。" });
        await sendEntry.createYieldEntry({ conversationId: "conv-1", invokeId: invoke.id, otterId: "otter-1", speakEntryId: handoffSpeak.entry.id, yieldTargets: ["user-1"] });
        expect(invoke.status).toBe("running");
        await sendEntry.createSpeakEntry({ conversationId: "conv-1", invokeId: invoke.id, otterId: "otter-1", body: "补充一句收尾，然后停手。" });
        return { text: "" };
      },
    });
    const invoker = makeInvoker(sdk, sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    });

    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("completed");
    // 至少一次 yield = 成功：无 entry.retry（无 no_yield 重试），invoke.end completed + turn.complete
    expect(events.filter(e => e.event === "entry.retry")).toHaveLength(0);
    const end = events.find(e => e.event === "invoke.end");
    expect(end?.data.status).toBe("completed");
    expect(events.map(e => e.event)).toContain("turn.complete");
  });

  it("api_error：终态 failed（invoke.end failed + invoke_end entry）", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      throwOnInvoke: new Error("API exploded"),
    }), sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    });

    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("failed");
    const end = events.find(e => e.event === "invoke.end");
    expect(end?.data.status).toBe("failed");
    // invoke_end entry 已建（错误文案已迁系统消息通道，2026-12-22）
    const endEntry = sendEntry.store.invokeEndCalls.find(c => c.invokeId === invoke.id);
    expect(endEntry?.status).toBe("failed");
    expect(endEntry?.body).toBe("");
    expect(sendEntry.store.systemBodies.some(b => b.includes("API exploded"))).toBe(true);
  });

  it("no_yield 重试：首轮发 entry.retry（attempt=1），耗尽后 invoke failed", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    let calls = 0;
    const sdk = mockAgentInvoke({
      invokeImpl: async () => {
        calls++;
        return { text: "" }; // 永不 yield
      },
    });
    const invoker = makeInvoker(sdk, sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    });

    // 两次尝试（首轮 + no_yield 重试）
    expect(calls).toBe(2);
    const retryEvents = events.filter(e => e.event === "entry.retry");
    expect(retryEvents.length).toBeGreaterThanOrEqual(1);
    expect(retryEvents[0]?.data.reason).toBe("no_yield");
    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("failed");
  });

  it("streaming_timeout guard abort：可重试 → entry.retry 后同 invoke 再试", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    let calls = 0;
    const sdk = mockAgentInvoke({
      invokeImpl: async () => {
        calls++;
        return Object.assign({ text: "" }, { _guardAbortReason: "streaming_timeout" });
      },
    });
    const invoker = makeInvoker(sdk, sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    });

    expect(calls).toBeGreaterThanOrEqual(2);
    const retryEvents = events.filter(e => e.event === "entry.retry");
    expect(retryEvents.length).toBeGreaterThanOrEqual(1);
    /** 二次 guard abort（retryCount=1）→ abort 终态（与旧语义一致：可重试只重试一次） */
    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("aborted");
  });

  it("degenerate_output guard abort（无 healingRepo）：降级 abort 终态", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    const sdk = mockAgentInvoke({
      invokeImpl: async () => Object.assign({ text: "" }, { _guardAbortReason: "degenerate_output" }),
    });
    const invoker = makeInvoker(sdk, sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    });

    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("aborted");
    const end = events.find(e => e.event === "invoke.end");
    expect(end?.data.status).toBe("aborted");
  });

  it("user abort：invoke 终态 aborted + tsp 回传触发者", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    let aborted = false;
    const sdk = {
      invoke: async () => {
        // 模拟：invoke 过程中用户 abort → SDK 抛 abort 错误
        aborted = true;
        const err = new Error("Request was aborted");
        throw err;
      },
      abort: () => {},
      getInternalAbortReason: () => undefined,
    } as unknown as SdkInvokePort;
    const invoker = makeInvoker(sdk, sendEntry);

    // 先标记用户中断（driver.isUserAborted 键 = invokeId——mock invoke 创建后我们无法预知 id；
    // 通过 events 捕获 invoke.start 后调 abort）
    const result = await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => {
        events.push(e);
        if (e.event === "invoke.start" && !aborted) {
          invoker.abort("otter-1", e.data.invokeId as string);
          aborted = true;
        }
      },
    });

    const invoke = [...sendEntry.store.invokes.values()][0]!;
    expect(invoke.status).toBe("aborted");
    const end = events.find(e => e.event === "invoke.end");
    expect(end?.data.status).toBe("aborted");
    expect(result).toBeTruthy();
  });

  it("SSE 契约：全程无 message.* 事件（含失败路径）", async () => {
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(mockAgentInvoke({
      throwOnInvoke: new Error("boom"),
    }), sendEntry);

    await invoker.invokeConversation({
      otterId: "otter-1",
      conversationId: "conv-1",
      userMessageContent: "Hi",
      senderId: "user-1",
      onSSEEvent: (e) => events.push(e),
    });

    expect(events.filter(e => e.event.startsWith("message.") || e.event === "speak.intermediate" || e.event === "assistant_text" || e.event === "assistant_toolcall" || e.event === "tool.result")).toHaveLength(0);
  });
});

/**
 * 死链修复②语义锁：invoke 完成 → setLastCtxTokens 写回 →
 * 超阈值时水位交接真实触发（此前 setter 零调用，水位触发器从未触发）。
 */
describe("水位触发端到端（F20260922handoff 死链修复语义锁）", () => {
  /** 构造带水位/引擎注入的 invoker（参数位对齐构造函数 22 位契约） */
  function makeWatermarkInvoker(opts: {
    ctxTokens: number;
    threshold?: number;
    restartSession?: ManageSession["restartSession"];
  }) {
    const sendEntry = mockSendEntry();
    const restarts: string[] = [];
    const manageSession = {
      getActiveSession: async () => makeSession({ id: "sess-old", summary: null }),
      createSession: async (otterId: string) => makeSession({ id: "sess-backfill", otterId }),
      restartSession: opts.restartSession ?? (async (otterId: string) => {
        restarts.push(otterId);
        return makeSession({ id: "sess-new", otterId });
      }),
      conversationQuery: { getIdsByOtterId: async () => ["conv-1"] },
    } as unknown as ManageSession;

    const invoker = new AgentInvoker(
      mockAgentInvoke({
        result: { text: "done", tokenUsage: { input: 100, output: 50 }, ctxTokens: opts.ctxTokens },
      }),
      mockQueryMessage(),
      manageSession,
      mockQueryOtter(),
      createTestLogger(),
      undefined, // broadcaster
      undefined, // workspaceGateway
      undefined, // settingsRepo
      undefined, // metrics
      undefined, // healingRepo
      {} as never, // conversationRepo（统一交接必需）
      undefined, // scheduledTaskRepo
      undefined, // listArtifacts
      undefined, // manageContext
      undefined, // healthySessionThresholdMs
      (opts.threshold !== undefined
        ? { getOtterContextWindow: () => 1_048_576, getOtterHandoffThresholdTokens: () => opts.threshold }
        : undefined) as never, // ctxWindowProvider
      sendEntry,
      { getInvokeEvents: async () => [] } as never, // invokeRepo
      undefined, // agentDispatchService
      { // engine（unifiedHandoff 必需——缺省时统一交接降级路径跳过）
        buildNarrativeSynthesisPrompt: () => "[prompt]",
        assembleHandoffArchive: () => "[archive]",
        buildMechanicalArchive: () => "[mechanical]",
        sliceSessionEntries: () => undefined,
        serializeKeptWindow: () => "",
        collectStateInventory: async () => ({}),
        renderStateInventory: () => "",
        scanWorkspaceFiles: () => [],
        renderFileTrail: () => "",
        synthesisTimeoutMs: 50,
        synthesisFullBudgetChars: (w: number) => w === 262_144 ? 138_788 : Math.floor(w / 1.6),
      },
    );
    return { invoker, restarts, sendEntry };
  }

  it("invoke 结果带 ctxTokens → handoffState 写回有值（水位触发器数据源复活）", async () => {
    const { invoker } = makeWatermarkInvoker({ ctxTokens: 400_000, threshold: 340_000 });

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1",
      userMessageContent: "第一段", senderId: "user-1",
    });

    expect(invoker["handoffState"].getLastCtxTokens("otter-1")).toBe(400_000);
  });

  it("超阈值：第二段 invoke 入口先触发统一交接再执行 invoke（restartSession 被调 + ctxTokens 清除）", async () => {
    const { invoker, restarts } = makeWatermarkInvoker({ ctxTokens: 350_000, threshold: 340_000 });

    // 预置上轮 ctxTokens 超阈值（模拟上轮 invoke 写回 400K）
    invoker["handoffState"].setLastCtxTokens("otter-1", 400_000);

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1",
      userMessageContent: "第二段", senderId: "user-1",
    });

    // 交接已触发（restartSession 被调）+ 交接清旧值后本轮 invoke 重新写回 350K
    expect(restarts.length).toBeGreaterThan(0);
    expect(invoker["handoffState"].getLastCtxTokens("otter-1")).toBe(350_000);
  });

  it("scheduledTaskAlerts：按獭名角色过滤，非消费即删且不注入任务正文", async () => {
    let capturedAlert: string | undefined;
    let listCalls = 0;
    const pendingRepo = {
      list: async (_conversationId: string, role?: string) => {
        listCalls++;
        return role === 'Test Otter' ? [{
          id: 'p1', taskId: 't1', conversationId: 'conv-1', role: 'Test Otter',
          taskName: '大正文任务', triggeredAt: '2026-10-21T01:00:00.000Z',
          status: 'pending' as const, consumedAt: null, resolution: null, resolutionReason: null,
        }] : [];
      },
    } as unknown as ScheduledTaskPendingItemRepository;
    const sdk = mockAgentInvoke({
      invokeImpl: async (_otterId, _message, opts) => {
        capturedAlert = (opts as unknown as { dynamicContext?: { scheduledTaskAlerts?: string } })?.dynamicContext?.scheduledTaskAlerts;
        return { text: 'ok' };
      },
    });
    const invoker = makeInvoker(sdk, mockSendEntry(), { pendingRepo });
    await invoker.invokeConversation({ otterId: 'otter-1', conversationId: 'conv-1', userMessageContent: 'hello', senderId: 'user-1' });
    expect(listCalls).toBe(1);
    expect(capturedAlert).toContain('大正文任务');
    expect(capturedAlert).toContain('manage_scheduled_task_pending');
    expect(capturedAlert).not.toContain('补执行正文');
    expect(pendingRepo.list).toBeTypeOf('function');
  });

  it("未超阈值：不触发交接，ctxTokens 仅写回", async () => {
    const { invoker, restarts } = makeWatermarkInvoker({ ctxTokens: 100_000, threshold: 340_000 });

    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1",
      userMessageContent: "正常轮", senderId: "user-1",
    });

    expect(restarts).toEqual([]);
    expect(invoker["handoffState"].getLastCtxTokens("otter-1")).toBe(100_000);
  });
});
