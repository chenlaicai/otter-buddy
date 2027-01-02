import { describe, expect, it, vi } from "vitest";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {} }) }));
import { AgentInvoker, type HandoffEngineDeps, type EngineJsonlSlice } from "@interface-adapters/agent-runtime/agent-invoker";
import { HandoffState } from "@interface-adapters/agent-runtime/handoff-support";
import { DomainError } from "@entities/errors";
import type { ContextHandoffSignalData, SdkInvokePort } from "@usecases/ports/sdk-invoke-port";
import type { ManageSession } from "@usecases/otter/manage-session";
import type { InvokeConversationParams } from "@usecases/ports/agent-turn-port";
import type { OtterSession } from "@entities/otter/otter-session";
import { PiSessionFactory } from "@frameworks/agent/pi-session-factory";
import { SqliteOtterRepository } from "@frameworks/db/otter/sqlite-otter-repository";
import { SqliteOtterConfigProvider } from "@frameworks/db/otter/sqlite-otter-config-provider";
import { createTestExecutionMachineRegistry } from "../helpers/execution-machine";
import { createTestDb } from "../helpers/db";
import { createTestLogger } from "../helpers/logger";

function session(id: string): OtterSession {
  return { id, otterId: "otter-1", status: "active", previousSessionId: null, startedAt: "2027-01-02T00:00:00Z", archivedAt: null, archiveReason: null, isNegativeCase: false, summary: null, modelAlias: null };
}

const signal: ContextHandoffSignalData = { ctxTokens: 245_000, threshold: 240_000, lockKey: "session:room:conv-1:otter-1" };

function makeSlice(): EngineJsonlSlice {
  return {
    firstKeptEntryId: undefined,
    messagesToSummarize: [{ role: "user", content: "修 bug" }],
    turnPrefixMessages: [], isSplitTurn: false, previousSummary: undefined, tokensBefore: 100_000, keptEntries: [],
  };
}

function makeEngine(): HandoffEngineDeps {
  return {
    synthesisFullBudgetChars: () => 100_000,
    buildNarrativeSynthesisPrompt: () => "[合成prompt]",
    assembleHandoffArchive: () => "## 前世档案（叙事）",
    buildMechanicalArchive: () => "## 前世档案（机械）",
    sliceSessionEntries: () => makeSlice(),
    serializeKeptWindow: () => "[保留段]",
    collectStateInventory: async () => ({}),
    renderStateInventory: () => "## 活状态盘点",
    scanWorkspaceFiles: () => [],
    renderFileTrail: () => "文件轨迹",
    synthesisTimeoutMs: 5000,
  };
}

function buildInvoker(opts: {
  activeSessionId?: () => string;
  restartSession?: () => Promise<OtterSession>;
} = {}) {
  const lockCalls: Array<{ otterId: string; lockKey?: string }> = [];
  const systemBodies: string[] = [];
  const restartCalls: string[] = [];
  let activeId = opts.activeSessionId?.() ?? "sess-old";
  const activeGetter = opts.activeSessionId ?? (() => activeId);
  const manageSession = {
    getActiveSession: async () => session(activeGetter()),
    restartSession: opts.restartSession ?? (async () => {
      restartCalls.push("restart");
      activeId = "sess-after-restart";
      return session(activeId);
    }),
    conversationQuery: { getIdsByOtterId: async () => ["conv-1"] },
  } as unknown as ManageSession;

  const sdk = {
    invoke: async () => { throw new Error("unexpected invoke"); },
    runCompactionSynthesis: async () => ({ directText: "## 叙事摘要" }),
    acquireSessionLock: async (otterId: string, lockKey?: string) => {
      lockCalls.push({ otterId, lockKey });
      return () => undefined;
    },
    readCurrentSessionEntries: async () => [{ type: "message", id: "e1" }],
    isRunning: () => false,
    abort: () => {},
    getInternalAbortReason: () => undefined,
  } as unknown as SdkInvokePort;

  const sendEntry = {
    createSystemEntry: async (input: { conversationId: string; body: string }) => {
      systemBodies.push(input.body);
      return { entry: { id: `sys-${systemBodies.length}`, body: input.body, sequenceNum: systemBodies.length, createdAt: "2027-01-02T00:00:00Z" } };
    },
    completeYieldedInvoke: async () => ({ id: "end-1", body: "done" }),
  };

  const invoker = new AgentInvoker(
    sdk,
    { getMessageById: async () => null, getMessages: async () => [] } as never,
    manageSession,
    { getById: async () => ({ id: "otter-1", name: "测试獭", type: "big" }) } as never,
    createTestLogger(),
    { broadcastEvent: () => undefined } as never,
    undefined, undefined, undefined, undefined,
    { getById: async (id: string) => ({ id, kind: "normal" }) } as never,
    undefined, undefined, undefined, undefined,
    undefined,
    sendEntry as never,
    undefined, undefined, makeEngine(), undefined,
  );

  return { invoker, lockCalls, systemBodies, restartCalls, manageSession };
}

type InvokerInternals = {
  handleContextHandoffSignal: (
    signal: ContextHandoffSignalData,
    params: { otterId: string; conversationId: string; senderId: string; onSSEEvent?: unknown; turnStartSessionId?: string },
  ) => Promise<{ invokeId: string; tokenUsageDelta?: unknown } | null>;
  recoverTurnResult: (turnResult: Record<string, unknown>, params: InvokeConversationParams, emitEvent: (e: never) => void, turnStartSessionId?: string) => Promise<Record<string, unknown> | null>;
  unifiedHandoff: (otterId: string, conversationId: string, params: Record<string, unknown>) => Promise<OtterSession>;
  selfRestartBareFallback: (otterId: string, summary?: string, modelAlias?: string) => Promise<OtterSession>;
  makeInvokePersistenceCallbacks: () => { completeYieldedInvoke: (input: { otterId: string; conversationId: string; invokeId: string }, name: string) => Promise<unknown> };
  handoffState: HandoffState;
};

function internals(invoker: AgentInvoker): InvokerInternals {
  return invoker as unknown as InvokerInternals;
}

describe("锁外统一换世与自动续跑", () => {
  it("端到端经真实 unifiedHandoff：lockKey 透传到交接冻结锁、trigger=水位、叙事合成执行并换世后续跑", async () => {
    const h = buildInvoker();
    const i = internals(h.invoker);
    const continuations: InvokeConversationParams[] = [];
    (h.invoker as unknown as { invokeConversationInner: (p: InvokeConversationParams) => Promise<unknown> }).invokeConversationInner = async (p) => {
      continuations.push(p);
      return { invokeId: "inv-2", messageId: "inv-2", duration: 5 };
    };

    const result = await i.handleContextHandoffSignal(signal, {
      otterId: "otter-1", conversationId: "conv-1", senderId: "user-1", turnStartSessionId: "sess-old",
    });

    expect(result?.invokeId).toBe("inv-2");
    // 锁 key 用信号携带的池锁同源 key，不再重算成 session:otter-1
    expect(h.lockCalls).toEqual([{ otterId: "otter-1", lockKey: "session:room:conv-1:otter-1" }]);
    expect(h.restartCalls.length).toBeGreaterThanOrEqual(1);
    expect(h.systemBodies.some(b => b.includes("上下文已满"))).toBe(true);
    expect(continuations).toHaveLength(1);
    expect(Object.keys(continuations[0]).sort()).toEqual([
      "conversationId", "manualRetry", "onSSEEvent", "otterId", "retryCount", "senderId", "userMessageContent",
    ]);
    expect(continuations[0].userMessageContent).toContain("世代交接");
  });

  it("经 recoverTurnResult 主链路：严禁 spread 原 params（白名单 7 键）且合并前段 tokenUsageDelta", async () => {
    const h = buildInvoker();
    const i = internals(h.invoker);
    let captured: InvokeConversationParams | undefined;
    (h.invoker as unknown as { invokeConversationInner: (p: InvokeConversationParams) => Promise<unknown> }).invokeConversationInner = async (p) => {
      captured = p;
      return { invokeId: "inv-next", messageId: "inv-next", duration: 3, tokenUsageDelta: { input: 10, output: 2 }, tokenUsageComplete: true };
    };

    const fullParams = {
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "原始任务", senderId: "user-1",
      triggerMessageId: "trig-1", batchMaxSeq: 88, images: [{ type: "image", data: "base64", mimeType: "image/png" }],
      yieldEntryId: "yield-1", assignmentRole: "reviewer", exactHandoffClaim: { key: "k", token: "t" },
    } as unknown as InvokeConversationParams;
    const turnResult = { invokeId: "inv-1", duration: 10, _contextHandoff: signal, tokenUsageDelta: { input: 100, output: 20 }, tokenUsageComplete: true };

    const result = await i.recoverTurnResult(turnResult, fullParams, () => undefined, "sess-other-already-switched");

    expect(result?.invokeId).toBe("inv-next");
    expect(captured).toBeDefined();
    expect(Object.keys(captured!).sort()).toEqual([
      "conversationId", "manualRetry", "onSSEEvent", "otterId", "retryCount", "senderId", "userMessageContent",
    ]);
    expect(captured!.userMessageContent).not.toContain("原始任务");
    // turnStartSessionId=sess-other-already-switched 与当前 active（sess-old）不同 → 并发去重跳过本次 unifiedHandoff
    expect(h.lockCalls).toEqual([]);
    expect(h.restartCalls).toEqual([]);
  });

  it("并发去重：turnStartSessionId 与当前 active 世代不同则跳过重复 unifiedHandoff 直接在新世续跑", async () => {
    let activeId = "sess-start";
    const h = buildInvoker({ activeSessionId: () => activeId });
    const i = internals(h.invoker);
    const origUnified = i.unifiedHandoff;
    let unifiedCalls = 0;
    i.unifiedHandoff = async (...args) => { unifiedCalls++; return origUnified(...args); };
    // 模拟 turn 结束后 active 已被其他路径切到新世
    activeId = "sess-by-other";
    (h.invoker as unknown as { invokeConversationInner: (p: InvokeConversationParams) => Promise<unknown> }).invokeConversationInner = async () => ({ invokeId: "inv-cont", messageId: "inv-cont", duration: 1 });

    const result = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u", turnStartSessionId: "sess-start" });
    expect(result?.invokeId).toBe("inv-cont");
    expect(unifiedCalls).toBe(0);
    expect(h.lockCalls).toEqual([]);
  });

  it("并发去重空跑不消耗护栏槽位：多次跳过重复换世后，真实换世仍可用满 3 次窗口配额", async () => {
    let activeId = "sess-current";
    const h = buildInvoker({ activeSessionId: () => activeId });
    const i = internals(h.invoker);
    let gen = 0;
    i.unifiedHandoff = async () => session(`sess-new-${++gen}`);
    (h.invoker as unknown as { invokeConversationInner: (p: InvokeConversationParams) => Promise<unknown> }).invokeConversationInner = async () => ({ invokeId: "inv-cont", messageId: "inv-cont", duration: 1 });

    // 5 次并发去重（turnStartSessionId 已落后于当前 active）均跳过 unifiedHandoff，不应消耗护栏计数
    for (let n = 0; n < 5; n++) {
      const r = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u", turnStartSessionId: "sess-stale" });
      expect(r?.invokeId).toBe("inv-cont");
    }
    expect(gen).toBe(0);

    // 随后真实换世仍可连续触发 3 次，第 4 次才触顶暂停
    for (let n = 0; n < 3; n++) {
      activeId = "sess-current"; // 每次真实换世后模拟回到未变世（或保持相同起点）
      const r = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u", turnStartSessionId: activeId });
      expect(r?.invokeId).toBe("inv-cont");
    }
    expect(gen).toBe(3);
    const fourth = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u", turnStartSessionId: activeId });
    expect(fourth).toBeNull();
  });

  it("护栏：30 分钟窗口最多 3 次自动换世，第 4 次停止并写明确中文系统提示；正常 yield 清零计数", async () => {
    const h = buildInvoker();
    const i = internals(h.invoker);
    let gen = 0;
    i.unifiedHandoff = async () => session(`sess-new-${++gen}`);
    (h.invoker as unknown as { invokeConversationInner: (p: InvokeConversationParams) => Promise<unknown> }).invokeConversationInner = async () => ({ invokeId: "inv-cont", messageId: "inv-cont", duration: 1 });

    for (let n = 0; n < 3; n++) {
      const r = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u", turnStartSessionId: "sess-old" });
      expect(r?.invokeId).toBe("inv-cont");
    }
    // 前 3 次 turnStartSessionId 与 active（sess-old）相同、真实触发 unifiedHandoff——第 4 次护栏拦截
    const fourth = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u" });
    expect(fourth).toBeNull();
    expect(h.systemBodies.some(b => b.includes("已暂停自动重启"))).toBe(true);

    // 模拟正常 yield 走 callbacks.completeYieldedInvoke → 窗口计数清零，可再次自动换世
    (h.invoker as unknown as { sendEntry: { completeYieldedInvoke: () => Promise<unknown> } }).sendEntry.completeYieldedInvoke = async () => ({ id: "end-1" });
    const cbs = i.makeInvokePersistenceCallbacks();
    await cbs.completeYieldedInvoke({ otterId: "otter-1", conversationId: "conv-1", invokeId: "inv-y" }, "测试獭");
    const fifthAfterYield = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u" });
    expect(fifthAfterYield?.invokeId).toBe("inv-cont");
  });

  it("conflict 冲突错误绝不走 selfRestartBareFallback：未换世写提示返回 null，已换世直接续跑", async () => {
    const h = buildInvoker({ activeSessionId: () => "sess-unchanged" });
    const i = internals(h.invoker);
    let bareCalls = 0;
    i.unifiedHandoff = async () => { throw new DomainError("[handoff] already in progress", "conflict"); };
    i.selfRestartBareFallback = async () => { bareCalls++; return session("sess-bare"); };
    (h.invoker as unknown as { invokeConversationInner: (p: InvokeConversationParams) => Promise<unknown> }).invokeConversationInner = async () => ({ invokeId: "inv-cont", messageId: "inv-cont", duration: 1 });

    const unchanged = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u", turnStartSessionId: "sess-unchanged" });
    expect(unchanged).toBeNull();
    expect(bareCalls).toBe(0);
    expect(h.systemBodies.some(b => b.includes("冲突暂未执行"))).toBe(true);

    // 已换世场景：active 已变为新 id → conflict 后复查通过，直接续跑
    const h2 = buildInvoker({ activeSessionId: () => "sess-new-by-other" });
    const ii = internals(h2.invoker);
    ii.unifiedHandoff = async () => { throw new DomainError("busy", "conflict"); };
    ii.selfRestartBareFallback = async () => { throw new Error("bare must not run"); };
    (h2.invoker as unknown as { invokeConversationInner: (p: InvokeConversationParams) => Promise<unknown> }).invokeConversationInner = async () => ({ invokeId: "inv-cont-2", messageId: "inv-cont-2", duration: 1 });
    const switched = await ii.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u", turnStartSessionId: "sess-old" });
    expect(switched?.invokeId).toBe("inv-cont-2");
  });

  it("非冲突异常走 selfRestartBareFallback 保底并继续续跑", async () => {
    const h = buildInvoker({ activeSessionId: () => "sess-same" });
    const i = internals(h.invoker);
    let bareCalls = 0;
    i.unifiedHandoff = async () => { throw new Error("engine boom"); };
    i.selfRestartBareFallback = async () => { bareCalls++; return session("sess-bare"); };
    (h.invoker as unknown as { invokeConversationInner: (p: InvokeConversationParams) => Promise<unknown> }).invokeConversationInner = async () => ({ invokeId: "inv-cont", messageId: "inv-cont", duration: 1 });

    const result = await i.handleContextHandoffSignal(signal, { otterId: "otter-1", conversationId: "conv-1", senderId: "u", turnStartSessionId: "sess-same" });
    expect(result?.invokeId).toBe("inv-cont");
    expect(bareCalls).toBe(1);
  });
});

describe("HandoffState 窗口护栏与锁 key 同源", () => {
  it("HandoffState 时间窗口注入：30 分钟过期自动开新窗，noteHandoffOutcome 不清除该窗口计数", () => {
    const state = new HandoffState();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(state.tryConsumeContextAutoHandoff("o1", t0 + i)).toBe(true);
    expect(state.tryConsumeContextAutoHandoff("o1", t0 + 100)).toBe(false);
    state.noteHandoffOutcome("o1", "succeeded");
    expect(state.tryConsumeContextAutoHandoff("o1", t0 + 200)).toBe(false);
    // 31 分钟后窗口过期重新计数
    expect(state.tryConsumeContextAutoHandoff("o1", t0 + 31 * 60_000)).toBe(true);
    // 不同 otter 独立计数
    expect(state.tryConsumeContextAutoHandoff("o2", t0 + 100)).toBe(true);
  });

  it("PiSessionFactory.acquireSessionLock 传入自定义 lockKey 时锁与 handoffMode 均作用于该 key", async () => {
    const db = createTestDb();
    const factory = new PiSessionFactory({
      executionMachines: createTestExecutionMachineRegistry(),
      db,
      sessionDir: ":memory:",
      otterToolClient: {} as never,
      model: null as never,
      createTools: () => [],
      otterConfigProvider: new SqliteOtterConfigProvider(db),
      otterRepo: new SqliteOtterRepository(db),
    }, createTestLogger());
    const lockManager = (factory as unknown as { lockManager: { handoffModeKeys: Set<string>; isHeldBy?: (k: string) => boolean } }).lockManager;
    const roomKey = "session:room:conv-1:otter-1";
    const defaultKey = "session:otter-1";

    const release = await factory.acquireSessionLock("otter-1", roomKey);
    expect(lockManager.handoffModeKeys.has(roomKey)).toBe(true);
    expect(lockManager.handoffModeKeys.has(defaultKey)).toBe(false);
    release();
    expect(lockManager.handoffModeKeys.has(roomKey)).toBe(false);

    // 不传 lockKey 保持原默认行为
    const releaseDefault = await factory.acquireSessionLock("otter-1");
    expect(lockManager.handoffModeKeys.has(defaultKey)).toBe(true);
    releaseDefault();
  });
});
