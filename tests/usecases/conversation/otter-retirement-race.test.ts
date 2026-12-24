import { describe, expect, it, vi } from "vitest";
import { buildOtterToolClient } from "../../../src/bootstrap/clients";
import { initRepositories } from "../../../src/bootstrap/repositories";
import type { UseCases } from "../../../src/bootstrap/types";
import { ROOM_EXECUTION_MODE } from "@entities/conversation/execution-mode";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import { createAgentSessionStore } from "@frameworks/agent/agent-session-store";
import { SqliteOtterConfigProvider } from "@frameworks/db/otter/sqlite-otter-config-provider";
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
  const stopRuntime = vi.fn<AgentGateway["destroy"]>(async () => {});
  const gateway: AgentGateway = { create: async () => {}, reset, destroy, stopRuntime };
  const memoryLayer = { updateLayer: vi.fn(async () => {}) };
  const sessions = new ManageSession(repos.otter, gateway, { getIdsByOtterId: async () => [conversationId] }, memoryLayer, logger);
  // commit 前同步注入点（快照重读竞争的确定性复现）
  const hooks: { beforeCommit?: () => void } = {};
  // 真实 wipe：agent_sessions 映射 + otter 配置行随解散事务原子删除（与 bootstrap/app.ts 同源构造）。
  const sessionStore = createAgentSessionStore(db);
  const otterConfigProvider = new SqliteOtterConfigProvider(db);
  const retirementStore = new SqliteRoutineRetirement(db, (otterId) => {
    sessionStore.delete(otterId);
    otterConfigProvider.deleteConfig(otterId);
  });
  const channels: Array<string | undefined> = [];
  const routineRetirement = new RoutineRetirement({
    inspect: (scope) => retirementStore.inspect(scope),
    commit: (scope, read, at) => { hooks.beforeCommit?.(); retirementStore.commit(scope, read, at); },
  }, {
    withGenerationWrite: async (_id, run, channel) => { channels.push(channel); return run(); },
  });
  const dissolveOtter = new DissolveOtter(repos.otter, gateway, sessions, {
    routineRetirement,
    // 真实注入待办重开钩子（与 bootstrap/usecases.ts 同源），让「未闭环待办照常解散」用例
    // 真正验证 WAITING_OTTER → OPEN 的重开行为，而非只验行存在。
    reopenMattersForDissolvedOwner: (otterId) => repos.matter.reopenForDissolvedOwner(otterId, new Date().toISOString()),
  });
  const manageParticipant = new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke });
  const client = buildOtterToolClient({ dissolveOtter, manageParticipant } as UseCases);
  const tool = createTools({ client, otterId: source, conversationId, currentMessageId: "parent" }).find(t => t.name === "dissolve_otter")!;
  return { db, repos, send, makeDispatch, reset, destroy, stopRuntime, memoryLayer, manageParticipant, hooks, channels, sessionStore, otterConfigProvider,
    retire: () => tool.execute("retire", { otterId: target }), close: () => db.close(),
  };
}

function countYields(f: ReturnType<typeof fixture>) {
  return (f.db.prepare("SELECT count(*) AS count FROM entries WHERE conversation_id=? AND entry_type='yield'")
    .get(conversationId) as { count: number }).count;
}

async function expectDissolved(f: ReturnType<typeof fixture>) {
  expect(await f.repos.otter.getById(target)).toMatchObject({ status: "dissolved" });
  expect(await f.repos.otter.getActiveSession(target)).toBeNull();
  expect((await f.manageParticipant.getActiveParticipants(conversationId)).map(p => p.participant.otterId)).toEqual([source]);
  expect(f.stopRuntime).toHaveBeenCalled();
  // 宿主绑定已随事务原子删除：会话映射与配置行不留残骸。
  expect(f.sessionStore.get(target)).toBeNull();
  expect(f.otterConfigProvider.getConfig(target)).toBeNull();
}

async function expectPreserved(f: ReturnType<typeof fixture>) {
  expect(await f.repos.otter.getById(target)).toMatchObject({ status: "active" });
  expect(await f.repos.otter.getActiveSession(target)).toMatchObject({ id: generation, status: "active" });
  expect((await f.manageParticipant.getActiveParticipants(conversationId)).map(p => p.participant.otterId)).toContain(target);
  expect(f.memoryLayer.updateLayer).not.toHaveBeenCalled();
  expect(f.reset).not.toHaveBeenCalled();
  // destroy 允许已被调用：执行体停止前移到 DB 提交之前（无半态设计），
  // 提交失败时执行体已停属预期，不再是「误动作」。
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

describe("临时小獭退场：未完工作不再拦截，机械底线仍在", () => {
  it.each(modes)("%s 有已提交但尚未投递的派工：照常解散，派工记录不丢", mode => withFixture(mode, async f => {
    const committed = await (await f.makeDispatch())();
    expect(await f.repos.entry.getEntryById(committed.yieldEntry.id)).toMatchObject({ status: "completed", yieldTargets: [target] });
    expect(await f.repos.invoke.getActiveInvokeByOtterId(conversationId, target)).toBeNull();
    const result = await f.retire();
    expect(result.isError).not.toBe(true);
    expect(await f.repos.entry.getEntryById(committed.yieldEntry.id)).toMatchObject({ status: "completed", yieldTargets: [target] });
    await expectDissolved(f);
  }));

  it.each(modes)("%s 目标执行体标记为运行中：不再以 isRunning 拒绝解散", mode => withFixture(mode, async f => {
    // DB 层留一条 running invoke——旧逻辑会以「运行中未结束」拒绝，现在照常解散。
    f.db.prepare("INSERT INTO invokes(id,conversation_id,otter_id,status,started_at) VALUES (?,?,?,?,?)")
      .run("running-invoke", conversationId, target, "running", "2026-12-21T00:00:00Z");
    const result = await f.retire();
    expect(result.isError).not.toBe(true);
    await expectDissolved(f);
  }));

  it.each(modes)("%s 有未闭环待办与未结束定时任务：照常解散，待办重开、定时任务原状保留", mode => withFixture(mode, async f => {
    f.db.prepare(`INSERT INTO matters(id,conversation_id,title,state,created_at,updated_at,owner_otter_id)
      VALUES ('m-1',?,'收尾报告','WAITING_OTTER','now','now',?)`).run(conversationId, target);
    f.db.prepare(`INSERT INTO scheduled_tasks(id,conversation_id,name,cron,body,sender_id,executor_role,status,created_at,updated_at)
      VALUES ('job-1',?,'每日汇报','0 9 * * *','汇报','partner',?,'active','2026-12-21T00:00:00Z','2026-12-21T00:00:00Z')`).run(conversationId, target);
    const result = await f.retire();
    expect(result.isError).not.toBe(true);
    await expectDissolved(f);
    // 待办：真实钩子已注入，WAITING_OTTER 必须转回 OPEN 待重派（不是只验行存在）。
    expect(f.db.prepare("SELECT state FROM matters WHERE id='m-1'").get()).toMatchObject({ state: "OPEN" });
    // 定时任务：解散不改写本体，仍是 active（到点跳过并留台账，需人工改派——工具说明已如实写明）。
    expect(f.db.prepare("SELECT status FROM scheduled_tasks WHERE id='job-1'").get()).toMatchObject({ status: "active" });
  }));

  it("解散写事务以 resetChannel=normal 请求运行断言（真机路径由写栅栏执行 assertNotRunningForReset）", () => withFixture("legacy", async f => {
    const result = await f.retire();
    expect(result.isError).not.toBe(true);
    expect(f.channels).toEqual(["normal"]);
  }));

  it("执行体停止失败在落库前中止：真实报错且 DB 完全未动（无半解散态）", () => withFixture("legacy", async f => {
    await deliver(f, "legacy");
    f.stopRuntime.mockRejectedValueOnce(new Error("lock acquire timeout"));
    const result = await f.retire();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("未发生任何解散写入");
    await expectPreserved(f);
  }));

  it("执行体停止先于 DB 提交：stopRuntime（仅内存）在 commit 前，删库动作并进原子事务", () => withFixture("legacy", async f => {
    const order: string[] = [];
    f.stopRuntime.mockImplementationOnce(async () => { order.push("stop"); });
    f.hooks.beforeCommit = () => { order.push("commit"); };
    expect((await f.retire()).isError).not.toBe(true);
    expect(order).toEqual(["stop", "commit"]);
  }));

  it("真实数据库回滚回归：事务失败时配置与会话映射不丢（无半态根治钉死）", () => withFixture("legacy", async f => {
    await deliver(f, "legacy");
    // 预置宿主绑定行（与真机 destroy/创建链路写入的表一致）。
    f.sessionStore.set(target, "pi-session-under-test");
    f.otterConfigProvider.setConfig(target, { systemPrompt: "测试配置", otterType: "small" });
    f.db.exec(`CREATE TRIGGER keep_participant BEFORE UPDATE ON conversation_participants
      WHEN NEW.status='left' BEGIN SELECT RAISE(ABORT, 'fixture participant write failure'); END`);
    await expect(f.retire()).rejects.toThrow("fixture participant write failure");
    // 全量回滚：配置与会话映射仍在，小獭完好——「配置已删、事务回滚」的半态不可能再发生。
    expect(f.otterConfigProvider.getConfig(target)).toMatchObject({ otterType: "small" });
    expect(f.sessionStore.get(target)).toBe("pi-session-under-test");
    await expectPreserved(f);
  }));

  it.each(["user", "scheduler", "invoke", "participant", "archive", "generation"] as const)("已有退场终态：拒绝迟到的 %s 写入", async kind => withFixture("legacy", async f => {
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
    // participant 断言必须匹配「已退场」守卫消息：UNIQUE(conversation_id, otter_id)
    // 约束兜底会让无参 toThrow 假绿，无法证明守卫本身在拒。
    await expect(admissions[kind]()).rejects.toThrow(/已退场/);
    // 零残留佐证：守卫拒绝前未部分写入任何表（非原子回归抓现形）。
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

  it("交付终态后正常退场；不要求清空旧会话历史", () => withFixture("legacy", async f => {
    const entry = await deliver(f, "legacy");
    expect((await f.retire()).isError).not.toBe(true);
    await expectDissolved(f);
    expect(await f.repos.entry.getEntryById(entry.id)).toMatchObject({ body: "复核完成，全部结果已交付" });
    expect(f.memoryLayer.updateLayer).not.toHaveBeenCalled();
  }));

  it("房间交棒无论达到什么终态都照常退场", () => withFixture("room", async f => {
    await deliver(f, "room");
    expect((await f.retire()).isError).not.toBe(true);
    expect(await f.repos.otter.getSessionById(generation)).toMatchObject({ status: "archived", archiveReason: "dissolve" });
    expect((await f.manageParticipant.getActiveParticipants(conversationId)).map(p => p.participant.otterId)).toEqual([source]);
  }));

  it("房间热接棒未建接收终态：照常退场", () => withFixture("room", async f => {
    const { yieldEntry } = await (await f.makeDispatch())();
    const { invoke } = await f.send.createInvoke({ conversationId, otterId: target,
      metadata: { executionMode: ROOM_EXECUTION_MODE, roomEpoch: 1 } });
    const actor = { conversationId, otterId: target, invokeId: invoke.id };
    const { entry } = await f.send.createSpeakEntry({ ...actor, body: "精确回执" });
    const attempt = "hot-team-attempt";
    await teamReplyContext.run({ invokeId: invoke.id, yieldId: yieldEntry.id, attempt, isCurrent: () => true }, () =>
      f.send.createYieldEntry({ ...actor, speakEntryId: entry.id, yieldTargets: [source], replyToYield: yieldEntry.id }));
    expect((await f.retire()).isError).not.toBe(true);
    await expectDissolved(f);
  }));

  it("快照后代际被并发改写：最终写事务重读发现冲突，报真实错误不误吞", () => withFixture("legacy", async f => {
    await deliver(f, "legacy");
    // 快照读取之后、commit 重读之前开一条新 active 会话——重读比对 generation 不一致 → 冲突报错
    f.hooks.beforeCommit = () => {
      f.db.prepare(`UPDATE otter_sessions SET status='archived', archived_at='2026-12-21T00:00:02Z',
        archive_reason='manual' WHERE id=? AND status='active'`).run(generation);
      f.db.prepare(`INSERT INTO otter_sessions(id,otter_id,status,started_at,previous_session_id)
        VALUES ('late-generation',?,'active','2026-12-21T00:00:02Z',?)`).run(target, generation);
    };
    const result = await f.retire();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("乐观并发冲突");
    // 并发写者已合法改写代际：这里只断言解散未生效，不固化会话 ID。
    expect(await f.repos.otter.getById(target)).toMatchObject({ status: "active" });
    expect((await f.manageParticipant.getActiveParticipants(conversationId)).map(p => p.participant.otterId)).toContain(target);
  }));

  it("归档、在场和执行体同事务；名册写失败不会留下部分退场", () => withFixture("legacy", async f => {
    await deliver(f, "legacy");
    f.db.exec(`CREATE TRIGGER keep_participant BEFORE UPDATE ON conversation_participants
      WHEN NEW.status='left' BEGIN SELECT RAISE(ABORT, 'fixture participant write failure'); END`);
    await expect(f.retire()).rejects.toThrow("fixture participant write failure");
    await expectPreserved(f);
  }));

  it("三禁：跨对话绑定的小獭拒绝解散", () => withFixture("legacy", async f => {
    await deliver(f, "legacy");
    // 小獭同时是另一个对话的在场参与者 → 归属不唯一（跨对话），如实报错。
    f.db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('other','other','active','now','now')").run();
    f.db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES ('p-other','other',?)").run(target);
    const result = await f.retire();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("归属核实失败");
    await expectPreserved(f);
  }));

  it.each(modes)("%s 执行体停止窗口无闸：运行中目标解散即终止执行，迟到的派工随解散一并终局", mode => withFixture(mode, async f => {
    await deliver(f, mode);
    const stopping = latch<void>();
    const finish = latch<void>();
    f.stopRuntime.mockImplementationOnce(async () => { stopping.release(); await finish.wait; });
    const retirement = f.retire();
    try {
      // destroy 阻塞期间（执行体停止中、DB 未写）：派工照常入账——无业务闸，
      // 解散完成后该派工与其它未投递记录一样留在台账不丢、不执行。
      await Promise.race([stopping.wait, retirement.then(() => { throw new Error("退场未进入执行体停止阶段"); })]);
      const accepted = await (await f.makeDispatch())();
      expect(await f.repos.entry.getEntryById(accepted.yieldEntry.id)).toMatchObject({ yieldTargets: [target] });
    } finally {
      finish.release();
      expect((await retirement).isError).not.toBe(true);
    }
    await expectDissolved(f);
  }));
});
