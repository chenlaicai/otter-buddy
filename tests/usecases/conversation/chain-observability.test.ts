import { describe, expect, it, vi } from "vitest";
import { DispatchChainEngine, type InvokeFn, type InvokeFnResult } from "@usecases/conversation/dispatch-chain-engine";
import type { AgentMetricsPort } from "@usecases/ports/agent-metrics-port";
import type { TokenUsage } from "@usecases/conversation/token-usage";

import { committedYieldFixture } from "../../helpers/committed-yield";
const usage = (input = 1): TokenUsage => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });

function fixture(legacyLimits: Record<string, number> = {}) {
  const commits = committedYieldFixture();
  const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];
  const metrics: Array<{ name: string; value: number }> = [];
  const engine = new DispatchChainEngine({
    conversationRepo: { getActiveParticipants: vi.fn().mockResolvedValue([]), getParticipant: vi.fn().mockResolvedValue(null) },
    queryOtter: { getById: vi.fn().mockResolvedValue(null) },
    logger: {
      info: vi.fn(), error: vi.fn(), debug: vi.fn(),
      warn: (message: string, context: Record<string, unknown>) => warnings.push({ message, context }),
    },
    metrics: {
      recordChainHops: (count: number) => metrics.push({ name: "hops", value: count }),
      recordChainTokenUsage: (tokens: number) => metrics.push({ name: "tokens", value: tokens }),
      recordChainTelemetryGap: () => metrics.push({ name: "telemetry_gap", value: 1 }),
    } as unknown as AgentMetricsPort,
    entryRepo: { getUnreadEntries: vi.fn().mockResolvedValue([]), getEntries: vi.fn().mockResolvedValue([]), getEntryById: commits.entry },
    invokeRepo: { getInvokeById: commits.owner },
    ...legacyLimits,
  } as never);
  return { commits, warnings, metrics, engine };
}

function continuingChain(commits: ReturnType<typeof committedYieldFixture>, finishAt: number, delta: TokenUsage | null = usage()) {
  let count = 0;
  const invokeFn: InvokeFn = async (params): Promise<InvokeFnResult> => {
    count++;
    const messageId = `invoke-${count}`;
    if (count < finishAt) commits.publish(params, messageId, [params.otterId === "A" ? "B" : "A"]);
    return { messageId, ...(delta === null ? {} : { tokenUsageDelta: delta }) };
  };
  return { invokeFn, count: () => count };
}

describe("F20261026ctbg 链观测不替任务判死", () => {
  it("合法链跨过旧 100 跳，在明确的第 101 跳收尾", async () => {
    const f = fixture();
    const chain = continuingChain(f.commits, 101);
    await f.engine.executeChain({ conversationId: "conv-1", userMessageContent: "长任务", senderId: "user", initialTargets: ["A"], invokeFn: chain.invokeFn });
    expect(chain.count()).toBe(101);
  });

  it("即使旧配置写了小 maxChainDepth，也不按总深度终止正常协作", async () => {
    const f = fixture({ maxChainDepth: 3 });
    const chain = continuingChain(f.commits, 2_001);
    await f.engine.executeChain({ conversationId: "conv-1", userMessageContent: "超长任务", senderId: "user", initialTargets: ["A"], invokeFn: chain.invokeFn });
    expect(chain.count()).toBe(2_001);
    expect(f.metrics).toContainEqual({ name: "hops", value: 2_001 });
  });

  it("即使旧配置写了小 maxChainTokens，正常协作超过 10M 仍继续并完成", async () => {
    const f = fixture({ maxChainTokens: 150 });
    const chain = continuingChain(f.commits, 11, usage(1_000_000));
    await f.engine.executeChain({ conversationId: "conv-1", userMessageContent: "高消耗任务", senderId: "user", initialTargets: ["A"], invokeFn: chain.invokeFn });
    expect(chain.count()).toBe(11);
    expect(f.metrics).toContainEqual({ name: "tokens", value: 11_000_000 });
    expect(f.warnings.filter(w => w.message.startsWith("发言链"))).toEqual([]);
  });

  it("重复回路和显式零 delta 不再触发停滞停止", async () => {
    const f = fixture({ stalledCycleHopLimit: 1 });
    const chain = continuingChain(f.commits, 20, usage(0));
    await f.engine.executeChain({ conversationId: "conv-1", userMessageContent: "返修", senderId: "user", initialTargets: ["A"], invokeFn: chain.invokeFn });
    expect(chain.count()).toBe(20);
  });

  it("计量缺口每链只告警和计数一次，完整记录已知消耗但不停止", async () => {
    const f = fixture();
    let count = 0;
    const invokeFn: InvokeFn = async params => {
      count++;
      const messageId = `invoke-${count}`;
      if (count < 3) f.commits.publish(params, messageId, ["A"]);
      return { messageId, ...(count === 2 ? {} : { tokenUsageDelta: usage(50) }) };
    };
    await f.engine.executeChain({ conversationId: "conv-1", userMessageContent: "旧 adapter", senderId: "user", initialTargets: ["A"], invokeFn });
    expect(count).toBe(3);
    expect(f.metrics).toContainEqual({ name: "tokens", value: 100 });
    expect(f.metrics.filter(m => m.name === "telemetry_gap")).toEqual([{ name: "telemetry_gap", value: 1 }]);
    const gapWarnings = f.warnings.filter(w => w.message === "发言链计量缺口：仅观测，不停止");
    expect(gapWarnings).toHaveLength(1);
    expect(gapWarnings[0]?.context).toMatchObject({ depth: 2, totalTokens: 50, pendingTargets: ["A"], telemetryGap: true });
  });

  it("部分 turn 已知和仍入账，显式 completeness=false 不被已知和掩盖", async () => {
    const f = fixture();
    const chain = continuingChain(f.commits, 1, usage(50));
    const original = chain.invokeFn;
    await f.engine.executeChain({
      conversationId: "conv-1", userMessageContent: "partial", senderId: "user", initialTargets: ["A"],
      invokeFn: async args => ({ ...(await original(args)), tokenUsageComplete: false }),
    });
    expect(f.metrics).toContainEqual({ name: "tokens", value: 50 });
    expect(f.metrics).toContainEqual({ name: "telemetry_gap", value: 1 });
  });

  it("护栏抑制 A 自续后，A 与兄弟 B 的实际消耗仍一起结算", async () => {
    const f = fixture();
    const started: string[] = [];
    const previousSelfYields = Array.from({ length: 4 }, (_, i) => ({ id: `yield-${i}`, entryType: "yield", senderType: "otter", senderId: "A", senderName: "A", body: "", sequenceNum: 4 - i, invokeId: `old-${i}`, yieldTargets: ["A"] }));
    const engine = new DispatchChainEngine({
      conversationRepo: { getActiveParticipants: vi.fn().mockResolvedValue([]), getParticipant: vi.fn().mockResolvedValue(null) },
      queryOtter: { getById: vi.fn().mockResolvedValue(null) },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      metrics: { recordChainHops: () => {}, recordChainTokenUsage: (tokens: number) => f.metrics.push({ name: "tokens", value: tokens }) } as never,
      entryRepo: { getUnreadEntries: vi.fn().mockResolvedValue([]), getEntries: vi.fn().mockResolvedValue(previousSelfYields), getEntryById: f.commits.entry },
      invokeRepo: { getInvokeById: f.commits.owner },
      selfYieldEntryRepo: { getSelfYieldDecisionEntries: async () => previousSelfYields },
    } as never);
    await engine.executeChain({
      conversationId: "conv-1", userMessageContent: "fanout", senderId: "user", initialTargets: ["A", "B"],
      invokeFn: async params => {
        const { otterId } = params;
        started.push(otterId);
        const messageId = `invoke-${otterId}`;
        if (otterId === "A" && started.filter(id => id === "A").length === 1) f.commits.publish(params, messageId, ["A"]);
        return { messageId, tokenUsageDelta: otterId === "A" ? usage(1) : usage(5_000) };
      },
    });
    expect(started.sort()).toEqual(["A", "B"]);
    expect(f.metrics.filter(m => m.name === "tokens")).toEqual([{ name: "tokens", value: 5_001 }]);
  });
});
