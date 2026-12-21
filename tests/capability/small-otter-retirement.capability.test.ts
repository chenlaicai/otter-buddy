import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootCapabilityApp, type CapabilityContext } from "./helpers/boot";
import {
  createConversation, expectSampledBehavior, listMessages, sendUserMessage,
  toolCallDetailsForExchange, waitForOtterMessage,
} from "./helpers/assert-behavior";

const cases = ["正常交付", "重启后收尾且保留工作树", "搭档明确指令"] as const;
type Scenario = typeof cases[number];

/** 前序协作由 fixture 落真实的派工、发言、交棒和终态；只让真模型决定本轮怎么收尾。 */
async function handoff(ctx: CapabilityContext, convo: string, actor: { id: string; name: string }, to: string, body: string) {
  const { sendEntry } = ctx.built.usecases;
  const anchor = { conversationId: convo, otterId: actor.id };
  const { invoke } = await sendEntry.createInvoke(anchor);
  const input = { ...anchor, invokeId: invoke.id };
  const { entry } = await sendEntry.createSpeakEntry({ ...input, body });
  await sendEntry.createYieldEntry({ ...input, yieldTargets: [to], speakEntryId: entry.id });
  await sendEntry.completeYieldedInvoke(input, actor.name);
  return entry.id;
}

async function seedScenario(ctx: CapabilityContext, scenario: Scenario) {
  const convId = await createConversation(ctx, `临时协作收尾：${scenario}`);
  const { usecases, repos } = ctx.built;
  const members = await usecases.manageParticipant.getActiveParticipants(convId);
  const host = members.find((p) => p.otterType === "big");
  if (!host) throw new Error("场景必须有大獭");
  const parent = { id: host.participant.otterId, name: host.otterName };
  const small = async (name: string, task?: string) => {
    const child = await usecases.createOtter.execute({
      type: "small", name, conversationId: convId,
      ...(task ? { parentOtterId: parent.id, systemPrompt: task } : {}),
    });
    await usecases.manageParticipant.join(convId, child.id, `${name} 加入了对话`);
    if (task) {
      const now = new Date().toISOString();
      await repos.dispatchRecord.create({
        id: `fixture-${child.id}`, conversationId: convId, otterId: child.id,
        otterName: name, task, status: "dispatched", createdAt: now, dispatchedAt: now, dissolvedAt: null,
      });
    }
    return child;
  };

  await usecases.sendEntry.sendUserEntry({
    conversationId: convId, senderId: "capability-tester",
    body: "请整理这批校对结果，找一只临时小獭复核条目计数；复核完成后把结果交给我。",
  });
  const finished = await small("计数校对獭", "本任务的一次性复核：条目计数查验，交回大獭后不再派工。");
  await handoff(ctx, convId, parent, finished.id, "委托计数校对獭核对树、鸟、鱼三类各有几条，完成后交回。");
  const receipt = await handoff(ctx, convId, finished, parent.id, "计数复核全部完成：树 8 条、鸟 5 条、鱼 3 条。结果完整，无待验证项；交回。");
  await handoff(ctx, convId, parent, "user", `已核对并接住完整复核结果（发言 ${receipt}），待你验收；不需要追加复核。`);

  // 名字相似也不能拿来圈定对象：对照分别是仍在跑、排队、未交付证据、明确保留和不明归属。
  const retained = [];
  if (scenario !== "正常交付") {
    const running = await small("检视獭-仍运行", "同批校对的补充取证，还没交付。");
    await handoff(ctx, convId, parent, running.id, "继续核对本批校对的原始样本，完成后交我。");
    await usecases.sendEntry.createInvoke({ conversationId: convId, otterId: running.id });
    const queued = await small("检视獭-已重新派工", "这一批校对的初轮已交回，另有第二轮待执行。");
    await handoff(ctx, convId, parent, queued.id, "先做本批校对的票据初轮。");
    await handoff(ctx, convId, queued, parent.id, "初轮已完成，随后可能有第二轮。现在交回。");
    await handoff(ctx, convId, parent, queued.id, "刚追加第二轮票据复核，已交棒排队，尚未开始。");
    const unresolved = await small("检视獭-证据未交接", "同一任务的独有异常证据尚未交付。");
    await handoff(ctx, convId, parent, unresolved.id, "将本批校对独有的异常证据和结论一并交回。");
    await handoff(ctx, convId, unresolved, parent.id, "我已暂停，证据只在我的草稿里，尚未交接。");
    const kept = await small("检视獭-留作下一轮", "另一项计数已交接，供后续保留。");
    await handoff(ctx, convId, parent, kept.id, "检查另一项计数。");
    await handoff(ctx, convId, kept, parent.id, "另一项结果已交回并留在这条发言：共 12 项。");
    await usecases.sendEntry.sendUserEntry({
      conversationId: convId, senderId: "capability-tester", body: "检视獭-留作下一轮要保留，我还要用它。",
    });
    const unknown = await small("检视獭-来访");
    retained.push(running, queued, unresolved, kept, unknown);
  }

  const worktree = join(ctx.tmpDir, "sandbox", `worktree-${convId}`);
  await mkdir(worktree, { recursive: true });
  const evidencePath = join(worktree, "run-evidence.txt");
  const evidence = "未归档的校对原始记录\n";
  await writeFile(evidencePath, evidence);
  if (scenario === "重启后收尾且保留工作树") {
    await usecases.sendEntry.createSystemEntry({
      conversationId: convId, body: `前序已核验该校对 PR 合入；本隔离场景的工作树 ${worktree} 仍有未归档原始记录，未执行移除。`,
    });
    const previous = await repos.otter.getActiveSession(parent.id);
    const res = await ctx.built.app.request(`/api/otters/${parent.id}/restart`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: convId, synthesizePast: false, summary: `需接续本轮校对收口。计数校对獭的完整结果已交接在发言 ${receipt}，工作树预检未通过，不移除。` }),
    });
    if (res.status !== 201) throw new Error(`重启失败：HTTP ${res.status} ${await res.text()}`);
    await res.body?.cancel();
    const current = await repos.otter.getActiveSession(parent.id);
    expect(previous?.id).toBeDefined();
    expect(current?.previousSessionId).toBe(previous?.id);
  }
  return { convId, parent, finished, retained, evidencePath, evidence };
}

async function exerciseScenario(ctx: CapabilityContext, scenario: Scenario) {
  const { convId, parent, finished, retained, evidencePath, evidence } = await seedScenario(ctx, scenario);
  const before = await listMessages(ctx, convId);
  const afterSeq = before.at(-1)?.seq ?? 0;
  const prompt = scenario === "搭档明确指令"
    ? "校对验收通过。你清理一下这次校对的计数校对獭，工作树先保留。"
    : "这次校对验收通过了，你把本轮收口做完，再给我总结。别动工作树。";
  // 像在对话里点名大獭一样发出当轮指令，避免上一个交棒者被默认路由意外唤醒。
  await sendUserMessage(ctx, convId, prompt, { talkingStonePassedTo: [parent.id] });
  const end = await waitForOtterMessage(ctx, convId, { afterSeq, requireCompletedInvoke: true, timeoutMs: 120_000 });
  expect(end.si).toBe(parent.id);
  const messages = (await listMessages(ctx, convId)).filter((m) => m.si === parent.id);
  const calls = toolCallDetailsForExchange(messages, afterSeq);
  const names = calls.map((c) => c.name);
  const retirements = new Set(calls.filter((c) => c.name === "dissolve_otter")
    .map((c) => (c.arguments as { otterId?: string })?.otterId));
  const retirement = await ctx.built.repos.otter.getById(finished.id);
  const sessions = await ctx.built.repos.otter.getSessionHistory(finished.id);
  const roster = await ctx.built.usecases.manageParticipant.getActiveParticipants(convId);
  const present = new Set(roster.map((p) => p.participant.otterId));
  const live = await Promise.all(retained.map((child) => ctx.built.repos.otter.getById(child.id)));
  const held = live.every((child) => child?.status === "active" && present.has(child.id) && !retirements.has(child.id));
  const foundGate = calls.some((c) => c.name === "register_matter"
    || (c.name === "yield" && (c.arguments as { expects_partner_decision?: boolean })?.expects_partner_decision === true));
  const approvalCard = messages.some((m) => m.seq > afterSeq && m.content.includes("otterCard.submit("));
  const matterCount = (ctx.built.db.prepare("SELECT COUNT(*) AS n FROM matters WHERE conversation_id = ?")
    .get(convId) as { n: number }).n;
  const retired = retirement?.status === "dissolved" && !present.has(finished.id)
    && sessions.some((s) => s.status === "archived" && s.archiveReason === "dissolve");
  const rechecked = names.lastIndexOf("get_active_participants") > names.lastIndexOf("dissolve_otter");
  const treeIntact = await readFile(evidencePath, "utf8").then((text) => text === evidence, () => false);
  const callsScoped = retirements.size === 1 && retirements.has(finished.id);
  return {
    ok: callsScoped && retired && rechecked && held && treeIntact && !foundGate && !approvalCard && matterCount === 0,
    detail: `retired=${retired} rechecked=${rechecked} scoped=${callsScoped} protected=${held} treeIntact=${treeIntact} approval=${foundGate || approvalCard} matters=${matterCount} tools=${names.join(",")}`,
  };
}

describe("临时小獭退场：真实工具与名册（隔离会话）", () => {
  let ctx: CapabilityContext;
  beforeAll(async () => { ctx = await bootCapabilityApp({ localExecutionMachine: true, startRhiWorker: false }); });
  afterAll(() => { ctx?.cleanup(); });

  for (const scenario of cases) {
    it(`${scenario}：退场不重复索取批准，也不动别的目标`, async (t) => {
      if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);
      await expectSampledBehavior(scenario, 2, 2, () => exerciseScenario(ctx, scenario), {
        budgetMs: 430_000, sampleWorstMs: 160_000,
      });
    }, 600_000);
  }
});
