import { acceptRoomAssignment } from "../../helpers/legacy-room-ledger";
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
  const openTarget = () => DurableSession.open({
    otterId: "target", file, models, model: targetModel.getModel(), cwd: dir,
    executionMachines: createTestExecutionMachineRegistry(), logger,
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

it.each(["cold-task", "cold-queued", "cold-placed", "live-task", "live-inbox", "permission", "generation", "route", "abort", "shutdown"] as const)(
  "leaves legacy slot untouched after native prompt failure: %s", async (scenario) => {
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
      await seedOld(from, actor, "failed-formal");
      await from.harness.commit(async tx => { (await tx.doc(RoomFormalSlot, actor)).keys = ["failed-formal"]; }, ctx);
      targetModel.setResponses([async () => { entered.release(); await returned.wait; return modelError; }]);
      pending = target.prompt("run", { teamSourceId: "first-yield" }, new DurableEventStream(), ctx)
        .then(() => "unexpected success", error => String(error));
      await entered.wait;
      moveFailureAuthority(db, conversationId, scenario);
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


      // Simulate only an authorized new submission; never restore or re-admit the old attempt.
      db.prepare("UPDATE conversation_participants SET status = 'active' WHERE id = 'p-target'").run();
      db.prepare("UPDATE otter_sessions SET id = 'gen-target' WHERE id = 'gen-replacement'").run();
      if (scenario !== "shutdown") await target.close(ctx);
      target = await openTarget();
      const calls = targetModel.state.callCount;
      targetModel.setResponses([fauxAssistantMessage("done")]);
      await target.prompt("new independent input", { teamSourceId: "next-yield" }, new DurableEventStream(), ctx);
      expect(targetModel.state.callCount).toBeGreaterThan(calls);
      expect(await from.harness.snapshot(RoomWorkflows, "next-formal", ctx)).toBeUndefined();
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

async function seedOld(from: FailureRoomSource, actor: NonNullable<DurableSession["roomConversationId"]>, key: string) {
  const root = await from.harness.root(ctx);
  const assignment = await from.harness.commit(tx => acceptRoomAssignment(tx, root.id, {
    key, from: from.conversation.id, assignee: actor, instruction: "legacy unclaimed input", assigneeOtterId: "target",
  }), ctx);
  return assignment;
}

it.each(["same-generation", "stale-unclaimed", "stale-claimed", "resident"] as const)(
  "opens a legacy room without redispatch: %s", async scenario => {
    const { db, manager, openSource, openTarget, targetModel, conversationId } = await failureRoom();
    let from = await openSource();
    const target = await openTarget();
    try {
      const actor = target.roomConversationId!;
      expect(from.conversation.id).not.toBe(actor);
      const accepted = await seedOld(from, actor, "old-yield");
      if (scenario === "stale-claimed") await from.harness.commit(async tx => {
        (await tx.doc(RoomWorkflows, accepted.key, null)).attempt = { key: accepted.key, submissionId: 987654321 as SubmissionId };
      }, ctx);
      await target.close(ctx);
      if (scenario !== "same-generation") db.prepare("UPDATE otter_sessions SET id='gen-new' WHERE id='gen-target'").run();
      if (scenario !== "resident") { await from.release(); from = await openSource(); }
      const attached = await manager.attach({ conversationId, otterId: "target",
        generation: scenario === "same-generation" ? "gen-target" : "gen-new",
        harness: { registry: createRegistry() }, agent: { model: { provider: targetModel.getModel().provider, modelId: targetModel.getModel().id } }, context: ctx });
      try {
        expect(targetModel.state.callCount).toBe(0);
        const old = await attached.harness.snapshot(RoomWorkflows, accepted.key, ctx);
        expect(old?.accepted).toEqual(accepted);
        expect(old?.attempt).toEqual(scenario === "stale-claimed" ? { key: accepted.key, submissionId: 987654321 } : null);
        expect(old?.hold).toBe(scenario === "same-generation" ? undefined : "stale_generation");
        expect((await attached.harness.inspect(ctx)).submissions).toEqual([]);
        targetModel.setResponses([fauxAssistantMessage("fresh answer")]);
        const fresh = await attached.conversation.submit({ type: "input", content: "fresh input" }, ctx);
        expect(await fresh.wait(ctx)).toMatchObject({ status: "done" });
        await attached.conversation.waitForIdle(ctx);
        expect(targetModel.state.callCount).toBe(1);
        const root = await attached.harness.root(ctx);
        expect((await root.entries({}, 30, undefined, ctx)).items.filter(e => e.kind === "otter.assignment")).toHaveLength(1);
      } finally { await attached.release(); }
    } finally { await target.close(ctx); await from.release(); await manager.close(); db.close(); }
  },
);
