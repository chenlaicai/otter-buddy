import { describe, expect, it, vi } from "vitest";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";

function contextWithTurnText(text: string): { ctx: ToolContext; yieldedInputs: unknown[] } {
  const yieldedInputs: unknown[] = [];
  const createYieldEntry = vi.fn(async (input: unknown) => {
    yieldedInputs.push(input);
    return { yieldEntry: { id: "yield-entry-1" }, roomHandover: false };
  });
  const ctx = {
    client: {
      conversation: {
        participant: { getActive: async () => [{ otterId: "user", otterName: "user", id: "user" }] },
        entry: { createYieldEntry },
      },
    } as unknown as OtterToolClient,
    otterId: "big",
    conversationId: "conv",
    currentMessageId: "message",
    currentInvokeId: "invoke",
    getTurnAssistantText: () => text,
  };
  return { ctx, yieldedInputs };
}

describe("yield 与 speak 解耦（移除原普通文本/未落账前置强校验）", () => {
  it("有普通 assistant 文本但未 speak 时，直接 yield 交棒成功，不再强令用 speak 重发", async () => {
    const { ctx, yieldedInputs } = contextWithTurnText("这段内容只是模型草稿");
    const tool = createTools(ctx).find(t => t.name === "yield")!;
    const result = await tool.execute("yield-1", { to: ["user"] });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("交棒成功");
    expect(yieldedInputs).toHaveLength(1);
  });

  it("没有任何文本或 speak 时，同样允许直接 yield（跨重启/直接路由不强制补 speak）", async () => {
    const { ctx, yieldedInputs } = contextWithTurnText("");
    const tool = createTools(ctx).find(t => t.name === "yield")!;
    const result = await tool.execute("yield-1", { to: ["user"] });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("交棒成功");
    expect(yieldedInputs).toHaveLength(1);
  });
});
