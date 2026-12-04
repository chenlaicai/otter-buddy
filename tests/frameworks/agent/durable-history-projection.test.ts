import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { DurableSession } from "../../../src/frameworks/agent/durable-session";
import { DurableEventStream } from "../../../src/frameworks/agent/durable-event-stream";
import { createInvokeRegister } from "../../../src/frameworks/agent/tool-builder";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import type { Logger } from "../../../src/usecases/ports/logger";

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

/** 超门槛大文本（含可断言的头/尾标记） */
function bigText(totalChars = 5_000) {
  const head = "HEAD-MARKER 开头内容;";
  const tail = ";TAIL-MARKER 结尾内容";
  return head + "x".repeat(totalChars - head.length - tail.length) + tail;
}

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * durable 发送前历史投影的红绿钉。
 *
 * 判据（大獭派工原话）：用真实版本 Durable + 本地 faux provider（无外网/真实工具）
 * 捕获下一轮送出的请求，证明上一轮的图片/长文本仍在请求（红）；修后只简化历史、
 * 当轮内容与 toolCallId/角色/结果邻接不动，checkpoint/原文仍在（绿）。
 *
 * faux response factory 的 TranscriptContext 即「实际发给 LLM 的请求消息」捕获点。
 */
async function open(
  file: string,
  responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
  execute: () => Promise<{ content: Array<Record<string, unknown>>; details: Record<string, unknown> }>,
  api?: string,
  extraTools?: Array<{ name: string; deferred?: boolean }>,
) {
  const faux = fauxProvider(api ? { api } : {});
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const customTools = [
    {
      name: "side_effect", label: "test", description: "test",
      parameters: { type: "object", properties: {} },
      // 生产图片路径是 pi-durable read 工具（image-processor）；测试经 execute 直接注入
      // image 块验证 runtime 行为，ToolResponse 类型只声明 text 故此处放宽。
      execute: execute as never,
    },
    ...(extraTools ?? []).map(t => ({
      name: t.name, label: "test", description: `lazy tool ${t.name}`,
      parameters: { type: "object", properties: {} },
      execute: (async () => ({ content: [{ type: "text", text: "lazy-ok" }], details: {} })) as never,
    })),
  ];
  const toolExposure = Object.fromEntries((extraTools ?? []).filter(t => t.deferred).map(t => [t.name, "deferred" as const]));
  const session = await DurableSession.open({
    otterId: "otter", file, models, model: faux.getModel(), cwd: tmpdir(), logger,
    executionMachines: createTestExecutionMachineRegistry(),
    register: createInvokeRegister(), invokeId: "invoke-test", context: BACKGROUND_CONTEXT,
    tools: { codingTools: [], customTools, ...(Object.keys(toolExposure).length > 0 ? { toolExposure } : {}) },
  });
  return { session, faux };
}

/** 捕获下一次请求的 TranscriptContext 的 response factory */
function captureNext(box: { ctx?: TranscriptContext }, reply = "done") {
  return (context: TranscriptContext) => {
    box.ctx = context;
    return fauxAssistantMessage(reply);
  };
}

describe("durable 发送前历史投影", () => {
  it("历史大文本 toolResult 在下一轮请求中收缩，原文仍在库", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const big = bigText();
    const { session, faux } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-big" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("round1 done"),
    ], async () => ({ content: [{ type: "text", text: big }], details: {} }));
    await session.prompt("round1", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const box: { ctx?: TranscriptContext } = {};
    faux.appendResponses([captureNext(box)]);
    await session.prompt("round2", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const tr = box.ctx?.messages.find(m => m.role === "toolResult") as
      { toolCallId: string; content: Array<{ type: string; text?: string }> } | undefined;
    expect(tr, "第二轮请求应含第一轮 toolResult").toBeDefined();
    // 投影：头保留 + 收缩标记，尾部不出现
    expect(tr!.content[0].text).toContain("HEAD-MARKER 开头内容");
    expect(tr!.content[0].text).not.toContain("TAIL-MARKER");
    expect(tr!.content[0].text).toContain("工具返回值已投影");
    // 角色/toolCallId 不动
    expect(tr!.toolCallId).toBe("call-big");

    // 存储不动：sqlite 原文（含尾部）仍在
    const raw = await session.rawContext(BACKGROUND_CONTEXT);
    const persisted = raw.entries.find(e => e.kind === "pi.tool-result");
    expect(JSON.stringify(persisted)).toContain("TAIL-MARKER");
    await session.close(BACKGROUND_CONTEXT);
  });

  it("历史图片 toolResult 在下一轮请求中外置为占位符，原文仍在库", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const { session, faux } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-img" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("图片显示了登录页骨架。"),
    ], async () => ({ content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }], details: {} }));
    await session.prompt("round1", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const box: { ctx?: TranscriptContext } = {};
    faux.appendResponses([captureNext(box)]);
    await session.prompt("round2", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const tr = box.ctx?.messages.find(m => m.role === "toolResult") as
      { content: Array<{ type: string; text?: string; data?: string }> } | undefined;
    expect(tr).toBeDefined();
    // 投影：image 块消失，占位符含元数据
    expect(tr!.content.some(c => c.type === "image")).toBe(false);
    const placeholder = tr!.content.find(c => c.type === "text")?.text ?? "";
    expect(placeholder).toContain("图片已外置");
    expect(placeholder).toContain("image/png");
    expect(JSON.stringify(tr!.content)).not.toContain(PNG_BASE64.slice(0, 32));
    // 「所见」摘录的安全降级：后续分析是纯文本 assistant（无 toolCall 证据链），
    // run 归属证不出 → findExcerpt 保守停扫 → 占位符退化为纯元数据形态（设计内兑底，见特性文档残余）。
    expect(placeholder).not.toContain("所见:");

    // 存储不动：base64 原文仍在 sqlite
    const raw = await session.rawContext(BACKGROUND_CONTEXT);
    const persisted = raw.entries.find(e => e.kind === "pi.tool-result");
    expect(JSON.stringify(persisted)).toContain(PNG_BASE64.slice(0, 32));
    await session.close(BACKGROUND_CONTEXT);
  });

  it("当轮（同一 prompt 工具链内）新产生的大文本不投影", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const big = bigText();
    const box: { ctx?: TranscriptContext } = {};
    const { session } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-live" }), { stopReason: "toolUse" }),
      // 同一 prompt 内的第二次请求：此时 toolResult 刚产生，属当前 turn
      captureNext(box),
    ], async () => ({ content: [{ type: "text", text: big }], details: {} }));
    await session.prompt("one round", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const tr = box.ctx?.messages.find(m => m.role === "toolResult") as
      { content: Array<{ type: string; text?: string }> } | undefined;
    expect(tr).toBeDefined();
    // 当轮内容完整保留（模型在工具链中还要回看）
    expect(tr!.content[0].text).toContain("TAIL-MARKER");
    expect(tr!.content[0].text).not.toContain("工具返回值已投影");
    await session.close(BACKGROUND_CONTEXT);
  });

  it("kimi 净化在投影组合后继续工作（openai-responses 空 text 块仍被剥除）", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const { session, faux } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage([fauxText(""), fauxText("real text")]),
    ], async () => ({ content: [{ type: "text", text: "ok" }], details: {} }), "openai-responses");
    await session.prompt("round1", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const box: { ctx?: TranscriptContext } = {};
    faux.appendResponses([captureNext(box)]);
    await session.prompt("round2", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const assistant = box.ctx?.messages.find(m => m.role === "assistant") as
      { content: Array<{ type: string; text?: string }> } | undefined;
    expect(assistant).toBeDefined();
    expect(assistant!.content.some(c => c.type === "text" && c.text?.trim() === "")).toBe(false);
    expect(assistant!.content.some(c => c.text === "real text")).toBe(true);
    await session.close(BACKGROUND_CONTEXT);
  });

  // 镜舟首审发现 1 的两条 repro：同一活跃 run 内，steer 插入 user 消息 / tool_search
  // 激活 deferred 工具触发 system 声明，都会使「最后一条非 assistant/toolResult 消息」
  // 越过刚返回的工具结果——旧边界函数会把当轮结果误当历史投影。判据：下一次模型请求
  // 里该工具结果的图片与文本尾部不丢、toolCallId 不动。

  it("同一 run 内 steer 补话后，刚返回的大文本工具结果不被投影", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const big = bigText();
    let releaseTool!: () => void;
    const toolGate = new Promise<void>(r => { releaseTool = r; });
    let markStarted!: () => void;
    const toolStarted = new Promise<void>(r => { markStarted = r; });
    const box: { ctx?: TranscriptContext } = {};
    const { session } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-steer" }), { stopReason: "toolUse" }),
      captureNext(box),
    ], async () => { markStarted(); await toolGate; return { content: [{ type: "text", text: big }], details: {} }; });

    const pending = session.prompt("round with steer", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);
    await toolStarted;
    await session.steer("STEER-MARKER 中途补话", BACKGROUND_CONTEXT);
    releaseTool();
    await pending;

    const tr = box.ctx?.messages.find(m => m.role === "toolResult") as
      { toolCallId: string; content: Array<{ type: string; text?: string }> } | undefined;
    expect(tr, "steer 后的下一次请求应含刚返回的 toolResult").toBeDefined();
    expect(tr!.toolCallId).toBe("call-steer");
    // 同一活跃 run：模型第一次看到该结果，尾部必须完整
    expect(tr!.content[0].text).toContain("TAIL-MARKER");
    expect(tr!.content[0].text).not.toContain("工具返回值已投影");
    await session.close(BACKGROUND_CONTEXT);
  });

  it("同一 run 内 tool_search 激活 deferred 工具后，并列工具结果的图片不被外置", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const box: { ctx?: TranscriptContext } = {};
    const { session } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage([
        fauxToolCall("side_effect", {}, { id: "call-para" }),
        fauxToolCall("tool_search", { query: "lazy" }, { id: "call-search" }),
      ], { stopReason: "toolUse" }),
      captureNext(box),
    ], async () => ({ content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }], details: {} }),
      undefined, [{ name: "lazy_tool", deferred: true }]);
    await session.prompt("parallel with tool_search", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const tr = box.ctx?.messages.find(m => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "call-para") as
      { content: Array<{ type: string; data?: string }> } | undefined;
    expect(tr, "tool_search 后的下一次请求应含并列工具的 toolResult").toBeDefined();
    // 同一活跃 run：图片像素必须完整送达
    expect(tr!.content.some(c => c.type === "image")).toBe(true);
    await session.close(BACKGROUND_CONTEXT);
  });
});

describe("durable 发送前历史投影的 run 归属", () => {
  // 镜舟 delta 复核反例：不插话不切工具，同一活跃 run 的第 3、4 次请求仍丢第一次
  // 工具返回的图文——「最后一条 assistant」边界把同 run 早期结果划入历史。判据：
  // 活跃 run 的任何一次请求都不得缩减该 run 已产生的 toolResult。
  it("同一活跃 run 的第 3、4 次请求保留第一次工具结果的图文", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const big = bigText();
    const box3: { ctx?: TranscriptContext } = {};
    const box4: { ctx?: TranscriptContext } = {};
    let callNo = 0;
    const { session } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-2" }), { stopReason: "toolUse" }),
      // 第 3 次请求：捕获并继续工具链（返回新 toolCall，不收尾）
      (context: TranscriptContext) => {
        box3.ctx = context;
        return fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-3" }), { stopReason: "toolUse" });
      },
      captureNext(box4),
    ], async () => {
      callNo++;
      // 第一次调用返回图文（大文本+图片），其余返回小文本
      return callNo === 1
        ? { content: [{ type: "text", text: big }, { type: "image", data: PNG_BASE64, mimeType: "image/png" }], details: {} }
        : { content: [{ type: "text", text: `small-${callNo}` }], details: {} };
    });
    await session.prompt("multi-step run", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    // 第 3 次请求（call-1/call-2 的结果均已返回）：call-1 图文必须完整
    const tr1at3 = box3.ctx?.messages.find(m => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "call-1") as
      { content: Array<{ type: string; text?: string; data?: string }> } | undefined;
    expect(tr1at3, "第 3 次请求应含 call-1 的 toolResult").toBeDefined();
    expect(tr1at3!.content.some(c => c.type === "image")).toBe(true);
    expect(tr1at3!.content.find(c => c.type === "text")?.text).toContain("TAIL-MARKER");

    // 第 4 次请求同理
    const tr1at4 = box4.ctx?.messages.find(m => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "call-1") as
      { content: Array<{ type: string; text?: string; data?: string }> } | undefined;
    expect(tr1at4, "第 4 次请求应含 call-1 的 toolResult").toBeDefined();
    expect(tr1at4!.content.some(c => c.type === "image")).toBe(true);
    expect(tr1at4!.content.find(c => c.type === "text")?.text).toContain("TAIL-MARKER");
    await session.close(BACKGROUND_CONTEXT);
  });

  it("已结束的上一 run 在新 run 中仍正常投影（多步后的跨 run 对照）", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const big = bigText();
    const { session, faux } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-old" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("old run done"),
    ], async () => ({ content: [{ type: "text", text: big }, { type: "image", data: PNG_BASE64, mimeType: "image/png" }], details: {} }));
    await session.prompt("old run", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const box: { ctx?: TranscriptContext } = {};
    faux.appendResponses([captureNext(box)]);
    await session.prompt("new run", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const tr = box.ctx?.messages.find(m => m.role === "toolResult") as
      { content: Array<{ type: string; text?: string; data?: string }> } | undefined;
    expect(tr).toBeDefined();
    // 上一 run 已结束：大文本收缩、图片外置
    expect(tr!.content.some(c => c.type === "image")).toBe(false);
    expect(tr!.content.find(c => c.type === "text")?.text).toContain("工具返回值已投影");
    expect(tr!.content.find(c => c.type === "text")?.text).not.toContain("TAIL-MARKER");
    await session.close(BACKGROUND_CONTEXT);
  });

  it("历史图片的「所见」摘录在 assistant 可经 toolCall 归属时保留", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const { session, faux } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-img" }), { stopReason: "toolUse" }),
      // 读图后的分析 assistant 带后续 toolCall（可经 call-next 归属到已结束 run）
      fauxAssistantMessage([fauxText("图片显示了登录页骨架。"), fauxToolCall("side_effect", {}, { id: "call-next" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("old run done"),
    ], (() => {
      let n = 0;
      return async () => {
        n++;
        return n === 1
          ? { content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }], details: {} }
          : { content: [{ type: "text", text: "follow-up done" }], details: {} };
      };
    })());
    await session.prompt("old run", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const box: { ctx?: TranscriptContext } = {};
    faux.appendResponses([captureNext(box)]);
    await session.prompt("new run", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    const tr = box.ctx?.messages.find(m => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "call-img") as
      { content: Array<{ type: string; text?: string; data?: string }> } | undefined;
    expect(tr).toBeDefined();
    const placeholder = tr!.content.find(c => c.type === "text")?.text ?? "";
    expect(placeholder).toContain("图片已外置");
    expect(placeholder).toContain("所见: 图片显示了登录页骨架。");
    await session.close(BACKGROUND_CONTEXT);
  });

  it("toolCallId 跨 run 复用时保留新旧结果，全部进入历史后才投影", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const big = bigText();
    const currentBox: { ctx?: TranscriptContext } = {};
    const { session, faux } = await open(path.join(dir, "s.sqlite"), [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "shared-id" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("old run done"),
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "shared-id" }), { stopReason: "toolUse" }),
      captureNext(currentBox),
    ], async () => ({
      content: [{ type: "text", text: big }, { type: "image", data: PNG_BASE64, mimeType: "image/png" }], details: {},
    }));
    await session.prompt("old run", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);
    await session.prompt("current run reuses id", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);

    // 同 key 的证据横跨当前/历史 run：不能凭最新或最早单条归属投影，两份都保守保留。
    const currentResults = currentBox.ctx?.messages.filter(m => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "shared-id") as
      Array<{ content: Array<{ type: string; text?: string; data?: string }> }> | undefined;
    expect(currentResults).toHaveLength(2);
    for (const tr of currentResults ?? []) {
      expect(tr.content.some(c => c.type === "image")).toBe(true);
      expect(tr.content.find(c => c.type === "text")?.text).toContain("TAIL-MARKER");
    }

    const laterBox: { ctx?: TranscriptContext } = {};
    faux.appendResponses([captureNext(laterBox)]);
    await session.prompt("later run", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);
    const historicalResults = laterBox.ctx?.messages.filter(m => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "shared-id") as
      Array<{ content: Array<{ type: string; text?: string; data?: string }> }> | undefined;
    expect(historicalResults).toHaveLength(2);
    for (const tr of historicalResults ?? []) {
      expect(tr.content.some(c => c.type === "image")).toBe(false);
      expect(tr.content.find(c => c.type === "text")?.text).toContain("工具返回值已投影");
      expect(tr.content.find(c => c.type === "text")?.text).not.toContain("TAIL-MARKER");
    }
    await session.close(BACKGROUND_CONTEXT);
  });

  it("关闭并重开同一 SQLite 后，上一 run 的工具结果仍正常投影", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "otter-ductx-"));
    const file = path.join(dir, "s.sqlite");
    const big = bigText();
    const first = await open(file, [
      fauxAssistantMessage(fauxToolCall("side_effect", {}, { id: "call-before-reopen" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("before reopen done"),
    ], async () => ({ content: [{ type: "text", text: big }], details: {} }));
    await first.session.prompt("before reopen", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);
    await first.session.close(BACKGROUND_CONTEXT);

    const box: { ctx?: TranscriptContext } = {};
    const reopened = await open(file, [captureNext(box)], async () => ({ content: [{ type: "text", text: "unused" }], details: {} }));
    await reopened.session.prompt("after reopen", undefined, new DurableEventStream(), BACKGROUND_CONTEXT);
    const tr = box.ctx?.messages.find(m => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "call-before-reopen") as
      { content: Array<{ type: string; text?: string }> } | undefined;
    expect(tr).toBeDefined();
    expect(tr!.content.find(c => c.type === "text")?.text).toContain("工具返回值已投影");
    expect(tr!.content.find(c => c.type === "text")?.text).not.toContain("TAIL-MARKER");
    await reopened.session.close(BACKGROUND_CONTEXT);
  });
});
