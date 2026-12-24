import { describe, expect, it, vi } from "vitest";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";

/** 复刻 InvokeRegister 中 lastSpeakMessageId / speakBodiesThisTurn 的最小宿主语义：
 *  speak 落账写入 lastSpeakMessageId 并累计 speakBodiesThisTurn；
 *  yield 提交后宿主清空 lastSpeakMessageId（模拟 publishYieldPresentation 的消费语义）。
 */
function makeCtx(opts: { turnText?: string; speakDelayMs?: number; failSpeak?: boolean } = {}) {
  const state = {
    lastSpeakMessageId: undefined as string | undefined,
    speakBodies: [] as string[],
    turnText: opts.turnText ?? "",
    createSpeakEntry: vi.fn(async ({ body }: { body: string }) => {
      if (opts.speakDelayMs) await new Promise(r => setTimeout(r, opts.speakDelayMs));
      if (opts.failSpeak) throw new Error("simulated db failure");
      return { id: "speak-entry-1", entryType: "speak", sequenceNum: 11, createdAt: "2026-12-24T03:00:00.000Z", body };
    }),
    createYieldEntry: vi.fn(async () => ({ yieldEntry: { id: "yield-1", sequenceNum: 12 }, roomHandover: false })),
  };
  const client = {
    conversation: {
      entry: {
        createSpeakEntry: async (input: { body: string }) => {
          const entry = await state.createSpeakEntry(input);
          // speakBodiesThisTurn 由被测 speak 工具内部 push（共享同一数组引用）
          state.lastSpeakMessageId = entry.id;
          return entry;
        },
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
    get pendingSpeakTask() { return (ctx as { _pst?: Promise<void> })._pst; },
    set pendingSpeakTask(v: Promise<void> | undefined) { (ctx as { _pst?: Promise<void> })._pst = v; },
  };
  // publishYieldPresentation 真实语义在内部清 ctx.lastSpeakMessageId（经 ctx setter 写回 state）
  return { ctx, state };
}

describe("#2317 speak/yield 校验误报修复", () => {
  it("同一工具块并行 speak+yield：yield 等待 speak 落账后正常交棒，不再误报草稿/未落账", async () => {
    const { ctx, state } = makeCtx({ turnText: "先把结论同步给大家，再交回。", speakDelayMs: 30 });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    const [sr, yr] = await Promise.all([
      speak.execute("s1", { body: "正式结论内容" }),
      yieldTool.execute("y1", { to: ["user"] }),
    ]);
    expect(sr.isError).toBeFalsy();
    expect((sr.details as { entryId?: string } | undefined)?.entryId).toBe("speak-entry-1");
    expect(yr.isError).toBeFalsy();
    const yieldText = (yr.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";
    expect(yieldText).toMatch(/交棒/);
    expect(state.speakBodies).toEqual(["正式结论内容"]);
  });

  it("speak→yield→yield（中间模型输出了普通文本）：第二次报准确补 speak 指引，不误报「普通文本草稿」", async () => {
    const { ctx, state } = makeCtx({ turnText: "我把结果也同步给你。" });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    const sr = await speak.execute("s1", { body: "第一段结论" });
    expect(sr.isError).toBeFalsy();
    const y1 = await yieldTool.execute("y1", { to: ["user"] });
    expect(y1.isError).toBeFalsy();
    // 第一次 yield 消费后 lastSpeakMessageId 已被清空（tool-factory publishYieldPresentation 内部赋值）
    expect(ctx.lastSpeakMessageId).toBeUndefined();
    expect(state.speakBodies).toEqual(["第一段结论"]);

    const y2 = await yieldTool.execute("y2", { to: ["user"] });
    expect(y2.isError).toBe(true);
    expect(y2.content[0].text).not.toContain("普通文本草稿");
    expect(y2.content[0].text).not.toContain("尚未落账");
    expect(y2.content[0].text).toContain("每次交棒对应一条新的 speak");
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

  it("并行 speak 落库失败：yield 不死等，返回指引补 speak 的错误", async () => {
    const { ctx } = makeCtx({ turnText: "文本草稿", failSpeak: true });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    const [sr, yr] = await Promise.all([
      speak.execute("s1", { body: "会失败的内容" }),
      yieldTool.execute("y1", { to: ["user"] }),
    ]);
    expect(sr.isError).toBe(true);
    expect(yr.isError).toBe(true);
    expect(yr.content[0].text).toContain("普通文本草稿");
  });
});
