import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, createProvider, type Api, type Model } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  AssistantEntry, CompactionEntry, CompactionTask, createRegistry, defineExtension, defineTool,
  GenerationTask, Harness, hook, MemoryStorage, ToolResultEntry, UserEntry,
} from "@earendil-works/pi-durable";
import { buildDurableHarnessOptions } from "@frameworks/agent/durable-harness-options";

afterEach(() => vi.unstubAllGlobals());

const model: Model<"anthropic-messages"> = {
  id: "k3-256k", name: "Fake Kimi", provider: "fixture", api: "anthropic-messages",
  baseUrl: "https://budget-fixture.invalid", reasoning: false, input: ["text"], contextWindow: 262_144,
  maxTokens: 16_384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const ctxLimit = model.contextWindow;
const text = (text: string) => ({ type: "text" as const, text });
const user = (content: string) => ({ role: "user" as const, content, timestamp: 0 });
const answer = () => ({
  role: "assistant" as const, content: [text("SETTLED-ANSWER")], timestamp: 0, stopReason: "stop" as const,
  provider: model.provider, api: model.api, model: model.id,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
});
const history = (i: number, size: number) => `OLD-${i}:`.padEnd(size, 'h');
const errorAnswer = () => ({ ...answer(), stopReason: "error" as const, content: [text("ERROR-FINAL")] });
const stuck = (i: number, size: number) => `STUCK-${i}:`.padEnd(size, 's');
const CURRENT = "CURRENT-USER: use every tool result in the answer";
type WireRequest = {
  max_tokens: number;
  thinking?: { type: string; budget_tokens?: number };
  messages: { role: string; content: { type: string; text?: string; id?: string; tool_use_id?: string }[] }[];
  system?: unknown;
  tools?: unknown;
};
type Call = { kind: "summary" | "normal"; body: string; total: number; status: number; request: WireRequest };
type Scenario = { old: number; size: number; resultSize?: number; bytesPerToken?: number; window?: number; maxTokens?: number; rejectSummary?: boolean; expandContinuation?: boolean; expansionBytes?: number; retryContinuation?: boolean; summaryStarted?: () => void; errorTurns?: number; errorSize?: number; forceRounds?: number; userText?: string; thinkingLevel?: string; hookExpandInput?: number; protectedTurn?: { rounds: number; bytes: number } };

function sse(content: { type: string; input?: unknown }[], input: number, useTools: boolean) {
  const events = [
    { type: "message_start", message: { id: "fixture", type: "message", role: "assistant", model: model.id,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: input, output_tokens: 0 } } },
    ...content.flatMap((block, i) => [
      { type: "content_block_start", index: i, content_block: block },
      ...(block.input ? [{ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }] : []),
      { type: "content_block_stop", index: i },
    ]),
    { type: "message_delta", delta: { stop_reason: useTools ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}
function isContinuationRetry(scenario: Scenario, kind: Call["kind"], body: string, previousFailures: number): boolean {
  return scenario.retryContinuation === true && kind === "normal" && body.includes("COMPACTED-CHECKPOINT") && previousFailures === 0;
}
function shouldUseTools(scenario: Scenario, kind: Call["kind"], body: string): boolean {
  if (kind !== "normal" || scenario.resultSize === undefined || body.includes("COMPACTED-CHECKPOINT")) return false;
  return (body.match(/tool_result/g) ?? []).length < (scenario.forceRounds ?? 1) * 5;
}

function installWire(scenario: Scenario, calls: Call[]) {
  let continuationFailures = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, model.baseUrl, "unexpected outbound fetch");
    const body = String(init.body);
    const request = JSON.parse(body) as WireRequest;
    const kind = body.includes("structured context checkpoint summary") ? "summary" : "normal";
    const input = Math.ceil(new TextEncoder().encode(body).length / (scenario.bytesPerToken ?? 3));
    const total = input + request.max_tokens;
    const invalidThinking = request.thinking?.budget_tokens !== undefined && request.max_tokens <= request.thinking.budget_tokens;
    let status = total > (scenario.window ?? ctxLimit) || invalidThinking || (kind === "summary" && scenario.rejectSummary) ? 400 : 200;
    if (isContinuationRetry(scenario, kind, body, continuationFailures)) {
      continuationFailures++;
      status = 500;
    }
    calls.push({ kind, body, total, status, request });
    if (kind === "summary" && scenario.summaryStarted) {
      assert.ok(init.signal);
      scenario.summaryStarted();
      await new Promise<void>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    }
    if (status !== 200) return Response.json({ type: "error", error: {
      type: status === 400 ? "invalid_request_error" : "api_error",
      message: status === 400 ? (invalidThinking ? `thinking.budget_tokens must be less than max_tokens` : `Your request exceeded model token limit: ${scenario.window ?? ctxLimit}`) : "temporary fixture failure",
    } }, { status });
    const useTools = shouldUseTools(scenario, kind, body);
    const content = useTools ? Array.from({ length: 5 }, (_, i) => ({ type: "tool_use", id: `toolu_${i}`,
      name: "fixture_lookup", input: { i } })) : [text(kind === "summary" ? "COMPACTED-CHECKPOINT" : "actual answer")];
    return sse(content, input, useTools);
  });
}

function extraInputHooks(scenario: Scenario) {
  if (scenario.hookExpandInput === undefined) return [];
  const count = scenario.hookExpandInput;
  return [hook(GenerationTask, {
    beforeRequest({ messages }) {
      let injected = false;
      return { messages: messages.map(message => {
        if (injected || message.role !== "user") return message;
        injected = true;
        const extraText = "x".repeat(count);
        const content = typeof message.content === "string" ? message.content + extraText
          : [...(Array.isArray(message.content) ? message.content : []), text(extraText)];
        return { ...message, content };
      }) };
    },
  })];
}

function fixtureModels(wire: Model<Api>) {
  const models = createModels();
  const api = wire.api === "openai-responses" ? openAIResponsesApi() : anthropicMessagesApi();
  models.setProvider(createProvider({ id: wire.provider, models: [wire], baseUrl: wire.baseUrl,
    api, auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "not-a-key" }, source: "fixture" }) } } }));
  return models;
}

async function run(scenario: Scenario, cancelSummary = false) {
  const summaryStarted = new Promise<void>(resolve => { if (cancelSummary) scenario = { ...scenario, summaryStarted: resolve }; });
  const calls: Call[] = [];
  installWire(scenario, calls);
  const wire = { ...model, contextWindow: scenario.window ?? ctxLimit, maxTokens: scenario.maxTokens ?? model.maxTokens,
    ...(scenario.thinkingLevel && scenario.thinkingLevel !== "off" ? { reasoning: true } : {}) };
  const models = fixtureModels(wire);
  const registry = createRegistry();
  const reasons: string[] = [];
  const executed: number[] = [];
  const fixture = defineExtension({ name: "budget-fixture", hooks: [hook(CompactionTask, {
    beforeCompact({ reason }) { reasons.push(reason); },
  }), ...extraInputHooks(scenario), ...(scenario.expandContinuation || scenario.expansionBytes !== undefined ? [hook(GenerationTask, {
    beforeProviderRequest({ payload }) {
      if (!JSON.stringify(payload).includes("COMPACTED-CHECKPOINT")) return undefined;
      return { payload: { ...(payload as object), fixtureExpansion: "x".repeat(scenario.expansionBytes ?? 200_000) } };
    },
  })] : [])], sections: [{ key: "fixture-context", render: () => "ACTIVE-SYSTEM@@" }], tools: [defineTool({ name: "fixture_lookup", description: "Return a synthetic result",
    outputLimits: { maxBytes: 180_000 },
    parameters: { type: "object", properties: { i: { type: "number" } }, required: ["i"] },
    execute: async (params) => {
      const i = Number((params as { i: number }).i);
      executed.push(i);
      return { output: [text(`RESULT-${i}:`.padEnd(scenario.resultSize ?? 100, "z"))] };
    },
  })] });
  registry.install(fixture);
  const options = buildDurableHarnessOptions({ model: wire, models, registry, cwd: process.cwd(), onCwd: () => {} });
  const harness = await Harness.open(new MemoryStorage(), options, ctx);
  try {
    const conv = await harness.root(ctx, { agent: { extensions: [fixture], model: { provider: wire.provider, modelId: wire.id }, thinkingLevel: (scenario.thinkingLevel ?? "off") as "off" | "low" | "medium" | "high" } });
    await conv.commit(async (tx) => {
      for (let i = 0; i < scenario.old; i++) {
        await tx.appendEntry(conv.id, { kind: UserEntry.kind, model: [user(history(i, scenario.size))] });
        await tx.appendEntry(conv.id, { kind: AssistantEntry.kind, model: [answer()] });
      }
      // Error-final turns never count as answered, so the pending span grows past the window: the wedge.
      for (let i = 0; i < (scenario.errorTurns ?? 0); i++) {
        await tx.appendEntry(conv.id, { kind: UserEntry.kind, model: [user(stuck(i, scenario.errorSize ?? scenario.size))] });
        await tx.appendEntry(conv.id, { kind: AssistantEntry.kind, model: [errorAnswer()] });
      }
      if (scenario.protectedTurn) {
        await tx.appendEntry(conv.id, { kind: UserEntry.kind, model: [user(CURRENT)] });
        for (let i = 0; i < scenario.protectedTurn.rounds; i++) {
          const id = `seed_call_${i}`;
          await tx.appendEntry(conv.id, { kind: AssistantEntry.kind, model: [{ ...answer(), stopReason: "toolUse",
            content: [{ type: "toolCall", id, name: "fixture_lookup", arguments: { i } }] }] });
          await tx.appendEntry(conv.id, { kind: ToolResultEntry.kind, model: [{ role: "toolResult", toolCallId: id,
            toolName: "fixture_lookup", content: [text(`SEEDED-${i}:`.padEnd(scenario.protectedTurn.bytes, "z"))],
            isError: false, timestamp: i }] });
        }
      }
    }, ctx);
    const inputText = scenario.userText ?? CURRENT;
    const sub = await conv.submit(scenario.protectedTurn ? { type: "continue" } : { type: "input", content: inputText }, ctx);
    const settledWait = sub.wait(ctx);
    if (cancelSummary) {
      const started = await Promise.race([summaryStarted.then(() => true), settledWait.then(() => false)]);
      assert.ok(started, "expected an in-flight summary before abort");
      await conv.abort(ctx);
    }
    const settled = await settledWait;
    const active = await conv.context(ctx);
    const archive = (await conv.entries({ order: "ascending" }, (scenario.old + (scenario.errorTurns ?? 0)) * 2 + 30, undefined, ctx)).items;
    const archivedUsers = archive.filter(UserEntry.is);
    const stuckTurns = scenario.errorTurns ?? 0;
    assert.equal(archivedUsers.length, scenario.old + stuckTurns + 1);
    for (const [i, entry] of archivedUsers.entries()) {
      const original = i === scenario.old + stuckTurns ? inputText
        : i >= scenario.old ? stuck(i - scenario.old, scenario.errorSize ?? scenario.size)
        : history(i, scenario.size);
      assert.ok(entry.model?.some(m => m.role === "user" && JSON.stringify(m.content).includes(original)), `input ${i} preserved`);
    }
    const summaryCount = active.entries.filter(CompactionEntry.is).length;


    const results = archive.filter(ToolResultEntry.is).length;
    if (process.env.OTTER_COMPACTION_TEST_TRACE === "1") {
      console.info(JSON.stringify({ scenario, cancelSummary, reasons, status: settled.status, detail: settled.detail, summaryCount, results, executed,
        requests: calls.map(c => ({ kind: c.kind, status: c.status, total: c.total, output: c.request.max_tokens,
          bytes: new TextEncoder().encode(c.body).length, old: c.body.match(/OLD-\d+:/g)?.length ?? 0,
          current: c.body.includes(CURRENT), trimmed: c.body.includes("Earlier settled history omitted") })) }));
    }
    return { settled, reasons, executed, calls, summaryCount, results };
  } finally {
    await harness.close(ctx);
  }
}

const shape = (result: Awaited<ReturnType<typeof run>>) => result.calls.map(call => `${call.kind}:${call.status}`);
function expectIntactToolRound(result: Awaited<ReturnType<typeof run>>) {
  expect([...result.executed].sort()).toEqual([0, 1, 2, 3, 4]);
  expect(result.results).toBe(5);
  const follow = result.calls.at(-1)!;
  expect(follow.kind).toBe("normal");
  expect(follow.body).toContain(CURRENT);
  const blocks = follow.request.messages.flatMap(m => m.content);
  const ids = blocks.filter(block => block.type === "tool_use").map(block => block.id);
  expect(ids).toEqual(Array.from({ length: 5 }, (_, i) => `toolu_${i}`));
  expect(blocks.filter(block => block.type === "tool_result").map(block => block.tool_use_id)).toEqual(ids);
  expect(follow.body).not.toContain("missing_result");
  for (let i = 0; i < 5; i++) expect(follow.body).toContain(`RESULT-${i}:`);
}

describe("SDK compaction request budget", () => {
  it("trims the threshold summary once, then keeps only a bounded settled suffix and the whole current tool round", async () => {
    const result = await run({ old: 61, size: 10_000, resultSize: 30_000 });
    expect(result.reasons).toEqual(["threshold"]);
    expect(shape(result)).toEqual(["normal:200", "summary:200", "normal:200"]);
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(1);
    expectIntactToolRound(result);
    const summary = result.calls[1];
    expect(summary.total).toBeLessThanOrEqual(ctxLimit);
    expect(summary.body).toContain("Earlier settled history omitted");
    expect(summary.body).not.toContain(CURRENT);
    expect(summary.body).not.toContain("RESULT-0:");
    const post = result.calls[2];
    expect(post.body).toContain("COMPACTED-CHECKPOINT");
    expect(post.body).toContain("ACTIVE-SYSTEM@@");
    expect(post.body.match(/OLD-\d+:/g)).toHaveLength(4);
  });

  it("preserves the active tool turn through a real supplier-shaped overflow after the first request", async () => {
    const result = await run({ old: 32, size: 10_000, resultSize: 22_000, window: 262_144, bytesPerToken: 1.7 });
    expect(result.reasons).toEqual(["overflow"]);
    expect(shape(result)).toEqual(["normal:200", "normal:400", "summary:200", "normal:200"]);
    expect(result.settled.status).toBe("done");
    expectIntactToolRound(result);
    expect(result.calls.at(-1)?.body).not.toMatch(/OLD-\d+:/);
  });

  it("a new user input supersedes earlier unanswered turns, so ordinary compaction unwedges error-final stacks", async () => {
    const result = await run({ old: 4, size: 2_000, errorTurns: 60, errorSize: 20_000 });
    // Only the latest turn is protected now; the 800KB stuck mass is ordinary compactable history.
    expect(result.reasons).toEqual(["threshold"]);
    expect(shape(result)).toEqual(["summary:200", "normal:200"]);
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(1);
    expect(result.calls[0].body).toContain("Earlier settled history omitted");
    const post = result.calls[1];
    expect(post.body).toContain("COMPACTED-CHECKPOINT");
    expect(post.body).toContain("ACTIVE-SYSTEM@@");
    expect(post.body).toContain(CURRENT);
    expect(post.body.match(/STUCK-\d+:/g)!.length).toBeLessThanOrEqual(8);
  });

  it("salvage-compacts when the latest turn alone grows past the window, then answers", async () => {
    // One unanswered turn of three tool rounds ≈ 900KB: a new input cannot shrink it, so the cut crosses the turn.
    const result = await run({ old: 2, size: 1_000, resultSize: 60_000, forceRounds: 3 });
    expect(result.reasons).toEqual(["overflow"]);
    expect(shape(result)).toEqual(["normal:200", "normal:200", "normal:200", "summary:200", "normal:200"]);
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(1);
    const post = result.calls[4];
    // The turn's earlier rounds are summarized (tool results capped there); the final round continues verbatim.
    expect(post.body).toContain("COMPACTED-CHECKPOINT");
    expect(post.body.match(/toolu_/g)!.length).toBeGreaterThan(0);
  });

  it("does not issue a second request or write a compaction head when the tool turn alone is over budget", async () => {
    const result = await run({ old: 1, size: 1_000, resultSize: 160_000 });
    expect(shape(result)).toEqual(["normal:200"]);
    expect(result.settled).toMatchObject({ status: "unanswered", reason: "model_error", detail: expect.stringContaining("[context-budget]") });
    expect(result.summaryCount).toBe(0);
    expect(result.results).toBe(5);
    expect([...result.executed].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it("does not split or retry a supplier summary budget rejection and leaves the tool turn intact", async () => {
    const result = await run({ old: 61, size: 10_000, resultSize: 30_000, rejectSummary: true });
    expect(shape(result)).toEqual(["normal:200", "summary:400"]);
    expect(result.settled.status).toBe("unanswered");
    expect(result.summaryCount).toBe(0);
    expect(result.results).toBe(5);
    expect([...result.executed].sort()).toEqual([0, 1, 2, 3, 4]);
  });
  it.each([false, true])("rejects an unsalvageable continuation at preflight without spending a summary or committing a head (hook expansion=%s)", async expandContinuation => {
    const result = await run({ old: 40, size: 10_000, resultSize: 123_000, maxTokens: 64_000, expandContinuation });
    expect(shape(result)).toEqual(["normal:200"]);
    expect(result.settled).toMatchObject({ status: "unanswered", reason: "model_error", detail: expect.stringContaining("[context-budget]") });
    expect(result.summaryCount).toBe(0);
    expect(result.results).toBe(5);
    expect([...result.executed].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it("still rejects a hook-expanded candidate at the final payload gate after a summary", async () => {
    const result = await run({
      old: 60, size: 20_000, maxTokens: 64_000, expansionBytes: 600_000, protectedTurn: { rounds: 2, bytes: 30_000 },
    });
    expect(shape(result)).toEqual(["summary:200"]);
    expect(result.settled).toMatchObject({ status: "unanswered", reason: "model_error",
      detail: expect.stringContaining("prepared provider request exceeds the context window estimate") });
    expect(result.summaryCount).toBe(0);
    expect(result.results).toBe(2);
  });

  it("salvages a large pending tool span when the request carries the model default maxTokens", async () => {
    const result = await run({
      old: 40, size: 10_000, maxTokens: 128_000,
      protectedTurn: { rounds: 14, bytes: 36_000 },
    });
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(1);
    expect(result.calls.at(-1)?.body).toContain("COMPACTED-CHECKPOINT");
    expect(result.calls.at(-1)?.request.max_tokens).toBe(128_000);
  });

  it("shrinks the planning reserve with pi-ai's input-aware output clamp when model maxTokens equals the window", async () => {
    const result = await run({ old: 0, size: 0, maxTokens: 262_144 });
    expect(shape(result)).toEqual(["normal:200"]);
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(0);
    expect(result.calls[0].request.max_tokens).toBeGreaterThan(0);
    expect(result.calls[0].request.max_tokens).toBeLessThan(262_144);
    expect(Math.ceil(Buffer.byteLength(result.calls[0].body) / 2.8) + 512 + result.calls[0].request.max_tokens).toBeLessThanOrEqual(ctxLimit);
  });

  it.each([50_000, 52_000, 54_000])("does not preflight-reject a %d-byte ASCII input accepted by pi-ai clamp and the final budget", async extraLength => {
    const result = await run({ old: 0, size: 0, maxTokens: 262_144, userText: `${CURRENT} ${"r".repeat(extraLength)}` });
    expect(shape(result)).toEqual(["normal:200"]);
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(0);
    expect(result.calls[0].request.max_tokens).toBeGreaterThan(0);
    expect(result.calls[0].request.max_tokens).toBeLessThan(262_144);
    expect(Math.ceil(Buffer.byteLength(result.calls[0].body) / 2.8) + 512 + result.calls[0].request.max_tokens).toBeLessThanOrEqual(ctxLimit);
  });

  it("caps an unsalvageable 630k-character input to its fitting wire budget and verifies it before sending", async () => {
    const result = await run({ old: 0, size: 0, maxTokens: 262_144, userText: `${CURRENT} ${"r".repeat(630_000)}` });
    expect(shape(result)).toEqual(["normal:200"]);
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(0);
    expect(result.calls[0].request.max_tokens).toBeGreaterThan(0);
    expect(result.calls[0].request.max_tokens).toBeLessThan(262_144);
    expect(Math.ceil(Buffer.byteLength(result.calls[0].body) / 2.8) + 512 + result.calls[0].request.max_tokens).toBeLessThanOrEqual(ctxLimit);
  });

  it("rejects a 700k-character protected input locally without sending a request", async () => {
    const result = await run({ old: 0, size: 0, maxTokens: 262_144, userText: `${CURRENT} ${"r".repeat(700_000)}` });
    expect(shape(result)).toEqual([]);
    expect(result.settled).toMatchObject({ status: "unanswered", reason: "model_error", detail: expect.stringContaining("[context-budget]") });
    expect(result.summaryCount).toBe(0);
  });

  it("keeps explicit thinking budget below max_tokens on an exempted 630k-character input", async () => {
    const result = await run({ old: 0, size: 0, maxTokens: 262_144, thinkingLevel: "high", userText: `${CURRENT} ${"r".repeat(630_000)}` });
    expect(shape(result)).toEqual(["normal:200"]);
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(0);
    const request = result.calls[0].request;
    expect(request.thinking?.budget_tokens).toBeDefined();
    expect(request.thinking!.budget_tokens!).toBeLessThan(request.max_tokens);
    expect(Math.ceil(Buffer.byteLength(result.calls[0].body) / 2.8) + 512 + request.max_tokens).toBeLessThanOrEqual(ctxLimit);
  });

  it("keeps explicit thinking budget legal or rejects locally without requests when a request hook expands input", async () => {
    const result = await run({ old: 0, size: 0, maxTokens: 262_144, thinkingLevel: "high", hookExpandInput: 90_000, userText: `${CURRENT} ${"r".repeat(630_000)}` });
    for (const call of result.calls) {
      expect(call.status).toBe(200);
      expect(call.request.thinking!.budget_tokens!).toBeLessThan(call.request.max_tokens);
      expect(Math.ceil(Buffer.byteLength(call.body) / 2.8) + 512 + call.request.max_tokens).toBeLessThanOrEqual(ctxLimit);
    }
    if (result.calls.length === 0) {
      expect(result.settled).toMatchObject({ status: "unanswered", reason: "model_error", detail: expect.stringContaining("[context-budget]") });
    } else {
      expect(result.settled.status).toBe("done");
    }
  });

  it("reuses an already committed candidate after a transient continuation failure", { timeout: 20_000 }, async () => {
    const result = await run({ old: 61, size: 10_000, resultSize: 30_000, retryContinuation: true });
    expect(shape(result)).toEqual(["normal:200", "summary:200", "normal:500", "normal:200"]);
    expect(result.settled.status).toBe("done");
    expect(result.summaryCount).toBe(1);
    expectIntactToolRound(result);
  });

  it("does not replay tools or place a head when the in-flight summary is cancelled", async () => {
    const result = await run({ old: 61, size: 10_000, resultSize: 30_000 }, true);
    expect(result.calls.map(call => call.kind)).toEqual(["normal", "summary"]);
    expect(result.settled.status).toBe("unanswered");
    expect(result.summaryCount).toBe(0);
    expect(result.results).toBe(5);
    expect([...result.executed].sort()).toEqual([0, 1, 2, 3, 4]);
  });
});

async function runOrdinaryImage(api: "anthropic-messages" | "openai-responses") {
  const wire = { ...model, id: `image-${api}`, api, input: ["text", "image"] } as Model<Api>;
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/wAAAAASUVORK5CYII=";
  const image = Buffer.concat([Buffer.from(pixel, "base64"), Buffer.alloc(900_000, 1)]).toString("base64");
  const bodies: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, wire.baseUrl);
    const body = String(init.body);
    bodies.push(body);
    if (api === "anthropic-messages") return sse([text("actual answer")], 1, false);
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { id: "msg", type: "message", role: "assistant", content: [] } },
      { type: "response.content_part.added", item_id: "msg", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } },
      { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "actual answer" },
      { type: "response.completed", response: { id: "resp", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  const models = fixtureModels(wire);
  const options = buildDurableHarnessOptions({ models, model: wire, registry: createRegistry(), cwd: process.cwd(), onCwd: () => {} });
  const harness = await Harness.open(new MemoryStorage(), options, ctx);
  try {
    const conv = await harness.root(ctx, { agent: { model: { provider: wire.provider, modelId: wire.id }, thinkingLevel: "off" } });
    const sub = await conv.submit({ type: "input", content: [text("ORDINARY-IMAGE@@"), { type: "image", data: image, mimeType: "image/png" }] }, ctx);
    const settled = await sub.wait(ctx);
    return { settled, bodies, image };
  } finally {
    await harness.close(ctx);
  }
}

it.each(["anthropic-messages", "openai-responses"] as const)("keeps an ordinary image first request intact through %s", async api => {
  const { settled, bodies, image } = await runOrdinaryImage(api);
  expect(settled).toMatchObject({ status: "done" });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("ORDINARY-IMAGE@@");
  expect(bodies[0]).toContain(image);
  expect(bodies[0]).toContain(api === "anthropic-messages" ? '"type":"base64"' : '"type":"input_image"');
});
