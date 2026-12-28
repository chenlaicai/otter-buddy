import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createRouter } from "@interface-adapters/http/router";
import { MessageController } from "@interface-adapters/http/controllers/message-controller";
import { createTestLogger } from "../helpers/logger";

describe("卡片确认写入闸已移除（合入只认普通消息原话）", () => {
  it("MessageController 不再暴露 confirmCard 方法", () => {
    expect("confirmCard" in MessageController.prototype).toBe(false);
  });

  it("POST /card-confirmations 路由不存在（404），普通文字 N合入 直接走 /messages", async () => {
    let received: { body?: unknown } | undefined;
    const messageStub = {
      sendMessage: async (c: { req: { json: () => Promise<{ body?: unknown }> }; json: (v: unknown, s?: number) => Response }) => {
        received = await c.req.json();
        return c.json({ ok: true }, 200);
      },
    };
    const app = createRouter({ message: messageStub } as never, createTestLogger());
    const http = new Hono();
    http.route("/", app);

    const confirmRes = await http.request("/api/conversations/conv-1/card-confirmations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Otter-User-Id": "test", "X-Otter-User-Role": "admin" },
      body: JSON.stringify({ cardId: "card:0", pr: 2371 }),
    });
    expect(confirmRes.status).toBe(404);
    expect(received).toBeUndefined();

    const msgRes = await http.request("/api/conversations/conv-1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Otter-User-Id": "test", "X-Otter-User-Role": "admin" },
      body: JSON.stringify({ senderId: "user", body: "2371合入", talkingStonePassedTo: ["otter-1"] }),
    });
    expect(msgRes.status).toBe(200);
    expect(received?.body).toBe("2371合入");
  });
});
