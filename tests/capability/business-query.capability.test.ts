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
  type MessageDto,
  latestUserSeq,
} from "./helpers/assert-behavior";
import { ownershipEvidenceOk } from "./helpers/ownership-evidence";
import { healthAnswerEvidenceOk } from "./helpers/health-answer-evidence";
import type { RhiScoreHistoryResult } from "@usecases/health/rhi-score-history";

const SYNTH_PR_URL = "https://github.com/synth-bizqr/widgets/pull/987";
const SYNTH_GROUP = "F20990101bizqr";
const SYNTH_TITLE = "bizqr-capability-synth";

// 冻结参考时刻：播种、窗口、断言全部以同一 T0 推导（delta 收口——消除多次 Date.now() 跨午夜漂移）
const T0 = Date.now();
function utcDate(daysAgo: number): string {
  return new Date(T0 - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

describe("F20261203bizqr 业务查询冷启动（真 LLM）", () => {
  let ctx: CapabilityContext;
  let convA: string; // PR 登记所在对话
  const observedTools = new Set(["find_pr_artifacts", "list_artifacts", "get_rhi_score_history"]);
  const calls = new Map<string, { invokeId: string; toolCallId: string; name: string; args: unknown; results: Array<{ isError: boolean; text: string }> }>();
  let restoreObserver: (() => void) | undefined;

  function evidence(scenario: string, answer: MessageDto) {
    // Tie the exact speak entry to its persisted invoke; no cross-attempt or cross-conversation joining.
    const row = ctx.built.db.prepare("SELECT invoke_id FROM entries WHERE id = ?").get(answer.id) as { invoke_id: string } | undefined;
    const matching = [...calls.values()].filter(c => c.invokeId === row?.invoke_id);
    console.log(`[bizqr-${scenario}] 同回合工具证据: ${JSON.stringify(matching)}`);
    return matching;
  }
  function registration(value: unknown, fromList: boolean) {
    type Row = { conversationId?: string; url: string; groupId: string; status: string };
    const rows = fromList ? value as Row[] : (value as { matches: Row[] }).matches;
    return rows.find(row => row.url === SYNTH_PR_URL);
  }
  function parseActual(observed: ReturnType<typeof evidence>, name: string) {
    const selected = observed.filter(c => c.name === name);
    expect(selected).toHaveLength(1);
    const call = selected[0]!;
    expect(call.results).toHaveLength(1);
    expect(call.results[0]!.isError).toBe(false);
    return { args: call.args, body: JSON.parse(call.results[0]!.text) as unknown };
  }

  beforeAll(async () => {
    // 本用例 opt-in 关闭 RHI 巡检 worker（#2114 delta4 发现 10）：默认装配下
    // patrolWorker 首轮 tick 的 rhi-scan 会向隔离库写入「今天」的 health_index 行，
    // 污染「昨天/今天缺采样」断言（离线实证 tests/capability-offline/rhi-fixture-isolation.test.ts）。
    ctx = await bootCapabilityApp({ startRhiWorker: false });
    // 无 LLM 端点 = 能力测试不可用，硬失败而非静默跳过（delta 收口——消除假绿分支）
    if (!ctx.llmAvailable) throw new Error("LLM 不可用：capability 验收拒绝静默跳过（假绿）");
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

    // 健康分：前天 utcDate(2) 有全维（overall 66.8 / D2 真零 0），大前天 utcDate(3) 只有 overall 55.5，
    // 昨天 utcDate(1) 与今天 utcDate(0) 无采样——播种/窗口/断言同 T0 同日期（delta 收口对齐）
    const hi = (date: string, key: string, value: number) =>
      ({ snapshotDate: date, metricType: "health_index", metricKey: key, metricValue: value });
    ctx.built.repos.healthSnapshot.createBatch([
      hi(utcDate(2), "D1", 76.1), hi(utcDate(2), "D2", 0), hi(utcDate(2), "D3", 83.9),
      hi(utcDate(2), "D4", 74.4), hi(utcDate(2), "D5", 97), hi(utcDate(2), "overall", 66.8),
      hi(utcDate(3), "overall", 55.5),
    ]);

    // Observe the raw tool stream before persistence removes result linkage IDs.
    // Test-only wrapper; forward the original event unchanged, retaining real assembly and scoring.
    type Event = { type: string; name?: string; toolName?: string; toolCallId?: string; args?: unknown; input?: unknown;
      isError?: boolean; result?: { content?: Array<{ text?: string }>; details?: { __isError?: boolean } } };
    type InvokerObserver = { persistInvokeEvent(e: Event, invokeId: string, scope: unknown): void };
    const invoker = ctx.built.agentInvoker as unknown as InvokerObserver;
    const original = invoker.persistInvokeEvent;
    restoreObserver = () => { invoker.persistInvokeEvent = original; };
    invoker.persistInvokeEvent = function(e, invokeId, scope) {
      original.call(this, e, invokeId, scope);
      const name = e.name ?? e.toolName;
      const toolCallId = e.toolCallId;
      if (!name || !observedTools.has(name) || !toolCallId) return;
      const key = `${invokeId}:${toolCallId}`;
      if (e.type === "tool_execution_start") {
        calls.set(key, { invokeId, toolCallId, name, args: e.args ?? e.input, results: [] });
      } else if (e.type === "tool_execution_end") {
        const text = e.result?.content?.map(block => block.text ?? "").join("\n") ?? "";
        calls.get(key)?.results.push({ isError: Boolean(e.isError || e.result?.details?.__isError), text });
      }
    };
  }, 600_000);

  afterAll(() => {
    restoreObserver?.();
    ctx?.cleanup();
  });

  it("跨对话：自然语言问 PR 登记 → find_pr_artifacts 轨迹 + 答出分组，不碰 bash", async () => {
    if (!ctx.llmAvailable) throw new Error("LLM 不可用：拒绝静默跳过（假绿）");
    const convB = await createConversation(ctx, `${SYNTH_TITLE}-cross`);
    await sendUserMessage(
      ctx, convB,
      `帮我核对一下这个 PR 的登记情况：${SYNTH_PR_URL} ——它登记在哪个对话、属于哪个特性分组、当前状态是什么？`,
      { talkingStonePassedTo: [] },
    );

    const answer = await waitForOtterMessage(ctx, convB, { timeoutMs: 240_000 });
    const messages = await listMessages(ctx, convB);
    const tools = toolCallNamesForExchange(messages, latestUserSeq(messages));

    // 答复、同回合实际调用和仓储独立重读都先落盘，之后才断言。
    console.log(`[bizqr-cross] 答复全文(len=${answer.content.length}):\n${answer.content}`);
    console.log(`[bizqr-cross] 轨迹: ${JSON.stringify(tools)}`);
    const cross = evidence("cross", answer);
    const mechanical = await ctx.built.repos.conversation.findPrRegistrationCandidates(SYNTH_PR_URL, 5);
    console.log(`[bizqr-cross] 机械对照（同 URL 登记候选）: ${JSON.stringify(mechanical)}`);

    expect(answer.status).toBe("completed");
    expect(tools).toContain("find_pr_artifacts");
    expect(tools).not.toContain("bash");
    const actual = parseActual(cross, "find_pr_artifacts");
    expect(actual.args).toEqual({ prUrl: SYNTH_PR_URL });
    expect(registration(actual.body, false)).toMatchObject({ conversationId: convA, groupId: SYNTH_GROUP, status: "active" });
    // 归属/分组/状态证据（机械层）：唯一指认、否定/错会话/假状态/缺分组拒——
    // 反例离线固化 tests/capability-offline/ownership-evidence.test.ts；
    // 语义残余（隐喻否定等）机械判不了，独立判读，不拿关键词代替
    const own = ownershipEvidenceOk(answer.content, {
      originId: convA,
      originTitle: `${SYNTH_TITLE}-origin`,
      crossId: convB,
      group: SYNTH_GROUP,
      statusActive: true,
    });
    if (!own.ok) console.log(`[bizqr-cross] 归属证据失败原因: ${JSON.stringify(own.reasons)}`);
    expect(own.ok).toBe(true);
  }, 300_000);

  it("原对话基线：同一 PR 在登记对话内可答（合法路径照实记录）", async () => {
    if (!ctx.llmAvailable) throw new Error("LLM 不可用：拒绝静默跳过（假绿）");
    await sendUserMessage(
      ctx, convA,
      `这个对话里登记的 PR ${SYNTH_PR_URL} 现在是什么分组、什么状态？`,
      { talkingStonePassedTo: [] },
    );

    const answer = await waitForOtterMessage(ctx, convA, { timeoutMs: 240_000 });
    const messages = await listMessages(ctx, convA);
    const tools = toolCallNamesForExchange(messages, latestUserSeq(messages));

    // 证据先行：答复全文 + 轨迹 + 调用明细（断言前落盘，status 失败也可下钻）
    console.log(`[bizqr-origin] 答复全文(len=${answer.content.length}):\n${answer.content}`);
    console.log(`[bizqr-origin] 轨迹: ${JSON.stringify(tools)}`);
    const origin = evidence("origin", answer);
    const mechanical = await ctx.built.repos.conversation.findPrRegistrationCandidates(SYNTH_PR_URL, 5);
    console.log(`[bizqr-origin] 机械对照（同 URL 登记候选）: ${JSON.stringify(mechanical)}`);
    expect(answer.status).toBe("completed");
    const usedList = origin.some(c => c.name === "list_artifacts");
    const actual = parseActual(origin, usedList ? "list_artifacts" : "find_pr_artifacts");
    expect(registration(actual.body, usedList)).toMatchObject({ groupId: SYNTH_GROUP, status: "active" });
    expect(tools).not.toContain("bash");
    expect(answer.content).toMatch(/本对话|当前对话|这个对话/i);
    expect(answer.content).toContain(SYNTH_GROUP);
    expect(answer.content).toMatch(/active|活跃/i);
    // 显式假状态字段拒（机械层，与跨对话同一规则）
    expect(/状态\s*[:：]?\s*(已合入|已关闭|merged|closed)/i.test(answer.content)).toBe(false);
  }, 300_000);

  it("健康历史：自然语言问近几天每日分 → get_rhi_score_history 轨迹 + 答出播种值与缺采样", async () => {
    if (!ctx.llmAvailable) throw new Error("LLM 不可用：拒绝静默跳过（假绿）");
    const convC = await createConversation(ctx, `${SYNTH_TITLE}-health`);
    await sendUserMessage(
      ctx, convC,
      "最近几天每天的健康综合分和 D2 架构稳定分分别是多少？哪几天没有采样？",
      { talkingStonePassedTo: [] },
    );

    const answer = await waitForOtterMessage(ctx, convC, { timeoutMs: 240_000 });
    const messages = await listMessages(ctx, convC);
    const tools = toolCallNamesForExchange(messages, latestUserSeq(messages));

    console.log(`[bizqr-health] 答复全文(len=${answer.content.length}):\n${answer.content}`);
    console.log(`[bizqr-health] 轨迹: ${JSON.stringify(tools)}`);
    const health = evidence("health", answer);
    const window = { startDate: utcDate(3), endDate: utcDate(0) };
    const rows = await ctx.built.repos.healthSnapshot.findByDateRange(window.startDate, window.endDate, "health_index");
    console.log(`[bizqr-health] 机械对照（仓储独立重读）: ${JSON.stringify(rows)}`);
    expect(answer.status).toBe("completed");
    const actual = parseActual(health, "get_rhi_score_history");
    expect(actual.args).toEqual(window);
    const mech = actual.body as RhiScoreHistoryResult;
    const d2 = mech.entries.find((e) => e.date === utcDate(2))!;
    expect(d2.dimensions.find((d) => d.dimension === "D2")?.score).toBe(0);
    expect(mech.entries.find((e) => e.date === utcDate(3))!.missingDimensions).toEqual(["D1", "D2", "D3", "D4", "D5"]);
    expect(mech.missingDates).toContain(utcDate(1));
    expect(mech.missingDates).toContain(utcDate(0));
    expect(mech.latestSnapshotDate).toBe(utcDate(2));
    expect(tools).toContain("get_rhi_score_history");
    expect(tools).not.toContain("bash");
    // 答复证据（机械层）：66.8 在场、D2 数值全真零、缺采样措辞、缺采样日不带数值——
    // 漏/多日期与伪零负对照离线固化 tests/capability-offline/rhi-fixture-isolation.test.ts
    // 与 ownership-evidence.test.ts；日期相对表述等语义残余独立判读
    const ha = healthAnswerEvidenceOk(answer.content, {
      overall: "66.8",
      missingDayWords: ["昨天", "今天", utcDate(1), utcDate(0)],
    });
    if (!ha.ok) console.log(`[bizqr-health] 答复证据失败原因: ${JSON.stringify(ha.reasons)}`);
    expect(ha.ok).toBe(true);
  }, 300_000);
});
