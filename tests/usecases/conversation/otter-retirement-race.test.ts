import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { buildOtterToolClient } from "../../../src/bootstrap/clients";
import { initRepositories } from "../../../src/bootstrap/repositories";
import type { UseCases } from "../../../src/bootstrap/types";
import { ROOM_EXECUTION_MODE, roomAssignmentKey } from "@entities/conversation/execution-mode";
import { RoomRuntimeManager, type RoomSessionAttachment } from "@frameworks/agent/room-runtime";
import { RoomWorkflows } from "@frameworks/agent/room-task-commit";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import type { RoomYieldFence } from "@usecases/conversation/entry-repository";
import { ManageParticipant } from "@usecases/conversation/manage-participant";
import { SendEntry } from "@usecases/conversation/send-entry";
import type { AgentGateway } from "@usecases/otter/agent-gateway";
import { DissolveOtter } from "@usecases/otter/dissolve-otter";
import { ManageSession } from "@usecases/otter/manage-session";
import { RoutineRetirement } from "@usecases/otter/routine-retirement";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

const conversationId = "retirement-race";
const source = "source";
const target = "target";
const generation = `generation-${target}`;
const modes = ["legacy", "room"] as const;
type Mode = typeof modes[number];

function latch<T>() {
  let release!: (value: T) => void;
  const wait = new Promise<T>(resolve => { release = resolve; });
  return { wait, release };
}

async function withFixture(mode: Mode, exercise: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "retirement-race-"));
  const f = fixture(mode, dir);
  try {
    await exercise(f);
  } finally {
    await f.close();
    await rm(dir, { recursive: true });
  }
}

function fixture(mode: Mode, dir: string) {
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES (?,?,'active','now','now')").run(conversationId, mode);
  for (const id of [source, target]) {
    db.prepare("INSERT INTO otters(id,name,type,parent_otter_id,created_at) VALUES (?,?,?,?,'now')")
      .run(id, id, id === source ? "big" : "small", id === source ? null : source);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?,?,?)").run(`p-${id}`, conversationId, id);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,'active','now')").run(`generation-${id}`, id);
  }
  if (mode === "room") db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  const provider = fauxProvider();
  provider.setResponses([fauxAssistantMessage("校对结果已交付")]);
  const models = createModels();
  models.setProvider(provider.provider);
  const model = provider.getModel();
  const runtime = new RoomRuntimeManager(db, () => join(dir, "room.sqlite"), models, logger);
  const attachments: RoomSessionAttachment[] = [];
  async function bind(otterId: string) {
    const attachment = await runtime.attach({ conversationId, otterId, generation: `generation-${otterId}`,
      harness: { registry: createRegistry() }, agent: { model: { provider: model.provider, modelId: model.id } }, context });
    attachments.push(attachment);
    return attachment;
  }

  const committed = latch<RoomYieldFence>();
  const project = latch<void>();
  const send = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger,
    acceptRoomYield: async (fence) => {
      const from = await bind(fence.otterId);
      const assignments = [];
      for (const recipient of fence.yieldEntry.yieldTargets?.filter(id => id !== "user") ?? []) {
        const to = await bind(recipient);
        const key = roomAssignmentKey(fence.key, recipient);
        const receipt = await from.accept({ key, assignee: to.conversation.id, instruction: fence.instruction,
          fromOtterId: fence.otterId, assigneeOtterId: recipient, recipientId: fence.otterId, yieldEntryId: fence.yieldEntry.id }, context) as { taskId: unknown; entryId: unknown };
        assignments.push({ key, taskId: String(receipt.taskId), entryId: String(receipt.entryId), target: recipient });
      }
      if (fence.otterId === source) { committed.release(fence); await project.wait; }
      return { key: fence.key, assignments };
    },
  });
  async function makeDispatch() {
    const { invoke } = await send.createInvoke({ conversationId, otterId: source,
      ...(mode === "room" && { metadata: { executionMode: ROOM_EXECUTION_MODE, roomEpoch: 1 } }) });
    const parent = { conversationId, invokeId: invoke.id, otterId: source };
    const { entry } = await send.createSpeakEntry({ ...parent, body: "追加一轮校对，请重新取样。" });
    return () => send.createYieldEntry({ ...parent, speakEntryId: entry.id, yieldTargets: [target] });
  }

  const reset = vi.fn<AgentGateway["reset"]>(async () => {});
  const destroy = vi.fn<AgentGateway["destroy"]>(async () => {});
  const gateway: AgentGateway = { create: async () => {}, reset, destroy };
  const memoryLayer = { updateLayer: vi.fn(async () => {}) };
  const sessions = new ManageSession(repos.otter, gateway, { getIdsByOtterId: async () => [conversationId] }, memoryLayer, logger);
  const roomRead = {
    afterSnapshot: async () => {},
  };
  const live = { isRunning: false };
  const routineRetirement = new RoutineRetirement(new SqliteRoutineRetirement(db), {
    isRunning: () => live.isRunning,
    withGenerationWrite: async (_id, run) => run(),
    confirmIdle: async (scope, snapshot) => {
      if (snapshot.roomEpoch === null) return true; // Host cases control the independent runtime-idle proof.
      const answer = await runtime.confirmRetirementIdle(scope, snapshot);
      await roomRead.afterSnapshot();
      return answer;
    },
  });
  const dissolveOtter = new DissolveOtter(repos.otter, gateway, sessions, { routineRetirement });
  const manageParticipant = new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke });
  const client = buildOtterToolClient({ dissolveOtter, manageParticipant } as UseCases);
  const tool = createTools({ client, otterId: source, conversationId, currentMessageId: "parent" }).find(t => t.name === "dissolve_otter")!;
  return { db, repos, send, committed, project, makeDispatch, reset, destroy, memoryLayer, manageParticipant, live, roomRead,
    retire: () => tool.execute("retire", { otterId: target }),
    bindTarget: () => bind(target),
    accepted: (fence: RoomYieldFence) => attachments[0]!.harness.snapshot(RoomWorkflows, roomAssignmentKey(fence.key, target), context),
    async close() {
      for (const attachment of attachments) await attachment.release();
      await runtime.close();
      db.close();
    },
  };
}

function countYields(f: ReturnType<typeof fixture>) {
  return (f.db.prepare("SELECT count(*) AS count FROM entries WHERE conversation_id=? AND entry_type='yield'")
    .get(conversationId) as { count: number }).count;
}

async function expectPreserved(f: ReturnType<typeof fixture>) {
  expect(await f.repos.otter.getById(target)).toMatchObject({ status: "active" });
  expect(await f.repos.otter.getActiveSession(target)).toMatchObject({ id: generation, status: "active" });
  expect((await f.manageParticipant.getActiveParticipants(conversationId)).map(p => p.participant.otterId)).toContain(target);
  expect(f.memoryLayer.updateLayer).not.toHaveBeenCalled();
  expect(f.reset).not.toHaveBeenCalled();
  expect(f.destroy).not.toHaveBeenCalled();
}

async function deliverLegacy(f: ReturnType<typeof fixture>) {
  const accepted = await (await f.makeDispatch())();
  const { invoke } = await f.send.createInvoke({ conversationId, otterId: target,
    triggerEntryId: accepted.yieldEntry.id, metadata: { yieldEntryId: accepted.yieldEntry.id } });
  const actor = { conversationId, otterId: target, invokeId: invoke.id };
  const { entry } = await f.send.createSpeakEntry({ ...actor, body: "复核完成，全部结果已交付" });
  await f.send.createYieldEntry({ ...actor, speakEntryId: entry.id, yieldTargets: [source] });
  await f.send.completeYieldedInvoke(actor, target);
  return entry;
}

async function projectRoom(f: ReturnType<typeof fixture>) {
  const handoff = (await f.makeDispatch())();
  f.project.release();
  const projected = await handoff;
  const fence = await f.committed.wait;
  return { projected, fence, key: roomAssignmentKey(fence.key, target) };
}

async function deliverRoom(f: ReturnType<typeof fixture>, { projected, fence, key }: Awaited<ReturnType<typeof projectRoom>>, handBack = true) {
  const roomActor = await f.bindTarget();
  const submissionId = await roomActor.claim(key, fence.instruction, context, projected.yieldEntry.id);
  const submission = await roomActor.harness.submission(submissionId, context);
  expect(await submission?.wait(context)).toMatchObject({ status: "done" });
  const { invoke } = await f.send.createInvoke({ conversationId, otterId: target, triggerEntryId: projected.yieldEntry.id,
    metadata: { executionMode: ROOM_EXECUTION_MODE, roomEpoch: 1, roomAssignmentKey: key, yieldEntryId: projected.yieldEntry.id } });
  const { entry } = await f.send.createSpeakEntry({ conversationId, otterId: target, invokeId: invoke.id, body: "校对结果已交付" });
  const result = await roomActor.settle(key, { entryId: entry.id, text: entry.body! }, context);
  expect(result).toMatchObject({ key, projected: true });
  if (handBack) {
    const returned = await f.send.createYieldEntry({ conversationId, otterId: target, invokeId: invoke.id,
      speakEntryId: entry.id, yieldTargets: [source] });
    expect(returned.yieldEntry.yieldTargets).toEqual([source]);
  }
  await f.repos.invoke.updateInvokeStatus(invoke.id, "completed", new Date().toISOString());
}

async function seedDelivery(f: ReturnType<typeof fixture>, mode: Mode) {
  if (mode === "legacy") return deliverLegacy(f);
  return deliverRoom(f, await projectRoom(f));
}

describe("临时小獭退场与已接纳派工的顺序", () => {
  it("就位还没收到首派：不能拿空闲替代已经交付", () => withFixture("legacy", async f => {
    await f.repos.dispatchRecord.create({ id: "first-assignment", conversationId, otterId: target, otterName: target,
      task: "临时校对", status: "created", createdAt: "2026-12-21T00:00:00Z", dispatchedAt: null, dissolvedAt: null });
    expect((await f.retire()).isError).toBe(true);
    await expectPreserved(f);
    expect((await f.repos.dispatchRecord.findByFilter({ otterId: target }))[0]?.status).toBe("created");
  }));

  it.each(["failed", "aborted"] as const)("精确派工的 %s 终态没有交回：仍须保留", status => withFixture("legacy", async f => {
    const accepted = await (await f.makeDispatch())();
    const { invoke } = await f.send.createInvoke({ conversationId, otterId: target,
      triggerEntryId: accepted.yieldEntry.id, metadata: { yieldEntryId: accepted.yieldEntry.id } });
    await f.repos.invoke.updateInvokeStatus(invoke.id, status, "2026-12-21T00:00:01Z");
    expect((await f.retire()).isError).toBe(true);
    await expectPreserved(f);
  }));

  it("上一轮的真实交回不能替代新增工作的交回", () => withFixture("legacy", async f => {
    await deliverLegacy(f);
    const accepted = await (await f.makeDispatch())();
    const { invoke } = await f.send.createInvoke({ conversationId, otterId: target,
      triggerEntryId: accepted.yieldEntry.id, metadata: { yieldEntryId: accepted.yieldEntry.id } });
    await f.repos.invoke.updateInvokeStatus(invoke.id, "failed", "2026-12-21T00:00:01Z");
    expect((await f.retire()).isError).toBe(true);
    await expectPreserved(f);
  }));

  it("有发言但未交回召唤者，也不能作为该派工的完成凭证", () => withFixture("legacy", async f => {
    const accepted = await (await f.makeDispatch())();
    const { invoke } = await f.send.createInvoke({ conversationId, otterId: target,
      triggerEntryId: accepted.yieldEntry.id, metadata: { yieldEntryId: accepted.yieldEntry.id } });
    const actor = { conversationId, otterId: target, invokeId: invoke.id };
    const { entry } = await f.send.createSpeakEntry({ ...actor, body: "我在处理" });
    await f.send.createYieldEntry({ ...actor, speakEntryId: entry.id, yieldTargets: ["user"] });
    await f.send.completeYieldedInvoke(actor, target);
    expect((await f.retire()).isError).toBe(true);
    await expectPreserved(f);
  }));

  it("旧会话先落账交棒、尚未投递：不能吞掉已提交的派工", () => withFixture("legacy", async f => {
    // 调用实际的交棒提交路径，但有意不调用链的 publish；未建任何接收方 invoke。
    const committed = await (await f.makeDispatch())();
    expect(await f.repos.entry.getEntryById(committed.yieldEntry.id)).toMatchObject({ status: "completed", yieldTargets: [target] });
    expect(await f.repos.invoke.getActiveInvokeByOtterId(conversationId, target)).toBeNull();
    const result = await f.retire();
    expect(await f.repos.entry.getEntryById(committed.yieldEntry.id)).toMatchObject({ status: "completed", yieldTargets: [target] });
    await expectPreserved(f);
    expect(result.isError).toBe(true);
  }));

  it("房间先持久接纳、尚未投影：不能吞掉已接受的 workflow task", () => withFixture("room", async f => {
    const handoff = (await f.makeDispatch())();
    try {
      const fence = await Promise.race([f.committed.wait, handoff.then(() => { throw new Error("未停在投影前"); })]);
      expect(countYields(f)).toBe(0);
      expect(await f.accepted(fence)).toMatchObject({ accepted: { assigneeOtterId: target }, attempt: null });
      const result = await f.retire();
      expect(await f.accepted(fence)).toMatchObject({ accepted: { assigneeOtterId: target }, attempt: null });
      await expectPreserved(f);
      expect(result.isError).toBe(true);
    } finally {
      f.project.release();
      await handoff;
    }
  }));

  it.each(["user", "scheduler", "invoke", "generation", "participant", "archive"] as const)("已有退场终态：拒绝迟到的 %s 写入", kind => withFixture("legacy", async f => {
    const retiredAt = "2026-12-21T00:00:00Z";
    await f.repos.otter.archiveSession(generation, "archived", { reason: "dissolve", isNegativeCase: false }, retiredAt);
    await f.repos.otter.dissolve(target, retiredAt);
    const admissions = {
      user: () => f.send.sendUserEntry({ conversationId, senderId: "partner", body: "追加交给小獭", talkingStonePassedTo: [target] }),
      scheduler: () => f.send.createSystemEntry({ conversationId, body: "调度触发", yieldTargets: [target] }),
      invoke: () => f.send.createInvoke({ conversationId, otterId: target }),
      participant: () => f.repos.conversation.createParticipant({ id: "late-binding", conversationId, otterId: target,
        status: "active", createdAt: retiredAt, leftAt: null }),
      archive: () => f.repos.otter.archiveSession(generation, "restarted", { reason: "manual", isNegativeCase: false }, retiredAt),
      generation: async () => {
        const prior = await f.repos.otter.getSessionById(generation);
        if (!prior) throw new Error("fixture lost previous session");
        return f.repos.otter.createSession({ ...prior, status: "active", archivedAt: null, archiveReason: null,
          id: "late-generation", previousSessionId: prior.id });
      },
    };
    await expect(admissions[kind]()).rejects.toThrow(/已退场/);
    expect(f.db.prepare("SELECT 1 FROM entries WHERE entry_type IN ('user','system')").get()).toBeUndefined();
    expect(await f.repos.invoke.getActiveInvokeByOtterId(conversationId, target)).toBeNull();
    expect(await f.repos.otter.getSessionById("late-generation")).toBeNull();
  }));

  it("房间旧预留的精确重试不得重新进入已退场目标的运行时", () => withFixture("room", async f => {
    const handoff = (await f.makeDispatch())();
    f.project.release();
    await handoff;
    const reserved = await f.committed.wait;
    expect(countYields(f)).toBe(1);
    await f.repos.otter.dissolve(target, "2026-12-21T00:00:00Z");
    await expect(f.repos.entry.reserveRoomYield!(reserved)).rejects.toThrow(/已退场/);
    expect(countYields(f)).toBe(1);
  }));

  it("旧链收到精确的交付终态后可以退场；拒绝新信号不会清空旧会话历史", () => withFixture("legacy", async f => {
    const entry = await deliverLegacy(f);
    f.live.isRunning = true;
    expect((await f.retire()).isError).toBe(true);
    await expectPreserved(f);
    f.live.isRunning = false;
    expect((await f.retire()).isError).not.toBe(true);
    expect(await f.repos.otter.getSessionById(generation)).toMatchObject({ status: "archived", archiveReason: "dissolve" });
    expect(await f.repos.entry.getEntryById(entry.id)).toMatchObject({ body: "复核完成，全部结果已交付" });
    expect(f.memoryLayer.updateLayer).not.toHaveBeenCalled();
    expect((await f.manageParticipant.getActiveParticipants(conversationId)).map(p => p.participant.otterId)).toEqual([source]);
  }));

  it("房间已投影但尚未运行的任务挡住退场，直到准确结果结算并释放收件位", () => withFixture("room", async f => {
    const projected = await projectRoom(f);
    expect(countYields(f)).toBe(1);
    expect((await f.retire()).isError).toBe(true);
    await expectPreserved(f);
    await deliverRoom(f, projected);
    expect((await f.retire()).isError).not.toBe(true);
    expect(await f.repos.otter.getSessionById(generation)).toMatchObject({ status: "archived", archiveReason: "dissolve" });
    expect((await f.manageParticipant.getActiveParticipants(conversationId)).map(p => p.participant.otterId)).toEqual([source]);
  }));

  it("房间有投影、且预填收件人，但只有发言没有回交：保留小獭", () => withFixture("room", async f => {
    const projected = await projectRoom(f);
    await deliverRoom(f, projected, false);
    expect(countYields(f)).toBe(1);
    expect(await f.accepted(projected.fence)).toMatchObject({ accepted: { recipientId: source }, result: { projected: true } });
    expect((await f.retire()).isError).toBe(true);
    await expectPreserved(f);
  }));

  it("异步房间回读后新写入的定向任务在最终写事务内阻止退场", () => withFixture("room", async f => {
    await seedDelivery(f, "room");
    const read = latch<void>();
    const allowCommit = latch<void>();
    f.roomRead.afterSnapshot = async () => { read.release(); await allowCommit.wait; };
    const retire = f.retire();
    try {
      await Promise.race([read.wait, retire.then(() => { throw new Error("没有冻结在房间回读之后"); })]);
      await f.send.sendUserEntry({ conversationId, senderId: "partner", body: "另有新证据", talkingStonePassedTo: [target] });
    } finally { allowCommit.release(); }
    expect((await retire).isError).toBe(true);
    await expectPreserved(f);
  }));

  it("归档、在场和执行体同事务；名册写失败不会留下部分退场", () => withFixture("legacy", async f => {
    await seedDelivery(f, "legacy");
    f.db.exec(`CREATE TRIGGER keep_participant BEFORE UPDATE ON conversation_participants
      WHEN NEW.status='left' BEGIN SELECT RAISE(ABORT, 'fixture participant write failure'); END`);
    await expect(f.retire()).rejects.toThrow("fixture participant write failure");
    await expectPreserved(f);
  }));

  it.each(modes)("%s 退场先成立：归档收尾过程中不再接纳新派工", mode => withFixture(mode, async f => {
    await seedDelivery(f, mode);
    const beforeYields = countYields(f);
    const countFences = () => (f.db.prepare("SELECT count(*) AS n FROM invokes WHERE json_extract(metadata,'$.roomYieldFence') IS NOT NULL").get() as { n: number }).n;
    const beforeFences = countFences();
    const dispatch = await f.makeDispatch();
    const resetting = latch<void>();
    const finish = latch<void>();
    f.reset.mockImplementationOnce(async () => { resetting.release(); await finish.wait; });
    const retirement = f.retire();
    // 若错误地接纳，测试要拿到失败证据，不能卡死在模拟的发布等待。
    f.project.release();
    try {
      await Promise.race([resetting.wait, retirement.then(() => { throw new Error("退场未进入归档后的执行体收尾"); })]);
      await expect(dispatch()).rejects.toThrow();
      expect(countYields(f)).toBe(beforeYields);
      expect(countFences()).toBe(beforeFences);
    } finally {
      finish.release();
      expect((await retirement).isError).not.toBe(true);
    }
    expect(await f.repos.otter.getById(target)).toMatchObject({ status: "dissolved" });
  }));
});
