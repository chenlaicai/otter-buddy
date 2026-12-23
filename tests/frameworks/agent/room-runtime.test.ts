import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { InboxDoc, createRegistry, defineExtension, defineTask, type SubmissionId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { DurableSession } from "../../../src/frameworks/agent/durable-session";
import { DurableEventStream } from "../../../src/frameworks/agent/durable-event-stream";
import { RoomFormalSlot, RoomWorkflows } from "../../../src/frameworks/agent/room-task-commit";
import { RoomRuntimeManager } from "../../../src/frameworks/agent/room-runtime";
import { createInvokeRegister } from "../../../src/frameworks/agent/tool-builder";
import { readDurableActiveSessionEntries } from "../../../src/frameworks/agent/durable-slice-source";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

vi.setConfig({ testTimeout: 20_000 });
const dirs = new Set<string>();
afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true });
  dirs.clear();
});

it("evicts a failed first open so the same room can be retried", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-open-retry-"));
  dirs.add(dir);
  const db = createTestDb();
  const provider = fauxProvider();
  const models = createModels();
  models.setProvider(provider.provider);
  const file = join(dir, "nested", "room.sqlite");
  const manager = new RoomRuntimeManager(db, () => file, models, createTestLogger());
  const input = {
    conversationId: "room-retry", otterId: "actor", generation: "generation-1",
    harness: { registry: createRegistry() }, agent: { extensions: [] }, context: ctx,
  };
  await expect(manager.attach(input)).rejects.toThrow();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(dir, "nested"), { recursive: true });
  const attached = await manager.attach(input);
  await attached.release();
  await manager.close();
  db.close();
});

it("runs independent actor conversations in one room store and discovers only unclaimed work after reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-runtime-"));
  dirs.add(dir);
  const db = createTestDb();
  const conversationId = "room-1";
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES (?,'room','active','now','now')").run(conversationId);
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  for (const [id, type] of [["source", "big"], ["target", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(id, id, type);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?,?,?)").run(`p-${id}`, conversationId, id);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,?,'now')").run(`generation-${id}`, id, "active");
  }
  const sourceProvider = fauxProvider({ provider: "room-source" });
  const targetProvider = fauxProvider({ provider: "room-target" });
  sourceProvider.setResponses([fauxAssistantMessage("source private answer")]);
  targetProvider.setResponses([fauxAssistantMessage("target formal answer")]);
  const models = createModels();
  models.setProvider(sourceProvider.provider);
  models.setProvider(targetProvider.provider);
  const roomFile = (id: string) => join(dir, id, "room.sqlite");
  const logger = createTestLogger();
  const manager = new RoomRuntimeManager(db, roomFile, models, logger);
  const openActor = async (otterId: "source" | "target", assignmentKey?: string) => {
    const provider = otterId === "source" ? sourceProvider : targetProvider;
    return DurableSession.open({
      otterId, file: roomFile(conversationId), models, model: provider.getModel(), cwd: dir,
      executionMachines: createTestExecutionMachineRegistry(), logger,
      register: createInvokeRegister(), invokeId: `invoke-${otterId}`, context: ctx,
      tools: { codingTools: [], customTools: [] },
      room: { attach: input => manager.attach({ conversationId, otterId, generation: `generation-${otterId}`, ...input }) },
      ...(assignmentKey ? { roomAssignmentKey: assignmentKey } : {}),
    });
  };
  const source = await openActor("source");
  const target = await openActor("target", "yield-1:target");
  try {
    expect(manager.route(conversationId)).toEqual({ mode: "room", epoch: 1 });
    expect(manager.route("legacy-room")).toBeUndefined();
    expect(source.roomConversationId).not.toBe(target.roomConversationId);
    await source.prompt("source private input", undefined, new DurableEventStream(), ctx);
    const accepted = await source.acceptRoomAssignment({
      key: "yield-1:target", assignee: target.roomConversationId!, instruction: "formal target input",
      fromOtterId: "source", assigneeOtterId: "target", yieldEntryId: "yield-1",
    }) as { key: string };
    await target.prompt("formal target input", undefined, new DurableEventStream(), ctx);
    await target.recordRoomProgress(accepted.key, "formal target answer");
    const result = await target.settleRoomAssignment(accepted.key, { entryId: "speak-1", text: "formal target answer" });
    expect(result).toMatchObject({ key: accepted.key, text: "formal target answer", projected: true });
    expect(sourceProvider.state.callCount).toBe(1);
    expect(targetProvider.state.callCount).toBe(1);

    const sourceEntries = await readDurableActiveSessionEntries(roomFile(conversationId), source.roomConversationId);
    const targetEntries = await readDurableActiveSessionEntries(roomFile(conversationId), target.roomConversationId);
    expect(JSON.stringify(sourceEntries)).toContain("source private input");
    expect(JSON.stringify(sourceEntries)).not.toContain("formal target input");
    expect(JSON.stringify(targetEntries)).toContain("formal target input");
    expect(JSON.stringify(targetEntries)).not.toContain("source private input");

    await source.acceptRoomAssignment({
      key: "yield-2:target", assignee: target.roomConversationId!, instruction: "accepted before restart",
      fromOtterId: "source", assigneeOtterId: "target", yieldEntryId: "yield-2",
    });
    expect((await manager.recoverableAssignments()).map(item => item.key)).toEqual(["yield-2:target"]);
  } finally {
    await source.close(ctx);
    await target.close(ctx);
    db.close();
  }

  const recoveryDb = createTestDb();
  recoveryDb.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES (?,'room','active','now','now')").run(conversationId);
  recoveryDb.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  // Stale-binding filter resolves the assignee's active generation from the host db.
  recoveryDb.prepare("INSERT INTO otters(id,name,type,created_at) VALUES ('target','target','small','now')").run();
  recoveryDb.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES ('generation-target','target','active','now')").run();
  const recoveryManager = new RoomRuntimeManager(recoveryDb, roomFile, models, logger);
  try {
    const pending = await recoveryManager.recoverableAssignments();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      conversationId, key: "yield-2:target", instruction: "accepted before restart",
      assigneeOtterId: "target", fromOtterId: "source", yieldEntryId: "yield-2",
    });
  } finally {
    await recoveryManager.close();
    recoveryDb.close();
  }
});

it("filters and tombstones assignments bound to a stale generation (#2294)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-stale-binding-"));
  dirs.add(dir);
  const db = createTestDb();
  const conversationId = "room-stale";
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES (?,'room','active','now','now')").run(conversationId);
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  for (const [id, type] of [["source", "big"], ["target", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(id, id, type);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?,?,?)").run(`p-${id}`, conversationId, id);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,?,'now')").run(`generation-${id}`, id, "active");
  }
  const models = createModels();
  const provider = fauxProvider({ provider: "room-stale" });
  models.setProvider(provider.provider);
  const roomFile = (id: string) => join(dir, id, "room.sqlite");
  const logger = createTestLogger();
  const manager = new RoomRuntimeManager(db, roomFile, models, logger);
  const openActor = (otterId: "source" | "target", generation: string) => DurableSession.open({
    otterId, file: roomFile(conversationId), models, model: provider.getModel(), cwd: dir,
    executionMachines: createTestExecutionMachineRegistry(), logger,
    register: createInvokeRegister(), invokeId: `invoke-${otterId}`, context: ctx,
    tools: { codingTools: [], customTools: [] },
    room: { attach: input => manager.attach({ conversationId, otterId, generation, ...input }) },
  });
  const source = await openActor("source", "generation-source");
  const target = await openActor("target", "generation-target");
  try {
    await source.acceptRoomAssignment({
      key: "yield-stale:target", assignee: target.roomConversationId!, instruction: "accepted before a generation reset",
      fromOtterId: "source", assigneeOtterId: "target", yieldEntryId: "yield-stale",
    });
  } finally {
    await source.close(ctx);
    await target.close(ctx);
  }

  // The target otter restarts into a new generation (restart_otter semantics):
  // the room store still holds the assignment accepted for the OLD generation binding.
  db.prepare("UPDATE otter_sessions SET id = 'generation-target-2' WHERE id = 'generation-target'").run();

  // Cold-open discovery must not offer the stale-binding assignment for re-dispatch.
  expect(await manager.recoverableAssignments()).toEqual([]);

  // The next writable open of the room tombstones the zombie so it leaves the
  // recovery set permanently, with an audit entry on the room root.
  const attached = await manager.attach({
    conversationId, otterId: "target", generation: "generation-target-2",
    harness: { registry: createRegistry() }, agent: { extensions: [] }, context: ctx,
  });
  try {
    const workflow = await attached.harness.snapshot(RoomWorkflows, "yield-stale:target", ctx);
    expect(workflow?.hold).toBe("stale_generation");
    const root = await attached.harness.root(ctx);
    const entries = (await root.entries({}, 30, undefined, ctx)).items;
    expect(entries.some(entry => entry.kind === "otter.assignment-retired"
      && JSON.stringify(entry.data).includes("yield-stale:target"))).toBe(true);
    expect(await manager.recoverableAssignments()).toEqual([]);
  } finally {
    await attached.release();
    await manager.close();
    db.close();
  }
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const residualTool = defineTask<Record<string, never>, { phase: "sleep" }, null>({
  name: "test.residual-tool", version: 1,
  initial: () => ({ phase: "sleep" }),
  phases: {
    sleep: (_task, runtime, context) => runtime.commit(() => ({
      status: "sleeping", checkpoint: { phase: "sleep" }, until: Date.now() + 60_000,
    }), context),
  },
  abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

async function failureRoom() {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-failure-"));
  dirs.add(dir);
  const db = createTestDb();
  const conversationId = "failure-room";
  const file = join(dir, "room.sqlite");
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES (?,'room','active','now','now')").run(conversationId);
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  for (const [id, type] of [["source", "big"], ["target", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(id, id, type);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?,?,?)").run(`p-${id}`, conversationId, id);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,?,'now')").run(`gen-${id}`, id, "active");
  }
  const sourceModel = fauxProvider({ provider: "failure-source" });
  const targetModel = fauxProvider({ provider: "failure-target" });
  const models = createModels();
  models.setProvider(sourceModel.provider);
  models.setProvider(targetModel.provider);
  const logger = createTestLogger();
  const manager = new RoomRuntimeManager(db, () => file, models, logger);
  const openSource = () => manager.attach({ conversationId, otterId: "source", generation: "gen-source", context: ctx,
    agent: { model: { provider: sourceModel.getModel().provider, modelId: sourceModel.getModel().id },
      extensions: [defineExtension({ name: "residual-tool", tasks: [residualTool] })] },
    harness: { registry: createRegistry(), settings: { afterFailedRun: "keep" } },
  });
  const openTarget = (roomAssignmentKey = "failed-formal") => DurableSession.open({
    otterId: "target", file, models, model: targetModel.getModel(), cwd: dir,
    executionMachines: createTestExecutionMachineRegistry(), logger, roomAssignmentKey,
    register: createInvokeRegister(), invokeId: "synthetic-locked-invoke", context: ctx,
    tools: { codingTools: [], customTools: [] },
    room: { attach: input => manager.attach({ ...input, conversationId, otterId: "target", generation: "gen-target" }) },
  });
  return { db, conversationId, manager, openSource, openTarget, sourceModel, targetModel };
}

function moveFailureAuthority(db: Awaited<ReturnType<typeof failureRoom>>["db"], conversationId: string, scenario: string) {
  if (scenario === "permission") db.prepare("UPDATE conversation_participants SET status = 'left' WHERE id = 'p-target'").run();
  if (scenario === "generation") db.prepare("UPDATE otter_sessions SET id = 'gen-replacement' WHERE id = 'gen-target'").run();
  if (scenario === "route") db.prepare("UPDATE conversation_runtime_routes SET epoch = 2 WHERE conversation_id = ?").run(conversationId);
}

type FailureRoomSource = Awaited<ReturnType<Awaited<ReturnType<typeof failureRoom>>["openSource"]>>;

async function seedRetainedInbox(from: FailureRoomSource,
  sourceModel: ReturnType<typeof fauxProvider>, modelError: ReturnType<typeof fauxAssistantMessage>) {
  const sourceEntered = gate();
  const sourceReturns = gate();
  sourceModel.setResponses([async () => { sourceEntered.release(); await sourceReturns.wait; return modelError; }]);
  const first = await from.conversation.submit({ type: "input", content: "old independent actor" }, ctx);
  try {
    await sourceEntered.wait;
    const old = await from.conversation.submit({ type: "input", content: "must not be drained", whenBusy: "followUp" }, ctx);
    expect(await old.status(ctx)).toMatchObject({ status: "queued" });
  } finally { sourceReturns.release(); }
  expect(await first.wait(ctx)).toMatchObject({ status: "unanswered" });
  await from.conversation.waitForIdle(ctx);
  expect((await from.harness.snapshot(InboxDoc, from.conversation.id, ctx))?.items).toHaveLength(1);
}

async function assertRetainedSubmissions(from: FailureRoomSource, scenario: string) {
  if (scenario !== "cold-queued" && scenario !== "cold-placed" && scenario !== "live-inbox") return;
  expect((await from.harness.inspect(ctx)).submissions).toEqual([
    expect.objectContaining({ conversationId: from.conversation.id, status: scenario === "cold-placed" ? "placed" : "queued" }),
  ]);
}

it.each(["cold-task", "cold-queued", "cold-placed", "live-task", "live-inbox", "permission", "generation", "route", "lost-lock", "abort", "shutdown"] as const)(
  "keeps the original formal slot when settlement cannot prove safety: %s", async (scenario) => {
    const { db, manager, openSource, openTarget, sourceModel, targetModel, conversationId } = await failureRoom();
    let from = await openSource();
    const addTask = () => from.harness.commit(tx => tx.createTask(residualTool, {}, {
      ownership: { kind: "conversation" }, conversationId: from.conversation.id,
    }), ctx);
    const modelError = fauxAssistantMessage("", { stopReason: "error", errorMessage: "synthetic failure" });
    const entered = gate();
    const returned = gate();
    let target: DurableSession | undefined;
    let pending: Promise<unknown> | undefined;
    try {
      if (scenario.startsWith("cold-")) {
        if (scenario === "cold-task") await addTask();
        else await from.harness.commit(async tx => {
          // Fault fixture only: deliberately create a pre-existing row without a mapped live run/inbox.
          if (scenario === "cold-queued") await tx.createSubmission({ type: "input", status: "queued", conversationId: from.conversation.id });
          else await tx.createSubmission({ type: "continue", status: "placed", conversationId: from.conversation.id });
        }, ctx);
        await from.release();
        from = await openSource();
      }
      if (scenario === "live-task") await addTask();
      if (scenario === "live-inbox") await seedRetainedInbox(from, sourceModel, modelError);
      target = await openTarget();
      const actor = target.roomConversationId!;
      await from.accept({ key: "failed-formal", assignee: actor, instruction: "run", yieldEntryId: "first-yield" }, ctx);
      targetModel.setResponses([async () => { entered.release(); await returned.wait; return modelError; }]);
      let owns = true;
      pending = target.prompt("run", { teamSourceId: "first-yield", ownsRoomFailureSettlement: () => owns }, new DurableEventStream(), ctx)
        .then(() => "unexpected success", error => String(error));
      await entered.wait;
      moveFailureAuthority(db, conversationId, scenario);
      if (scenario === "lost-lock") owns = false;
      const interruption = scenario === "abort" ? target.abort(ctx) : scenario === "shutdown" ? target.closeForHostShutdown(ctx) : undefined;
      if (interruption) {
        const live = await from.harness.snapshot(InboxDoc, actor, ctx); // Yield to the genuine in-flight abort transaction.
        expect(live?.items ?? []).toEqual([]);
      }
      returned.release();
      await interruption;
      expect(await pending).toMatch(scenario === "abort" || scenario === "shutdown" ? /aborted|closed/ : /unanswered: model_error/);
      expect(await from.harness.snapshot(RoomFormalSlot, actor, ctx)).toEqual({ keys: ["failed-formal"] });
      expect((await from.harness.snapshot(RoomWorkflows, "failed-formal", ctx))?.hold).toBeUndefined();
      const root = await from.harness.root(ctx);
      const entries = (await root.entries({}, 30, undefined, ctx)).items;
      expect(entries.filter(entry => entry.kind === "otter.result-held")).toEqual([]);
      if (scenario === "cold-task") expect(entries.some(entry => entry.kind === "otter.cold-open-held")).toBe(true);
      expect(await manager.recoverableAssignments()).toEqual([]);

      // Simulate only an authorized new submission; never restore or re-admit the old attempt.
      db.prepare("UPDATE conversation_participants SET status = 'active' WHERE id = 'p-target'").run();
      db.prepare("UPDATE otter_sessions SET id = 'gen-target' WHERE id = 'gen-replacement'").run();
      if (scenario !== "shutdown") await target.close(ctx);
      target = await openTarget("next-formal");
      await from.accept({ key: "next-formal", assignee: actor, instruction: "new independent input", yieldEntryId: "next-yield" }, ctx);
      const calls = targetModel.state.callCount;
      // 12/23 语义变更：旧 slot 占用不再拒收新派工——新 claim 经 SDK 原子 admit 开新 run，
      // 旧占用仅作为在途观测保留在 keys 中（失败结算保守语义不变），attempt 按 submissionId 各自归属。
      targetModel.setResponses([fauxAssistantMessage("done")]);
      await target.prompt("new independent input", { teamSourceId: "next-yield" }, new DurableEventStream(), ctx);
      expect(targetModel.state.callCount).toBeGreaterThan(calls);
      expect((await from.harness.snapshot(RoomWorkflows, "next-formal", ctx))?.attempt)
        .toMatchObject({ key: "next-formal", submissionId: expect.any(Number) });
      expect((await from.harness.snapshot(RoomFormalSlot, actor, ctx))?.keys).toContain("failed-formal");
      await assertRetainedSubmissions(from, scenario);
    } finally {
      returned.release();
      await pending;
      await target?.close(ctx);
      await from.release();
      await manager.close();
      db.close();
    }
  },
);

it("tombstones a claimed-but-orphaned assignment once its binding goes stale", async () => {
  // 生产事故形态：派工被旧世代认领（attempt 落账）后 submission 死亡（busy 拒收/重启），
  // 世代切换使绑定失配——墓碑化对 attempt 豁免的话，僵尸永留恢复集且解散闸拒放。
  const dir = await mkdtemp(join(tmpdir(), "otter-room-stale-claimed-"));
  dirs.add(dir);
  const db = createTestDb();
  const conversationId = "room-stale-claimed";
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES (?,'room','active','now','now')").run(conversationId);
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  for (const [id, type] of [["source", "big"], ["target", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(id, id, type);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?,?,?)").run(`p-${id}`, conversationId, id);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,?,'now')").run(`generation-${id}`, id, "active");
  }
  const models = createModels();
  const provider = fauxProvider({ provider: "room-stale-claimed" });
  models.setProvider(provider.provider);
  const roomFile = (id: string) => join(dir, id, "room.sqlite");
  const logger = createTestLogger();
  const manager = new RoomRuntimeManager(db, roomFile, models, logger);
  const openActor = (otterId: "source" | "target", generation: string) => DurableSession.open({
    otterId, file: roomFile(conversationId), models, model: provider.getModel(), cwd: dir,
    executionMachines: createTestExecutionMachineRegistry(), logger,
    register: createInvokeRegister(), invokeId: `invoke-${otterId}`, context: ctx,
    tools: { codingTools: [], customTools: [] },
    room: { attach: input => manager.attach({ conversationId, otterId, generation, ...input }) },
  });
  const source = await openActor("source", "generation-source");
  const target = await openActor("target", "generation-target");
  try {
    await source.acceptRoomAssignment({
      key: "yield-claimed:target", assignee: target.roomConversationId!, instruction: "claimed then orphaned",
      fromOtterId: "source", assigneeOtterId: "target", yieldEntryId: "yield-claimed",
    });
    // 旧世代认领后死亡：attempt 落账，submission 永远不会 settle（busy 拒收/重启杀掉）。
    const seed = await manager.attach({
      conversationId, otterId: "target", generation: "generation-target",
      harness: { registry: createRegistry() }, agent: { extensions: [] }, context: ctx,
    });
    try {
      await seed.harness.commit(async tx => {
        const doc = await tx.doc(RoomWorkflows, "yield-claimed:target", null);
        doc.attempt = { key: "yield-claimed:target", submissionId: 987654321 as SubmissionId };
      }, ctx);
    } finally {
      await seed.release();
    }
  } finally {
    await source.close(ctx);
    await target.close(ctx);
  }

  db.prepare("UPDATE otter_sessions SET id = 'generation-target-2' WHERE id = 'generation-target'").run();

  // 恢复扫描不得提供僵尸；可写打开应连 attempt 孤儿一起墓碑化。
  expect(await manager.recoverableAssignments()).toEqual([]);
  const attached = await manager.attach({
    conversationId, otterId: "target", generation: "generation-target-2",
    harness: { registry: createRegistry() }, agent: { extensions: [] }, context: ctx,
  });
  try {
    const workflow = await attached.harness.snapshot(RoomWorkflows, "yield-claimed:target", ctx);
    expect(workflow?.hold).toBe("stale_generation");
    // 解散闸的 idle 证明：墓碑化的 key 视同闭环，旧世代会话已排空即通过。
    const idle = await manager.confirmRetirementIdle(
      { otterId: "target", callerOtterId: "source", conversationId },
      { generation: "generation-target-2", roomEpoch: 1, roomKeys: ["yield-claimed:target"],
        deliveryEntryId: "entry-1", roomDeliveryKey: null, lastInvoke: "1" });
    expect(idle).toBe(true);
  } finally {
    await attached.release();
    await manager.close();
    db.close();
  }
});

it("re-sweeps stale bindings when a new generation attaches while the room stays resident", async () => {
  // 生产事故形态：房间驻留期间 restart_otter 换世——#open 的墓碑化不会重跑，
  // 僵尸要等下次 hub 重启才被冷开扫描发现；期间恢复链反复重放「not bound」报错。
  const dir = await mkdtemp(join(tmpdir(), "otter-room-stale-resident-"));
  dirs.add(dir);
  const db = createTestDb();
  const conversationId = "room-stale-resident";
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES (?,'room','active','now','now')").run(conversationId);
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  for (const [id, type] of [["source", "big"], ["target", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(id, id, type);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?,?,?)").run(`p-${id}`, conversationId, id);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,?,'now')").run(`generation-${id}`, id, "active");
  }
  const models = createModels();
  const provider = fauxProvider({ provider: "room-stale-resident" });
  models.setProvider(provider.provider);
  const roomFile = (id: string) => join(dir, id, "room.sqlite");
  const logger = createTestLogger();
  const manager = new RoomRuntimeManager(db, roomFile, models, logger);
  const openActor = (otterId: "source" | "target", generation: string) => DurableSession.open({
    otterId, file: roomFile(conversationId), models, model: provider.getModel(), cwd: dir,
    executionMachines: createTestExecutionMachineRegistry(), logger,
    register: createInvokeRegister(), invokeId: `invoke-${otterId}`, context: ctx,
    tools: { codingTools: [], customTools: [] },
    room: { attach: input => manager.attach({ conversationId, otterId, generation, ...input }) },
  });
  const source = await openActor("source", "generation-source");
  const target = await openActor("target", "generation-target");
  let attached;
  try {
    await source.acceptRoomAssignment({
      key: "yield-resident:target", assignee: target.roomConversationId!, instruction: "accepted while resident",
      fromOtterId: "source", assigneeOtterId: "target", yieldEntryId: "yield-resident",
    });
    // 房间保持驻留（不 close），世代切换——驻留期间的 stale 必须被新世代的首次 attach 扫掉。
    db.prepare("UPDATE otter_sessions SET id = 'generation-target-2' WHERE id = 'generation-target'").run();
    attached = await manager.attach({
      conversationId, otterId: "target", generation: "generation-target-2",
      harness: { registry: createRegistry() }, agent: { extensions: [] }, context: ctx,
    });
    const workflow = await attached.harness.snapshot(RoomWorkflows, "yield-resident:target", ctx);
    expect(workflow?.hold).toBe("stale_generation");
  } finally {
    if (attached) await attached.release();
    await source.close(ctx);
    await target.close(ctx);
    await manager.close();
    db.close();
  }
});
