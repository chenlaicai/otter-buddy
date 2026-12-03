import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { MessageController } from "@interface-adapters/http/controllers/message-controller";
import { DispatchChainEngine, type InvokeFnParams } from "@usecases/conversation/dispatch-chain-engine";
import { MessageBroadcaster } from "@usecases/im/message-broadcaster";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { QueryMessage } from "@usecases/conversation/query-message";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { AgentInvoker } from "@interface-adapters/agent-runtime/agent-invoker";
import type { ManageReadState } from "@usecases/conversation/manage-read-state";
import { committedYieldFixture } from "../../helpers/committed-yield";

function createApp(controller: MessageController): Hono {
  const app = new Hono();
  app.post("/api/conversations/:id/messages", (c) => controller.sendMessage(c));
  return app;
}

function makeLogger() {
  const warns: Array<{ msg: string; data: unknown }> = [];
  return {
    warns,
    logger: {
      info: vi.fn(),
      warn: (msg: string, data: unknown) => { warns.push({ msg, data }); },
      error: vi.fn(), debug: vi.fn(), child: vi.fn(),
    },
  };
}

function makeSendMessageUseCase() {
  const systemBodies: string[] = [];
  const useCase = {
    send: async () => ({ message: { id: "user-msg-1", talkingStonePassedTo: ["otter-x"] } }),
    sendSystem: async (_convId: string, body: string) => {
      systemBodies.push(body);
      return { id: "sys-msg-1", conversationId: _convId, turnId: "turn-1", senderType: "system" as const, senderId: "system", talkingStonePassedTo: [], status: "completed" as const, segments: [{ id: "sys-msg-1-seg-0", messageId: "sys-msg-1", body, sequenceNum: 0, createdAt: "2026-07-16T00:00:00Z" }], sequenceNum: 99, contextTokens: null, contextTokensMax: null, source: null, createdAt: "2026-07-16T00:00:00Z", completedAt: "2026-07-16T00:00:00Z" };
    },
  };
  const conversationRepo = {
    getUnreadMessages: async () => [],
    getTurnById: async () => null,
    markParticipantLeft: async () => {},
    getLastMessageBySender: async () => null,
    updateLastReadTurnNumber: async () => {},
    updateLastActiveTurnNumber: async () => {},
    getActiveParticipants: async () => [],
  } as unknown as ConversationRepository;
  return { useCase, conversationRepo, systemBodies };
}

const queryOtterStub = { getById: async () => null } as unknown as QueryOtter;
const queryMessageStub = { getMessageById: async () => null } as unknown as QueryMessage;

function postMessage(app: Hono) {
  return app.request("/api/conversations/conv-1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ senderId: "user-1", talkingStonePassedTo: ["otter-x"], body: "hi" }),
  });
}

describe("dispatchTurnLoop 链调度（F20261026ctbg：资源形态不判死，链由行为护栏或自然结束收束）", () => {
  it("合法互传链自然收尾：全部 hop 派发、无资源停止告警、不发系统消息", async () => {
    const { conversationRepo, systemBodies } = makeSendMessageUseCase();
    const { logger, warns } = makeLogger();
    const commits = committedYieldFixture();
    let firstYieldId: string | undefined;
    const hops: Array<Pick<InvokeFnParams, "otterId" | "batchMaxSeq" | "triggerMessageId" | "yieldEntryId">> = [];
    const agentInvoker = {
      invokeConversation: async (params: InvokeFnParams) => {
        const { otterId, batchMaxSeq, triggerMessageId, yieldEntryId } = params;
        hops.push({ otterId, batchMaxSeq, triggerMessageId, yieldEntryId });
        const invokeId = `inv-${otterId}`;
        // This is the agent boundary: persist the entry and publish via the callback
        // supplied by the real controller/chain wrapper, not a final invoke target.
        if (otterId === "otter-x") firstYieldId = commits.publish(params, invokeId, ["otter-y"]);
        else if (otterId === "otter-y") commits.publish(params, invokeId, ["user"]);
        return { messageId: invokeId, tokenUsageDelta: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    } as unknown as AgentInvoker;

    const dispatchChainEngine = new DispatchChainEngine({
      conversationRepo,
      queryOtter: queryOtterStub,
      logger: logger as never,
      invokeRepo: { getInvokeById: commits.owner },
      entryRepo: {
        getEntryById: commits.entry,
        getEntries: async () => [],
        getUnreadEntries: async (_conversationId, otterId) => otterId === "otter-y" ? [{
          id: "speak-x", entryType: "speak", senderType: "otter", senderId: "otter-x", senderName: "Otter X",
          body: "交接说明", sequenceNum: 9, invokeId: "inv-otter-x", yieldTargets: null,
        }] : [],
      },
      idleStatsRepo: { getMaxEntrySeq: async () => 7, getLastSpeakBySender: async () => new Map(), getLastInvokeStartedAtByOtter: async () => new Map() },
    });

    // 创建 mock broadcaster，捕获 broadcastEvent 调用
    const broadcastEventCalls: Array<{ event: string; data: Record<string, unknown> }> = [];
    const mockBroadcaster = {
      broadcastEvent: (_convId: string, event: { event: string; data: Record<string, unknown> }) => { broadcastEventCalls.push(event); },
      broadcast: async () => {},
      subscribe: () => () => {},
      subscribeEvents: () => () => {},
    };

    const sendEntryStub = {
      sendUserEntry: async (input: { conversationId: string; senderId: string; body: string; talkingStonePassedTo?: string[] }) => ({
        entry: { id: "user-entry-1", sequenceNum: 1, body: input.body, createdAt: "2026-07-16T00:00:00Z" },
        talkingStonePassedTo: input.talkingStonePassedTo ?? [],
        mentionFeedback: undefined,
      }),
      createSystemEntry: async (input: { body: string }) => {
        systemBodies.push(input.body);
        return { entry: { id: "sys-entry-1", sequenceNum: 99, body: input.body } };
      },
    };
    const ctrl = new MessageController(
      queryMessageStub,
      { markRead: vi.fn().mockResolvedValue({ lastReadSeq: 0, unreadCount: 0 }) } as unknown as ManageReadState,
      agentInvoker,
      logger as never,
      queryOtterStub,
      dispatchChainEngine,
      mockBroadcaster as unknown as MessageBroadcaster,
      undefined,
      undefined,
      undefined,
      sendEntryStub as never,
    );
    const res = await postMessage(createApp(ctrl));
    const sseText = await res.text();

    expect(firstYieldId).toBeDefined();
    expect(hops).toEqual([
      { otterId: "otter-x", batchMaxSeq: 7, triggerMessageId: "user-entry-1", yieldEntryId: undefined },
      { otterId: "otter-y", batchMaxSeq: 9, triggerMessageId: "user-entry-1", yieldEntryId: firstYieldId },
    ]);
    expect(warns).toHaveLength(0);
    expect(logger.error).not.toHaveBeenCalled();
    expect(systemBodies).toHaveLength(0);
    expect(broadcastEventCalls.some(e => e.event === "entry.system")).toBe(false);
    expect(res.status).toBe(200);
    const events = [...sseText.matchAll(/^event:\s*([^\r\n]+)$/gm)].map(match => match[1]);
    expect(events).not.toContain("error");
    expect(events.filter(event => event === "stream.end")).toEqual(["stream.end"]);
    expect(events.at(-1)).toBe("stream.end");
    expect(res.headers.get("x-otter-trigger-entry-id")).toBe("user-entry-1");
  });

  it("发言石无目标时正常结束，不发系统消息", async () => {
    const { conversationRepo, systemBodies } = makeSendMessageUseCase();
    const { logger, warns } = makeLogger();
    let dispatchCount = 0;
    const agentInvoker = {
      invokeConversation: async ({ otterId }: { otterId: string }) => {
        dispatchCount++;
        // 补真实形态的 token 计量 delta——无 delta 会被判 telemetry 缺口（仅观测告警，
        //  但污染本用例「零 warn」断言；真实 invokeFn 总是返回 usage）
        return { messageId: `m-${otterId}`, tokenUsageDelta: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    } as unknown as AgentInvoker;

    // Without a committed handoff, the chain naturally stops after its initial hop.
    const dispatchChainEngine = new DispatchChainEngine({
      conversationRepo,
      queryOtter: queryOtterStub,
      logger: logger as never,

      entryRepo: { getEntries: async () => [], getUnreadEntries: async () => [] },
      // 空批兜底依赖 idleStatsRepo.getMaxEntrySeq——stub 缺失会触发降级 warn，
      // 污染本用例「不发 warn」断言；补 stub 走正常路径（空对话 max(seq)=0）。
      idleStatsRepo: { getMaxEntrySeq: async () => 0, getLastSpeakBySender: async () => new Map(), getLastInvokeStartedAtByOtter: async () => new Map() },
    });

    const sendEntryStub2 = {
      sendUserEntry: async (input: { conversationId: string; senderId: string; body: string; talkingStonePassedTo?: string[] }) => ({
        entry: { id: "user-entry-2", sequenceNum: 1, body: input.body, createdAt: "2026-07-16T00:00:00Z" },
        talkingStonePassedTo: input.talkingStonePassedTo ?? [],
        mentionFeedback: undefined,
      }),
      createSystemEntry: async ({ body }: { body: string }) => {
        systemBodies.push(body);
        return { entry: { id: "sys-entry-2", sequenceNum: 2, body } };
      },
    };
    const ctrl = new MessageController(
      queryMessageStub,
      { markRead: vi.fn().mockResolvedValue({ lastReadSeq: 0, unreadCount: 0 }) } as unknown as ManageReadState,
      agentInvoker,
      logger as never,
      queryOtterStub,
      dispatchChainEngine,
      undefined,
      undefined,
      undefined,
      undefined,
      sendEntryStub2 as never,
    );
    const res = await postMessage(createApp(ctrl));
    await res.text();
    await new Promise(r => setTimeout(r, 50));

    expect(dispatchCount).toBe(1);
    expect(systemBodies).toHaveLength(0);
    expect(warns).toHaveLength(0);
  });

  it("派发上下文包含在场成员名册与具名历史", async () => {
    const { conversationRepo } = makeSendMessageUseCase();
    conversationRepo.getActiveParticipants = async () => [
      { otterId: "otter-x" },
    ] as never;
    const { logger } = makeLogger();
    const queryOtter = { getById: async () => ({ name: "小獭" }) } as unknown as QueryOtter;

    const contexts: string[] = [];
    const agentInvoker = {
      invokeConversation: async ({ userMessageContent }: { userMessageContent: string }) => {
        contexts.push(userMessageContent);
        return { messageId: "m-1", tokenUsageDelta: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    } as unknown as AgentInvoker;

    // 彻底切换：未读注入读 entries（user/speak/system 条目）
    const dispatchChainEngine = new DispatchChainEngine({
      conversationRepo,
      queryOtter,
      logger: logger as never,

      entryRepo: {
        getEntries: async () => [],
        getUnreadEntries: async () => [
          { id: "e-1", entryType: "speak", senderType: "otter", senderId: "otter-x", senderName: "Test Otter", body: "万象更新", sequenceNum: 1, invokeId: null, yieldTargets: null },
        ],
      },
    });

    const sendEntryStub3 = {
      sendUserEntry: async (input: { conversationId: string; senderId: string; body: string; talkingStonePassedTo?: string[] }) => ({
        entry: { id: "user-entry-3", sequenceNum: 1, body: input.body, createdAt: "2026-07-16T00:00:00Z" },
        talkingStonePassedTo: input.talkingStonePassedTo ?? [],
        mentionFeedback: undefined,
      }),
      createSystemEntry: async () => ({ entry: { id: "sys-entry-3", sequenceNum: 2 } }),
    };
    const ctrl = new MessageController(
      queryMessageStub,
      { markRead: vi.fn().mockResolvedValue({ lastReadSeq: 0, unreadCount: 0 }) } as unknown as ManageReadState,
      agentInvoker,
      logger as never,
      queryOtter,
      dispatchChainEngine,
      undefined,
      undefined,
      undefined,
      undefined,
      sendEntryStub3 as never,
    );
    const res = await postMessage(createApp(ctrl));
    await res.text();
    await new Promise(r => setTimeout(r, 50));

    expect(contexts).toHaveLength(1);
    /** 名册：name 映射在场（去 otterId，speak 改用名字） */
    expect(contexts[0]).toContain("## 在场成员");
    expect(contexts[0]).toContain("- 小獭");
    expect(contexts[0]).not.toContain("otterId:");
    expect(contexts[0]).toContain("'user'");
    /** 历史消息用名字标注，不用 UUID（时间戳形态：[名字]（时间）text） */
    expect(contexts[0]).toMatch(/\[小獭\]（[^）]*）万象更新/);
    expect(contexts[0]).not.toContain("[otter-x]");
  });
});
