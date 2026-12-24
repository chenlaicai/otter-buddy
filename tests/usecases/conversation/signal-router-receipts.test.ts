/**
 * SignalRouter 按目标隔离回执（signalReceipts）归因测试：多目标部分/全部 steer 成功互不覆盖、不串账。
 */
import { describe, expect, it, vi } from "vitest";
import { SignalRouter, type SignalRouterSessionFactory } from "@usecases/conversation/signal-router";
import type { EntryRepository } from "@usecases/conversation/entry-repository";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { Logger } from "@usecases/ports/logger";
import type { Entry, EntryMetadata } from "@entities/conversation/entry";

function makeHarness(steerOk: (otterId: string) => boolean, targets: string[]) {
  let storedMeta: EntryMetadata = { injectionMode: "steer" };
  const baseEntry: Entry = {
    id: "entry-multi", conversationId: "conv-1", sequenceNum: 1, entryType: "user",
    senderType: "user", senderId: "user-1", body: "请大家看一下", invokeId: null,
    yieldTargets: targets, status: "completed", source: "web", metadata: storedMeta,
    senderName: "chen", contextTokens: null, contextTokensMax: null,
    createdAt: "2026-12-24T08:00:00.000Z", completedAt: "2026-12-24T08:00:00.000Z",
  };
  const entryRepo = {
    getEntryById: vi.fn(async (id: string) => id === baseEntry.id ? { ...baseEntry, metadata: { ...storedMeta } } : null),
    updateEntryMetadata: vi.fn(async (_id: string, metadata: EntryMetadata) => {
      storedMeta = metadata;
    }),
  } as unknown as EntryRepository;
  const queryOtter = { getById: vi.fn(async (id: string) => ({ id, status: "active" })) } as unknown as QueryOtter;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn().mockReturnThis() } as unknown as Logger;
  const factory: SignalRouterSessionFactory = {
    isRunning: () => true,
    followUp: async () => true,
    steerSession: async (otterId: string) => steerOk(otterId),
  };
  const router = new SignalRouter({
    conversationRepo: { getById: async () => ({ kind: "normal" }) } as unknown as ConversationRepository,
    entryRepo, queryOtter, logger, factory,
    dispatchChainEngine: { executeChain: vi.fn(async () => ({})) } as unknown as DispatchChainEngine,
    invokeFn: vi.fn(async () => ({ messageId: "inv-fallback" })),
  });
  return { router, readMeta: () => storedMeta };
}

describe("SignalRouter signalReceipts 按目标归因", () => {
  it("多目标只有 B steer 成功时：signalReceipts 只记 B，不记 A，signalMeta 保持兼容", async () => {
    const { router, readMeta } = makeHarness(otterId => otterId === "otter-b", ["otter-a", "otter-b"]);
    const results = await router.routeSignals("conv-1", { triggerMessageId: "entry-multi" });
    const actions = results.map(r => r.action);
    expect(actions[0]).not.toBe("steered");
    expect(actions[1]).toBe("steered");
    const meta = readMeta();
    const receipts = meta.signalReceipts as Record<string, { action: string; consumedAt: string }>;
    expect(receipts["otter-b"]?.action).toBe("steered");
    expect(typeof receipts["otter-b"]?.consumedAt).toBe("string");
    expect(receipts["otter-a"]).toBeUndefined();
    expect(JSON.parse(meta.signalMeta ?? "{}")).toMatchObject({ consumed: "steered" });
  });

  it("followUp 仅入队时 signalReceipts 记 queued（不作完成凭证），signalMeta 仍记 followed_up 防重燃", async () => {
    let storedMeta: EntryMetadata = { injectionMode: "followUp" };
    const baseEntry = {
      id: "entry-fu", conversationId: "conv-1", sequenceNum: 1, entryType: "user",
      senderType: "user", senderId: "user-1", body: "排队消息", invokeId: null,
      yieldTargets: ["otter-a"], status: "completed", source: "web", metadata: storedMeta,
      senderName: "chen", contextTokens: null, contextTokensMax: null,
      createdAt: "2026-12-24T08:00:00.000Z", completedAt: "2026-12-24T08:00:00.000Z",
    } as unknown as Entry;
    const entryRepo = {
      getEntryById: async () => ({ ...baseEntry, metadata: { ...storedMeta } }),
      updateEntryMetadata: async (_id: string, meta: EntryMetadata) => { storedMeta = meta; },
    } as unknown as EntryRepository;
    const router = new SignalRouter({
      conversationRepo: { getById: async () => ({ kind: "normal" }) } as unknown as ConversationRepository,
      entryRepo, queryOtter: { getById: async () => ({ id: "otter-a", status: "active" }) } as unknown as QueryOtter,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger,
      factory: { isRunning: () => true, followUp: async () => true, steerSession: async () => true },
      dispatchChainEngine: { executeChain: vi.fn() } as unknown as DispatchChainEngine,
      invokeFn: vi.fn(),
    });
    const results = await router.routeSignals("conv-1", { triggerMessageId: "entry-fu" });
    expect(results[0]?.action).toBe("followed_up");
    const receipts = storedMeta.signalReceipts as Record<string, { action: string }>;
    expect(receipts["otter-a"]?.action).toBe("queued");
    expect(JSON.parse(storedMeta.signalMeta ?? "{}")).toMatchObject({ consumed: "followed_up" });
  });

  it("多目标依次 steer 成功时：后写的目标不覆盖先写目标的回执", async () => {
    const { router, readMeta } = makeHarness(() => true, ["otter-a", "otter-b"]);
    await router.routeSignals("conv-1", { triggerMessageId: "entry-multi" });
    const receipts = readMeta().signalReceipts as Record<string, { action: string }>;
    expect(Object.keys(receipts).sort()).toEqual(["otter-a", "otter-b"]);
    expect(receipts["otter-a"]?.action).toBe("steered");
    expect(receipts["otter-b"]?.action).toBe("steered");
  });
});
