import { describe, it, expect, vi } from "vitest";
import { committedYieldFixture } from "../../helpers/committed-yield";
import { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { Logger } from "@usecases/ports/logger";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { EntryRepository } from "@usecases/conversation/entry-repository";
import type { InvokeRepository } from "@usecases/conversation/invoke-repository";
import type { LiveYieldInput } from "@usecases/ports/yield-routing";

function makeEngineDeps() {
  const commits = committedYieldFixture();
  const conversationRepo = {
    getActiveParticipants: vi.fn().mockResolvedValue([]),
    getUnreadMessages: vi.fn().mockResolvedValue([]),
    getMaxTurnNumber: vi.fn().mockResolvedValue(0),
    updateLastReadSeq: vi.fn(),
    getLastMessageBySender: vi.fn(),
    getMessageById: vi.fn(),
    getParticipant: vi.fn().mockResolvedValue(null),
  } as unknown as ConversationRepository;
  const queryOtter = { getById: vi.fn().mockResolvedValue(null) } as unknown as QueryOtter;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
  const entryRepo = {
    getUnreadEntries: vi.fn().mockResolvedValue([]),
    getEntries: vi.fn().mockResolvedValue([]),
    getEntryById: vi.fn(commits.entry),
  } as unknown as EntryRepository;
  const invokeRepo = { getInvokeById: vi.fn(commits.owner) } as unknown as InvokeRepository;
  const delivered: LiveYieldInput[] = [];
  const admitCommittedYield = vi.fn(async (input: LiveYieldInput) => {
    delivered.push(input);
    return { state: "accepted", holderInvokeId: "holder-1" } as never;
  });
  return { commits, deps: { conversationRepo, queryOtter, logger, entryRepo, invokeRepo, admitCommittedYield }, delivered };
}

describe("链引擎对无 speak 交棒的投递（yield 不强制绑 speak）", () => {
  it("目标无合格 speak 正文时仍真实投递（带上下文兜底说明），不静默丢弃", async () => {
    const { commits, deps, delivered } = makeEngineDeps();
    const invoked: string[] = [];
    await new DispatchChainEngine(deps).executeChain({
      conversationId: "conv-1", userMessageContent: "开始", senderId: "owner", initialTargets: ["otter-worker"],
      invokeFn: async params => {
        invoked.push(params.otterId);
        if (params.otterId === "otter-worker") {
          commits.publish(params, "inv-worker", ["otter-lead"]);
          return { messageId: "m-worker" };
        }
        return { messageId: `m-${params.otterId}` };
      },
    });
    expect(invoked[0]).toBe("otter-worker");
    // liveRoute 派发给 owner（原触发目标链上的下一棒归属取决于 admitCommittedYield 处理）
    expect(delivered.length + invoked.filter(id => id === "otter-lead").length).toBeGreaterThan(0);
    for (const d of delivered) {
      expect(d.text).toContain("本次交棒未附带 speak 正文");
      expect(d.text).toContain("## 链式交棒");
    }
  });

  it("无 speak 但带 yieldReason 时，投递文本携带该 reason", async () => {
    const { commits, deps, delivered } = makeEngineDeps();
    await new DispatchChainEngine(deps).executeChain({
      conversationId: "conv-1", userMessageContent: "开始", senderId: "otter-lead", initialTargets: ["otter-worker"],
      invokeFn: async params => {
        if (params.otterId === "otter-worker") {
          commits.publish(params, "inv-worker", ["otter-lead"], undefined, { yieldReason: "请直接接着排查缓存层" });
        }
        return { messageId: `m-${params.otterId}` };
      },
    });
    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered[0].otterId).toBe("otter-lead");
    expect(delivered[0].text).toContain("请直接接着排查缓存层");
    expect(delivered[0].text).not.toContain("本次交棒未附带 speak 正文");
  });

  it("interrupt 兜底投递把多行超长 reason 单行化截断至 200 字并标记打断理由", async () => {
    const { commits, deps, delivered } = makeEngineDeps();
    const longReason = "第一行原因\n" + "长".repeat(260);
    await new DispatchChainEngine(deps).executeChain({
      conversationId: "conv-1", userMessageContent: "开始", senderId: "otter-lead", initialTargets: ["otter-worker"],
      invokeFn: async params => {
        if (params.otterId === "otter-worker") {
          commits.publish(params, "inv-worker", ["otter-lead"], undefined, { yieldReason: longReason, yieldMode: "interrupt" });
        }
        return { messageId: `m-${params.otterId}` };
      },
    });
    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered[0].text).toContain("打断理由：第一行原因 / ");
    expect(delivered[0].text).not.toContain("\n长");
    const reasonLine = delivered[0].text.split("\n").find(l => l.startsWith("打断理由："))!;
    expect(reasonLine.slice("打断理由：".length)).toHaveLength(200);
  });
});
