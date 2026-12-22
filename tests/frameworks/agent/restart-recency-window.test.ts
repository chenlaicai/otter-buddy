import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { AssistantEntry, createRegistry, Harness, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { registerModelSource } from "@frameworks/agent/durable-model-runtime";
import { renderFileTrail, scanWorkspaceFiles } from "@frameworks/agent/file-trail-extractor";
import * as narrative from "@frameworks/agent/narrative-synthesis-engine";
import { PiSessionFactory } from "@frameworks/agent/pi-session-factory";
import { sliceSessionEntries, serializeKeptWindow } from "@frameworks/agent/session-slicer";
import { collectStateInventory, renderStateInventory } from "@frameworks/agent/state-inventory";
import { SqliteOtterConfigProvider } from "@frameworks/db/otter/sqlite-otter-config-provider";
import { ModelPool } from "@frameworks/llm/model-pool";
import { AgentInvoker, type HandoffEngineDeps } from "@interface-adapters/agent-runtime/agent-invoker";
import { QueryMessage } from "@usecases/conversation/query-message";
import { SendEntry } from "@usecases/conversation/send-entry";
import { ManageSession } from "@usecases/otter/manage-session";
import { QueryOtter } from "@usecases/otter/query-otter";
import { createTestDb } from "../../helpers/db";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { createTestLogger } from "../../helpers/logger";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {}, contextQuality: { sdkOverflowReserveTokens: 50_000 } }) }));
vi.setConfig({ testTimeout: 20_000 });
afterEach(() => vi.unstubAllGlobals());

const model: Model<"anthropic-messages"> = {
  id: "restart-test", name: "Restart test", provider: "fixture", api: "anthropic-messages",
  baseUrl: "https://restart-fixture.invalid", reasoning: false, input: ["text", "image"],
  contextWindow: 200_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const otterId = "fixture-otter";
const conversationId = "fixture-conversation";
const senderId = "fixture-user";
const firstInput = "FIRST-INPUT@@";
const longSpeakTail = `HEAD@@${"a".repeat(750)}MIDDLE@@${"b".repeat(750)}TAIL@@`;
const speak = (source: "DB" | "DURABLE", i: number) => `${source}-SPEAK-${i}@@${i === 5 ? longSpeakTail : ""}`;
const text = (value: string) => ({ type: "text" as const, text: value });
const handoffEngine = {
  buildNarrativeSynthesisPrompt: narrative.buildNarrativeSynthesisPrompt,
  assembleHandoffArchive: narrative.assembleHandoffArchive,
  buildMechanicalArchive: narrative.buildMechanicalArchive,
  synthesisTimeoutMs: narrative.NARRATIVE_SYNTHESIS_TIMEOUT_MS,
  synthesisFullBudgetChars: narrative.synthesisFullBudgetChars,
  sliceSessionEntries, serializeKeptWindow, collectStateInventory, renderStateInventory, scanWorkspaceFiles, renderFileTrail,
} as unknown as HandoffEngineDeps;

function captureTransport() {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(new URL(url).origin).toBe(model.baseUrl);
    requests.push(String(init.body));
    const events = [
      { type: "message_start", message: { id: "fixture", type: "message", role: "assistant", model: model.id,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: text("fixture-answer") },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  return requests;
}

function testModels() {
  const models = createModels();
  models.setProvider(createProvider({ id: model.provider, models: [model], baseUrl: model.baseUrl,
    api: anthropicMessagesApi(), auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "not-a-key" }, source: "fixture" }) } } }));
  return models;
}

async function seedDurableHistory(file: string, models: ReturnType<typeof testModels>) {
  const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry: createRegistry() }, ctx);
  try {
    const conv = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id }, thinkingLevel: "off" } });
    await conv.commit(async (tx) => {
      for (let i = 0; i < 6; i++) {
        await tx.appendEntry(conv.id, { kind: UserEntry.kind, model: [{ role: "user", content: `OLD-PREAMBLE-${i}@@\nOLD-USER-${i}@@`, timestamp: 0 }] });
        await tx.appendEntry(conv.id, { kind: AssistantEntry.kind, model: [{
          role: "assistant", provider: model.provider, api: model.api, model: model.id, timestamp: 0, stopReason: "toolUse",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
          content: [text(speak("DURABLE", i)), { type: "thinking", thinking: `OLD-THINK-${i}@@` },
            { type: "toolCall", id: `old_${i}`, name: "fixture_tool", arguments: { marker: `OLD-ARGS-${i}@@` } }],
        }] });
        await tx.appendEntry(conv.id, { kind: ToolResultEntry.kind, model: [{ role: "toolResult", toolName: "fixture_tool",
          toolCallId: `old_${i}`, content: [text(`OLD-TOOL-${i}@@`)], isError: false, timestamp: 0 }] });
      }
    }, ctx);
  } finally {
    await harness.close(ctx);
  }
}

function setup(dir: string) {
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  const models = testModels();
  const modelPool = new ModelPool("fixture", new Map([["fixture", { model, config: { alias: "fixture", thinkingLevel: "off" } as never }]]));
  registerModelSource(modelPool, models);
  const factory = () => new PiSessionFactory({ db, model, modelPool, executionMachines: createTestExecutionMachineRegistry(),
    sessionDir: dir, dataDir: dir, otterToolClient: {} as never, createTools: () => [], otterRepo: repos.otter,
    otterConfigProvider: new SqliteOtterConfigProvider(db), identityPromptDir: join(process.cwd(), "prompts", "identity"), promptAssetRoot: process.cwd() }, logger);
  const assemble = (gateway: PiSessionFactory) => {
    const sessions = new ManageSession(repos.otter, gateway, { getIdsByOtterId: async () => [conversationId] },
      { updateLayer: async () => {} }, logger);
    const invoker = new AgentInvoker(gateway, new QueryMessage(repos.conversation, repos.entry),
      sessions, new QueryOtter(repos.otter), logger, undefined, undefined, undefined, undefined, undefined,
      repos.conversation, undefined, undefined, undefined, undefined, undefined, sendEntry, repos.invoke, undefined, handoffEngine);
    return { invoker, sessions };
  };
  return { db, models, repos, sendEntry, factory, assemble };
}

async function withApplication(legacy: boolean, run: (fx: ReturnType<typeof setup>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "otter-restart-recency-"));
  const fx = setup(dir);
  try {
    const now = new Date().toISOString();
    await fx.repos.otter.createOtter({ id: otterId, name: "Fixture", type: "small", status: "active",
      createdAt: now, role: null, parentOtterId: null, dissolvedAt: null, color: null });
    await fx.repos.conversation.create({ id: conversationId, title: "Fixture", kind: "normal", status: "active",
      summary: null, pinned: false, workspaceDir: null, createdAt: now, updatedAt: now, completedAt: null, archivedAt: null }, [otterId]);
    // The per-otter restart path applies to pre-room conversations (no routing row).
    if (legacy) fx.db.prepare("DELETE FROM conversation_runtime_routes WHERE conversation_id = ?").run(conversationId);
    await run(fx);
  } finally {
    fx.db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function restart(fx: ReturnType<typeof setup>, fallback: boolean) {
  const gateway = fx.factory();
  try {
    await gateway.warmup();
    await gateway.create(otterId, { systemPrompt: "fixture" });
    const { invoker, sessions } = fx.assemble(gateway);
    const previous = await sessions.createSession(otterId);
    const file = await gateway.getCurrentSessionFile(otterId);
    expect(file).toMatch(/\.sqlite$/);
    await seedDurableHistory(file!, fx.models);
    expect(JSON.stringify(await gateway.readCurrentSessionEntries(otterId, conversationId))).toContain("DURABLE-SPEAK-5@@");
    for (let i = 0; i < 6; i++) {
      await fx.sendEntry.createSpeakEntry({ conversationId, otterId, body: speak("DB", i) });
      await fx.sendEntry.sendUserEntry({ conversationId, senderId, body: `OLD-DB-USER-${i}@@` });
    }
    // Fault only at the old transcript read. The fallback still queries real conversation rows.
    if (fallback) vi.spyOn(gateway, "readCurrentSessionEntries").mockResolvedValueOnce(undefined);
    const next = await invoker.restartWithUnifiedHandoff(otterId, { conversationId, synthesizePast: false, selfSummary: "SELF-SUMMARY@@" });
    expect(next.previousSessionId).toBe(previous.id);
    expect(await gateway.getCurrentSessionFile(otterId)).toBe(file);
    const entries = await gateway.readCurrentSessionEntries(otterId);
    expect(entries).toEqual([]);
    return file;
  } finally {
    await gateway.close();
  }
}

describe("restart recency in the first application request", () => {
  it.each(["durable", "database fallback"])("keeps the latest three original speaks after SQLite reopens (%s)", async (source) => {
    const requests = captureTransport();
    const fallback = source === "database fallback";
    await withApplication(true, async (fx) => {
      const file = await restart(fx, fallback);
      const fresh = fx.factory();
      try {
        await fresh.warmup();
        const { invoker } = fx.assemble(fresh);
        expect(await fresh.getCurrentSessionFile(otterId)).toBe(file);
        const result = await invoker.invokeConversation({ otterId, conversationId, senderId, userMessageContent: firstInput });
        expect(requests[0], JSON.stringify(result)).toBeDefined();
        const body = requests[0];
        expect(body).toContain(firstInput);
        expect(body).toContain("SELF-SUMMARY@@");
        const prefix = fallback ? "DB" : "DURABLE";
        expect(body.match(/(?:DB|DURABLE)-SPEAK-\d@@/g)).toEqual([3, 4, 5].map(i => `${prefix}-SPEAK-${i}@@`));
        expect(body).toContain("HEAD@@");
        if (fallback) {
          expect(body).toContain("MIDDLE@@");
          expect(body).not.toContain("TAIL@@");
        } else {
          expect(body).not.toContain("MIDDLE@@");
          expect(body).toContain("TAIL@@");
        }
        expect(body.match(/OLD-(?:USER|DB-USER|TOOL|THINK|ARGS|PREAMBLE)-\d@@/g)).toBeNull();
      } finally { await fresh.close(); }
    });
  });

  it("sends an image in an ordinary first request without restart", async () => {
    const requests = captureTransport();
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/wAAAAASUVORK5CYII=";
    await withApplication(false, async (fx) => {
      const gateway = fx.factory();
      try {
        await gateway.warmup();
        await gateway.create(otterId, { systemPrompt: "fixture" });
        const { invoker } = fx.assemble(gateway);
        const result = await invoker.invokeConversation({ otterId, conversationId, senderId, userMessageContent: firstInput,
          images: [{ type: "image", mimeType: "image/png", data: pixel }] });
        expect(requests[0], JSON.stringify(result)).toBeDefined();
        expect(JSON.parse(requests[0]).messages).toContainEqual(expect.objectContaining({ role: "user",
          content: expect.arrayContaining([expect.objectContaining({ type: "image", source: { type: "base64", media_type: "image/png", data: pixel } })]) }));
      } finally { await gateway.close(); }
    });
  });
});
