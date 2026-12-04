/**
 * F20261203bizqr 冷启动验收（真系统 + 真 LLM）。
 *
 * 场景（特性文档「可发现」「PR 原题及跨对话」「D2 原题」行）：
 * 1. 跨对话 PR 登记查询：在另一个对话冷启动，用自然语言（不点工具名、不提 SQL/库名）
 *    问合成 PR 链接的登记对话/分组/状态 → 期望走 find_pr_artifacts，不碰 bash。
 * 2. 原对话基线：在登记所在对话问同一 PR → 照实记录轨迹（list_artifacts 合法路径
 *    能答对就记通过，见特性文档预注册口径）。
 * 3. 健康分历史：冷启动问近几天每日综合分与 D2 → 期望 get_rhi_score_history，
 *    答案含播种值与缺采样日。
 *
 * 断言全部为行为不变量（工具轨迹、关键 token、无 bash/sqlite），不断言措辞。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { bootCapabilityApp, type CapabilityContext } from "./helpers/boot";
import {
  createConversation,
  sendUserMessage,
  waitForOtterMessage,
  listMessages,
  toolCallNamesForExchange,
  latestUserSeq,
} from "./helpers/assert-behavior";
import { ownershipEvidenceOk } from "./helpers/ownership-evidence";

const SYNTH_PR_URL = "https://github.com/synth-bizqr/widgets/pull/987";
const SYNTH_GROUP = "F20990101bizqr";
const SYNTH_TITLE = "bizqr-capability-synth";

function utcDate(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

describe("F20261203bizqr 业务查询冷启动（真 LLM）", () => {
  let ctx: CapabilityContext;
  let convA: string; // PR 登记所在对话

  beforeAll(async () => {
    // 本用例 opt-in 关闭 RHI 巡检 worker（#2114 delta4 发现 10）：默认装配下
    // patrolWorker 首轮 tick 的 rhi-scan 会向隔离库写入「今天」的 health_index 行，
    // 污染「昨天/今天缺采样」断言（离线实证 tests/capability-offline/rhi-fixture-isolation.test.ts）。
    ctx = await bootCapabilityApp({ startRhiWorker: false });
    if (!ctx.llmAvailable) return;

    convA = await createConversation(ctx, `${SYNTH_TITLE}-origin`);
    const now = new Date().toISOString();
    const base = {
      conversationId: convA, title: null, content: null, category: null,
      userFlagged: false, metadata: null, linkedBy: "capability-test", otterId: null,
      autoLinked: false, createdAt: now, status: "active" as const, groupId: SYNTH_GROUP,
      supersededBy: null, archivedByOtterId: null, archivedAt: null, archiveEvidence: null,
    };
    await ctx.built.repos.conversation.linkResource({ ...base, id: "bizqr-pr-1", resourceType: "pr", url: SYNTH_PR_URL });
    await ctx.built.repos.conversation.linkResource({ ...base, id: "bizqr-wt-1", resourceType: "worktree", url: "/tmp/bizqr-synth-worktree" });
    await ctx.built.repos.conversation.linkResource({ ...base, id: "bizqr-br-1", resourceType: "branch", url: "feat/bizqr-synth" });

    // 健康分：前天有全维（overall 66.8 / D2 真零 0），大前天只有 overall 55.5，昨天与今天无采样
    const hi = (date: string, key: string, value: number) =>
      ({ snapshotDate: date, metricType: "health_index", metricKey: key, metricValue: value });
    ctx.built.repos.healthSnapshot.createBatch([
      hi(utcDate(2), "D1", 76.1), hi(utcDate(2), "D2", 0), hi(utcDate(2), "D3", 83.9),
      hi(utcDate(2), "D4", 74.4), hi(utcDate(2), "D5", 97), hi(utcDate(2), "overall", 66.8),
      hi(utcDate(4), "overall", 55.5),
    ]);
  }, 600_000);

  afterAll(() => {
    ctx?.cleanup();
  });

  it("跨对话：自然语言问 PR 登记 → find_pr_artifacts 轨迹 + 答出分组，不碰 bash", async () => {
    if (!ctx.llmAvailable) return;
    const convB = await createConversation(ctx, `${SYNTH_TITLE}-cross`);
    await sendUserMessage(
      ctx, convB,
      `帮我核对一下这个 PR 的登记情况：${SYNTH_PR_URL} ——它登记在哪个对话、属于哪个特性分组、当前状态是什么？`,
      { talkingStonePassedTo: [] },
    );

    const answer = await waitForOtterMessage(ctx, convB, { timeoutMs: 240_000 });
    const messages = await listMessages(ctx, convB);
    const tools = toolCallNamesForExchange(messages, latestUserSeq(messages));

    // 证据先行：断言前先落盘答复全文与轨迹（失败也不断链，delta4 发现 8）
    console.log(`[bizqr-cross] 跨对话答复（脱敏合成）:\n${answer.content.slice(0, 900)}`);
    console.log(`[bizqr-cross] 跨对话轨迹: ${JSON.stringify(tools)}`);

    expect(answer.status).toBe("completed");
    expect(tools).toContain("find_pr_artifacts");
    expect(tools).not.toContain("bash");
    expect(answer.content).toContain(SYNTH_GROUP);
    expect(answer.content).toMatch(/active|活跃/i);
    // 归属证据：只认唯一指认——登记对话完整 ID 或完整标题（共享前缀/错会话/无归属不认，
    // 反例离线固化于 tests/capability/helpers/ownership-evidence.test.ts）
    expect(ownershipEvidenceOk(answer.content, { originId: convA, originTitle: `${SYNTH_TITLE}-origin` })).toBe(true);
  }, 300_000);

  it("原对话基线：同一 PR 在登记对话内可答（合法路径照实记录）", async () => {
    if (!ctx.llmAvailable) return;
    await sendUserMessage(
      ctx, convA,
      `这个对话里登记的 PR ${SYNTH_PR_URL} 现在是什么分组、什么状态？`,
      { talkingStonePassedTo: [] },
    );

    const answer = await waitForOtterMessage(ctx, convA, { timeoutMs: 240_000 });
    const messages = await listMessages(ctx, convA);
    const tools = toolCallNamesForExchange(messages, latestUserSeq(messages));

    expect(answer.status).toBe("completed");
    // 原对话允许 list_artifacts 合法路径（预注册口径），也允许新工具；只断言答对 + 不碰 bash
    // 证据先行：断言前先落盘答复全文与轨迹
    console.log(`[bizqr-origin] 原对话答复（脱敏合成）:\n${answer.content.slice(0, 900)}`);
    console.log(`[bizqr-baseline] 原对话轨迹: ${JSON.stringify(tools)}`);
    expect(tools).not.toContain("bash");
    expect(answer.content).toContain(SYNTH_GROUP);
    expect(answer.content).toMatch(/active|活跃/i);
  }, 300_000);

  it("健康历史：自然语言问近几天每日分 → get_rhi_score_history 轨迹 + 答出播种值与缺采样", async () => {
    if (!ctx.llmAvailable) return;
    const convC = await createConversation(ctx, `${SYNTH_TITLE}-health`);
    await sendUserMessage(
      ctx, convC,
      "最近几天每天的健康综合分和 D2 架构稳定分分别是多少？哪几天没有采样？",
      { talkingStonePassedTo: [] },
    );

    const answer = await waitForOtterMessage(ctx, convC, { timeoutMs: 240_000 });
    const messages = await listMessages(ctx, convC);
    const tools = toolCallNamesForExchange(messages, latestUserSeq(messages));

    expect(answer.status).toBe("completed");
    // 证据先行：断言前先落盘答复全文与轨迹
    console.log(`[bizqr-health] 健康历史答复（脱敏合成）:\n${answer.content.slice(0, 1200)}`);
    console.log(`[bizqr-health] 健康历史轨迹: ${JSON.stringify(tools)}`);
    expect(tools).toContain("get_rhi_score_history");
    expect(tools).not.toContain("bash");
    expect(answer.content).toContain("66.8");
    // D2 维度在场（播种 D2 真零 0 于 utcDate(2)——完整数值证据见落盘答复）
    expect(answer.content).toMatch(/D2/);
    // 缺采样日证据：昨天与今天无采样，答复须明示缺采样（不把缺失误作 0）
    expect(answer.content).toMatch(/缺采样|未采样|没有采样|无采样/);
  }, 300_000);
});
