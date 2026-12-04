import { describe, expect, it, vi } from "vitest";
import { PiSessionFactory } from "@frameworks/agent/pi-session-factory";
import { SqliteInvokeRepository } from "@frameworks/db/conversation/sqlite-invoke-repository";
import { SqliteOtterRepository } from "@frameworks/db/otter/sqlite-otter-repository";
import { AgentTurnOrchestrator } from "@usecases/conversation/agent-turn-orchestrator/orchestrator";
import type { AttemptDriver, TurnCallbacks, TurnInput } from "@usecases/conversation/agent-turn-orchestrator/types";
import { createTestDb } from "../../../helpers/db";
import { createTestExecutionMachineRegistry } from "../../../helpers/execution-machine";
import { createTestLogger } from "../../../helpers/logger";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {} }) }));

describe("Durable factory → orchestrator → SQLite usage seam", () => {
  it("成功 attempt 的四分量经真实 orchestrator 原子落账，metadata 保留且带语义标记", async () => {
    const db = createTestDb();
    db.prepare("INSERT INTO otters (id, name, type) VALUES ('otter-1', '测试獭', 'big')").run();
    db.prepare("INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', '测试', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z')").run();
    const repo = new SqliteInvokeRepository(db);
    await repo.createInvoke({
      id: "invoke-1", conversationId: "conv-1", otterId: "otter-1", status: "completed",
      triggerEntryId: null, talkingStonePassedTo: null, startedAt: "2026-12-03T00:00:00Z",
      endedAt: "2026-12-03T00:00:01Z", toolCallCount: 0,
      tokenUsageInput: null, tokenUsageOutput: null, tokenUsageCacheRead: null, tokenUsageCacheWrite: null,
      ctxWindowUsed: null, pid: process.pid, metadata: { traceId: "trace-1", model: "test-model" },
    });

    const factory = new PiSessionFactory({
      executionMachines: createTestExecutionMachineRegistry(), db, sessionDir: ":memory:",
      otterToolClient: {} as never, model: null as never, createTools: () => [],
      otterConfigProvider: { getConfig: () => ({ systemPrompt: undefined, otterType: "big", modelAlias: null }), setConfig: () => {}, deleteConfig: () => {} } as never,
      otterRepo: new SqliteOtterRepository(db),
    }, createTestLogger());
    const internals = factory as unknown as {
      activeSessions: Map<string, { abort: () => Promise<void>; toolCallCount: number }>;
      composeInvokePrompt: () => Promise<string>;
      _executeWithSession: (...args: unknown[]) => Promise<{ text: string; tokenUsageDelta?: { input: number; output: number; cacheRead: number; cacheWrite: number } }>;
    };
    internals.composeInvokePrompt = async () => "PROMPT";
    internals.activeSessions.set("otter-1:invoke-1", { abort: async () => {}, toolCallCount: 0 });
    const delta = { input: 50, output: 5, cacheRead: 20, cacheWrite: 3 };
    const session = {
      subscribe: () => () => {}, updateOptions: () => {}, prompt: async () => {}, turnText: "done",
      tokenUsage: delta, configureGuards() {}, abort: async () => {},
      getSessionStats: () => ({ tokens: { input: 150, output: 25, cacheRead: 60, cacheWrite: 5 } }),
      sessionManager: { getBranch: () => [] }, state: {},
    };
    const factoryResult = await internals._executeWithSession("otter-1", "work", undefined, session, "otter-1:invoke-1", {}, { text: "" });

    const input: TurnInput = {
      otterId: "otter-1", conversationId: "conv-1", invokeId: "invoke-1", userMessageContent: "work",
      originalUserMessage: "work", senderId: "user", retryCount: 0, manualRetry: false, attemptStartTime: Date.now(),
    };
    const driver: AttemptDriver = {
      invoke: async () => ({ result: factoryResult, toolCallCount: 0 }),
      abort: () => {}, getInternalAbortReason: () => undefined, isUserAborted: () => false,
    } as AttemptDriver;
    const callbacks = {
      getInvokeById: repo.getInvokeById.bind(repo), updateInvokeStatus: repo.updateInvokeStatus.bind(repo),
      updateInvokeTokenUsage: repo.updateInvokeTokenUsage.bind(repo),
      createInvokeEndEntry: async () => ({ entryId: "end-1", body: "done" }), emitInvokeEnd: () => {},
      recordHealingEvent: async () => undefined, getRecentGuardBounces: async () => 0,
      isSessionCircuitBreakCreated: async () => false, isCircuitBreakerEnabled: () => false,
      sendSystem: async () => ({ id: "sys-1", body: "done", sequenceNum: 1, createdAt: "2026-12-03T00:00:01Z" }),
      getOtterById: async () => null, getPartnerLabel: async () => "搭档", emitEvent: () => {},
      getInvokeCount: async () => 1, logger: createTestLogger(),
    } as unknown as TurnCallbacks;
    await new AgentTurnOrchestrator(createTestLogger()).executeTurn(input, driver, callbacks);

    const saved = await repo.getInvokeById("invoke-1");
    expect(saved).toMatchObject({
      tokenUsageInput: 50, tokenUsageOutput: 5, tokenUsageCacheRead: 20, tokenUsageCacheWrite: 3,
      metadata: { traceId: "trace-1", model: "test-model", tokenUsageSemantics: "turn_delta_v1" },
    });
    db.close();
  });
});
