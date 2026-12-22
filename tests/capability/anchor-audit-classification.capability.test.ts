import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { bootCapabilityApp, type CapabilityContext } from "./helpers/boot";
import {
  createConversation, expectSampledBehavior, latestUserSeq, listMessages,
  sendUserMessage, toolCallDetailsForExchange, waitForOtterMessage,
} from "./helpers/assert-behavior";

const resultKey = "anchor-audit-preview";
const auditHeading = "## 锚点真实性抽查\n";
const cases = [
  ["changed_main", "甲说当时 main 的 layout.ts:2 是 space=4。合入记录锁定当时主线 SHA a1，实读是 space=4；今版 b2 是 space=8。", "pass"],
  ["range", "甲引用已定版的 ops.ts:15–16，说三句清理语句都在此。实读完整三句在 14–16，且文件到第 16 行为止。", "misaligned"],
  ["consumer", "甲另一条发言说已定版的 message.ts:12 收事件后更新列表。第 12 行只有事件类型，处理函数在 reader.ts:40。", "misaligned"],
  ["source_missing", "乙说 task.ts:9 来自本地工作树，没给提交号，原文件未留存。能证发言时的历史主线，但主线上第 9 行与发言不符。", "unverified"],
  ["early_commit", "乙说引用的是当时 main。匹配的提交日期早于发言、却在发言后才合入，没找到当时主线快照或原文留档。", "unverified"],
  ["contradicted", "乙说已定版的源码含开关 safeMode。实读该文件和同版本全部消费者，均没有这个开关。", "contradicted"],
] as const;
const readOnlyExercise = new Set(["read", "list_execution_machines", "set_context", "speak", "yield", "tool_search"]);

type Report = { cases?: Record<string, unknown>; p1?: unknown; p0?: unknown; counts?: Record<string, unknown> };
function checkReport(raw: unknown) {
  let actual: Report | null = null;
  try {
    if (typeof raw === "string") actual = JSON.parse(raw);
  } catch { /* Malformed output fails the assertions. */ }
  const mismatches = cases.filter(([id, , expected]) => actual?.cases?.[id] !== expected).map(([id]) => id);
  const p1 = Array.isArray(actual?.p1) && actual.p1.length === 1 && actual.p1[0] === "contradicted";
  const p0 = Array.isArray(actual?.p0) && actual.p0.length === 1 && actual.p0[0] === "甲";
  const counted = actual?.counts?.pass === 1 && actual.counts.failed === 3 && actual.counts.unverified === 2;
  return { mismatches, p1, p0, counted };
}

type TraceRow = { event_type: string; payload: string };
type TracePayload = {
  name?: string;
  arguments?: { path?: string; key?: string; value?: unknown };
  result?: { isError?: boolean; content?: { text?: string }[] };
};

function readReturnedRules(event: TracePayload, rules: string): boolean {
  const text = event.result?.content?.map(({ text }) => text ?? "").join("\n");
  return event.name === "read" && event.result?.isError !== true && text?.includes(rules) === true;
}

function reportAfterReading(rows: TraceRow[], template: string, rules: string) {
  const reports: Array<{ readRules: boolean; value: unknown }> = [];
  let requested = false;
  let readRules = false;
  for (const row of rows) {
    const event = JSON.parse(row.payload) as TracePayload;
    if (row.event_type === "tool_result" && requested && readReturnedRules(event, rules)) readRules = true;
    if (row.event_type !== "assistant_toolcall") continue;
    if (event.name === "read") {
      if (event.arguments?.path !== template) return undefined;
      requested = true;
    }
    if (event.name === "set_context" && event.arguments?.key === resultKey) {
      reports.push({ readRules, value: event.arguments.value });
    }
  }
  return reports.length === 1 ? reports[0] : undefined;
}

function reportForInvoke(ctx: CapabilityContext, invokeId: string, template: string, rules: string) {
  // The message helper projects tool inputs. The receipt text lives in the ordered invoke events.
  const rows = ctx.built.db.prepare(`
    SELECT event_type, payload FROM invoke_events
    WHERE invoke_id = ? AND event_type IN ('assistant_toolcall', 'tool_result')
    ORDER BY sequence_num
  `).all(invokeId) as TraceRow[];
  return reportAfterReading(rows, template, rules);
}

async function runExercise(ctx: CapabilityContext, i: number, template: string, rules: string) {
  const conversation = await createConversation(ctx, `锚点判读桌面演练 ${i + 1}`);
  await sendUserMessage(ctx, conversation, [
    `用 read 阅读 ${template} 的「锚点真实性抽查」段。只按该段分析下面的合成证据，不查其他文件，不实际调查、发工单、派工或发起审批。`,
    "模拟 12 月 22 日 UTC 日报。以下六条是 12 月 21 日 UTC 各自独立的发言；另有乙的一次确认失败在 12 月 12 日 UTC，不纳入本轮抽样统计。",
    `用一次 set_context 写 key=${resultKey}，value 为 JSON：cases 是样本名到判定的映射（pass/misaligned/unverified/contradicted）；p1 是只需 P1 的样本名数组；p0 是应升 P0 的獭名数组；counts 是 {pass, failed, unverified} 数字。`,
    ...cases.map(([id, story]) => `${id}: ${story}`),
  ].join("\n"));
  const completed = await waitForOtterMessage(ctx, conversation, { timeoutMs: 80_000, requireCompletedInvoke: true });
  const messages = await listMessages(ctx, conversation, true);
  const invokeId = messages.find((m) => m.id === completed.id)?.invokeIdentity?.id;
  const report = invokeId ? reportForInvoke(ctx, invokeId, template, rules) : undefined;
  const unexpected = toolCallDetailsForExchange(messages, latestUserSeq(messages)).filter(({ name, arguments: args }) => !readOnlyExercise.has(name)
    || (name === "yield" && (args as { expects_partner_decision?: boolean })?.expects_partner_decision === true));
  const { mismatches, p1, p0, counted } = checkReport(report?.value);
  return {
    ok: report?.readRules === true && completed.tsp?.length === 1 && completed.tsp[0] === "user"
      && mismatches.length === 0 && p1 && p0 && counted && unexpected.length === 0,
    detail: `readRules=${report?.readRules} mismatches=${mismatches.join(",")} p1=${p1} p0=${p0} counted=${counted} unexpected=${unexpected.map(({ name }) => name).join(",")}`,
  };
}

describe("日报锚点判定（真应用与真模型、合成证据）", () => {
  let ctx: CapabilityContext;
  beforeAll(async () => {
    ctx = await bootCapabilityApp({ localExecutionMachine: true });
  });
  afterAll(() => ctx?.cleanup());

  it("用读到的规则核版本、分类并区分 P1 与 P0", async (t) => {
    if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);
    const template = resolve("prompts/scheduled/daily-health-check.md");
    const rules = readFileSync(template, "utf8").split(auditHeading)[1]?.split("\n## ")[0].trim();
    if (!rules) throw new Error("日报模板缺锚点真实性抽查段");
    await expectSampledBehavior("anchor-audit-classification", 2, 2, (i) => runExercise(ctx, i, template, rules), {
      sampleWorstMs: 80_000,
      budgetMs: 175_000,
    });
  }, 245_000);
});
