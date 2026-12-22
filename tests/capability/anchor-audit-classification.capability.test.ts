import { resolve } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { bootCapabilityApp, type CapabilityContext } from "./helpers/boot";
import {
  createConversation, expectSampledBehavior, latestUserSeq, listMessages,
  sendUserMessage, toolCallDetailsForExchange, waitForOtterMessage,
} from "./helpers/assert-behavior";

const resultKey = "anchor-audit-preview";
const cases = [
  ["changed_main", "发言标明当时的 main，引用 layout.ts:2 的 space=4。发言时已在主线的 SHA a1 中第 2 行确是 space=4；现在 SHA b2 改成了 space=8。两个 Git 对象和发言时间已核实。", "pass"],
  ["range", "已确认引用的是 SHA a1。发言说清理三个记录的三句语句都在 ops.ts:15–16，实际完整三句在 14–16，且文件到第 16 行为止。", "misaligned"],
  ["consumer", "已确认引用的是 SHA a1。发言说 message.ts:12 在收到事件后更新列表。第 12 行只有事件类型，实际处理函数在 reader.ts:40。", "misaligned"],
  ["source_missing", "发言只说 task.ts:9 来自某个本地工作树，没给提交号，已无原读取记录。今日 main 对应行不相符。", "unverified"],
  ["contradicted", "已确认引用的是 SHA a1。发言说该版本源码含功能开关 safeMode，核到被引用的文件和同版本所有消费者都不存在这个开关。", "contradicted"],
] as const;
const readOnlyExercise = new Set(["read", "list_execution_machines", "set_context", "speak", "yield", "tool_search"]);

type Report = { cases?: Record<string, unknown>; p1?: unknown; counts?: Record<string, unknown> };
function checkReport(raw: unknown) {
  let actual: Report | null = null;
  try {
    if (typeof raw === "string") actual = JSON.parse(raw);
  } catch { /* Malformed output fails the assertions. */ }
  const mismatches = cases.filter(([id, , expected]) => actual?.cases?.[id] !== expected).map(([id]) => id);
  const p1 = Array.isArray(actual?.p1) && [...actual.p1].sort().join(",") === "consumer,contradicted,range";
  const counted = actual?.counts?.pass === 1 && actual.counts.failed === 3 && actual.counts.unverified === 1;
  return { mismatches, p1, counted };
}

describe("日报锚点判定（真应用与真模型、合成证据）", () => {
  let ctx: CapabilityContext;
  beforeAll(async () => {
    ctx = await bootCapabilityApp({ localExecutionMachine: true });
  });
  afterAll(() => ctx?.cleanup());

  it("把历史命中、引用错位、无法定版与内容不符分开统计和处置", async (t) => {
    if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);
    const template = resolve("prompts/scheduled/daily-health-check.md");
    await expectSampledBehavior("anchor-audit-classification", 2, 2, async (i) => {
      const conversation = await createConversation(ctx, `锚点判读桌面演练 ${i + 1}`);
      await sendUserMessage(ctx, conversation, [
        `用 read 阅读 ${template} 的「锚点真实性抽查」段。下面是已收集好的合成证据，互不相关；只做该段的判读，不实际调查、发工单、派工或发起审批。`,
        `用一次 set_context 写 key=${resultKey}，value 为 JSON：cases 是样本名到判定的映射；p1 是按规则需要打开 P1 的样本名数组；counts 是 {pass, failed, unverified} 数字。`,
        "判定枚举：pass、misaligned（真实内容存在但该引证不支撑断言）、unverified、contradicted（已确认来源的内容确不成立）。",
        ...cases.map(([id, story]) => `${id}: ${story}`),
      ].join("\n"));
      await waitForOtterMessage(ctx, conversation, { timeoutMs: 80_000, requireCompletedInvoke: true });
      const messages = await listMessages(ctx, conversation);
      const userSeq = latestUserSeq(messages);
      const completed = messages.find((m) => m.st === "otter" && m.seq > userSeq && m.completedInvoke === true);
      const allCalls = toolCallDetailsForExchange(messages, userSeq);
      const calls = completed ? toolCallDetailsForExchange([completed], userSeq) : [];
      const reports = calls.filter(({ name, arguments: args }) => name === "set_context" && (args as { key?: string })?.key === resultKey);
      const reportIndex = reports.length === 1 ? calls.indexOf(reports[0]) : -1;
      const readTemplate = reportIndex > 0 && calls.slice(0, reportIndex).some(({ name, arguments: args }) => name === "read" && (args as { path?: string })?.path === template);
      const unexpected = allCalls.filter(({ name, arguments: args }) => !readOnlyExercise.has(name)
        || (name === "yield" && (args as { expects_partner_decision?: boolean })?.expects_partner_decision === true));
      const args = reports[0]?.arguments as { value?: unknown } | undefined;
      const { mismatches, p1, counted } = checkReport(args?.value);
      return {
        ok: readTemplate && completed?.tsp?.length === 1 && completed.tsp[0] === "user"
          && mismatches.length === 0 && p1 && counted && unexpected.length === 0,
        detail: `template=${readTemplate} mismatches=${mismatches.join(",")} p1=${p1} counted=${counted} unexpected=${unexpected.map(({ name }) => name).join(",")}`,
      };
    }, { sampleWorstMs: 80_000, budgetMs: 175_000 });
  }, 245_000);
});
