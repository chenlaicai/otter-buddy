import { describe, it, expect } from "vitest";
import { updateTurnText, extractAssistantTextFromMessageEnd, createEventHandler, type AgentEvent } from "@frameworks/agent/agent-event-utils";
import { DurableEventStream } from "@frameworks/agent/durable-event-stream";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";

/** speak 外卡片检测的接线层——缓冲按 assistant 消息维护（message_start 清零、message_end 累积） */
describe("updateTurnText（speak 外卡片检测接线）", () => {
  const assistantTextMsg = (text: string): AgentEvent => ({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

  it("message_end 累积 assistant 文本块", () => {
    const buf = { text: "" };
    updateTurnText(buf, assistantTextMsg("第一段"));
    updateTurnText(buf, assistantTextMsg("第二段"));
    expect(buf.text).toBe("第一段\n第二段");
  });

  it("assistant message_start 清零缓冲：上一条消息的 stray 围栏不污染下一条（防误拒/livelock）", () => {
    const buf = { text: "" };
    updateTurnText(buf, assistantTextMsg("```html-card title=\"草稿\"\n<div>x</div>\n```"));
    updateTurnText(buf, { type: "message_start", message: { role: "assistant", content: [] } });
    expect(buf.text).toBe("");
    updateTurnText(buf, assistantTextMsg("没有卡片的普通文本"));
    expect(buf.text).toBe("没有卡片的普通文本");
  });

  it("user / toolResult 的 message_start 不清零，message_end 不累积", () => {
    const buf = { text: "已有" };
    updateTurnText(buf, { type: "message_start", message: { role: "user", content: [] } });
    expect(buf.text).toBe("已有");
    updateTurnText(buf, { type: "message_start", message: { role: "toolResult", content: [] } });
    expect(buf.text).toBe("已有");
    updateTurnText(buf, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "用户话" }] } });
    updateTurnText(buf, { type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "工具结果" }] } });
    expect(buf.text).toBe("已有");
  });

  it("与 speak 同消息的文本在 message_end 时已入缓冲（SDK 事件顺序：message_end 先于工具执行）", () => {
    const buf = { text: "" };
    updateTurnText(buf, { type: "message_start", message: { role: "assistant", content: [] } });
    updateTurnText(buf, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "```html-card title=\"方案\"\n<div>x</div>\n```" },
          { type: "toolCall", name: "speak", arguments: { body: "摘要" } },
        ],
      },
    });
    expect(buf.text).toContain("```html-card");
  });

  it("assistantMessageEvent 形状（message_update 同款包装）也能提取", () => {
    const buf = { text: "" };
    updateTurnText(buf, {
      type: "message_end",
      assistantMessageEvent: { role: "assistant", content: [{ type: "text", text: "包装形态" }] },
    });
    expect(buf.text).toBe("包装形态");
  });
});

describe("extractAssistantTextFromMessageEnd", () => {
  it("无 content / 非文本块时返回空串", () => {
    expect(extractAssistantTextFromMessageEnd({ type: "message_end" })).toBe("");
    expect(extractAssistantTextFromMessageEnd({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "toolCall", name: "speak" }] },
    })).toBe("");
  });
});


describe("Durable 事件流缓冲隔离与卡片外写提醒（跨助手消息不残留）", () => {
  it("含卡消息提醒后，下一条助手消息补发卡片，再下一条无关纯文字 speak 不再收到旧卡提醒", async () => {
    const turnText = { text: "" };
    const handler = createEventHandler(undefined, undefined, turnText);
    const stream = new DurableEventStream(e => handler(e));
    let seq = 0;
    const feedAssistant = async (text: string) => {
      seq += 1;
      const msg = { role: "assistant", content: [{ type: "text", text }] };
      const entry = { id: seq, kind: "pi.assistant", model: [msg] } as unknown as EntryRecord;
      await stream.apply({ entries: [entry] } as unknown as ConversationView, []);
    };

    const state = { lastSpeakMessageId: undefined as string | undefined, bodies: [] as string[] };
    const client = {
      conversation: {
        entry: {
          createSpeakEntry: async ({ body }: { body: string }) => ({ id: `e${Math.random()}`, entryType: "speak", sequenceNum: 1, createdAt: new Date().toISOString(), body }),
        },
      },
    } as unknown as OtterToolClient;
    const ctx: ToolContext = {
      client, otterId: "big", conversationId: "c", currentMessageId: "m", currentInvokeId: "inv",
      getTurnAssistantText: () => turnText.text,
      get lastSpeakMessageId() { return state.lastSpeakMessageId; },
      set lastSpeakMessageId(v: string | undefined) { state.lastSpeakMessageId = v; },
      get speakBodiesThisTurn() { return state.bodies; },
    };
    const speak = createTools(ctx).find(t => t.name === "speak")!;
    const cardText = "```html-card title=\"图\"\n<div>卡</div>\n```";

    // 第一条助手消息：卡片写在外层，speak 纯文字 → 应收到补卡提醒
    await feedAssistant(`${cardText}\n先说一下`);
    const r1 = await speak.execute("s1", { body: "先说文字" });
    expect(r1.content[0].text).toContain("提示");

    // 第二条助手消息：在 speak body 内正式补发完整卡片 → 落库且无提醒
    await feedAssistant("补发卡片如下");
    const r2 = await speak.execute("s2", { body: `${cardText}\n卡片正式版` });
    expect(r2.content[0].text).not.toContain("若本意发卡片");

    // 第三条助手消息：无关纯文字 speak → 绝不能再收到第一条消息的旧卡提醒
    await feedAssistant("接下来继续说明其他进展");
    const r3 = await speak.execute("s3", { body: "纯文字进展汇报" });
    expect(r3.content[0].text).not.toContain("若本意发卡片");
  });
});
