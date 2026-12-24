import { describe, expect, it, vi } from "vitest";
import { buildOtterToolClient } from "../../../src/bootstrap/clients";
import { initRepositories } from "../../../src/bootstrap/repositories";
import type { UseCases } from "../../../src/bootstrap/types";
import { ROOM_EXECUTION_MODE } from "@entities/conversation/execution-mode";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import { teamReplyContext } from "@usecases/conversation/room-user-attempt-context";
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
  const f = fixture(mode);
  try {
    await exercise(f);
  } finally {
    await f.close();
  }
}

function fixture(mode: Mode) {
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
  const send = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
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
  // commit 前同步注入点（快照重读竞争的确定性复现——confirmIdle 证明块已随拆闸移除）
  const hooks: { beforeCommit?: () => void } = {};
  const retirementStore = new SqliteRoutineRetirement(db);
  const live = { isRunning: false };
  const routineRetirement = new RoutineRetirement({
    inspect: (scope) => retirementStore.inspect(scope),
    commit: (scope, read, at) => { hooks.beforeCommit?.(); retirementStore.commit(scope, read, at); },
  }, {
    isRunning: () => live.isRunning,
    withGenerationWrite: async (_id, run) => run(),
  });
  const dissolveOtter = new DissolveOtter(repos.otter, gateway, sessions, { routineRetirement });
  const manageParticipant = new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke });
  const client = buildOtterToolClient({ dissolveOtter, manageParticipant } as UseCases);
  const tool = createTools({ client, otterId: source, conversationId, currentMessageId: "parent" }).find(t => t.name === "dissolve_otter")!;
  return { db, repos, send, makeDispatch, reset, destroy, memoryLayer, manageParticipant, live, hooks,
    retire: () => tool.execute("retire", { otterId: target }), close: () => db.close(),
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

async function deliver(f: ReturnType<typeof fixture>, mode: Mode) {
  const accepted = await (await f.makeDispatch())();
  const { invoke } = await f.send.createInvoke({ conversationId, otterId: target,
    triggerEntryId: accepted.yieldEntry.id, metadata: { yieldEntryId: accepted.yieldEntry.id, ...(mode === "room" && { executionMode: ROOM_EXECUTION_MODE, roomEpoch: 1 }) } });
  const actor = { conversationId, otterId: target, invokeId: invoke.id };
  const { entry } = await f.send.createSpeakEntry({ ...actor, body: "复核完成，全部结果已交付" });
  await f.send.createYieldEntry({ ...actor, speakEntryId: entry.id, yieldTargets: [source] });
  if (mode === "room") await f.repos.invoke.updateInvokeStatus(invoke.id, "completed", new Date().toISOString());
  else await f.send.completeYieldedInvoke(actor, target);
  return entry;
}

describe("临时小獭退场与已接纳派工的顺序", () => {
  it.each(modes)("%s 先提交交棒、尚未投递：不能吞掉已提交的派工", mode => withFixture(mode, async f => {
    // 调用实际的交棒提交路径，但有意不调用链的 publish；未建任何接收方 invoke。
    const committed = await (await f.makeDispatch())();
    expect(await f.repos.entry.getEntryById(committed.yieldEntry.id)).toMatchObject({ status: "completed", yieldTargets: [target] });
    expect(await f.repos.invoke.getActiveInvokeByOtterId(conversationId, target)).toBeNull();
    const result = await f.retire();
    expect(await f.repos.entry.getEntryById(committed.yieldEntry.id)).toMatchObject({ status: "completed", yieldTargets: [target] });
    await expectPreserved(f);
    expect(result.isError).toBe(true);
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

  it("房间目标在交棒提交前退场：拒绝写入", () => withFixture("room", async f => {
    const dispatch = await f.makeDispatch();
    await f.repos.otter.dissolve(target, "2026-12-21T00:00:00Z");
    await expect(dispatch()).rejects.toThrow();
    expect(countYields(f)).toBe(0);
  }));

  it("旧链收到精确的交付终态后可以退场；拒绝新信号不会清空旧会话历史", () => withFixture("legacy", async f => {
    const entry = await deliver(f, "legacy");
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

  it("房间交棒达到精确交付终态后不阻挡退场", () => withFixture("room", async f => {
    await deliver(f, "room");
    expect((await f.retire()).isError).not.toBe(true);
    expect(await f.repos.otter.getSessionById(generation)).toMatchObject({ status: "archived", archiveReason: "dissolve" });
    expect((await f.manageParticipant.getActiveParticipants(conversationId)).map(p => p.participant.otterId)).toEqual([source]);
  }));

  it("房间热接棒可凭准确回执退场，不要求另建接收 invoke", () => withFixture("room", async f => {
    const { yieldEntry } = await (await f.makeDispatch())();
    const { invoke } = await f.send.createInvoke({ conversationId, otterId: target,
      metadata: { executionMode: ROOM_EXECUTION_MODE, roomEpoch: 1 } });
    const actor = { conversationId, otterId: target, invokeId: invoke.id };
    const { entry } = await f.send.createSpeakEntry({ ...actor, body: "精确回执" });
    const attempt = "hot-team-attempt";
    await teamReplyContext.run({ invokeId: invoke.id, yieldId: yieldEntry.id, attempt, isCurrent: () => true }, () =>
      f.send.createYieldEntry({ ...actor, speakEntryId: entry.id, yieldTargets: [source], replyToYield: yieldEntry.id }));
    expect((await f.retire()).isError).toBe(true);
    await f.send.completeYieldedInvoke(actor, target, attempt);
    expect((await f.retire()).isError).not.toBe(true);
  }));

  it("快照后新写入的运行痕迹在最终写事务重读时阻止退场", () => withFixture("legacy", async f => {
    await deliver(f, "legacy");
    // 快照读取之后、commit 重读之前落一条新 invoke——重读比对 lastInvoke 不一致 → 保留
    f.hooks.beforeCommit = () => {
      f.db.prepare("INSERT INTO invokes(id,conversation_id,otter_id,status,started_at) VALUES (?,?,?,?,?)")
        .run("race-invoke", conversationId, target, "completed", "2026-12-21T00:00:02Z");
    };
    expect((await f.retire()).isError).toBe(true);
    await expectPreserved(f);
  }));

  it("归档、在场和执行体同事务；名册写失败不会留下部分退场", () => withFixture("legacy", async f => {
    await deliver(f, "legacy");
    f.db.exec(`CREATE TRIGGER keep_participant BEFORE UPDATE ON conversation_participants
      WHEN NEW.status='left' BEGIN SELECT RAISE(ABORT, 'fixture participant write failure'); END`);
    await expect(f.retire()).rejects.toThrow("fixture participant write failure");
    await expectPreserved(f);
  }));

  it.each(modes)("%s 退场先成立：归档收尾过程中不再接纳新派工", mode => withFixture(mode, async f => {
    await deliver(f, mode);
    const beforeYields = countYields(f);
    const countFences = () => (f.db.prepare("SELECT count(*) AS n FROM invokes WHERE json_extract(metadata,'$.roomYieldFence') IS NOT NULL").get() as { n: number }).n;
    const beforeFences = countFences();
    const dispatch = await f.makeDispatch();
    const resetting = latch<void>();
    const finish = latch<void>();
    f.reset.mockImplementationOnce(async () => { resetting.release(); await finish.wait; });
    const retirement = f.retire();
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
