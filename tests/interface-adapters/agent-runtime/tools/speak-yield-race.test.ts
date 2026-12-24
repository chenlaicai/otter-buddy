import { describe, expect, it, vi } from "vitest";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";

/** 最小宿主语义：speak 落账写入 lastSpeakMessageId 并记录正文；
 *  yield 不消费 lastSpeakMessageId（保留为只读最近发言参考，可重复交棒）。 */
function makeCtx(opts: {
  turnText?: string;
  speakDelayMs?: number;
  failSpeak?: boolean;
} = {}) {
  let autoSeq = 0;
  const createdYields: unknown[] = [];
  const state = {
    lastSpeakMessageId: undefined as string | undefined,
    speakBodies: [] as string[],
    turnText: opts.turnText ?? "",
    speakBodyById: new Map<string, string>(),
    createSpeakEntry: vi.fn(async () => {
      if (opts.speakDelayMs) await new Promise(r => setTimeout(r, opts.speakDelayMs));
      if (opts.failSpeak) throw new Error("simulated db failure");
      autoSeq += 1;
      return { id: `speak-entry-${autoSeq}`, entryType: "speak", sequenceNum: 10 + autoSeq, createdAt: "2026-12-24T03:00:00.000Z" };
    }),
    createYieldEntry: vi.fn(async (input: unknown) => { createdYields.push(input); return { yieldEntry: { id: "yield-1", sequenceNum: 20 }, roomHandover: false }; }),
  };
  const client = {
    conversation: {
      entry: {
        createSpeakEntry: state.createSpeakEntry,
        createYieldEntry: state.createYieldEntry,
      },
      participant: { getActive: async () => [{ otterId: "user", otterName: "user", id: "user" }] },
    },
  } as unknown as OtterToolClient;
  const ctx: ToolContext = {
    client,
    otterId: "big",
    conversationId: "conv",
    currentMessageId: "msg-1",
    currentInvokeId: "invoke-1",
    getTurnAssistantText: () => state.turnText,
    get lastSpeakMessageId() { return state.lastSpeakMessageId; },
    set lastSpeakMessageId(v: string | undefined) { state.lastSpeakMessageId = v; },
    get speakBodiesThisTurn() { return state.speakBodies; },
    get speakBodyById() { return state.speakBodyById; },
  };
  return { ctx, state, createdYields };
}

describe("搭档拍板移除 yield 前置 speak 强制校验（2026-12-24）", () => {
  it("同一工具块并行 speak+yield：yield 不等待在途 speak 落库，独立立即交棒成功", async () => {
    const { ctx, createdYields } = makeCtx({ turnText: "先把结论同步给大家，再交回。", speakDelayMs: 40 });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    let yieldSettled = false;
    const srPromise = speak.execute("s1", { body: "正式结论内容" });
    const yrPromise = yieldTool.execute("y1", { to: ["user"] }).then(r => { yieldSettled = true; return r; });
    await new Promise(r => setTimeout(r, 5));
    // 40ms 的 speak 仍在途，yield 已完成交棒、不阻塞在发言落库上
    expect(yieldSettled).toBe(true);
    const [sr, yr] = await Promise.all([srPromise, yrPromise]);
    expect(yr.isError).toBeFalsy();
    expect(sr.isError).toBeFalsy();
    expect(createdYields).toHaveLength(1);
    expect(createdYields[0]).not.toHaveProperty("speakEntryId");
  });

  it("全程不调用 speak、仅有普通文本草稿时：直接 yield 交棒成功", async () => {
    const { ctx, createdYields } = makeCtx({ turnText: "这段普通文本草稿直接留在上下文，不强制补 speak。" });
    const yieldTool = createTools(ctx).find(t => t.name === "yield")!;
    const yr = await yieldTool.execute("y1", { to: ["user"], reason: "直接交棒" });
    expect(yr.isError).toBeFalsy();
    expect(yr.content[0].text).toContain("交棒成功");
    expect(createdYields).toHaveLength(1);
    expect(ctx.lastSpeakMessageId).toBeUndefined();
  });

  it("连续两次 yield（中间不补新 speak）：两次都正常交棒，不消费 lastSpeakMessageId", async () => {
    const { ctx, createdYields } = makeCtx();
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    await speak.execute("s1", { body: "一次发言" });
    const firstId = ctx.lastSpeakMessageId;
    expect(firstId).toBeTruthy();
    const y1 = await yieldTool.execute("y1", { to: ["user"] });
    const y2 = await yieldTool.execute("y2", { to: ["user"] });
    expect(y1.isError).toBeFalsy();
    expect(y2.isError).toBeFalsy();
    expect(ctx.lastSpeakMessageId).toBe(firstId);
    expect(createdYields).toHaveLength(2);
  });

  it("并行 speak 落库失败：yield 不受牵连，照常独立交棒成功", async () => {
    const { ctx, createdYields } = makeCtx({ failSpeak: true });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;
    const [sr, yr] = await Promise.all([
      speak.execute("s1", { body: "会失败的 speak" }),
      yieldTool.execute("y1", { to: ["user"] }),
    ]);
    expect(sr.isError).toBe(true);
    expect(yr.isError).toBeFalsy();
    expect(createdYields).toHaveLength(1);
  });

  it("本轮文本含 html-card 而 body 纯文字：speak 放行落账并在回执提醒，随后紧邻 yield 正常通过", async () => {
    const { ctx } = makeCtx({ turnText: "```html-card title=\"图\"\n<svg width=\"10\"></svg>\n```" });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    const sr = await speak.execute("s1", { body: "我先用纯文字说明结论，稍后补卡片。" });
    expect(sr.isError).toBeFalsy();
    expect(sr.content[0].text).toContain("已记录发言");
    expect(sr.content[0].text).toContain("提示");

    const yr = await yieldTool.execute("y1", { to: ["user"] });
    expect(yr.isError).toBeFalsy();
  });
});
