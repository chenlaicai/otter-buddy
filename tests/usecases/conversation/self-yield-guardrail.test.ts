import { describe, expect, it } from "vitest";
import { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { Entry } from "@entities/conversation/entry";
import type { HealingEvent } from "@entities/healing/healing-event";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import { createCapturingLogger } from "../../helpers/logger";
import { committedYieldFixture } from "../../helpers/committed-yield";

type PastEntry = Pick<Entry, "id" | "entryType" | "senderId" | "invokeId" | "yieldTargets">;
const sender = "otter-1";

function selfEntries(count: number): PastEntry[] {
  return Array.from({ length: count }, (_, i) => ({ id: `old-${i}`, invokeId: `invoke-old-${i}`, entryType: "yield", senderId: sender, yieldTargets: [sender] }));
}

async function runChain(options: { past?: PastEntry[]; to?: string[]; readFails?: boolean; noHealing?: boolean; dedicated?: boolean }) {
  const commits = committedYieldFixture();
  const logger = createCapturingLogger();
  const healing: HealingEvent[] = [];
  const invoked: Array<{ target: string; steer: boolean }> = [];
  let first: string | undefined;
  const historyReads: string[] = [];
  const engine = new DispatchChainEngine({
    conversationRepo: { getActiveParticipants: async () => [] } as unknown as ConversationRepository,
    queryOtter: { getById: async () => null } as unknown as QueryOtter,
    logger,
    invokeRepo: { getInvokeById: commits.owner },
    entryRepo: {
      getEntryById: commits.entry,
      getUnreadEntries: async () => [],
      getEntries: async (conversationId) => {
        historyReads.push(conversationId);
        if (options.readFails) throw new Error("timeline unavailable");
        if (conversationId !== "conv-1" || !first) return [];
        return [await commits.entry(first), ...options.past ?? []] as Entry[];
      },
    },
    selfYieldEntryRepo: options.dedicated ? { getSelfYieldDecisionEntries: async () => options.past ?? [] } : undefined,
    healingRepo: options.noHealing ? undefined : { create: async (entry: HealingEvent) => { healing.push(entry); } } as unknown as HealingEventRepository,
  });
  await engine.executeChain({
    conversationId: "conv-1", userMessageContent: "继续任务", senderId: "user", initialTargets: [sender],
    invokeFn: async (params) => {
      invoked.push({ target: params.otterId, steer: params.userMessageContent.includes("连续 3 次 self-yield") });
      const messageId = `invoke-${invoked.length}`;
      if (invoked.length === 1 && options.to) first = commits.publish(params, messageId, options.to);
      return { messageId };
    },
  });
  return { invoked, healing, first, historyReads, warnings: logger.captured.warns };
}

describe("self-yield 梯度护栏", () => {
  it.each([
    { previous: 0, steer: false, count: 2 },
    { previous: 2, steer: true, count: 2 },
    { previous: 3, steer: false, count: 2 },
    { previous: 4, steer: false, count: 1 },
  ])("前序 $previous 条，决定是否继续、自续是否带 steer、是否留痕", async ({ previous, steer, count }) => {
    const result = await runChain({ past: selfEntries(previous), to: [sender] });
    expect(result.invoked).toEqual(count === 1 ? [{ target: sender, steer: false }] : [{ target: sender, steer: false }, { target: sender, steer }]);
    expect(result.historyReads).toEqual(["conv-1"]);
    expect(result.healing).toEqual(count === 1 ? [expect.objectContaining({
      messageId: "invoke-1", conversationId: "conv-1", otterId: sender, severity: "medium", errorType: "other",
      description: expect.stringMatching(/#530.*5 次/),
      context: expect.objectContaining({ selfYieldCount: 5, yieldEntryId: result.first }),
    })] : []);
  });

  it.each([
    { entryType: "user", senderId: "user", yieldTargets: null },
    { entryType: "yield", senderId: sender, yieldTargets: ["other"] },
    { entryType: "yield", senderId: "other", yieldTargets: [sender] },
  ] as const)("介入条目 $entryType/$senderId 开启新计数窗口", async reset => {
    const result = await runChain({ past: [{ ...reset, id: "reset", invokeId: null, yieldTargets: reset.yieldTargets ? [...reset.yieldTargets] : null }, ...selfEntries(4)], to: [sender] });
    expect(result.invoked).toEqual([{ target: sender, steer: false }, { target: sender, steer: false }]);
    expect(result.healing).toEqual([]);
  });

  it.each([
    { entryType: "system", senderId: "system", yieldTargets: null },
    { entryType: "yield", senderId: "other", yieldTargets: ["not-us"] },
  ] as const)("无关条目 $entryType/$senderId 不打断计数", async noise => {
    const result = await runChain({ past: [{ ...noise, id: "noise", invokeId: null, yieldTargets: noise.yieldTargets ? [...noise.yieldTargets] : null }, ...selfEntries(2)], to: [sender] });
    expect(result.invoked).toEqual([{ target: sender, steer: false }, { target: sender, steer: true }]);
  });

  it("专用序列读也保留第五次停止；无 healing 仓库不解除保护", async () => {
    const result = await runChain({ past: selfEntries(4), to: [sender], dedicated: true, noHealing: true });
    expect(result.invoked).toEqual([{ target: sender, steer: false }]);
  });

  it("历史查询失败不会拦截已有交棒，留下可见的降级日志", async () => {
    const result = await runChain({ to: [sender], readFails: true });
    expect(result.invoked).toHaveLength(2);
    expect(result.warnings.some(w => w.includes("[self-yield-guard] 计数查询失败"))).toBe(true);
  });

  it.each([{ to: undefined, targets: [sender] }, { to: ["other"], targets: [sender, "other"] }])(
    "非自投 $to 不查询护栏历史，也不丢独立目标", async ({ to, targets }) => {
      const result = await runChain({ past: selfEntries(4), to });
      expect(result.invoked).toEqual(targets.map(target => ({ target, steer: false })));
      expect(result.historyReads).toEqual([]);
      expect(result.healing).toEqual([]);
    },
  );

  it("只抑制达到阈值的自续，同一条目的其他接棒者仍收到", async () => {
    const result = await runChain({ past: selfEntries(4), to: [sender, "other"] });
    expect(result.invoked).toEqual([{ target: sender, steer: false }, { target: "other", steer: false }]);
    expect(result.healing).toHaveLength(1);
  });
});
