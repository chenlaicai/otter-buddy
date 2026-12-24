/**
 * 链引擎因果投递凭证：deliveredEntryIds 透传、live yield holderInvokeId 落库、忙碌委托按目标回执。
 */
import { expect, it, vi } from "vitest";
import { DispatchChainEngine, type InvokeFn } from "@usecases/conversation/dispatch-chain-engine";
import { committedYieldFixture } from "../../helpers/committed-yield";
import { createCapturingLogger } from "../../helpers/logger";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { EntryRepository } from "@usecases/conversation/entry-repository";
import type { InvokeRepository } from "@usecases/conversation/invoke-repository";

function unread(id: string, seq: number, yieldTargets: string[] | null = null) {
  return {
    id, entryType: yieldTargets ? "yield" : "user", senderType: yieldTargets ? "otter" : "user",
    senderId: "user-1", body: `正文 ${id}`, senderName: "发送者", sequenceNum: seq, invokeId: "inv-src",
    yieldTargets, createdAt: "2026-12-24T08:00:00.000Z",
  };
}

function baseDeps() {
  const commits = committedYieldFixture();
  const logger = createCapturingLogger();
  const conversationRepo = {
    getById: async () => ({ id: "conv-1", title: "t" }),
    getActiveParticipants: async () => [{ otterId: "otter-1" }],
  } as unknown as ConversationRepository;
  const queryOtter = { getById: async (id: string) => ({ id, name: id, type: "small", status: "active" }) } as unknown as QueryOtter;
  return { commits, logger, conversationRepo, queryOtter };
}

it("buildMessageWithContext 与 invokeHop 把注入的定向条目 ID 写入 deliveredEntryIds，排除他人定向与触发剔除项", async () => {
  const { commits, logger, conversationRepo, queryOtter } = baseDeps();
  const entryRepo = {
    getUnreadEntries: async () => [unread("e-other-target", 1, ["someone-else"]), unread("e-yield", 2, ["otter-1"]), unread("e-user", 3)],
    getEntries: async () => [], getEntryById: commits.entry,
  } as unknown as EntryRepository;
  const engine = new DispatchChainEngine({ conversationRepo, queryOtter, logger, entryRepo });
  const built = await engine.buildMessageWithContext("conv-1", "otter-1", "任务", "user-1", "");
  expect(built.deliveredEntryIds).toEqual(["e-yield", "e-user"]);

  const seen: string[][] = [];
  const invokeFn: InvokeFn = async params => {
    seen.push(params.deliveredEntryIds ?? []);
    return { messageId: "m-1" };
  };
  await engine.executeChain({
    conversationId: "conv-1", userMessageContent: "任务", senderId: "user-1", initialTargets: ["otter-1"], invokeFn,
  });
  expect(seen[0]).toEqual(["e-yield", "e-user"]);
});

it("live yield 被宿主接纳后把 yieldEntryId 合并进 holder invoke 的 deliveredEntryIds（保留既有 ID）", async () => {
  const m = baseDeps();
  const seed = {
    id: "yield-live-1", entryType: "yield", status: "completed", conversationId: "conv-1", invokeId: "source",
    yieldTargets: ["owner"], sequenceNum: 3, metadata: { yieldSpeakEntryId: "speak-1" },
  };
  const speech = {
    id: "speak-1", entryType: "speak", status: "completed", senderType: "otter", senderName: "发出者",
    senderId: "worker", sequenceNum: 2, conversationId: "conv-1", invokeId: "source", body: "本条报告",
  };
  const entryRepo = {
    getUnreadEntries: async () => [], getEntries: async () => [],
    getEntryById: vi.fn(async (id: string) => id === seed.id ? seed : id === speech.id ? speech : null),
  } as unknown as EntryRepository;
  let holderMetadata: Record<string, unknown> = { deliveredEntryIds: ["existing-yield"], keepMe: true };
  const invokeRepo = {
    getInvokeById: vi.fn(async (id: string) => id === "holder-1"
      ? { id, conversationId: "conv-1", otterId: "owner", status: "running", talkingStonePassedTo: null, endedAt: null, metadata: { ...holderMetadata } }
      : { id: "source", conversationId: "conv-1", otterId: "worker", status: "completed", talkingStonePassedTo: null, endedAt: null }),
    updateInvokeMetadata: vi.fn(async (_id: string, metadata: Record<string, unknown>) => {
      holderMetadata = { ...holderMetadata, ...metadata };
    }),
  } as unknown as InvokeRepository;
  const admit = vi.fn(async () => ({ state: "accepted", holderInvokeId: "holder-1" } as const));
  const engine = new DispatchChainEngine({
    ...m, entryRepo, invokeRepo, admitCommittedYield: admit,
    systemEntryRepo: { createSystemEntry: async () => undefined },
  });
  await engine.executeChain({
    conversationId: "conv-1", userMessageContent: "原任务", senderId: "user", initialTargets: ["worker"],
    invokeFn: async params => {
      if (params.otterId === "worker") params.onYieldCommitted(seed.id, "source", speech.id);
      return { messageId: params.otterId };
    },
  });
  expect(holderMetadata.keepMe).toBe(true);
  expect(holderMetadata.deliveredEntryIds).toEqual(["existing-yield", "yield-live-1"]);
});

it("忙碌目标 delegated followUp 仅入队时写入 queued 回执（不冒充已消费 steered 回执）", async () => {
  const { commits, logger, conversationRepo, queryOtter } = baseDeps();
  let entryMeta: Record<string, unknown> = { keep: 1 };
  const entryRow = { id: "yield-busy-1", entryType: "yield", status: "completed", conversationId: "conv-1", sequenceNum: 2 };
  const entryRepo = {
    getUnreadEntries: async () => [], getEntries: async () => [],
    getEntryById: vi.fn(async (id: string) => id === entryRow.id ? { ...entryRow, metadata: { ...entryMeta } } : commits.entry(id)),
    updateEntryMetadata: vi.fn(async (id: string, meta: Record<string, unknown>) => {
      if (id === entryRow.id) entryMeta = meta;
    }),
  } as unknown as EntryRepository;
  const engine = new DispatchChainEngine({
    conversationRepo, queryOtter, logger, entryRepo,
    isRunning: () => true,
    followUp: async () => true,
  });
  const invokeFn: InvokeFn = async () => { throw new Error("delegated hop 不应建 invoke"); };
  await engine.executeChain({
    conversationId: "conv-1", userMessageContent: "任务", senderId: "user-1",
    initialTargets: ["otter-1"], initialYieldEntryId: "yield-busy-1", invokeFn,
  });
  const receipts = entryMeta.signalReceipts as Record<string, { action: string }>;
  expect(receipts?.["otter-1"]?.action).toBe("queued");
  expect(entryMeta.keep).toBe(1);
});
