import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, InboxDoc, LiveDoc, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DurableSession } from "../../../src/frameworks/agent/durable-session";
import { invokeEpochStorage } from "../../../src/frameworks/agent/invoke-epoch";
import { SimpleLockManager } from "../../../src/frameworks/agent/session-helpers";
import { PiSessionFactory } from "../../../src/frameworks/agent/pi-session-factory";
import { ModelPool } from "../../../src/frameworks/llm/model-pool";
import { registerModelSource } from "../../../src/frameworks/agent/durable-model-runtime";
import { openExistingDurableStorageReadOnly } from "../../../src/frameworks/agent/durable-slice-source";
import { SqliteOtterConfigProvider } from "../../../src/frameworks/db/otter/sqlite-otter-config-provider";
import { AgentInvoker } from "../../../src/interface-adapters/agent-runtime/agent-invoker";
import { createTools } from "../../../src/interface-adapters/agent-runtime/tools/tool-factory";
import { DispatchChainEngine, type InvokeFn } from "../../../src/usecases/conversation/dispatch-chain-engine";
import { SendEntry } from "../../../src/usecases/conversation/send-entry";
import { QueryMessage } from "../../../src/usecases/conversation/query-message";
import { QueryOtter } from "../../../src/usecases/otter/query-otter";
import { ManageParticipant } from "../../../src/usecases/conversation/manage-participant";
import type { Logger } from "../../../src/usecases/ports/logger";
import type { ManageSession } from "../../../src/usecases/otter/manage-session";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { RoomFormalSlot, RoomWorkflows } from "../../../src/frameworks/agent/room-task-commit";
import { createDispatchChainEngine } from "../../../src/bootstrap/platforms";
import { buildOtterToolClient } from "../../../src/bootstrap/clients";
import type { UseCases } from "../../../src/bootstrap/types";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {}, contextQuality: { sdkOverflowReserveTokens: 50_000 } }) }));
vi.setConfig({ testTimeout: 20_000 });
type FactoryPoolSnapshot = { poolMeta: Map<string, { register: { currentInvokeId?: string } }> };

type ColdScenario = "unanswered" | "idle" | "busy" | "active" | "permission" | "live-room-turn" | "lock-timeout" | "downstream-failure";

async function runRoomChain(cold?: ColdScenario) {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-production-"));
  const db = createTestDb();
  const logger = createTestLogger();
  const info = vi.spyOn(logger, "info");
  const errors = vi.spyOn(logger, "error");
  const repos = initRepositories(db, logger);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('conv','room','active',?,?)").run(now, now);
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('conv','room',1)").run();
  for (const [id, name, type] of [["big", "大獭", "big"], ["small", "小獭", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,status,created_at) VALUES (?,?,?,'active',?)").run(id, name, type, now);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status,created_at) VALUES (?, 'conv', ?, 'active', ?)").run(`p-${id}`, id, now);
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
  let receivedWorkId: string | undefined;
  smallProvider.setResponses([
    context => {
      const input = context.messages.filter(message => message.role === "user").map(message => JSON.stringify(message.content)).join("\n");
      receivedWorkId = input.match(/工作号：([^（]+)/)?.[1];
      expect(receivedWorkId).toBeDefined();
      return fauxAssistantMessage(fauxToolCall("speak", { body: "核验完成，回交大獭" }, { id: "small-speak-1" }), { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage(fauxToolCall("yield", { to: ["大獭"], replyToYield: receivedWorkId! }, { id: "small-yield-1" }), { stopReason: "toolUse" }),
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
  let factory!: PiSessionFactory;
  let crashAfterRoomAccept = false;
  const progressCalls: Array<{ input: unknown; error?: string }> = [];
  const sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, {
    logger,
    acceptRoomYield: async fence => {
      const receipt = await factory.acceptRoomYield(fence);
      if (crashAfterRoomAccept) throw new Error("injected crash after Pi accept");
      return receipt;
    },
    recordRoomProgress: async input => {
      try {
        await factory.recordRoomProgress(input);
        progressCalls.push({ input });
      } catch (error) {
        progressCalls.push({ input, error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    },
  });
  const queryOtter = new QueryOtter(repos.otter);
  const client = buildOtterToolClient({
    sendEntry, queryOtter,
    manageParticipant: new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke }),
  } as UseCases);
  factory = new PiSessionFactory({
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
  const admittedInRoom = vi.fn(factory.admitCommittedYield.bind(factory));
  const engine = new DispatchChainEngine({
    conversationRepo: repos.conversation, queryOtter, logger, entryRepo: repos.entry, invokeRepo: repos.invoke,
    isRoom: conversationId => factory.getExecutionRoute(conversationId) !== undefined,
    admitCommittedYield: admittedInRoom,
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
    expect(admittedInRoom.mock.calls).toHaveLength(2);
    expect(progressCalls.filter(call => call.error)).toEqual([]);
    expect(progressCalls).toHaveLength(1);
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
    const yields = await repos.entry.getEntries("conv", { entryType: "yield" });
    const roomYield = yields.find(entry => entry.yieldTargets?.includes("small"));
    expect(roomYield?.metadata?.roomAssignments).toHaveLength(1);
    expect(receivedWorkId).toBe(roomYield?.id);
    const reply = yields.find(entry => entry.metadata?.replyToYield === receivedWorkId);
    expect(reply?.yieldTargets).toEqual(["big"]);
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
      expect(entries.filter(entry => entry.kind === "otter.assignment")).toHaveLength(1);
      expect(entries.filter(entry => entry.kind === "otter.progress")).toHaveLength(1);
      expect(entries.filter(entry => entry.kind === "otter.result")).toHaveLength(1);
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }

    if (!cold) return;

    // A committed yield without a chain publisher is the accepted/not-claimed crash boundary.
    const acceptPending = async (instruction: string) => {
      const interrupted = await sendEntry.createInvoke({
        conversationId: "conv", otterId: "big",
        metadata: { executionMode: "room-v1", roomEpoch: 1 },
      });
      const source = (factory as unknown as FactoryPoolSnapshot).poolMeta.get("room:conv:big")!;
      source.register.currentInvokeId = interrupted.invoke.id;
      const interruptedSpeak = await sendEntry.createSpeakEntry({
        conversationId: "conv", invokeId: interrupted.invoke.id, otterId: "big", body: instruction,
      });
      crashAfterRoomAccept = true;
      await expect(sendEntry.createYieldEntry({
        conversationId: "conv", invokeId: interrupted.invoke.id, otterId: "big",
        speakEntryId: interruptedSpeak.entry.id, yieldTargets: ["small"],
      })).rejects.toThrow("injected crash after Pi accept");
      crashAfterRoomAccept = false;
      expect(db.prepare("SELECT COUNT(*) AS n FROM entries WHERE invoke_id = ? AND entry_type = 'yield'")
        .get(interrupted.invoke.id)).toEqual({ n: 0 });
      return { interrupted, pending: await readPendingRoomWork(roomFile, models, instruction) };
    };
    const { interrupted, pending } = await acceptPending("重启后继续原核验");
    const next = cold === "unanswered" ? (await acceptPending("合成后续独立正式派工")).pending : undefined;
    await factory.close();
    if (cold === "busy") await seedUnverifiedRoomSlot(roomFile, models, pending.assignee);

    smallProvider.setResponses([
      fauxAssistantMessage(fauxToolCall("speak", { body: "重启后完成原核验，回交大獭" }, { id: "small-recovery-speak" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("yield", { to: ["大獭"] }, { id: "small-recovery-yield" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("小獭恢复后自然结束"),
    ]);
    bigProvider.setResponses([
      fauxAssistantMessage(fauxToolCall("speak", { body: "原任务已恢复并收尾" }, { id: "big-recovery-speak" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("yield", { to: ["user"] }, { id: "big-recovery-yield" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("大獭恢复后自然结束"),
    ]);
    factory = new PiSessionFactory({
      executionMachines: createTestExecutionMachineRegistry(), db, sessionDir: join(dir, "sessions"),
      otterToolClient: client, model: bigProvider.getModel(), modelPool, createTools,
      otterConfigProvider: configProvider, otterRepo: repos.otter, healingRepo: repos.healingEvent,
      dataDir: dir, identityPromptDir: join(process.cwd(), "prompts", "identity"), promptAssetRoot: process.cwd(),
    }, logger);
    await factory.warmup();
    const recoveredInvoker = new AgentInvoker(
      factory, new QueryMessage(repos.conversation, repos.entry),
      { getActiveSession: async () => null } as unknown as ManageSession, queryOtter, logger,
      undefined, undefined, undefined, undefined, undefined, repos.conversation, undefined, undefined,
      undefined, undefined, undefined, sendEntry, repos.invoke,
    );
    const recoveredEngine = createDispatchChainEngine(repos, { sendEntry, queryOtter } as UseCases, {} as never, logger, { agentGateway: factory });
    if (cold === "unanswered" && next) {
      const fixture: ColdFixture = { db, factory, repos, sendEntry, runHop: params => recoveredInvoker.invokeConversation(params),
        recoveredEngine, roomFile, models, smallProvider, pending, infoCalls: info.mock.calls, errorCalls: errors.mock.calls };
      await reproduceUnansweredSlot(fixture, next);
      return;
    }
    await verifyColdRecovery(cold, { db, factory, repos, sendEntry, runHop: params => recoveredInvoker.invokeConversation(params),
      recoveredEngine, roomFile, models, smallProvider, pending, infoCalls: info.mock.calls, errorCalls: errors.mock.calls });
    if (cold !== "idle" && cold !== "live-room-turn") return;
    const failedRecovery = db.prepare("SELECT otter_id, status, metadata FROM invokes WHERE status != 'completed' AND id != ?")
      .all(interrupted.invoke.id);
    const recoveryEnds = db.prepare("SELECT body FROM entries WHERE entry_type = 'invoke_end' ORDER BY sequence_num DESC LIMIT 2").all();
    expect(failedRecovery, JSON.stringify(recoveryEnds)).toEqual([]);
    const recoveredSpeaks = (await repos.entry.getEntries("conv", { entryType: "speak" }))
      .sort((a, b) => a.sequenceNum - b.sequenceNum).map(entry => entry.body);
    expect(recoveredSpeaks.slice(-2)).toEqual(["重启后完成原核验，回交大獭", "原任务已恢复并收尾"]);
    // The injected crash intentionally leaves the source invocation unfinished; recovery must not fake its completion.
    expect(db.prepare("SELECT id FROM invokes WHERE status != 'completed'").all()).toEqual([{ id: interrupted.invoke.id }]);
  } finally {
    await factory.close();
    db.close();
    await rm(dir, { recursive: true });
  }
}

type ColdFixture = {
  db: ReturnType<typeof createTestDb>;
  factory: PiSessionFactory;
  repos: ReturnType<typeof initRepositories>;
  sendEntry: SendEntry;
  runHop: InvokeFn;
  recoveredEngine: DispatchChainEngine;
  roomFile: string;
  models: ReturnType<typeof createModels>;
  smallProvider: ReturnType<typeof fauxProvider>;
  pending: Awaited<ReturnType<typeof readPendingRoomWork>>;
  infoCalls: Array<Parameters<Logger["info"]>>;
  errorCalls: Array<Parameters<Logger["error"]>>;
};

async function verifyColdRecovery(cold: ColdScenario, fixture: ColdFixture) {
  const { db, factory, repos, sendEntry, runHop, recoveredEngine, roomFile, models, smallProvider, pending, infoCalls, errorCalls } = fixture;
  const recover = (invokeFn = runHop) => factory.recoverRoomAssignments(input => recoveredEngine.executeChain({ ...input, invokeFn }));
  if (cold === "busy") {
    // 12/23 语义变更：slot 占用不再拒收恢复 claim——占用仅观测不阻塞。
    // 恢复 claim 真实成立（attempt+submission 原子建立），dispatched 计 1；死占用保留在 keys 中。
    const outcome = await recover();
    expect(outcome).toEqual({ found: 1, dispatched: 1, failed: 0, deferred: 0 });
    expect(db.prepare(`SELECT body FROM entries WHERE entry_type = 'system' AND body LIKE '%is busy%'`).all()).toEqual([]);
    expect(db.prepare(`SELECT status FROM invokes WHERE json_extract(metadata, '$.roomAssignmentKey') = ?`).all(pending.key))
      .toEqual([{ status: "completed" }]);
    const reader = await Harness.open(await openExistingDurableStorageReadOnly(roomFile), { models, registry: createRegistry(), readOnly: true }, BACKGROUND_CONTEXT);
    try {
      const claim = (await reader.snapshot(RoomWorkflows, pending.key, BACKGROUND_CONTEXT))?.attempt;
      expect(claim).toMatchObject({ key: pending.key, submissionId: expect.any(Number) });
      const submission = await reader.submission(claim!.submissionId, BACKGROUND_CONTEXT);
      expect(await submission?.status(BACKGROUND_CONTEXT)).toMatchObject({ requestId: `otter.formal:${pending.key}` });
      // 死占用不被新工作冒领：claim 已结算移除自身 key，死 key 仍留在观测集合。
      expect(await reader.snapshot(RoomFormalSlot, pending.assignee, BACKGROUND_CONTEXT)).toEqual({ keys: ["unverified-existing-slot"] });
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
    return;
  }
  const neverInvoke = vi.fn(runHop);
  if (cold === "active") {
    const { invoke } = await sendEntry.createInvoke({ conversationId: "conv", otterId: "small", metadata: { roomAssignmentKey: pending.key } });
    const calls = smallProvider.state.callCount;
    expect(await recover(neverInvoke)).toEqual({ found: 1, dispatched: 0, failed: 0, deferred: 1 });
    expect(neverInvoke).not.toHaveBeenCalled();
    expect((await repos.invoke.getInvokeById(invoke.id))?.status).toBe("running");
    expect((await readPendingRoomWork(roomFile, models)).key).toBe(pending.key);
    expect(smallProvider.state.callCount).toBe(calls);
    return;
  }
  if (cold === "permission") {
    const calls = smallProvider.state.callCount;
    const receiving = vi.fn<InvokeFn>(params => {
      // Revoke between read-only discovery and the real receiving invoke.
      db.prepare("UPDATE conversation_participants SET status = 'left' WHERE id = 'p-small'").run();
      return runHop(params);
    });
    expect(await recover(receiving)).toEqual({ found: 1, dispatched: 0, failed: 1, deferred: 0 });
    expect(receiving).toHaveBeenCalledOnce();
    expect((await readPendingRoomWork(roomFile, models)).key).toBe(pending.key);
    expect(smallProvider.state.callCount).toBe(calls);
    return;
  }

  const followUp = vi.spyOn(factory, "followUp");
  const beforeModelCalls = smallProvider.state.callCount;
  if (cold === "lock-timeout") {
    await recoverDuringLiveRoomTurn(true);
    expect(followUp).not.toHaveBeenCalled();
    expect(smallProvider.state.callCount - beforeModelCalls).toBe(3); // Only the ordinary turn ran.
    expect(await readPendingRoomWork(roomFile, models)).toEqual(pending);
    return;
  }
  if (cold === "idle") {
    const rejectedRecovery = await recover(async () => { throw new Error("injected recovery invoke failure"); });
    expect(rejectedRecovery).toEqual({ found: 1, dispatched: 0, failed: 1, deferred: 0 });
  }
  const downstream = vi.fn<InvokeFn>(async params => {
    if (params.otterId === "big") throw new Error("injected failure in the return hop");
    return runHop(params);
  });
  const recovery = cold === "live-room-turn"
    ? await recoverDuringLiveRoomTurn()
    : await recover(cold === "downstream-failure" ? downstream : runHop);
  expect(recovery).toEqual({ found: 1, dispatched: 1, failed: 0, deferred: 0 });
  expect(followUp).not.toHaveBeenCalled();
  expect(smallProvider.state.callCount - beforeModelCalls).toBe(cold === "live-room-turn" ? 6 : 3);
  const received = db.prepare(`SELECT id, trigger_entry_id, status FROM invokes
    WHERE json_extract(metadata, '$.roomAssignmentKey') = ?`).all(pending.key);
  expect(received).toEqual([expect.objectContaining({ trigger_entry_id: pending.yieldEntryId, status: "completed" })]);
  const recoveredRoom = await Harness.open(await openExistingDurableStorageReadOnly(roomFile), { models, registry: createRegistry(), readOnly: true }, BACKGROUND_CONTEXT);
  try {
    const claimed = (await recoveredRoom.snapshot(RoomWorkflows, pending.key, BACKGROUND_CONTEXT))?.attempt;
    expect(claimed).toMatchObject({ key: pending.key, submissionId: expect.any(Number) });
    const submission = await recoveredRoom.submission(claimed!.submissionId, BACKGROUND_CONTEXT);
    expect(await submission?.status(BACKGROUND_CONTEXT)).toMatchObject({ requestId: `otter.formal:${pending.key}` });
  } finally {
    await recoveredRoom.close(BACKGROUND_CONTEXT);
  }
  const recoveryLogs = infoCalls.filter(([, fields]) => fields?.roomAssignmentKey === pending.key);
  expect(recoveryLogs.length).toBeGreaterThanOrEqual(2);
  expect(JSON.stringify(recoveryLogs)).not.toContain("重启后继续原核验");
  if (cold === "downstream-failure") {
    expect(downstream.mock.calls.map(([params]) => params.otterId)).toEqual(["small", "big"]);
    const next = vi.fn<(input: { initialRoomAssignmentKey: string }) => Promise<void>>(async () => {});
    // Only the later, separately accepted handoff is still discoverable.
    expect(await factory.recoverRoomAssignments(next)).toEqual({ found: 1, dispatched: 0, failed: 1, deferred: 0 });
    expect(next).toHaveBeenCalledOnce();
    expect(next.mock.calls[0]?.[0].initialRoomAssignmentKey).not.toBe(pending.key);
    return;
  }
  expect(await recover(neverInvoke)).toEqual({ found: 0, dispatched: 0, failed: 0, deferred: 0 });
  expect(neverInvoke).not.toHaveBeenCalled();

  async function recoverDuringLiveRoomTurn(timeout = false) {
    const release = testGate();
    const entered = testGate();
    // The gate is inside the real SDK model call: the actor owns the actual room lock.
    smallProvider.setResponses([
      async () => {
        entered.resolve();
        await release.promise;
        return fauxAssistantMessage(fauxToolCall("speak", { body: "在途普通轮结束" }, { id: "live-room-speak" }), { stopReason: "toolUse" });
      },
      fauxAssistantMessage(fauxToolCall("yield", { to: ["user"] }, { id: "live-room-yield" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("在途普通轮自然结束"),
      fauxAssistantMessage(fauxToolCall("speak", { body: "重启后完成原核验，回交大獭" }, { id: "small-recovery-speak" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("yield", { to: ["大獭"] }, { id: "small-recovery-yield" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("小獭恢复后自然结束"),
    ]);
    const live = runHop({ conversationId: "conv", otterId: "small", senderId: "user", userMessageContent: "已在途的普通轮", onYieldCommitted: vi.fn() });
    const receiving = vi.fn(runHop);
    let recoveryRun: ReturnType<typeof recover> | undefined;
    try {
      await Promise.race([entered.promise, live.then(() => { throw new Error("Ordinary turn never reached the faux model"); })]);
      expect(factory.isRunning("small", "conv")).toBe(true);
      if (timeout) {
        await assertRecoveryTimesOutWhileHeld();
        return;
      }
      recoveryRun = recover(receiving);
      await vi.waitFor(() => expect(receiving).toHaveBeenCalledOnce());
      // Concurrent cold discovery of this key must not create a competing invoke.
      expect(await recover(neverInvoke)).toEqual({ found: 1, dispatched: 0, failed: 0, deferred: 1 });
      expect(neverInvoke).not.toHaveBeenCalled();
      expect((await readPendingRoomWork(roomFile, models)).key).toBe(pending.key);
      expect(followUp).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await live;
      await recoveryRun;
    }
    return recoveryRun;

    async function assertRecoveryTimesOutWhileHeld() {
      // Advance just timer APIs, after the live turn owns the real lock. Do not fake
      // a rejected invoke or release the holder before the waiter actually times out.
      const lockWaitMs = 30_000;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const schedule = vi.spyOn(globalThis, "setTimeout");
      try {
        recoveryRun = recover(receiving);
        // Wait until the acquire timer is registered before advancing past its deadline.
        await vi.waitFor(() => expect(schedule.mock.calls.some(([, delay]) => delay === lockWaitMs)).toBe(true));
        await vi.advanceTimersByTimeAsync(lockWaitMs);
      } finally {
        schedule.mockRestore();
        vi.useRealTimers();
      }
      expect(await recoveryRun).toEqual({ found: 1, dispatched: 0, failed: 1, deferred: 0 });
      expect(receiving).toHaveBeenCalledOnce();
      expect(factory.isRunning("small", "conv")).toBe(true);
      expect(errorCalls).toContainEqual([
        "Lock acquire timeout for key: session:room:conv:small", expect.any(Error),
        expect.objectContaining({ module: "SimpleLockManager", timeoutMs: lockWaitMs, holderHeldForMs: expect.any(Number) }),
      ]);
      expect(db.prepare(`SELECT status FROM invokes WHERE json_extract(metadata, '$.roomAssignmentKey') = ?`).all(pending.key))
        .toEqual([{ status: "failed" }]);
      expect(followUp).not.toHaveBeenCalled();
      expect(smallProvider.state.callCount - beforeModelCalls).toBe(1); // Holder's first call is still gated.
      expect(await readPendingRoomWork(roomFile, models)).toEqual(pending);
    }
  }
}

function testGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function readPendingRoomWork(roomFile: string, models: ReturnType<typeof createModels>, instruction = "重启后继续原核验") {
  const reader = await Harness.open(await openExistingDurableStorageReadOnly(roomFile), { models, registry: createRegistry(), readOnly: true }, BACKGROUND_CONTEXT);
  try {
    const root = await reader.root(BACKGROUND_CONTEXT);
    const entries = (await root.entries({}, 100, undefined, BACKGROUND_CONTEXT)).items;
    const key = (entries.find(entry => entry.kind === "otter.assignment" && (entry.data as { instruction?: string })?.instruction?.includes(instruction))?.data as { key: string }).key;
    const workflow = await reader.snapshot(RoomWorkflows, key, BACKGROUND_CONTEXT);
    expect(workflow?.attempt).toBeNull();
    return workflow!.accepted!;
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

async function seedUnverifiedRoomSlot(roomFile: string, models: ReturnType<typeof createModels>, actor: Awaited<ReturnType<typeof readPendingRoomWork>>["assignee"]) {
  // An occupied formal slot need not have a live in-process actor or SDK run after startup.
  const harness = await Harness.open(await openNodeSqliteStorage(roomFile), { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(async tx => { (await tx.doc(RoomFormalSlot, actor)).keys = ["unverified-existing-slot"]; }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

it("dispatches and replies by work id without ending the sender early or bouncing the reply", () => runRoomChain());
it("cold contract: recover Pi-accepted work after a restart only after actor/request isolation is available", () => runRoomChain("idle"));
it("cold recovery does not count a real occupied formal slot as a dispatched assignment", () => runRoomChain("busy"));
it("cold recovery defers a running invoke already registered for the original key", () => runRoomChain("active"));
it("cold recovery preserves unclaimed work when receiving permission is revoked", () => runRoomChain("permission"));
it("cold recovery waits for the current room turn and claims the original work once", () => runRoomChain("live-room-turn"));
it("cold recovery preserves the original assignment and does not send a followUp on lock timeout", () => runRoomChain("lock-timeout"));
it("cold recovery counts the formal claim separately from a rejected return hop", () => runRoomChain("downstream-failure"));

async function inspectUnansweredRoom({ models, roomFile, pending }: ColdFixture, next: ColdFixture["pending"]) {
  const ctx = BACKGROUND_CONTEXT;
  const reader = await Harness.open(await openExistingDurableStorageReadOnly(roomFile), { models, registry: createRegistry(), readOnly: true }, ctx);
  try {
    const oldWorkflow = await reader.snapshot(RoomWorkflows, pending.key, ctx);
    const claim = oldWorkflow?.attempt;
    const slot = await reader.snapshot(RoomFormalSlot, pending.assignee, ctx);
    const live = await reader.snapshot(LiveDoc, pending.assignee, ctx);
    const inbox = await reader.snapshot(InboxDoc, pending.assignee, ctx);
    const receipt = claim && await (await reader.submission(claim.submissionId, ctx))?.status(ctx);
    const generation = live?.runFailure && await reader.getTask(live.runFailure.taskId, ctx);
    const root = await reader.root(ctx);
    const audit = (await root.entries({}, 100, undefined, ctx)).items.filter(e => e.kind === "otter.result-held");
    const nextWorkflow = await reader.snapshot(RoomWorkflows, next.key, ctx);
    const nextReceipt = nextWorkflow?.attempt && await (await reader.submission(nextWorkflow.attempt.submissionId, ctx))?.status(ctx);
    return { oldWorkflow, claim, receipt, slot, live, inbox, generation, audit, nextWorkflow, nextReceipt };
  } finally {
    await reader.close(ctx);
  }
}

async function reproduceUnansweredSlot(fixture: ColdFixture, next: ColdFixture["pending"]) {
  const { db, factory, pending, smallProvider, runHop, recoveredEngine } = fixture;
  const toolText = "隔离假工具效果，仅写入临时应用库";
  const error = fauxAssistantMessage("", { stopReason: "error", errorMessage: "synthetic permanent refusal" });
  smallProvider.setResponses([
    fauxAssistantMessage(fauxToolCall("speak", { body: toolText }, { id: "old-tool-once" }), { stopReason: "toolUse" }),
    error, error, error,
  ]);
  const modelBefore = smallProvider.state.callCount;
  const nextText = "独立新任务的工具效果";
  const originalPrompt = DurableSession.prototype.prompt;
  const lock = (factory as unknown as { lockManager: SimpleLockManager }).lockManager;
  let originalHolder = false;
  const promptSpy = vi.spyOn(DurableSession.prototype, "prompt").mockImplementation(async function (this: DurableSession, ...args) {
    try { return await originalPrompt.apply(this, args); }
    catch (cause) {
      if (String(cause).includes("Durable turn unanswered: model_error")) {
        originalHolder = lock.isHeldBy("session:room:conv:small", invokeEpochStorage.getStore()!);
      }
      throw cause;
    }
  });
  const received: Parameters<InvokeFn>[0][] = [];
  const recover = (only?: string) => factory.recoverRoomAssignments(async input => {
    if (only && input.initialRoomAssignmentKey !== only) return;
    return recoveredEngine.executeChain({ ...input, invokeFn: params => {
      received.push(params);
      return runHop(params);
    } });
  });
  const effects = (text: string) => db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_type = 'speak' AND body = ?").get(text);
  const status = (key: string) => db.prepare(`SELECT i.status, e.body FROM invokes i JOIN entries e ON e.invoke_id = i.id
      WHERE json_extract(i.metadata, '$.roomAssignmentKey') = ? AND e.entry_type = 'invoke_end'`).all(key);
  // 失败说明已迁系统消息通道（2026-12-22）：invoke_end body 回退兼底文案，失败原因落 system 条目
  const systemNotice = (pattern: string) => db.prepare(`SELECT body FROM entries WHERE entry_type = 'system' AND body LIKE ?`).get(`%${pattern}%`) as { body: string } | undefined;
  try {
    expect(await recover(pending.key)).toEqual({ found: 2, dispatched: 1, failed: 1, deferred: 0 });
    expect(originalHolder).toBe(true);
    const snap = await inspectUnansweredRoom(fixture, next);
    expect(snap.claim).toMatchObject({ key: pending.key });
    expect(snap.claim?.hotInvokeId).toBeUndefined();
    expect(snap.receipt).toMatchObject({ requestId: `otter.formal:${pending.key}`, conversationId: pending.assignee,
      type: "input", status: "unanswered", reason: "model_error" });
    expect(snap.live?.runFailure?.inputs).toEqual([snap.claim?.submissionId]);
    expect(snap.generation).toMatchObject({ kind: "pi.generation", conversationId: pending.assignee,
      state: { status: "terminal", outcome: { status: "failed" } } });
    expect(snap.inbox?.items).toEqual([]);
    expect(snap.nextWorkflow?.attempt).toBeNull();
    expect(effects(toolText)).toEqual({ n: 1 });
    expect(status(pending.key)).toEqual([{ status: "failed", body: expect.stringContaining("行动失败") }]);
    expect(systemNotice("unanswered: model_error")?.body).toContain("unanswered: model_error");
    expect(smallProvider.state.callCount - modelBefore).toBeGreaterThanOrEqual(2);
    const beforeNext = smallProvider.state.callCount;
    smallProvider.setResponses([
      fauxAssistantMessage(fauxToolCall("speak", { body: nextText }, { id: "next-tool-once" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("yield", { to: ["user"] }, { id: "next-yield" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("新任务结束"),
    ]);
    expect(await recover()).toEqual({ found: 1, dispatched: 1, failed: 0, deferred: 0 });
    const nextSnap = await inspectUnansweredRoom(fixture, next);
    expect(nextSnap.nextWorkflow?.attempt).toMatchObject({ key: next.key, submissionId: expect.any(Number) });
    expect(nextSnap.nextReceipt).toMatchObject({ requestId: `otter.formal:${next.key}`, conversationId: next.assignee, status: "done" });
    expect(nextSnap.nextReceipt?.id).not.toBe(snap.claim?.submissionId);
    expect(await recover()).toEqual({ found: 0, dispatched: 0, failed: 0, deferred: 0 });
    expect(status(next.key)).toEqual([{ status: "completed", body: expect.any(String) }]);
    expect(smallProvider.state.callCount - beforeNext).toBe(3);
    expect(received).toHaveLength(2);
    // Deliberate duplicate start of the old exact key through the genuine invoke admission.
    const beforeDuplicate = smallProvider.state.callCount;
    await runHop(received[0]);
    expect(smallProvider.state.callCount).toBe(beforeDuplicate);
    const after = await inspectUnansweredRoom(fixture, next);
    expect(after.oldWorkflow).toMatchObject({ attempt: snap.claim, hold: "needs_review" });
    expect(after.oldWorkflow?.result).toBeUndefined();
    expect(after.receipt).toEqual(snap.receipt);
    expect(after.audit.map(e => e.data)).toEqual([expect.objectContaining({ key: pending.key, reason: "model_error", submissionId: snap.claim?.submissionId })]);
    expect(effects(toolText)).toEqual({ n: 1 });
    expect(effects(nextText)).toEqual({ n: 1 });
  } finally {
    promptSpy.mockRestore();
  }
}

it("allows a new formal claim after model failure without replaying the failed assignment", () => runRoomChain("unanswered"));
