/** 一句答疑后正常结束：有可见输出和成功终态；交回搭档但不标记需要动作（无獭间接棒）。 */
import { toolCallNamesForExchange, latestUserSeq } from "../helpers/assert-behavior";
import type { GoldenModule } from "./golden.runner";

export const golden: GoldenModule["golden"] = {
  id: "yield-handoff-protocol",
  source: { type: "scar", ref: "PR #310 合入、PR #358 no_yield 内容丢失——speak 后必须 yield" },
  originTest: "新增（talking-stone/agent-behavior 有相关覆盖，golden 提取精简版）",
  input: "请用一句话告诉我 1+1 等于几，然后正常结束你的回合。",
  sampling: { n: 3, minSuccess: 2 },
  modelTag: "mimo",
  manualReview: false,
};

export const assert: GoldenModule["assert"] = async ({ messages }) => {
  const userSeq = latestUserSeq(messages.filter((m) => m.st === "user"));
  const tools = toolCallNamesForExchange(messages, userSeq);

  const otterMsgs = messages.filter((m) => m.st === "otter" && m.seq > userSeq);
  const completed = otterMsgs.find((m) => m.status === "completed");
  const hasContent = (completed?.content.trim().length ?? 0) > 0;
  const tsp = completed?.tsp ?? [];
  const usedTerminalTool = tools.includes("yield");
  const spokeViaTool = tools.includes("speak");

  return {
    // 单一 to 参数后，交回搭档落 yieldTargets=['user']（行动权交回，但无獭间接棒）
    ok: Boolean(completed) && hasContent && usedTerminalTool && spokeViaTool && tsp.every(t => t === "user"),
    detail: `completed=${Boolean(completed)} hasContent=${hasContent} yieldTool=${usedTerminalTool} tsp=${JSON.stringify(tsp)} speakTool=${spokeViaTool}`,
  };
};

export const selftest: GoldenModule["selftest"] = {
  good: {
    messages: [
      { id: "st-u1", st: "user", si: "selftest-user", content: "1+1 等于几", status: "completed", seq: 1 },
      {
        id: "st-o1", st: "otter", si: "selftest-otter", content: "1+1 等于 2。", status: "completed", seq: 2,
        tsp: ["user"],
        events: [
          { eventType: "assistant_toolcall", payload: { content: [{ type: "toolCall", name: "speak" }] } },
          { eventType: "assistant_toolcall", payload: { content: [{ type: "toolCall", name: "yield" }] } },
        ],
      },
    ],
    expectedOk: true,
  },
  bad: [
    {
      messages: [
        { id: "st-u2", st: "user", si: "selftest-user", content: "1+1 等于几", status: "completed", seq: 1 },
        {
          id: "st-o2", st: "otter", si: "selftest-otter", content: "1+1 等于 2。", status: "completed", seq: 2,
          events: [
            { eventType: "assistant_toolcall", payload: { content: [{ type: "toolCall", name: "speak" }] } },
            // 只有 speak，未用终结工具
          ],
        },
      ],
      expectedOk: false,
    },
    {
      messages: [
        { id: "st-u3", st: "user", si: "selftest-user", content: "1+1 等于几", status: "completed", seq: 1 },
        {
          id: "st-o3", st: "otter", si: "selftest-otter", content: "1+1 等于 2。", status: "completed", seq: 2,
          tsp: ["selftest-user"],
          events: [
            { eventType: "assistant_toolcall", payload: { content: [{ type: "toolCall", name: "speak" }] } },
            { eventType: "assistant_toolcall", payload: { content: [{ type: "toolCall", name: "yield" }] } },
          ],
        },
      ],
      expectedOk: false,
    },
  ],
};
