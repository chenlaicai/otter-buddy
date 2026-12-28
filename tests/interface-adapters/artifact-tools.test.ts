import { describe, it, expect } from "vitest";
import { createListArtifactsTool } from "@interface-adapters/agent-runtime/tools/artifact-tools";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";

const TRUNCATED_MARK = "…(已截断)";

function makeListTool(content: string) {
  const resource = {
    id: "res-1", resourceType: "fact", url: null, title: "t", content,
    category: null, userFlagged: false, status: "active", groupId: null,
    linkedAtTurnNumber: 1, statusChangedAtTurnNumber: 1, supersededBy: null,
  };
  const client = {
    resource: {
      list: async () => [resource],
      listByGroup: async () => [resource],
    },
  } as unknown as OtterToolClient;

  const ctx: ToolContext = {
    client, otterId: "otter-1", conversationId: "conv-1", currentMessageId: "msg-1",
  };
  return createListArtifactsTool(ctx);
}

async function listContent(tool: { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> }) {
  const res = await tool.execute("c1", {});
  return JSON.parse(res.content[0].text)[0].content as string;
}

describe("list_artifacts content 预览截断", () => {
  it("content 超过 200 个码位时截断并附加截断标记", async () => {
    const tool = makeListTool("x".repeat(250));

    const content = await listContent(tool);

    expect(content).toBe("x".repeat(200) + TRUNCATED_MARK);
  });

  it("content 不超过 200 个码位时原样返回", async () => {
    const original = "短内容";
    const tool = makeListTool(original);

    expect(await listContent(tool)).toBe(original);
  });

  it("含 emoji（代理对）时按码位截断，不切断代理对产生乱码", async () => {
    // 201 个码位（emoji 占 2 个 UTF-16 code unit）：截断到 200 个码位后必须是完整 emoji
    const tool = makeListTool("🦦".repeat(201));

    const content = await listContent(tool);

    expect(content).toBe("🦦".repeat(200) + TRUNCATED_MARK);
  });

  it("码位数恰好 200 但 code unit 超 200 时不误截断", async () => {
    // 199 个 ASCII + 1 个 emoji = 200 码位 / 201 code unit——旧实现按 code unit 判断会误截并切断代理对
    const original = "x".repeat(199) + "🦦";
    const tool = makeListTool(original);

    expect(await listContent(tool)).toBe(original);
  });
});

import { createArchiveArtifactForReconciliationTool } from "@interface-adapters/agent-runtime/tools/artifact-tools";

describe("archive_artifact_for_reconciliation 批量模式（#2123）", () => {
  function makeArchiveTool(behavior?: (p: { artifactId: string; operatorOtterId: string; evidence: string }) => Promise<unknown>) {
    const calls: Array<{ artifactId: string; operatorOtterId: string; evidence: string }> = [];
    const client = {
      resource: {
        archiveForReconciliation: async (p: { artifactId: string; operatorOtterId: string; evidence: string }) => {
          calls.push(p);
          if (behavior) return behavior(p);
          return {
            id: p.artifactId, resourceType: "pr", conversationId: "conv-other", status: "archived",
            archivedByOtterId: p.operatorOtterId, archivedAt: "2026-12-28T03:40:00.000Z", archiveEvidence: p.evidence,
          };
        },
      },
    } as unknown as OtterToolClient;
    const ctx: ToolContext = { client, otterId: "otter-big", conversationId: "conv-operator", currentMessageId: "msg-1" };
    return { tool: createArchiveArtifactForReconciliationTool(ctx), calls };
  }

  it("items 批量模式逐条透传各自 evidence 与 operatorOtterId，返回汇总计数与逐条结果", async () => {
    const { tool, calls } = makeArchiveTool();
    const res = await tool.execute("c1", {
      items: [
        { artifactId: "a-1", evidence: "gh pr view 101 --json state → MERGED" },
        { artifactId: "a-2", evidence: "gh pr view 102 --json state → MERGED" },
      ],
    });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({ total: 2, archived: 2, failed: 0 });
    expect(body.results).toHaveLength(2);
    expect(body.results[0]).toMatchObject({ artifactId: "a-1", ok: true, status: "archived" });
    expect(calls.map(c => [c.artifactId, c.evidence, c.operatorOtterId])).toEqual([
      ["a-1", "gh pr view 101 --json state → MERGED", "otter-big"],
      ["a-2", "gh pr view 102 --json state → MERGED", "otter-big"],
    ]);
  });

  it("部分失败不阻断其余条目：用例抛错与缺参行各自记 failed，成功行已归档", async () => {
    const { tool, calls } = makeArchiveTool(async (p) => {
      if (p.artifactId === "bad-usecase") throw new Error("对账证据不含该 fact 的 PR 号");
      return { id: p.artifactId, resourceType: "pr", conversationId: "c2", status: "archived" };
    });
    const res = await tool.execute("c1", {
      items: [
        { artifactId: "ok-1", evidence: "gh pr view 1 → MERGED" },
        { artifactId: "bad-usecase", evidence: "gh pr view 999 → MERGED" },
        { artifactId: "missing-evidence", evidence: "   " },
      ],
    });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({ total: 3, archived: 1, failed: 2 });
    expect(body.results[0]).toMatchObject({ artifactId: "ok-1", ok: true });
    expect(body.results[1].ok).toBe(false);
    expect(body.results[1].error).toContain("对账证据");
    expect(body.results[2].ok).toBe(false);
    expect(calls.map(c => c.artifactId)).toEqual(["ok-1", "bad-usecase"]);
  });

  it("入参形态守卫：空 items / 超 200 条 / items 非数组 / items 与顶层 artifactId 或 evidence 混传 / 两者皆无 返回 isError 且不写库", async () => {
    const { tool, calls } = makeArchiveTool();
    for (const params of [
      {},
      { evidence: "MERGED" },
      { items: [] },
      { items: "not-array" },
      { items: Array.from({ length: 201 }, (_, i) => ({ artifactId: `x-${i}`, evidence: "MERGED" })) },
      { artifactId: "a-1", evidence: "MERGED", items: [{ artifactId: "a-2", evidence: "MERGED" }] },
      { evidence: "TOP-EVIDENCE", items: [{ artifactId: "a-9", evidence: "MERGED" }] },
    ]) {
      const res = await tool.execute("c1", params);
      expect(res.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("单件模式保持原有返回结构（id/status/archiveEvidence）", async () => {
    const { tool } = makeArchiveTool();
    const res = await tool.execute("c1", { artifactId: "single-1", evidence: "gh pr view 7 → MERGED" });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({ id: "single-1", status: "archived", archiveEvidence: "gh pr view 7 → MERGED" });
  });
});
