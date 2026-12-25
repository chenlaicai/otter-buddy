import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { PiSessionFactory } from "../../../src/frameworks/agent/pi-session-factory";
import { ModelPool } from "../../../src/frameworks/llm/model-pool";
import { registerModelSource } from "../../../src/frameworks/agent/durable-model-runtime";
import { openExistingDurableStorageReadOnly } from "../../../src/frameworks/agent/durable-slice-source";
import { SqliteOtterConfigProvider } from "../../../src/frameworks/db/otter/sqlite-otter-config-provider";
import { AgentInvoker } from "../../../src/interface-adapters/agent-runtime/agent-invoker";
import { createTools } from "../../../src/interface-adapters/agent-runtime/tools/tool-factory";
import { DispatchChainEngine } from "../../../src/usecases/conversation/dispatch-chain-engine";
import { SendEntry } from "../../../src/usecases/conversation/send-entry";
import { QueryMessage } from "../../../src/usecases/conversation/query-message";
import { QueryOtter } from "../../../src/usecases/otter/query-otter";
import { ManageParticipant } from "../../../src/usecases/conversation/manage-participant";
import type { ManageSession } from "../../../src/usecases/otter/manage-session";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { RoomWorkflows } from "../../../src/frameworks/agent/room-task-commit";
import { buildOtterToolClient } from "../../../src/bootstrap/clients";
import type { UseCases } from "../../../src/bootstrap/types";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {}, contextQuality: { sdkOverflowReserveTokens: 50_000 } }) }));
vi.setConfig({ testTimeout: 20_000 });


async function runRoomChain() {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-production-"));
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('conv','room','active',?,?)").run(now, now);
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('conv','room',1)").run();
  for (const [id, name, type] of [["big", "大獭", "big"], ["small", "小獭", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,status,created_at) VALUES (?,?,?,'active',?)").run(id, name, type, now);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status,created_at,last_read_seq) VALUES (?, 'conv', ?, 'active', ?, 0)").run(`p-${id}`, id, now);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,'active',?)").run(`generation-${id}`, id, now);
  }
  const bigProvider = fauxProvider({ provider: "production-big" });
  const smallProvider = fauxProvider({ provider: "production-small" });
  bigProvider.setResponses([
    fauxAssistantMessage(fauxToolCall("speak", { body: "请小獭核验这项生产派工" }, { id: "big-speak-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("yield", { to: ["小獭"] }, { id: "big-yield-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("speak", { body: "已派工，原轮自然收尾" }, { id: "big-speak-2" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("发出方自然结束"),
    fauxAssistantMessage(fauxToolCall("speak", { body: "回执已收悉" }, { id: "big-reply-speak" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("yield", { to: ["user"] }, { id: "big-reply-yield" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("回执自然结束"),
  ]);
  let receivedHandoffId: string | undefined;
  smallProvider.setResponses([
    context => {
      const input = context.messages.filter(message => message.role === "user").map(message => JSON.stringify(message.content)).join("\n");
      receivedHandoffId = input.match(/交棒 ID：([^；]+)/)?.[1];
      expect(receivedHandoffId).toBeDefined();
      return fauxAssistantMessage(fauxToolCall("speak", { body: "核验完成，回交大獭" }, { id: "small-speak-1" }), { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage(fauxToolCall("yield", { to: ["大獭"] }, { id: "small-yield-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("接收方自然结束"),
  ]);
  const models = createModels();
  models.setProvider(bigProvider.provider);
  models.setProvider(smallProvider.provider);
  const modelPool = new ModelPool("big-model", new Map([
    ["big-model", { config: { alias: "big-model" } as never, model: bigProvider.getModel() }],
    ["small-model", { config: { alias: "small-model" } as never, model: smallProvider.getModel() }],
  ]));
  registerModelSource(modelPool, models);
  const configProvider = new SqliteOtterConfigProvider(db);
  const sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  const queryOtter = new QueryOtter(repos.otter);
  const client = buildOtterToolClient({
    sendEntry, queryOtter,
    manageParticipant: new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke }),
  } as UseCases);
  const factory = new PiSessionFactory({
    executionMachines: createTestExecutionMachineRegistry(), db, sessionDir: join(dir, "sessions"),
    otterToolClient: client, model: bigProvider.getModel(), modelPool, createTools,
    otterConfigProvider: configProvider, otterRepo: repos.otter, healingRepo: repos.healingEvent,
    dataDir: dir, identityPromptDir: join(process.cwd(), "prompts", "identity"), promptAssetRoot: process.cwd(),
  }, logger);
  await factory.warmup();
  await factory.create("big", { systemPrompt: "你是大獭", modelAlias: "big-model", context: { otterType: "big" } });
  await factory.create("small", { systemPrompt: "你是小獭", modelAlias: "small-model", context: { otterType: "small" } });
  const invoker = new AgentInvoker(
    factory, new QueryMessage(repos.conversation, repos.entry),
    { getActiveSession: async () => null } as unknown as ManageSession, queryOtter, logger,
    undefined, undefined, undefined, undefined, undefined, repos.conversation, undefined, undefined,
    undefined, undefined, undefined, sendEntry, repos.invoke,
  );
  const engine = new DispatchChainEngine({
    conversationRepo: repos.conversation, queryOtter, logger, entryRepo: repos.entry, invokeRepo: repos.invoke,
    admitCommittedYield: input => factory.admitCommittedYield(input),
    selfYieldEntryRepo: repos.entry, isRunning: (id, conversationId) => factory.isRunning(id, conversationId),
    followUp: (id, text, options) => factory.followUp(id, text, { ...options, delegated: true as const }),
  });
  const { entry: trigger } = await sendEntry.createSystemEntry({ conversationId: "conv", body: "开始房间生产链" });
  try {
    await engine.executeChain({
      conversationId: "conv", userMessageContent: "请完成一次派工并回来", senderId: "user",
      initialTargets: ["big"], triggerMessageId: trigger.id, triggerSenderType: "user",
      invokeFn: params => invoker.invokeConversation(params),
    });
    const speaks = (await repos.entry.getEntries("conv", { entryType: "speak" }))
      .sort((a, b) => a.sequenceNum - b.sequenceNum);
    const bigSpeech = speaks.filter(entry => entry.body !== "核验完成，回交大獭");
    expect(bigSpeech.map(entry => entry.body)).toEqual(["请小獭核验这项生产派工", "已派工，原轮自然收尾", "回执已收悉"]);
    expect(bigSpeech[0].invokeId).toBe(bigSpeech[1].invokeId);
    expect(bigProvider.state.callCount).toBe(7);
    expect(smallProvider.state.callCount).toBe(3);
    const roomFile = join(dir, "durable-sessions", "rooms", "conv", "room.sqlite");
    expect(existsSync(roomFile)).toBe(true);
    expect(existsSync(join(dir, "durable-sessions", "big.sqlite"))).toBe(false);
    expect(existsSync(join(dir, "durable-sessions", "small.sqlite"))).toBe(false);
    expect(JSON.stringify(await factory.readCurrentSessionEntries("big", "conv"))).toContain("请小獭核验这项生产派工");
    expect(await factory.getCurrentSessionFile("big", "conv")).toBe(roomFile);
    const invokes = db.prepare("SELECT otter_id, status, metadata FROM invokes ORDER BY started_at, rowid").all() as Array<{ otter_id: string; status: string; metadata: string }>;
    expect(invokes.map(row => row.otter_id).sort()).toEqual(["big", "big", "small"]);
    expect(invokes.every(row => row.status === "completed")).toBe(true);
    expect(invokes.every(row => JSON.parse(row.metadata).executionMode === "room-v1")).toBe(true);
    expect(invokes.every(row => JSON.parse(row.metadata).roomAssignmentKey === undefined)).toBe(true);
    const yields = await repos.entry.getEntries("conv", { entryType: "yield" });
    const roomYield = yields.find(entry => entry.yieldTargets?.includes("small"));
    expect(yields.every(y => y.metadata?.roomAssignments === undefined)).toBe(true);
    expect(receivedHandoffId).toBe(roomYield?.id);
    const reply = yields.find(entry => entry.yieldTargets?.includes("big"));
    expect(reply?.yieldTargets).toEqual(["big"]);
    expect(JSON.stringify(await factory.readCurrentSessionEntries("big", "conv"))).toContain("核验完成，回交大獭");
    expect(JSON.stringify(await factory.readCurrentSessionEntries("big", "conv"))).not.toContain("关联回执");
    expect(JSON.stringify(await factory.readCurrentSessionEntries("big", "conv"))).not.toContain("replyToYield");
    expect(yields).toHaveLength(3);
    expect(bigSpeech[1].sequenceNum).toBeGreaterThan(roomYield!.sequenceNum);
    const ends = await repos.entry.getEntries("conv", { entryType: "invoke_end" });
    expect(ends.filter(end => end.invokeId === bigSpeech[0].invokeId)).toHaveLength(1);
    expect(ends.find(end => end.invokeId === bigSpeech[0].invokeId)!.sequenceNum).toBeGreaterThan(bigSpeech[1].sequenceNum);
    const reader = await Harness.open(await openExistingDurableStorageReadOnly(roomFile), {
      models, registry: createRegistry(), readOnly: true,
    }, BACKGROUND_CONTEXT);
    try {
      const root = await reader.root(BACKGROUND_CONTEXT);
      const entries = (await root.entries({}, 100, undefined, BACKGROUND_CONTEXT)).items;
      expect(entries.filter(entry => entry.kind === "otter.assignment")).toEqual([]);
      expect(entries.filter(entry => entry.kind === "otter.progress" || entry.kind === "otter.result")).toEqual([]);
      expect((await reader.inspect(BACKGROUND_CONTEXT)).tasks.filter(({ record }) => record.kind === "otter.room-workflow")).toEqual([]);
      expect(await reader.snapshot(RoomWorkflows, `${roomYield!.id}:small`, BACKGROUND_CONTEXT)).toBeUndefined();
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }

  } finally {
    await factory.close();
    db.close();
    await rm(dir, { recursive: true });
  }
}

it("dispatches and replies by work id without ending the sender early or bouncing the reply", runRoomChain);
