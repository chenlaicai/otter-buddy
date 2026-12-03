/**
 * 业务查询工具层契约（F20261203bizqr）。
 *
 * 验收锚点：
 * - find_pr_artifacts：非法参数 isError 且不触发仓储读；合法查无登记 = 成功空；
 *   来源故障 = isError（三者区分）。
 * - get_rhi_score_history：UTC 午夜两侧默认窗口各跨一天；参数负向 isError；
 *   成功无历史 vs 查询故障区分；不透传原始 metadata。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb } from "../../../helpers/db";
import { HealthSnapshotRepository } from "@usecases/health/health-snapshot-repository";
import { createFindPrArtifactsTool } from "@interface-adapters/agent-runtime/tools/artifact-tools";
import { createGetRhiScoreHistoryTool } from "@interface-adapters/agent-runtime/tools/rhi-score-history-tool";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";
import type { PrArtifactLookupResult } from "@usecases/conversation/manage-key-info";

const EMPTY_RESULT: PrArtifactLookupResult = {
  query: { owner: "acme", repo: "widgets", prNumber: 42, canonicalUrl: "https://github.com/acme/widgets/pull/42" },
  matches: [], related: [], truncated: false, relatedTruncated: false,
};

function makePrTool(client: Partial<OtterToolClient["resource"]>) {
  const ctx = {
    client: { resource: client },
    otterId: "otter-1", conversationId: "conv-1", currentMessageId: "msg-1",
  } as unknown as ToolContext;
  return createFindPrArtifactsTool(ctx);
}

describe("find_pr_artifacts 工具层", () => {
  it("prUrl 缺失/非字符串 → isError，不触发查询", async () => {
    let called = 0;
    const tool = makePrTool({ findPrArtifacts: async () => { called++; return EMPTY_RESULT; } });

    for (const params of [{}, { prUrl: 42 }, { prUrl: "" }]) {
      const res = await tool.execute("c1", params);
      expect(res.isError).toBe(true);
    }
    expect(called).toBe(0);
  });

  it("非法 PR URL → isError 且 client 抛 DomainError 透传为错误文案", async () => {
    const tool = makePrTool({
      findPrArtifacts: async () => { throw new Error("非法 GitHub PR 链接"); },
    });
    const res = await tool.execute("c1", { prUrl: "123" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("非法");
  });

  it("合法 URL 查无登记 → 成功空结果（非 isError）", async () => {
    const tool = makePrTool({ findPrArtifacts: async () => EMPTY_RESULT });
    const res = await tool.execute("c1", { prUrl: "https://github.com/acme/widgets/pull/42" });
    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0].text);
    expect(body.matches).toEqual([]);
    expect(body.truncated).toBe(false);
  });

  it("输出附语义说明：登记状态 ≠ GitHub 合入状态", async () => {
    const tool = makePrTool({ findPrArtifacts: async () => EMPTY_RESULT });
    const res = await tool.execute("c1", { prUrl: "https://github.com/acme/widgets/pull/42" });
    const body = JSON.parse(res.content[0].text);
    expect(body.note).toMatch(/GitHub/);
  });
});

describe("get_rhi_score_history 工具层（真 sqlite）", () => {
  let db: Database.Database;
  let repo: HealthSnapshotRepository;
  let tool: ReturnType<typeof createGetRhiScoreHistoryTool>;

  beforeEach(() => {
    db = createTestDb();
    repo = new HealthSnapshotRepository(db);
    const ctx = { otterId: "otter-1", conversationId: "conv-1", currentMessageId: "msg-1" } as unknown as ToolContext;
    tool = createGetRhiScoreHistoryTool(ctx, repo);
  });
  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  it("UTC 午夜前（23:59:30Z）默认窗口止于 12-02", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T23:59:30Z"));

    const res = await tool.execute("c1", {});
    const body = JSON.parse(res.content[0].text);
    expect(body.window).toEqual({ startDate: "2026-11-19", endDate: "2026-12-02", days: 14 });
  });

  it("UTC 午夜后（00:00:30Z）默认窗口止于 12-03", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T00:00:30Z"));

    const res = await tool.execute("c1", {});
    const body = JSON.parse(res.content[0].text);
    expect(body.window).toEqual({ startDate: "2026-11-20", endDate: "2026-12-03", days: 14 });
  });

  it("非法日期/单传/超窗 → isError", async () => {
    for (const params of [
      { startDate: "2026-02-30", endDate: "2026-12-01" },
      { startDate: "2026-12-01" },
      { endDate: "2026-12-01" },
      { startDate: "2026-09-03", endDate: "2026-12-02" },
    ]) {
      const res = await tool.execute("c1", params);
      expect(res.isError).toBe(true);
    }
  });

  it("零采样 → 成功空历史（entries 空、latestSnapshotDate null、全窗 missingDates）", async () => {
    const res = await tool.execute("c1", { startDate: "2026-11-22", endDate: "2026-11-23" });
    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0].text);
    expect(body.entries).toEqual([]);
    expect(body.latestSnapshotDate).toBeNull();
    expect(body.missingDates).toEqual(["2026-11-22", "2026-11-23"]);
  });

  it("仓储故障 → isError（与成功无历史区分）", async () => {
    db.close();
    const res = await tool.execute("c1", { startDate: "2026-11-22", endDate: "2026-11-23" });
    expect(res.isError).toBe(true);
    db = createTestDb(); // afterEach 关闭用
  });

  it("不透传原始 metadata（响应文本无 metadata 字段）", async () => {
    repo.createBatch([{
      snapshotDate: "2026-11-22", metricType: "health_index", metricKey: "overall",
      metricValue: 66.8, metadata: JSON.stringify({ attribution: "内部归因细节不透传" }),
    }]);

    const res = await tool.execute("c1", { startDate: "2026-11-22", endDate: "2026-11-22" });
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).not.toContain("内部归因细节不透传");
    expect(res.content[0].text).not.toContain("metadata");
    const body = JSON.parse(res.content[0].text);
    expect(body.entries[0].overall).toBeCloseTo(66.8, 5);
  });
});
