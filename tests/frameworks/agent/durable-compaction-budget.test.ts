import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { Harness, MemoryStorage, createRegistry, defineExtension, hook, CompactionTask, CompactionEntry, UserEntry } from "@earendil-works/pi-durable";
import { buildDurableHarnessOptions } from "@frameworks/agent/durable-harness-options";

afterEach(() => vi.unstubAllGlobals());

const contextWindow = 262144;
const model: Model<"anthropic-messages"> = { id: 'k3-256k', name: 'Fake Kimi', provider: 'kimi-256k', api: 'anthropic-messages',
  baseUrl: 'https://budget-fixture.invalid', reasoning: false, input: ['text'], contextWindow, maxTokens: 16384,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const recognizable = 'Your request exceeded model token limit: 262144';
type WireCall = { kind: string; total: number; status: number; latest: boolean; carried: boolean; rawSegment?: string; input: number };
type FixtureOptions = {
  failSecondSegment?: boolean;
  contextWindow?: number;
  bytesPerToken?: number;
  bedrockMetadata?: boolean;
  overflowEverySummary?: boolean;
  cancelOnSecondSegment?: boolean;
};
type Capture = FixtureOptions & { calls: WireCall[]; onSecondSegment?: () => void };
async function waitForAbort(signal: AbortSignal | null | undefined) {
  assert.ok(signal);
  signal.throwIfAborted();
  await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}
function blockSecondSegment(capture: Capture, call: WireCall, signal: AbortSignal | null | undefined) {
  if (call.kind !== "summary") return undefined;
  const sequence = capture.calls.filter(item => item.kind === "summary").length;
  if (sequence === 2 && capture.onSecondSegment) {
    capture.onSecondSegment();
    return waitForAbort(signal);
  }
  return undefined;
}
function summarySegment(prompt: string, carried: boolean) {
  const transcript = prompt.split("<conversation>\n", 2)[1].split("\n</conversation>", 1)[0];
  return carried ? transcript.split("</summary>\n\n", 2)[1] : transcript;
}
// Budget the actual wire request: blocks, framing, tools and output. Not a real tokenizer.
function measureWire(body: {
  system?: WireBlock[] | string;
  messages: { content: WireBlock[] | string }[];
  tools?: unknown[];
  max_tokens: number;
}, bytesPerToken: number) {
  const count = (text: string) => Math.ceil(new TextEncoder().encode(text).length / bytesPerToken);
  const blocks = (content: WireBlock[] | string | undefined): number => typeof content === "string" ? count(content) :
    (content ?? []).reduce((n, block) => n + 3 + count(block.type === "text" ? block.text : JSON.stringify(block)), 0);
  const input = blocks(body.system) + body.messages.reduce((n, message) => n + 4 + blocks(message.content), 0) +
    (body.tools?.length ? count(JSON.stringify(body.tools)) : 0);
  return { count, input, total: input + body.max_tokens };
}
type WireBlock = { type: string; text: string };
function requestError(capture: Capture, kind: string, total: number) {
  if (kind === "summary" && capture.failSecondSegment && capture.calls.filter(call => call.kind === "summary").length === 1) {
    return "fixture rejected second segment";
  }
  if (total <= (capture.contextWindow ?? contextWindow) && !(kind === "summary" && capture.overflowEverySummary)) return undefined;
  return kind === "summary" ? "Your request exceeded k3-256k model token limit: 262144" : recognizable;
}
function budgetFetch(capture: Capture): typeof fetch {
  return async (url, init) => {
    assert.equal(new URL(typeof url === "string" || url instanceof URL ? url : url.url).origin, model.baseUrl, 'unexpected fetch (blocked)');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, model.id);
    assert.ok(Number.isInteger(body.max_tokens) && body.max_tokens > 0);
    const { count, input, total } = measureWire(body, capture.bytesPerToken ?? 3);
    const messages = JSON.stringify(body.messages);
    const kind = messages.includes('<conversation>\\n') && messages.includes('structured context checkpoint summary') ? 'summary' : 'normal';
    const error = requestError(capture, kind, total);
    const status = error ? 400 : 200;
    const carried = kind === "summary" && messages.includes("<summary>\\nsynthetic checkpoint");
    const rawSegment = kind === "summary" ? summarySegment(body.messages[0].content[0].text, carried) : undefined;
    const call = { kind, total, status, latest: messages.includes("CURRENT-TURN:"), carried, rawSegment, input };
    capture.calls.push(call);
    await blockSecondSegment(capture, call, init?.signal);
    if (error) return Response.json({ type: "error", error: { type: "invalid_request_error", message: error } }, { status });
    const text = kind === 'summary' ? 'synthetic checkpoint' : 'synthetic answer';
    const events = [
      { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: input, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: count(text) } },
      { type: 'message_stop' },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  };
}

const user = (text: string) => ({ role: 'user' as const, content: text, timestamp: 1 });
// Distinct old messages; no usage measurement, so the SDK independently estimates its threshold from text.
const historyText = (i: number) => `HIST-${String(i).padStart(3,'0')}:`.padEnd(10000, 'h');
const largePrefixText = (i: number) => i === 0 ? `HIST-000:${"🦦".repeat(200_000)}` : historyText(i);
function mockBedrockMetadata(models: ReturnType<typeof createModels>, wireModel: typeof model) {
  const getModel = models.getModel.bind(models);
  // SDK budget sees the real GPT-OSS on Bedrock metadata; requests still use the wire fixture.
  models.getModel = (provider, id) => provider === wireModel.provider && id === wireModel.id
    ? { ...wireModel, id: "openai.gpt-oss-120b", name: "GPT OSS 120B", api: "bedrock-converse-stream", reasoning: true, maxTokens: 131072 }
    : getModel(provider, id);
  const complete = models.completeSimple.bind(models);
  const stream = models.streamSimple.bind(models);
  models.completeSimple = (_model, context, options) => complete(wireModel, context, { ...options, reasoning: undefined });
  models.streamSimple = (_model, context, options) => stream(wireModel, context, { ...options, reasoning: undefined });
}
async function run(oldCount: number, currentSize: number, fixture: FixtureOptions = {}, source = historyText) {
  const capture: Capture = { calls: [], ...fixture };
  const second = new Promise<void>(resolve => { if (fixture.cancelOnSecondSegment) capture.onSecondSegment = resolve; });
  const wireModel = { ...model, contextWindow: fixture.contextWindow ?? contextWindow };
  vi.stubGlobal("fetch", budgetFetch(capture));
  const models = createModels();
  models.setProvider(createProvider({ id: model.provider, models: [wireModel], baseUrl: model.baseUrl,
    api: anthropicMessagesApi(), auth: { apiKey: { name: 'fixture', resolve: async () => ({ auth: { apiKey: 'fixture-not-a-key' }, source: 'fixture' }) } } }));
  if (fixture.bedrockMetadata) mockBedrockMetadata(models, wireModel);
  const registry = createRegistry();
  const reasons: string[] = [];
  registry.install(defineExtension({ name: "observe-only", hooks: [hook(CompactionTask, {
    beforeCompact({ reason }) { reasons.push(reason); },
  })] }));
  const options = buildDurableHarnessOptions({ model: wireModel, models, registry, cwd: process.cwd(), onCwd: () => {} });
  const harness = await Harness.open(new MemoryStorage(), options, ctx);
  try {
    const conv = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id }, thinkingLevel: fixture.bedrockMetadata ? 'low' : 'off' } });
    await conv.commit(async (tx) => {
      for (let i = 0; i < oldCount; i++) await tx.appendEntry(conv.id, { kind: UserEntry.kind, model: [user(source(i))] });
    }, ctx);
    const current = 'CURRENT-TURN:'.padEnd(currentSize, 'c');
    const submission = await conv.submit({ type: 'input', content: current }, ctx);
    const settledPromise = submission.wait(ctx);
    if (fixture.cancelOnSecondSegment) {
      const started = await Promise.race([second.then(() => true), settledPromise.then(() => false)]);
      assert.ok(started, "second segment must be in flight before cancellation");
      await conv.abort(ctx);
    }
    const settled = await settledPromise;
    const active = await conv.context(ctx);
    const archive = (await conv.entries({ order: 'ascending' }, oldCount + 10, undefined, ctx)).items;
    const summaryCount = active.entries.filter(CompactionEntry.is).length;
    const archivedUsers = archive.filter(UserEntry.is);
    assert.equal(archivedUsers.length, oldCount + 1, 'old entries and current user entry must stay archived');
    for (const [i, entry] of archivedUsers.entries()) {
      const text = i === oldCount ? current : source(i);
      assert.ok(entry.model?.some(m => m.role === 'user' && JSON.stringify(m.content).includes(text)), `archived user entry ${i} intact`);
    }
    assert.ok(active.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(current)), 'current user turn must be kept verbatim');
    if (settled.status === 'unanswered') {
      assert.equal(summaryCount, 0, 'rejected summary may not advance the head');
      assert.equal(active.entries.filter(UserEntry.is).length, oldCount + 1, 'failed compaction must retain old active history');
    }
    return { reasons, calls: capture.calls, summaryCount, status: settled.status, usage: await harness.usage(ctx) };
  } finally {
    await harness.close(ctx);
  }
}

function shape({ calls }: Awaited<ReturnType<typeof run>>) {
  return calls.map(({ kind, status }) => `${kind}:${status}`);
}

function expectCoverage(result: Awaited<ReturnType<typeof run>>, count: number, source = historyText) {
  const summaries = result.calls.filter(call => call.kind === "summary" && call.status === 200);
  const expected = Array.from({ length: count }, (_, i) => `[User]: ${source(i)}`).join("\n\n");
  assert.ok(summaries.map(call => call.rawSegment).join("") === expected, "all source text is covered exactly once in order");
  expect(summaries.map(call => call.carried)).toEqual([false, ...summaries.slice(1).map(() => true)]);
  expect(summaries.every(call => call.total <= contextWindow && !call.latest)).toBe(true);
}

describe("SDK compaction request budget", () => {
  it("splits an oversized threshold compaction and answers the current turn", async () => {
    const result = await run(83, 40_000);
    expect(result.reasons).toEqual(["threshold"]);
    expect(shape(result)).toEqual(["summary:200", "summary:200", "normal:200"]);
    expectCoverage(result, 80);
    expect(result.calls.at(-1)?.latest).toBe(true);
    expect(result.status).toBe("done");
    expect(result.summaryCount).toBe(1);
  });

  it("uses the same split path for ordinary context overflow recovery", async () => {
    const result = await run(83, 1_000);
    expect(result.reasons).toEqual(["overflow"]);
    expect(shape(result)).toEqual(["normal:400", "summary:200", "summary:200", "normal:200"]);
    expectCoverage(result, 76);
    expect(result.calls.at(-1)?.latest).toBe(true);
    expect(result.status).toBe("done");
    expect(result.summaryCount).toBe(1);
  });

  it("keeps the original single request when the summary fits", async () => {
    const result = await run(74, 130_000);
    expect(result.reasons).toEqual(["threshold"]);
    expect(shape(result)).toEqual(["summary:200", "normal:200"]);
    expect(result.status).toBe("done");
    expect(result.summaryCount).toBe(1);
  });

  it("preserves every code point when one history entry alone exceeds the summary budget", async () => {
    const result = await run(83, 40_000, {}, largePrefixText);
    expect(result.reasons).toEqual(["threshold"]);
    expect(shape(result)).toEqual(["summary:200", "summary:200", "summary:200", "normal:200"]);
    expectCoverage(result, 80, largePrefixText);
    expect(result.status).toBe("done");
    expect(result.summaryCount).toBe(1);
  });

  it("does not place any summary when a later segment fails", async () => {
    const result = await run(83, 40_000, { failSecondSegment: true });
    expect(shape(result)).toEqual(["summary:200", "summary:400"]);
    expect(result.status).toBe("unanswered");
    expect(result.summaryCount).toBe(0);
  });

  it("does not reserve an entire Bedrock GPT-OSS window for the output", async () => {
    const result = await run(33, 105_000, { contextWindow: 131072, bedrockMetadata: true });
    expect(result.reasons).toEqual(["threshold"]);
    expect(shape(result)).toEqual(["summary:200", "normal:200"]);
    expect(result.status).toBe("done");
  });

  it("recovers from a supplier context rejection and covers exactly the original source", async () => {
    const result = await run(83, 40_000, { bytesPerToken: 2.9 });
    expect(shape(result)).toEqual(["summary:400", "summary:200", "summary:200", "summary:200", "normal:200"]);
    expect(result.calls[1].rawSegment?.length).toBeLessThan(result.calls[0].rawSegment!.length);
    expectCoverage(result, 80);
    expect(result.summaryCount).toBe(1);
  });

  it("stops after three unsuccessful rebudgets without placing a summary", async () => {
    const result = await run(83, 40_000, { overflowEverySummary: true });
    expect(shape(result)).toEqual(Array(4).fill("summary:400"));
    for (let i = 1; i < result.calls.length; i++) {
      expect(result.calls[i].rawSegment?.length).toBeLessThan(result.calls[i - 1].rawSegment!.length);
    }
    expect(result.status).toBe("unanswered");
    expect(result.summaryCount).toBe(0);
  });

  it("records first-segment usage even when the second is cancelled", async () => {
    const result = await run(83, 40_000, { cancelOnSecondSegment: true });
    expect(result.calls.map(call => call.kind)).toEqual(["summary", "summary"]);
    expect(result.status).toBe("unanswered");
    expect(result.summaryCount).toBe(0);
    const usage = result.usage.models[`${model.provider}/${model.id}`];
    expect(usage?.input).toBe(result.calls[0].input);
    expect(usage?.output).toBe(Math.ceil("synthetic checkpoint".length / 3));
  });
});
