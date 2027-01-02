import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, type AgentChange, type EntryId, type Extension, type HookApi, type SubmissionDraft } from "@earendil-works/pi-durable";
import { DurableSession } from "@frameworks/agent/durable-session";
import { DurableEventStream } from "@frameworks/agent/durable-event-stream";
import { contextHandoffExtension, ContextHandoffStopController, buildContextHandoffResult } from "@frameworks/agent/context-handoff-stop";
import { buildAgentChange } from "@frameworks/agent/durable-agent-change";
import type { LegacyTool } from "@frameworks/agent/durable-tool-registry";
import { createInvokeRegister } from "@frameworks/agent/tool-builder";
import type { Conversation } from "@earendil-works/pi-durable";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { createTestLogger } from "../../helpers/logger";

function toolMsg(id: string) {
  return fauxAssistantMessage([fauxToolCall("fixture_lookup", { i: 0 }, { id })], { stopReason: "toolUse" });
}

function textMsg(text: string, stopReason: "stop" | "length" = "stop") {
  return fauxAssistantMessage([fauxText(text)], { stopReason });
}

type Fixture = {
  session: DurableSession;
  faux: ReturnType<typeof fauxProvider>;
  dir: string;
  executed: number[];
  enqueueFollowUp?: () => void;
  close: () => Promise<void>;
};

async function openFixture(opts: { threshold?: number; resultText?: string; onToolCall?: (n: number) => Promise<void> | void } = {}): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "otter-ctx-handoff-stop-"));
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const executed: number[] = [];
  const lookupTool: LegacyTool = {
    name: "fixture_lookup",
    label: "fixture_lookup",
    description: "lookup fixture",
    parameters: { type: "object", properties: { i: { type: "number" } }, required: ["i"] },
    execute: async (_id, params) => {
      executed.push(Number(params.i));
      await opts.onToolCall?.(executed.length);
      return { content: [{ type: "text" as const, text: opts.resultText ?? "small-ok" }], details: {} };
    },
  };
  const session = await DurableSession.open({
    executionMachines: createTestExecutionMachineRegistry(),
    otterId: "otter-handoff",
    file: path.join(dir, "session.sqlite"),
    models,
    model: faux.getModel(),
    cwd: dir,
    logger: createTestLogger(),
    register: createInvokeRegister(),
    invokeId: "invoke-1",
    context: BACKGROUND_CONTEXT,
    contextHandoffThresholdTokens: opts.threshold,
    tools: { codingTools: [], customTools: [lookupTool] },
  });
  session.updateOptions({ currentInvokeId: "invoke-1", contextHandoffThresholdTokens: opts.threshold });
  return {
    session, faux, dir, executed,
    close: async () => {
      await session.close(BACKGROUND_CONTEXT);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function runPrompt(session: DurableSession, text: string, invokeId: string) {
  session.updateOptions({ currentInvokeId: invokeId });
  const stream = new DurableEventStream(() => {});
  return session.prompt(text, undefined, stream, BACKGROUND_CONTEXT);
}

describe("运行中上下文超阈值工具轮停车（真实 DurableSession + pi-durable）", () => {
  it("工具轮全部完成后超阈值干净停车：工具结果完整配对、无下一次模型请求、信号可取且只消费一次", async () => {
    const f = await openFixture({ threshold: 1000, resultText: "tool-result-complete" });
    try {
      f.faux.setResponses([toolMsg("call-1"), textMsg("SHOULD-NOT-BE-REQUESTED")]);
      // faux 按 prompt 字符数 /4 估算 input tokens：~6000 字符 ≈ 1500 tokens > 阈值 1000。
      await runPrompt(f.session, "do work " + "x".repeat(6000), "invoke-1");

      expect(f.faux.state.callCount).toBe(1);
      expect(f.executed).toEqual([0]);
      const signal = f.session.consumeContextHandoffSignal();
      expect(signal?.threshold).toBe(1000);
      expect(signal?.ctxTokens).toBeGreaterThan(1000);
      expect(f.session.consumeContextHandoffSignal()).toBeUndefined();

      const view = await f.session.rawContext(BACKGROUND_CONTEXT);
      const toolCalls = view.entries.flatMap(e => (e.model ?? []).flatMap(m =>
        m.role === "assistant" ? m.content.filter(b => b.type === "toolCall") : []));
      const toolResults = view.entries.flatMap(e => (e.model ?? []).filter(m => m.role === "toolResult"));
      expect(toolCalls.map(c => c.id)).toEqual(["call-1"]);
      expect(toolResults.map(r => r.role === "toolResult" ? r.toolCallId : "")).toEqual(["call-1"]);
      expect(JSON.stringify(toolResults)).toContain("tool-result-complete");
    } finally {
      await f.close();
    }
  });

  it("未超阈值不停车：继续下一次模型请求正常完成且不产生换世信号", async () => {
    const f = await openFixture({ threshold: 1_000_000 });
    try {
      f.faux.setResponses([toolMsg("call-low"), textMsg("NORMAL-DONE")]);
      await runPrompt(f.session, "small work", "invoke-1");

      expect(f.faux.state.callCount).toBe(2);
      expect(f.session.turnText).toContain("NORMAL-DONE");
      expect(f.session.consumeContextHandoffSignal()).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  it("池化 session 跨 invoke 复位：上轮残留信号不泄漏到新 prompt；省略键保持阈值、显式 undefined 清除阈值", async () => {
    const f = await openFixture({ threshold: 1000 });
    try {
      // Prompt 1：超线置位信号，故意不消费（模拟池内残留信号）。
      f.faux.setResponses([toolMsg("p1-call")]);
      await runPrompt(f.session, "turn 1 " + "x".repeat(6000), "invoke-1");

      // Prompt 2：preparePrompt 清空上轮残留信号，纯文本正常结束，不应带出旧信号。
      f.faux.setResponses([textMsg("TURN2-CLEAN")]);
      await runPrompt(f.session, "turn 2", "invoke-2");
      expect(f.session.consumeContextHandoffSignal()).toBeUndefined();

      // Prompt 3：updateOptions 省略 contextHandoffThresholdTokens 键 → 阈值保持 1000，仍停车。
      f.faux.setResponses([toolMsg("p3-call")]);
      await runPrompt(f.session, "turn 3", "invoke-3");
      expect(f.session.consumeContextHandoffSignal()).toBeDefined();

      // Prompt 4：显式传 undefined（受限档口径）→ 清除阈值，工具轮不再停车，继续模型回答。
      f.faux.setResponses([toolMsg("p4-call"), textMsg("TURN4-NO-STOP")]);
      f.session.updateOptions({ currentInvokeId: "invoke-4", contextHandoffThresholdTokens: undefined });
      await runPrompt(f.session, "turn 4", "invoke-4");
      expect(f.faux.state.callCount).toBe(5);
      expect(f.session.consumeContextHandoffSignal()).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  it("terminate 边界消费排队 followUp 时：follow-on 首个工具轮被短路停车且不丢排队输入与信号", async () => {
    const refs: { submitQueued?: () => Promise<unknown>; session?: DurableSession } = {};
    const f = await openFixture({
      threshold: 1000,
      resultText: "r",
      onToolCall: async (n) => {
        if (n === 1) await refs.submitQueued?.();
        // 第 2 个工具轮把阈值抬到极大：若 follow-on 仍停车，唯一解释是「信号已置位短路」而非重新超阈值。
        if (n === 2) refs.session?.updateOptions({ currentInvokeId: "invoke-1", contextHandoffThresholdTokens: 10_000_000 });
      },
    });
    refs.session = f.session;
    const raw = f.session as unknown as { conversation: { submit: (d: SubmissionDraft, c: Context) => Promise<unknown> } };
    refs.submitQueued = () => raw.conversation.submit({ type: "input", content: "QUEUED-FOLLOWUP-KEEP-ME", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
    try {
      f.faux.setResponses([toolMsg("call-r1"), toolMsg("call-r2"), textMsg("ROUND3-SHOULD-NOT-EXIST")]);
      await runPrompt(f.session, "initial " + "x".repeat(6000), "invoke-1");

      expect(f.faux.state.callCount).toBe(2);
      expect(f.session.consumeContextHandoffSignal()).toBeDefined();
      const view = await f.session.rawContext(BACKGROUND_CONTEXT);
      expect(JSON.stringify(view.entries.map(e => e.model))).toContain("QUEUED-FOLLOWUP-KEEP-ME");
      expect(f.executed).toEqual([0, 0]);
    } finally {
      await f.close();
    }
  });

  it("贴窗 length 超阈值：session.prompt 正常 resolve、lastStopReason=length 可读，由 L2 组装兜底线号", async () => {
    const f = await openFixture({ threshold: 150 });
    try {
      f.faux.setResponses([textMsg("truncated-tail", "length")]);
      await runPrompt(f.session, "long turn " + "x".repeat(1200), "invoke-1");

      const ctxTokens = f.session.ctxTokens;
      expect(f.session.lastStopReason).toBe("length");
      expect(ctxTokens).toBeGreaterThan(150);
      const assembled = buildContextHandoffResult({
        signal: f.session.consumeContextHandoffSignal(),
        lastStopReason: f.session.lastStopReason,
        ctxTokens,
        threshold: 150,
        lockKey: "session:otter-handoff",
      });
      expect(assembled).toEqual({ ctxTokens, threshold: 150, lockKey: "session:otter-handoff" });
    } finally {
      await f.close();
    }
  });
});

describe("ContextHandoffStopController 与信号组装边界", () => {
  const assistantEntryId = "entry-1" as unknown as EntryId;

  it("本轮已含 yield 工具调用时不拦截（正常交棒优先），控制器不置位信号", async () => {
    const ctrl = new ContextHandoffStopController();
    ctrl.setThreshold(100);
    const yieldEntry = {
      model: [{ role: "assistant", content: [{ type: "toolCall", id: "y1", name: "yield", arguments: { to: ["大獭"] } }] }],
    };
    const api = { entry: async () => yieldEntry } as unknown as HookApi;
    const conversation = { context: async () => ({ messages: [] }) } as unknown as Conversation;
    const result = await ctrl.afterTools(assistantEntryId, conversation, 50_000, api, BACKGROUND_CONTEXT);
    expect(result).toBeUndefined();
    expect(ctrl.consumeSignal()).toBeUndefined();
  });

  it("钩子内部抛错被自捕获：调用 onError 并返回 undefined，不置位信号、不向 pi-durable 外抛", async () => {
    const errors: unknown[] = [];
    const ctrl = new ContextHandoffStopController((e) => errors.push(e));
    ctrl.setThreshold(100);
    const boom = new Error("entry-store-boom");
    const api = { entry: async () => { throw boom; } } as unknown as HookApi;
    const conversation = { context: async () => ({ messages: [] }) } as unknown as Conversation;
    const result = await ctrl.afterTools(assistantEntryId, conversation, 50_000, api, BACKGROUND_CONTEXT);
    expect(result).toBeUndefined();
    expect(errors).toEqual([boom]);
    expect(ctrl.consumeSignal()).toBeUndefined();

    // 即使 onError 自身抛错也不外抛
    const ctrl2 = new ContextHandoffStopController(() => { throw new Error("logger-boom"); });
    ctrl2.setThreshold(100);
    await expect(ctrl2.afterTools(assistantEntryId, conversation, 50_000, api, BACKGROUND_CONTEXT)).resolves.toBeUndefined();
  });

  it("信号组装：轮内信号优先于 length；非 length 无信号不触发；受限档 threshold undefined 不触发；lockKey 原样透传", () => {
    const base = { lastStopReason: "length", ctxTokens: 250_000, threshold: 240_000, lockKey: "session:room:c1:o1" };
    expect(buildContextHandoffResult({ ...base, signal: { ctxTokens: 241_111, threshold: 240_000 } })).toEqual({
      ctxTokens: 241_111, threshold: 240_000, lockKey: "session:room:c1:o1",
    });
    expect(buildContextHandoffResult({ ...base, signal: undefined })).toBeDefined();
    expect(buildContextHandoffResult({ ...base, lastStopReason: "stop", signal: undefined })).toBeUndefined();
    expect(buildContextHandoffResult({ ...base, ctxTokens: 240_000, signal: undefined })).toBeUndefined();
    expect(buildContextHandoffResult({ ...base, threshold: undefined, signal: { ctxTokens: 300_000, threshold: 240_000 } })).toBeUndefined();
  });
});

describe("contextHandoffExtension 注册回归", () => {
  it("房间多獭共享 Registry：两只獭的 AgentChange 扩展依次 install 不触发同名 task 重复注册", () => {
    const registry = createRegistry();
    for (const otterId of ["small", "big"]) {
      const change: AgentChange = buildAgentChange({
        options: { room: {} as never, otterId, model: { provider: "faux", id: "faux", contextWindow: 1000 }, tools: { codingTools: [], customTools: [] }, cwd: process.cwd() } as never,
        codingExtension: defineExtension({ name: `otter-coding:${otterId}` }),
        otterExtension: defineExtension({ name: `otter:${otterId}` }),
        codingTools: { tools: [] },
        customTools: [],
        extraTools: [],
      });
      // 与 RoomRuntimeManager.#installActor 完全同构：逐扩展装入共享 Registry
      for (const extension of change.extensions as Extension[]) registry.install(extension);
    }
    expect(registry.snapshot().installed().filter(e => e.name === "context-handoff-stop")).toHaveLength(1);
    expect(registry.snapshot().installed().find(e => e.name === "context-handoff-stop")).toBe(contextHandoffExtension);
  });
});
