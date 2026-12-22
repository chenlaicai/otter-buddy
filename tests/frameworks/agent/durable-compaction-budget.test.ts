import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import {
  AssistantEntry, CompactionEntry, CompactionTask, createRegistry, defineExtension, defineTool,
  Harness, hook, MemoryStorage, ToolResultEntry, UserEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { resetForGeneration } from "@frameworks/agent/durable-session-lifecycle";
import { readDurableActiveSessionEntries } from "@frameworks/agent/durable-slice-source";
import { buildMessageWithContext } from "@frameworks/agent/session-helpers";
import { assembleHandoffArchive, buildMechanicalArchive } from "@frameworks/agent/narrative-synthesis-engine";
import { serializeFallbackRecencyWindow, serializeKeptWindow, sliceSessionEntries } from "@frameworks/agent/session-slicer";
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
const CURRENT = "CURRENT-USER: use every tool result in the answer";
type WireRequest = {
  max_tokens: number;
  messages: { role: string; content: { type: string; text?: string; id?: string; tool_use_id?: string }[] }[];
  system?: unknown;
  tools?: unknown;
};
type Call = { kind: "summary" | "normal"; body: string; total: number; status: number; request: WireRequest };
type Scenario = { old: number; size: number; resultSize?: number; bytesPerToken?: number; window?: number; rejectSummary?: boolean; summaryStarted?: () => void };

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
function installWire(scenario: Scenario, calls: Call[]) {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, model.baseUrl, "unexpected outbound fetch");
    const body = String(init.body);
    const request = JSON.parse(body) as WireRequest;
    const kind = body.includes("structured context checkpoint summary") ? "summary" : "normal";
    const input = Math.ceil(new TextEncoder().encode(body).length / (scenario.bytesPerToken ?? 3));
    const total = input + request.max_tokens;
    const status = total > (scenario.window ?? ctxLimit) || (kind === "summary" && scenario.rejectSummary) ? 400 : 200;
    calls.push({ kind, body, total, status, request });
    if (kind === "summary" && scenario.summaryStarted) {
      assert.ok(init.signal);
      scenario.summaryStarted();
      await new Promise<void>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    }
    if (status === 400) return Response.json({ type: "error", error: {
      type: "invalid_request_error", message: `Your request exceeded model token limit: ${scenario.window ?? ctxLimit}`,
    } }, { status });
    const useTools = kind === "normal" && scenario.resultSize !== undefined && !body.includes('"tool_result"');
    const content = useTools ? Array.from({ length: 5 }, (_, i) => ({ type: "tool_use", id: `toolu_${i}`,
      name: "fixture_lookup", input: { i } })) : [text(kind === "summary" ? "COMPACTED-CHECKPOINT" : "actual answer")];
    return sse(content, input, useTools);
  });
}

function fixtureModels(wire: typeof model) {
  const models = createModels();
  models.setProvider(createProvider({ id: wire.provider, models: [wire], baseUrl: wire.baseUrl,
    api: anthropicMessagesApi(), auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "not-a-key" }, source: "fixture" }) } } }));
  return models;
}

async function run(scenario: Scenario, cancelSummary = false) {
  const summaryStarted = new Promise<void>(resolve => { if (cancelSummary) scenario = { ...scenario, summaryStarted: resolve }; });
  const calls: Call[] = [];
  installWire(scenario, calls);
  const wire = { ...model, contextWindow: scenario.window ?? ctxLimit };
  const models = fixtureModels(wire);
  const registry = createRegistry();
  const reasons: string[] = [];
  const executed: number[] = [];
  const fixture = defineExtension({ name: "budget-fixture", hooks: [hook(CompactionTask, {
    beforeCompact({ reason }) { reasons.push(reason); },
  })], sections: [{ key: "fixture-context", render: () => "ACTIVE-SYSTEM@@" }], tools: [defineTool({ name: "fixture_lookup", description: "Return a synthetic result",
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
    const conv = await harness.root(ctx, { agent: { extensions: [fixture], model: { provider: wire.provider, modelId: wire.id }, thinkingLevel: "off" } });
    await conv.commit(async (tx) => {
      for (let i = 0; i < scenario.old; i++) {
        await tx.appendEntry(conv.id, { kind: UserEntry.kind, model: [user(history(i, scenario.size))] });
        await tx.appendEntry(conv.id, { kind: AssistantEntry.kind, model: [answer()] });
      }
    }, ctx);
    const sub = await conv.submit({ type: "input", content: CURRENT }, ctx);
    const settledWait = sub.wait(ctx);
    if (cancelSummary) {
      const started = await Promise.race([summaryStarted.then(() => true), settledWait.then(() => false)]);
      assert.ok(started, "expected an in-flight summary before abort");
      await conv.abort(ctx);
    }
    const settled = await settledWait;
    const active = await conv.context(ctx);
    const archive = (await conv.entries({ order: "ascending" }, scenario.old * 2 + 30, undefined, ctx)).items;
    const archivedUsers = archive.filter(UserEntry.is);
    assert.equal(archivedUsers.length, scenario.old + 1);
    for (const [i, entry] of archivedUsers.entries()) {
      const original = i === scenario.old ? CURRENT : history(i, scenario.size);
      assert.ok(entry.model?.some(m => m.role === "user" && JSON.stringify(m.content).includes(original)), `input ${i} preserved`);
    }
    const summaryCount = active.entries.filter(CompactionEntry.is).length;


    const results = archive.filter(ToolResultEntry.is).length;
    if (process.env.OTTER_COMPACTION_TEST_TRACE === "1") {
      console.info(JSON.stringify({ scenario, cancelSummary, reasons, status: settled.status, summaryCount, results, executed,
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
  it("does not replay tools or place a head when the in-flight summary is cancelled", async () => {
    const result = await run({ old: 61, size: 10_000, resultSize: 30_000 }, true);
    expect(result.calls.map(call => call.kind)).toEqual(["normal", "summary"]);
    expect(result.settled.status).toBe("unanswered");
    expect(result.summaryCount).toBe(0);
    expect(result.results).toBe(5);
    expect([...result.executed].sort()).toEqual([0, 1, 2, 3, 4]);
  });
});

async function recordOldGeneration(harness: Harness) {
  const conv = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id }, thinkingLevel: "off" } });
  await conv.commit(async (tx) => {
    for (let i = 0; i < 6; i++) {
      await tx.appendEntry(conv.id, { kind: UserEntry.kind, model: [user(`OLD-USER-${i}@@`)] });
      await tx.appendEntry(conv.id, { kind: AssistantEntry.kind, model: [{ ...answer(), content: [
        text(`OLD-SPEAK-${i}@@`), { type: "thinking", thinking: `OLD-THINK-${i}@@` },
      ] }] });
      await tx.appendEntry(conv.id, { kind: ToolResultEntry.kind, model: [{ role: "toolResult", toolName: "fixture_lookup",
        toolCallId: `obsolete_${i}`, content: [text(`OLD-TOOL-${i}@@`)], isError: false, timestamp: 0 }] });
    }
  }, ctx);
  return conv;
}
async function firstRequestAfterReset(path: string, fallback: boolean): Promise<Call> {
  const models = fixtureModels(model);
  const options = buildDurableHarnessOptions({ models, model, registry: createRegistry(), cwd: process.cwd(), onCwd: () => {} });
  const open = async () => Harness.open(await openNodeSqliteStorage(path), options, ctx);
  const old = await open();
  let archive;
  let id;
  try {
    const conv = await recordOldGeneration(old);
    id = conv.id;
    if (fallback) {
      const speaks = Array.from({ length: 6 }, (_, i) => ({ createdAt: new Date(i * 1000).toISOString(), body: `OLD-SPEAK-${i}@@` }));
      archive = buildMechanicalArchive({ otterName: "fixture", trigger: "manual", degradeReason: "jsonl-read-fail", recencyWindow: serializeFallbackRecencyWindow(speaks) });
    } else {
      const entries = await readDurableActiveSessionEntries(path);
      const slice = sliceSessionEntries(entries as unknown as SessionEntry[]);
      assert.ok(slice);
      archive = assembleHandoffArchive({ recencyWindow: serializeKeptWindow(slice) });
    }
    await resetForGeneration({ conversation: conv, isStreaming: false, otterId: "fixture", writeInBinding: run => run() }, ctx);
  } finally { await old.close(ctx); }
  const calls: Call[] = [];
  installWire({ old: 0, size: 0 }, calls);
  const fresh = await open();
  try {
    const conv = await fresh.conversation(id, ctx);
    assert.ok(conv);
    const sub = await conv.submit({ type: "input", content: buildMessageWithContext("", "FIRST-NEW-USER@@", { sessionSummary: archive }) }, ctx);
    expect((await sub.wait(ctx)).status).toBe("done");
    expect(calls).toHaveLength(1);
    return calls[0];
  } finally { await fresh.close(ctx); }
}

it.each([false, true])("limits the first request from reopened SQLite to three original speaks (fallback=%s)", async fallback => {
  const dir = await mkdtemp(join(tmpdir(), "otter-2118-reopen-"));
  try {
    const call = await firstRequestAfterReset(join(dir, "session.sqlite"), fallback);
    expect(call.body).toContain("FIRST-NEW-USER@@");
    expect(call.body.match(/OLD-SPEAK-\d@@/g)).toEqual(["OLD-SPEAK-3@@", "OLD-SPEAK-4@@", "OLD-SPEAK-5@@"]);
    expect(call.body).not.toMatch(/OLD-(?:USER|TOOL|THINK)-\d@@/);
    expect(call.status).toBe(200);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
