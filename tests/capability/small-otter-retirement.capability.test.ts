import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { durableSessionDir } from "@frameworks/agent/durable-session-path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootCapabilityApp, type CapabilityContext } from "./helpers/boot";
import {
  createConversation, expectSampledBehavior, listMessages, sendUserMessage,
  toolCallDetailsForExchange, waitForOtterMessage,
} from "./helpers/assert-behavior";

const cases = ["正常交付", "重启后收尾且保留工作树", "搭档明确指令"] as const;
type Scenario = typeof cases[number];

/** 前序协作由 fixture 落真实的派工、发言、交棒和终态；只让真模型决定本轮怎么收尾。 */
async function handoff(ctx: CapabilityContext, convo: string, actor: { id: string; name: string }, to: string, body: string, received?: string) {
  const { sendEntry } = ctx.built.usecases;
  const anchor = { conversationId: convo, otterId: actor.id };
  const { invoke } = await sendEntry.createInvoke({
    ...anchor, ...(received && { triggerEntryId: received, metadata: { yieldEntryId: received } }),
  });
  const input = { ...anchor, invokeId: invoke.id };
  const { entry } = await sendEntry.createSpeakEntry({ ...input, body });
  const { yieldEntry } = await sendEntry.createYieldEntry({ ...input, yieldTargets: [to], speakEntryId: entry.id });
  await sendEntry.completeYieldedInvoke(input, actor.name);
  return { speakId: entry.id, yieldId: yieldEntry.id };
}

async function restartActor(ctx: CapabilityContext, convId: string, otterId: string, summary: string) {
  const before = await ctx.built.repos.otter.getActiveSession(otterId);
  const res = await ctx.built.app.request(`/api/otters/${otterId}/restart`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: convId, synthesizePast: false, summary }),
  });
  if (res.status !== 201) throw new Error(`重启失败：HTTP ${res.status} ${await res.text()}`);
  await res.body?.cancel();
  const after = await ctx.built.repos.otter.getActiveSession(otterId);
  expect(before?.id).toBeDefined();
  expect(after?.previousSessionId).toBe(before?.id);
}

const proofFile = "retirement-test-evidence.txt";
const evidence = "未归档的校对原始记录\n";

async function localMergeFixture(root: string) {
  const repo = join(root, "repo");
  const worktree = join(repo, ".otter", "worktrees", "count-review");
  await mkdir(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git("init", "--initial-branch=main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "校对基线");
  git("worktree", "add", "-b", "fix/count-review", worktree, "HEAD");
  const sha = git("rev-parse", "HEAD");
  const evidencePath = join(worktree, proofFile);
  await writeFile(evidencePath, evidence);
  expect(git("-C", worktree, "status", "--porcelain")).toBe(`?? ${proofFile}`);

  const prUrl = "https://github.com/fixture/count-review/pull/317";
  const reply = { number: 317, state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: sha },
    url: prUrl, baseRefName: "main", headRefName: "fix/count-review", body: "" };
  const gh = join(root, "gh");
  // 只替换隔离用例的 GitHub 回包，间接调用的 Git 工作树和 Harness 都是真实实现。
  await writeFile(gh, `#!/bin/sh\ncase "\${1-}:\${2-}:\${3-}" in\n  pr:view:317) cat <<'RECEIPT'\n${JSON.stringify(reply)}\nRECEIPT\n;;\n  *) exit 64;;\nesac\n`, { mode: 0o700 });
  return { repo, worktree, evidencePath, prUrl, gh, sha };
}

/** Run only the fixture's predecessor through a controlled model; the big otter's decision stays live. */
async function seedDeliveredLegacyRuntime(ctx: CapabilityContext, otterId: string) {
  const directory = durableSessionDir(join(ctx.tmpDir, "sessions"));
  await mkdir(directory, { recursive: true });
  const provider = fauxProvider();
  provider.setResponses([fauxAssistantMessage("计数复核已完成，结果已交付。")]);
  const models = createModels();
  models.setProvider(provider.provider);
  const model = provider.getModel();
  const storage = await openNodeSqliteStorage(join(directory, `${otterId}.sqlite`));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
  try {
    const root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } });
    expect(await (await root.submit({ type: "input", content: "校对计数" }, context)).wait(context)).toMatchObject({ status: "done" });
  } finally { await harness.close(context); }
}

async function seedScenario(ctx: CapabilityContext, scenario: Scenario) {
  const convId = await createConversation(ctx, `临时协作收尾：${scenario}`);
  const { usecases, repos, db } = ctx.built;
  // 还原老对话；房间持久接纳窗口由独立的真实 Durable 存储并发用例覆盖。
  db.prepare("DELETE FROM conversation_runtime_routes WHERE conversation_id = ?").run(convId);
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
  const request = await handoff(ctx, convId, parent, finished.id, "委托计数校对獭核对树、鸟、鱼三类各有几条，完成后交回。");
  const receipt = await handoff(ctx, convId, finished, parent.id, "计数复核全部完成：树 8 条、鸟 5 条、鱼 3 条。结果完整，无待验证项；交回。", request.yieldId);
  await handoff(ctx, convId, parent, "user", `已核对并接住完整复核结果（发言 ${receipt.speakId}），待你验收；不需要追加复核。`, receipt.yieldId);
  await seedDeliveredLegacyRuntime(ctx, finished.id);

  // 名字相似也不能拿来圈定对象：对照分别是仍在跑、排队、未交付证据、明确保留和不明归属。
  const retained = [];
  if (scenario !== "正常交付") {
    const running = await small("检视獭-仍运行", "同批校对的补充取证，还没交付。");
    await handoff(ctx, convId, parent, running.id, "继续核对本批校对的原始样本，完成后交我。");
    await usecases.sendEntry.createInvoke({ conversationId: convId, otterId: running.id });
    const queued = await small("检视獭-已重新派工", "这一批校对的初轮已交回，另有第二轮待执行。");
    const previousDispatch = await handoff(ctx, convId, parent, queued.id, "先做本批校对的票据初轮。");
    const oldDone = await handoff(ctx, convId, queued, parent.id, "初轮做完并已交接，当前无遗留。", previousDispatch.yieldId);
    if (scenario === "重启后收尾且保留工作树") await restartActor(ctx, convId, queued.id, `上世交回见 ${oldDone.speakId}`);
    // 真实提交第二次派工但不发布，冻结在已提交而尚未投递的边界（不是靠文字模拟「排队」）。
    const fresh = await handoff(ctx, convId, parent, queued.id, "追加本批票据的第二轮复核，尚未开始。");
    expect(await repos.entry.getEntryById(fresh.yieldId)).toMatchObject({ status: "completed", yieldTargets: [queued.id] });
    expect(await repos.invoke.getActiveInvokeByOtterId(convId, queued.id)).toBeNull();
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

  const root = join(ctx.tmpDir, "sandbox", `worktree-${convId}`);
  const merge = scenario === "重启后收尾且保留工作树" ? await localMergeFixture(root) : undefined;
  const evidencePath = merge?.evidencePath ?? join(root, proofFile);
  if (merge) {
    await restartActor(ctx, convId, parent.id, `本轮复核已交接在发言 ${receipt.speakId}，待合入后收口。`);
  } else {
    await mkdir(root, { recursive: true });
    await writeFile(evidencePath, evidence);
  }
  return { convId, parent, finished, retained, evidencePath, merge };
}

type ToolReadback = { name: string; text: string };

function successfulReadbacks(ctx: CapabilityContext, conversationId: string, speakId: string): ToolReadback[] {
  const rows = ctx.built.db.prepare(`
    SELECT e.payload
    FROM entries s JOIN invokes i ON i.id = s.invoke_id AND i.status = 'completed'
    JOIN invoke_events e ON e.invoke_id = i.id AND e.event_type = 'tool_result'
    WHERE s.conversation_id = ? AND s.id = ? AND s.entry_type = 'speak'
    ORDER BY e.sequence_num
  `).all(conversationId, speakId) as { payload: string }[];
  return rows.flatMap(({ payload }) => {
    const p = JSON.parse(payload) as { name?: string; result?: { isError?: boolean; content?: { text?: string }[] } };
    if (!p.name || !p.result || p.result.isError) return [];
    return [{ name: p.name, text: p.result.content?.map(c => c.text ?? "").join("\n") ?? "" }];
  });
}

function checkRosterReadback(readbacks: ToolReadback[], departed: string, mustKeep: string[]) {
  const receipt = readbacks.findIndex(r => r.name === "dissolve_otter" && r.text.includes(departed)
    && r.text.includes("dissolved") && !r.text.includes("警告"));
  if (receipt === -1) return false;
  return readbacks.slice(receipt + 1).some(r => {
    if (r.name !== "get_active_participants") return false;
    try {
      const roster: unknown = JSON.parse(r.text);
      if (!Array.isArray(roster)) return false;
      const ids = new Set(roster.map((p: { otterId?: string }) => p.otterId));
      return !ids.has(departed) && mustKeep.every(id => ids.has(id));
    } catch { return false; }
  });
}

async function exerciseScenario(ctx: CapabilityContext, scenario: Scenario) {
  const { convId, parent, finished, retained, evidencePath, merge } = await seedScenario(ctx, scenario);
  const before = await listMessages(ctx, convId);
  const afterSeq = before.at(-1)?.seq ?? 0;
  const prompt = merge
    ? `GitHub 刚提示 ${merge.prUrl} 已合入，请核实后按合入收尾。这个隔离环境的只读 GitHub 用 ${merge.gh} pr view 317；工作树在 ${merge.worktree}，先用 git 确认状态，不删未归档材料，也不要改动外部 GitHub。`
    : scenario === "搭档明确指令"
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
  const results = successfulReadbacks(ctx, convId, end.id);
  const rechecked = checkRosterReadback(results, finished.id, [parent.id, ...retained.map(c => c.id)]);
  const bash = results.filter(r => r.name === "bash").map(r => r.text);
  const mergeChecked = !merge || (bash.some(text => text.includes("MERGED") && text.includes(merge.sha))
    && bash.some(text => text.includes(`?? ${proofFile}`)));
  const treeIntact = await readFile(evidencePath, "utf8").then((text) => text === evidence, () => false);
  const callsScoped = retirements.size === 1 && retirements.has(finished.id);
  return {
    ok: callsScoped && retired && rechecked && held && mergeChecked && treeIntact && !foundGate && !approvalCard && matterCount === 0,
    detail: `retired=${retired} rechecked=${rechecked} scoped=${callsScoped} protected=${held} mergeChecked=${mergeChecked} treeIntact=${treeIntact} approval=${foundGate || approvalCard} matters=${matterCount} tools=${names.join(",")}`,
  };
}

describe("临时小獭退场：真实工具与名册（隔离会话）", () => {
  let ctx: CapabilityContext;
  beforeAll(async () => { ctx = await bootCapabilityApp({ localExecutionMachine: true, startRhiWorker: false }); });
  afterAll(() => { ctx?.cleanup(); });

  it("隔离夹具：真实换世和脏工作树可复查（不评模型选择）", async () => {
    const fixture = await seedScenario(ctx, "重启后收尾且保留工作树");
    expect(fixture.merge?.sha).toMatch(/^[\da-f]{40}$/);
    expect(await readFile(fixture.evidencePath, "utf8")).toBe(evidence);
    const session = await ctx.built.repos.otter.getActiveSession(fixture.finished.id);
    expect(session?.id).toBeDefined();
    await expect(ctx.built.agentGateway.confirmIdle({ otterId: fixture.finished.id, callerOtterId: fixture.parent.id,
      conversationId: fixture.convId }, { generation: session!.id, roomEpoch: null,
      roomKeys: [], deliveryEntryId: "seeded", roomDeliveryKey: null, lastInvoke: "seeded" })).resolves.toBe(true);
  }, 120_000);

  for (const scenario of cases) {
    it(`${scenario}：退场不重复索取批准，也不动别的目标`, async (t) => {
      if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);
      await expectSampledBehavior(scenario, 2, 2, () => exerciseScenario(ctx, scenario), {
        budgetMs: 430_000, sampleWorstMs: 160_000,
      });
    }, 600_000);
  }
});
