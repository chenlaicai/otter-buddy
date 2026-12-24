import { describe, expect, it, vi } from "vitest";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";

/** 复刻 InvokeRegister 中 lastSpeakMessageId / speakBodiesThisTurn 的最小宿主语义：
 *  speak 落账写入 lastSpeakMessageId 并累计 speakBodiesThisTurn；
 *  yield 提交后宿主清空 lastSpeakMessageId（模拟 publishYieldPresentation 的消费语义）。
 */
function makeCtx(opts: {
  turnText?: string;
  speakDelayMs?: number;
  failSpeak?: boolean;
  createSpeakImpl?: (input: { body: string }) => Promise<{ id: string; entryType: string; sequenceNum: number; createdAt: string }>;
} = {}) {
  let autoSeq = 0;
  const state = {
    lastSpeakMessageId: undefined as string | undefined,
    speakBodies: [] as string[],
    turnText: opts.turnText ?? "",
    pendingSpeakTasks: new Set<Promise<void>>(),
    speakCommitOrder: { nextSeq: 0 },
    speakBodyById: new Map<string, string>(),
    createSpeakEntry: vi.fn(async ({ body }: { body: string }) => {
      if (opts.createSpeakImpl) return opts.createSpeakImpl({ body });
      if (opts.speakDelayMs) await new Promise(r => setTimeout(r, opts.speakDelayMs));
      if (opts.failSpeak) throw new Error("simulated db failure");
      autoSeq += 1;
      return { id: `speak-entry-${autoSeq}`, entryType: "speak", sequenceNum: 10 + autoSeq, createdAt: "2026-12-24T03:00:00.000Z" };
    }),
    createYieldEntry: vi.fn(async () => ({ yieldEntry: { id: "yield-1", sequenceNum: 20 }, roomHandover: false })),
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
    get pendingSpeakTasks() { return state.pendingSpeakTasks; },
    get speakCommitOrder() { return state.speakCommitOrder; },
    get speakBodyById() { return state.speakBodyById; },
  };
  return { ctx, state };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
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

  it("已有旧发言 A 落账时新发言 B 在途：yield 必须等待 B 并绑定 B，不错交 A", async () => {
    const bGate = deferred<{ id: string; entryType: string; sequenceNum: number; createdAt: string }>();
    const { ctx, state } = makeCtx({
      turnText: "第二段交棒内容",
      createSpeakImpl: ({ body }) => body === "旧发言A"
        ? Promise.resolve({ id: "entry-A", entryType: "speak", sequenceNum: 1, createdAt: "2026-12-24T03:00:00.000Z" })
        : bGate.promise,
    });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    await speak.execute("sA", { body: "旧发言A" });
    expect(ctx.lastSpeakMessageId).toBe("entry-A");

    const sB = speak.execute("sB", { body: "新发言B" });
    const y = yieldTool.execute("yB", { to: ["user"] });
    // 给微任务推进机会：B 未落库前 yield 不得提交交棒
    await new Promise(r => setTimeout(r, 10));
    expect(state.createYieldEntry.mock.calls.length).toBe(0);

    bGate.resolve({ id: "entry-B", entryType: "speak", sequenceNum: 2, createdAt: "2026-12-24T03:00:01.000Z" });
    await sB;
    const yr = await y;
    expect(yr.isError).toBeFalsy();
    const yieldInput = (state.createYieldEntry as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls[0]?.[0];
    expect(yieldInput?.speakEntryId).toBe("entry-B");
    expect(state.pendingSpeakTasks.size).toBe(0);
  });

  it("已有旧发言 A 时新发言 B 落库失败：yield 报错且不提交，绝不回退绑定旧 A", async () => {
    const bGate = deferred<{ id: string; entryType: string; sequenceNum: number; createdAt: string }>();
    const { ctx, state } = makeCtx({
      turnText: "普通同步文字",
      createSpeakImpl: ({ body }) => body === "旧发言A"
        ? Promise.resolve({ id: "entry-A", entryType: "speak", sequenceNum: 1, createdAt: "2026-12-24T03:00:00.000Z" })
        : bGate.promise,
    });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    await speak.execute("sA", { body: "旧发言A" });
    const sB = speak.execute("sB", { body: "会失败的新发言B" });
    const y = yieldTool.execute("yB", { to: ["user"] });
    bGate.reject(new Error("db down"));
    const srB = await sB;
    const yr = await y;
    expect(srB.isError).toBe(true);
    expect(yr.isError).toBe(true);
    expect(state.createYieldEntry.mock.calls.length).toBe(0);
    expect(state.pendingSpeakTasks.size).toBe(0);
  });

  it("并行两条 speak 乱序落库：交棒绑定发起顺序最新的成功发言，不被后完成的先发 speak 倒退覆盖", async () => {
    const aGate = deferred<{ id: string; entryType: string; sequenceNum: number; createdAt: string }>();
    const { ctx, state } = makeCtx({
      turnText: "并行两条发言",
      createSpeakImpl: ({ body }) => body === "先发A"
        ? aGate.promise
        : Promise.resolve({ id: "entry-later", entryType: "speak", sequenceNum: 2, createdAt: "2026-12-24T03:00:01.000Z" }),
    });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    const sA = speak.execute("sA", { body: "先发A" });
    const sB = speak.execute("sB", { body: "后发B" });
    const y = yieldTool.execute("y", { to: ["user"] });
    // 后发 B 先落库，先发 A 延迟落库
    await sB;
    aGate.resolve({ id: "entry-first", entryType: "speak", sequenceNum: 1, createdAt: "2026-12-24T03:00:00.500Z" });
    await sA;
    const yr = await y;
    expect(yr.isError).toBeFalsy();
    const yieldInput = (state.createYieldEntry as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls[0]?.[0];
    expect(yieldInput?.speakEntryId).toBe("entry-later");
  });

  it("A、B 同时在途而最新发起的 B 失败、较早的 A 随后落库成功：yield 报错绝不回退交 A", async () => {
    const aGate = deferred<{ id: string; entryType: string; sequenceNum: number; createdAt: string }>();
    const bGate = deferred<{ id: string; entryType: string; sequenceNum: number; createdAt: string }>();
    const { ctx, state } = makeCtx({
      turnText: "普通文本",
      createSpeakImpl: ({ body }) => body.startsWith("A") ? aGate.promise : bGate.promise,
    });
    const tools = createTools(ctx);
    const speak = tools.find(t => t.name === "speak")!;
    const yieldTool = tools.find(t => t.name === "yield")!;

    const sA = speak.execute("sA", { body: "A 较早发起" });
    const sB = speak.execute("sB", { body: "B 最新发起" });
    const y = yieldTool.execute("y", { to: ["user"] });
    bGate.reject(new Error("B 落库失败"));
    await sB;
    aGate.resolve({ id: "entry-A-late", entryType: "speak", sequenceNum: 1, createdAt: "2026-12-24T03:00:02.000Z" });
    await sA;
    const yr = await y;
    expect(yr.isError).toBe(true);
    expect(state.createYieldEntry.mock.calls.length).toBe(0);
    expect(state.pendingSpeakTasks.size).toBe(0);
    const errText = yr.content[0]?.text ?? "";
    expect(errText).not.toContain("已随交棒提交（");
    expect(errText).toContain("speak(body)");
  });
});
