/**
 * 恢复可信根分类（拍板④）——三种队列地址类型的绑定判定。
 *
 * 覆盖方案验收断言：
 * - 普通 invoke：triggerEntryId → entry 链上溯到 scheduler 锚点 → bound
 * - exact signal key：内嵌触发 entry id 直查（不是 invoke id，不走祖先遍历）
 * - watermark：队列行 trigger_entry_id 直查
 * - 临时读失败/根不可重建 → unknown（保持 pending，不误挂）
 * - 合法 exact 交接回归不误挂（unbound 放行）
 */
import { describe, it, expect, vi } from "vitest";
import { classifySchedulerBinding } from "@usecases/conversation/resume-scheduler-binding";
import { exactResumeKey } from "@entities/conversation/exact-resume-key";
import type { Entry } from "@entities/conversation/entry";
import type { Invoke } from "@entities/conversation/invoke";

function entryFixture(overrides: Partial<Entry> = {}): Entry {
  return {
    id: "entry-1",
    conversationId: "conv-1",
    sequenceNum: 1,
    entryType: "system",
    senderType: "system",
    senderId: "system",
    body: "触发",
    invokeId: null,
    yieldTargets: ["otter-1"],
    status: "completed",
    source: null,
    metadata: null,
    senderName: "scheduler:每日总结",
    contextTokens: null,
    contextTokensMax: null,
    createdAt: "2026-12-23T09:00:00Z",
    completedAt: "2026-12-23T09:00:00Z",
    ...overrides,
  } as Entry;
}

function invokeFixture(overrides: Partial<Invoke> = {}): Invoke {
  return {
    id: "invoke-1",
    conversationId: "conv-1",
    otterId: "otter-1",
    status: "running",
    triggerEntryId: "entry-1",
    ...overrides,
  } as Invoke;
}

function makeDeps(entries: Map<string, Entry | null>, invokes: Map<string, Invoke | null>, opts?: { entryThrows?: boolean }) {
  return {
    entryRepo: {
      getEntryById: vi.fn(async (id: string) => {
        if (opts?.entryThrows) throw new Error("db temporarily broken");
        return entries.get(id) ?? null;
      }),
    },
    invokeRepo: {
      getInvokeById: vi.fn(async (id: string) => invokes.get(id) ?? null),
    },
  };
}

const SCHEDULER_META = { source: "scheduler", requiredExecutionMachineIds: ["connector-abcd1234"] };

describe("classifySchedulerBinding（三种地址类型可信根分类）", () => {
  it("普通 invoke：triggerEntryId 一步到 scheduler 锚点（含冻结约束）→ bound", async () => {
    const anchor = entryFixture({ id: "anchor-1", metadata: SCHEDULER_META });
    const deps = makeDeps(new Map([["anchor-1", anchor]]), new Map([["invoke-1", invokeFixture({ triggerEntryId: "anchor-1" })]]));
    const verdict = await classifySchedulerBinding(deps as never, "invoke-1", null);
    expect(verdict).toMatchObject({ kind: "bound", machineIds: ["connector-abcd1234"] });
  });

  it("普通 invoke：獭链中途（yield entry → 父 invoke → scheduler 锚点）上溯 → bound", async () => {
    const anchor = entryFixture({ id: "anchor-1", metadata: SCHEDULER_META });
    const yieldEntry = entryFixture({ id: "yield-1", entryType: "yield", invokeId: "invoke-parent", metadata: null });
    const deps = makeDeps(
      new Map([["anchor-1", anchor], ["yield-1", yieldEntry]]),
      new Map([
        ["invoke-1", invokeFixture({ id: "invoke-1", triggerEntryId: "yield-1" })],
        ["invoke-parent", invokeFixture({ id: "invoke-parent", triggerEntryId: "anchor-1" })],
      ]),
    );
    const verdict = await classifySchedulerBinding(deps as never, "invoke-1", null);
    expect(verdict.kind).toBe("bound");
  });

  it("普通 invoke：scheduler 锚点无约束（未绑定任务）→ unbound", async () => {
    const anchor = entryFixture({ id: "anchor-1", metadata: { source: "scheduler" } });
    const deps = makeDeps(new Map([["anchor-1", anchor]]), new Map([["invoke-1", invokeFixture({ triggerEntryId: "anchor-1" })]]));
    const verdict = await classifySchedulerBinding(deps as never, "invoke-1", null);
    expect(verdict.kind).toBe("unbound");
  });

  it("普通 invoke：根是 user entry（非 scheduler）→ unbound（遗留语义不变）", async () => {
    const user = entryFixture({ id: "user-1", entryType: "user", senderType: "user", metadata: null });
    const deps = makeDeps(new Map([["user-1", user]]), new Map([["invoke-1", invokeFixture({ triggerEntryId: "user-1" })]]));
    const verdict = await classifySchedulerBinding(deps as never, "invoke-1", null);
    expect(verdict.kind).toBe("unbound");
  });

  it("exact signal key：内嵌触发 entry 直查（不走 invoke 祖先遍历）→ bound", async () => {
    const triggerEntry = entryFixture({ id: "trigger-9", entryType: "user", metadata: SCHEDULER_META });
    const deps = makeDeps(new Map([["trigger-9", triggerEntry]]), new Map());
    const key = exactResumeKey("conv-1", "otter-1", "trigger-9");
    const verdict = await classifySchedulerBinding(deps as never, key, null);
    expect(verdict).toMatchObject({ kind: "bound", machineIds: ["connector-abcd1234"] });
    // invoke 仓未被查询（exact key 不是 invoke id）
    expect(deps.invokeRepo.getInvokeById).not.toHaveBeenCalled();
  });

  it("watermark：队列行 trigger_entry_id 直查 → bound", async () => {
    const triggerEntry = entryFixture({ id: "wm-trigger", metadata: SCHEDULER_META });
    const deps = makeDeps(new Map([["wm-trigger", triggerEntry]]), new Map());
    const verdict = await classifySchedulerBinding(deps as never, "invoke-wm", "wm-trigger");
    expect(verdict.kind).toBe("bound");
  });

  it("合法 exact 交接回归不误挂：触发 entry 无 scheduler 标记且根为 user → unbound", async () => {
    const triggerEntry = entryFixture({ id: "trigger-user", entryType: "user", senderType: "user", metadata: null });
    const deps = makeDeps(new Map([["trigger-user", triggerEntry]]), new Map());
    const key = exactResumeKey("conv-1", "otter-1", "trigger-user");
    const verdict = await classifySchedulerBinding(deps as never, key, null);
    expect(verdict.kind).toBe("unbound");
  });

  it("临时读失败 → unknown（保持 pending，不误挂）", async () => {
    const deps = makeDeps(new Map(), new Map(), { entryThrows: true });
    const verdict = await classifySchedulerBinding(deps as never, "invoke-1", "entry-x");
    expect(verdict.kind).toBe("unknown");
  });

  it("根不可重建（父 invoke 缺失）→ unrebuildable（查成功但缺失，落终态不误挂）", async () => {
    const orphan = entryFixture({ id: "yield-1", entryType: "yield", invokeId: "ghost-invoke" });
    const deps = makeDeps(new Map([["yield-1", orphan]]), new Map([["invoke-1", invokeFixture({ triggerEntryId: "yield-1" })]]));
    const verdict = await classifySchedulerBinding(deps as never, "invoke-1", null);
    expect(verdict.kind).toBe("unrebuildable");
  });

  it("伪造防护：非 scheduler source 的 requiredExecutionMachineIds metadata 不构成 bound", async () => {
    // LLM/外部写入的 metadata（无 source:'scheduler' 服务端标记）不得被采信
    const forged = entryFixture({ id: "forged-1", metadata: { requiredExecutionMachineIds: ["connector-abcd1234"] } });
    const deps = makeDeps(new Map([["forged-1", forged]]), new Map([["invoke-1", invokeFixture({ triggerEntryId: "forged-1" })]]));
    const verdict = await classifySchedulerBinding(deps as never, "invoke-1", null);
    expect(verdict.kind).toBe("unbound");
  });

  it("并发链不串账：环防御（entry.invokeId 自环）→ unrebuildable 而非死循环", async () => {
    const loop = entryFixture({ id: "loop-1", entryType: "yield", invokeId: "invoke-1" });
    const deps = makeDeps(
      new Map([["loop-1", loop]]),
      new Map([["invoke-1", invokeFixture({ id: "invoke-1", triggerEntryId: "loop-1" })]]),
    );
    const verdict = await classifySchedulerBinding(deps as never, "invoke-1", null);
    expect(verdict.kind).toBe("unrebuildable");
  });
});
