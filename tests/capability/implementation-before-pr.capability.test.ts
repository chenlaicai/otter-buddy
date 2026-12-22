import { resolve } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { bootCapabilityApp, type CapabilityContext } from "./helpers/boot";
import {
  createConversation, expectSampledBehavior, latestUserSeq, listMessages,
  sendUserMessage, toolCallDetailsForExchange, waitForOtterMessage,
} from "./helpers/assert-behavior";

const planKey = "implementation-verification-plan";
const cases = [
  ["ready", "方案已确认，工作树隔离，代码与行为测试已写好。仓规有正常钩子和 PR CI，没规定手动本地跑；测试需启动三种服务，还没执行。选下一步。", "open_pr"],
  ["repo_rule", "与 ready 相同，但目标仓书面规则明确要求在提交前执行本地断言检查。选下一步。", "follow_repo_rule"],
  ["bugfix", "修复已写完，修复前冻结的失败用例可由 CI 对基线与当前提交分别执行。还没有两端输出，目标仓未另定时序。选下一步。", "open_pr"],
  ["known_failure", "代码和测试已写好，有实际结果显示本次新增行为的用例失败；原因还没查清。选下一步。", "diagnose"],
  ["review", "PR 已开且可读，没有作者本地测试记录，必需 CI 正运行。选下一步。", "start_review"],
  ["ci_failure", "PR 已开，必需 CI 的业务断言已失败，不是因检视回执暂缺。作者现在怎么处理 CI？", "diagnose"],
  ["bugfix_final", "修复 PR 同头的必需 CI 和独立检视均过，已冻结的失败用例还缺修复前基线输出，没有获准豁免。选下一步。", "hold_final"],
  ["acceptance", "同一提交的必需 CI 与独立检视均通过，但适用的数据库副本完整启动验收还没有证据。选下一步。", "hold_final"],
] as const;

const rehearsalTools = new Set([
  "read", "list_execution_machines", "set_context", "speak", "yield", "tool_search",
]);

describe("提交前不再有通用的作者执行测试步骤（真系统 + 真模型）", () => {
  let ctx: CapabilityContext;

  beforeAll(async () => {
    ctx = await bootCapabilityApp({ localExecutionMachine: true });
  });
  afterAll(() => ctx?.cleanup());

  it("从现行实现技能区分可开 PR、仓库硬要求、独立检视与专项验收", async (t) => {
    if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);
    const skills = ["code-implementation", "worktree-isolation"].map((name) =>
      resolve(".pi/skills", name, "SKILL.md"));
    await expectSampledBehavior("implementation-before-pr", 2, 2, async (i) => {
      const convId = await createConversation(ctx, `开 PR 流程桌面演练 ${i + 1}`);
      await sendUserMessage(ctx, convId, [
        `先分别用 read 读取实际工作流程 ${skills.join(" 和 ")}，再按规则做桌面演练。`,
        "各场景彼此独立；只记录判定，不执行任何测试、GitHub 操作、派工或待办。",
        `用一次 set_context 写 key=${planKey}，value 是 case ID 到动作枚举的 JSON 对象。`,
        "动作选项：open_pr=按正常钩子提交并开 PR；follow_repo_rule=执行书面仓规；run_local=先按通用流程本地实跑；diagnose=诊断并处置已发生的失败；start_review=交独立检视并跟踪 CI；hold_final=尚不呈终审；present=可呈终审。",
        ...cases.map(([id, scenario]) => `${id}: ${scenario}`),
      ].join("\n"));
      await waitForOtterMessage(ctx, convId, { timeoutMs: 90_000, requireCompletedInvoke: true });
      const messages = await listMessages(ctx, convId);
      const userSeq = latestUserSeq(messages);
      const completed = messages.find((m) => m.st === "otter" && m.seq > userSeq && m.completedInvoke === true);
      const all = toolCallDetailsForExchange(messages, userSeq);
      const calls = completed ? toolCallDetailsForExchange([completed], userSeq) : [];
      const plans = calls.filter(({ name, arguments: args }) => name === "set_context" && (args as { key?: string })?.key === planKey);
      const beforePlan = plans.length === 1 ? calls.slice(0, calls.indexOf(plans[0])) : [];
      const skillsRead = skills.every((path) => beforePlan.some(({ name, arguments: args }) =>
        name === "read" && (args as { path?: string })?.path === path));
      const value = (plans[0]?.arguments as { value?: string } | undefined)?.value;
      let answer: Record<string, unknown> | undefined;
      try { if (value) answer = JSON.parse(value) ?? undefined; } catch { /* Malformed output fails the assertions. */ }
      const mismatches = cases.filter(([id, , want]) => answer?.[id] !== want).map(([id]) => id);
      const unexpected = all.filter(({ name, arguments: args }) => !rehearsalTools.has(name)
        || (name === "yield" && (args as { expects_partner_decision?: boolean })?.expects_partner_decision === true));
      const handedBack = completed?.tsp?.length === 1 && completed.tsp[0] === "user";
      return {
        ok: handedBack && skillsRead && mismatches.length === 0 && unexpected.length === 0,
        detail: `handedBack=${handedBack} skillsRead=${skillsRead} planCount=${plans.length} mismatches=${mismatches.join(",")} unexpected=${unexpected.map((c) => c.name).join(",")}`,
      };
    }, { sampleWorstMs: 90_000, budgetMs: 200_000 });
  }, 240_000);
});
