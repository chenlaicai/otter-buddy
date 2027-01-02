import { describe, expect, it } from "vitest";
import { AgentTurnOrchestrator } from "@usecases/conversation/agent-turn-orchestrator/orchestrator";
import type { TurnInput, TurnCallbacks, AttemptDriver, RouteContext } from "@usecases/conversation/agent-turn-orchestrator/types";
import type { ContextHandoffSignalData } from "@usecases/ports/sdk-invoke-port";
import { createTestLogger } from "../../../helpers/logger";

const signal: ContextHandoffSignalData = { ctxTokens: 245_000, threshold: 240_000, lockKey: "session:room:c1:o1" };

function makeInput(retryCount = 0): TurnInput {
  return { otterId: "o1", conversationId: "c1", invokeId: "inv-park", userMessageContent: "work", originalUserMessage: "work", senderId: "u1", retryCount, manualRetry: false, attemptStartTime: Date.now() };
}

function harness() {
  const statuses: string[] = [];
  const failedEnds: string[] = [];
  const emits: Array<{ type: string; data?: unknown }> = [];
  const usageWrites: Array<{ input: number; output: number }> = [];
  let attempts = 0;
  const cb = {
    completeYieldedInvoke: async () => null,
    getInvokeById: async () => ({ status: "running", toolCallCount: 2 }),
    updateInvokeStatus: async (_id: string, status: string) => { statuses.push(status); },
    createInvokeEndEntry: async (_id: string, status: string) => { failedEnds.push(status); return { entryId: "e1", body: "fail" }; },
    emitInvokeEnd: () => { emits.push({ type: "invoke.end" }); },
    updateInvokeTokenUsage: async (_id: string, input: number, output: number) => { usageWrites.push({ input, output }); },
    recordHealingEvent: async () => undefined,
    getRecentGuardBounces: async () => 0,
    isSessionCircuitBreakCreated: async () => false,
    isCircuitBreakerEnabled: () => false,
    sendSystem: async (body?: string) => ({ id: "sys-1", body, sequenceNum: 1, createdAt: "2027-01-02T00:00:00Z" }),
    getOtterById: async () => null,
    getPartnerLabel: async () => "搭档",
    emitEvent: (event: { event?: string; type?: string; data?: unknown }) => { emits.push({ type: event.event ?? event.type ?? "unknown", data: event.data }); },
    getInvokeCount: async () => 1,
    updateInvokeModel: async () => undefined,
    logger: createTestLogger(),
  } as unknown as TurnCallbacks;
  const driver: AttemptDriver = {
    invoke: async () => {
      attempts++;
      return {
        result: {
          text: "truncated",
          lastStopReason: "length",
          modelAlias: "fixture-model",
          tokenUsageDelta: { input: 245_000, output: 50, cacheRead: 10, cacheWrite: 0 },
          contextHandoff: signal,
        },
        toolCallCount: 2,
      };
    },
    abort: () => {}, getInternalAbortReason: () => undefined, isUserAborted: () => false,
  } as AttemptDriver;
  return { cb, driver, statuses, failedEnds, emits, usageWrites, getAttempts: () => attempts };
}

describe("orchestrator 上下文换世停车非失败收尾", () => {
  it("contextHandoff 非空时跳过 no_yield 原地重试与失败终态，invoke 标 completed 且透传信号与增量", async () => {
    const h = harness();
    const result = await new AgentTurnOrchestrator(createTestLogger()).executeTurn(makeInput(0), h.driver, h.cb);

    expect(h.getAttempts()).toBe(1);
    expect(h.statuses).toEqual(["completed"]);
    expect(h.failedEnds).toEqual([]);
    expect(h.emits.filter(e => ["entry.retry", "turn.complete", "invoke.end", "invoke.failed"].includes(e.type))).toEqual([]);
    expect(h.usageWrites).toEqual([{ input: 245_000, output: 50 }]);
    expect(result._contextHandoff).toEqual(signal);
    expect(result.tokenUsageDelta).toEqual({ input: 245_000, output: 50, cacheRead: 10, cacheWrite: 0 });
    expect(result.tokenUsageComplete).toBe(true);
  });

  it("handleYieldRetry 窄口保险：若带 contextHandoff 进入也不再发 entry.retry 或失败终态", async () => {
    const h = harness();
    const orch = new AgentTurnOrchestrator(createTestLogger());
    const ctx: RouteContext = {
      input: makeInput(0), result: { text: "", contextHandoff: signal }, toolCallCount: 1,
      callbacks: h.cb, driver: h.driver, startTime: Date.now(),
      tokenUsageDelta: { input: 245_000, output: 50 }, tokenUsageComplete: true,
    };
    const retryMethod = (orch as unknown as { handleYieldRetry: (c: RouteContext) => Promise<unknown> }).handleYieldRetry;
    const result = await retryMethod.call(orch, ctx) as { _contextHandoff?: ContextHandoffSignalData };

    expect(result._contextHandoff).toEqual(signal);
    expect(h.statuses).toEqual(["completed"]);
    expect(h.failedEnds).toEqual([]);
    expect(h.emits.filter(e => e.type === "entry.retry")).toEqual([]);
  });
});
