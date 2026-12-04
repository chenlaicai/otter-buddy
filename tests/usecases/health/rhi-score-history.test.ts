/**
 * RHI 健康分历史业务读（F20261203bizqr）。
 *
 * 验收锚点（特性文档「D2 原题」「日期边界」行）：
 * - 窗口：strict UTC YYYY-MM-DD 真日历、start<=end、首尾含、≤90 自然日、双传或都不传；
 *   缺省 = UTC 今天向前共 14 日；
 * - 读：仅 health_index 行；overall/D1…D5；同日同指标以最近写入为准；
 *   真实 0 保留；未采日期/维度标缺失；latestSnapshotDate = 窗口内最近实际采样日
 *   （不是窗口末日/今天）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb } from "../../helpers/db";
import { HealthSnapshotRepository } from "@usecases/health/health-snapshot-repository";
import { resolveRhiHistoryWindow, readRhiScoreHistory } from "@usecases/health/rhi-score-history";

describe("resolveRhiHistoryWindow 窗口校验", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("缺省窗口 = UTC 今天向前共 14 日", () => {
    const w = resolveRhiHistoryWindow(undefined, undefined, new Date());
    // 期望日期由 beforeEach 假时钟（2026-12-03T10:00:00Z）推出，确定性不滑出
    expect(w).toEqual({ startDate: "2026-11-20", endDate: "2026-12-03" }); // date-literal: fixture-relative
  });

  // 窗口校验用例的日期字面量均为纯校验输入（now 显式注入、不与真实时钟差值）——豁免共现
  it("单日（start=end）合法；90 日合法", () => {
    expect(resolveRhiHistoryWindow("2026-12-03", "2026-12-03", new Date())) // date-literal: fixture-relative
      .toEqual({ startDate: "2026-12-03", endDate: "2026-12-03" });
    expect(resolveRhiHistoryWindow("2026-09-04", "2026-12-02", new Date())) // date-literal: fixture-relative
      .toEqual({ startDate: "2026-09-04", endDate: "2026-12-02" }); // 含首尾共 90 日
  });

  it("91 日拒绝", () => {
    expect(() => resolveRhiHistoryWindow("2026-09-03", "2026-12-02", new Date())).toThrow(/90/); // date-literal: fixture-relative
  });

  it("乱序拒绝（start > end）", () => {
    expect(() => resolveRhiHistoryWindow("2026-12-03", "2026-12-01", new Date())).toThrow(); // date-literal: fixture-relative
  });

  it("单传一边拒绝", () => {
    expect(() => resolveRhiHistoryWindow("2026-12-01", undefined, new Date())).toThrow(); // date-literal: fixture-relative
    expect(() => resolveRhiHistoryWindow(undefined, "2026-12-01", new Date())).toThrow();
  });

  it.each([
    ["不存在的日期", "2026-02-30"], // date-literal: fixture-relative
    ["13 月", "2026-13-01"],
    ["非补齐格式", "2026-1-05"],
    ["带时分", "2026-01-01T00:00:00Z"], // date-literal: fixture-relative
    ["斜杠日期", "2026/01/01"],
    ["空串", ""],
  ])("非法日期拒绝：%s", (_label, bad) => {
    expect(() => resolveRhiHistoryWindow(bad, "2026-12-03", new Date())).toThrow(); // date-literal: fixture-relative
  });
});

describe("readRhiScoreHistory 读取语义（真 sqlite）", () => {
  let db: Database.Database;
  let repo: HealthSnapshotRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new HealthSnapshotRepository(db);
  });
  afterEach(() => {
    db.close();
  });

  const hi = (date: string, key: string, value: number) =>
    ({ snapshotDate: date, metricType: "health_index", metricKey: key, metricValue: value });

  it("多日五维 + overall 读取；真实 0 保留；缺维度标缺失；缺日期进 missingDates", () => {
    repo.createBatch([
      hi("2026-11-22", "D1", 76.1), hi("2026-11-22", "D2", 0), hi("2026-11-22", "D3", 83.9),
      hi("2026-11-22", "D4", 74.4), hi("2026-11-22", "D5", 97), hi("2026-11-22", "overall", 66.8),
      hi("2026-11-24", "D1", 50), hi("2026-11-24", "overall", 40),
    ]);

    const r = readRhiScoreHistory(repo, { startDate: "2026-11-22", endDate: "2026-11-24" });

    expect(r.window).toEqual({ startDate: "2026-11-22", endDate: "2026-11-24", days: 3 });
    expect(r.entries.map((e) => e.date)).toEqual(["2026-11-22", "2026-11-24"]);
    const d22 = r.entries[0]!;
    expect(d22.overall).toBeCloseTo(66.8, 5);
    expect(d22.dimensions.map((d) => d.dimension)).toEqual(["D1", "D2", "D3", "D4", "D5"]);
    expect(d22.dimensions.find((d) => d.dimension === "D2")!.score).toBe(0); // 真实 0 保留
    expect(d22.missingDimensions).toEqual([]);
    const d24 = r.entries[1]!;
    expect(d24.dimensions.map((d) => d.dimension)).toEqual(["D1"]);
    expect(d24.missingDimensions).toEqual(["D2", "D3", "D4", "D5"]);
    expect(r.missingDates).toEqual(["2026-11-23"]);
    expect(r.latestSnapshotDate).toBe("2026-11-24");
  });

  it("同日同指标以最近写入为准（行序后者赢）", () => {
    repo.createBatch([hi("2026-11-22", "D1", 10), hi("2026-11-22", "overall", 10)]);
    repo.createBatch([hi("2026-11-22", "D1", 88), hi("2026-11-22", "overall", 88)]);

    const r = readRhiScoreHistory(repo, { startDate: "2026-11-22", endDate: "2026-11-22" });

    expect(r.entries[0]!.dimensions.find((d) => d.dimension === "D1")!.score).toBe(88);
    expect(r.entries[0]!.overall).toBe(88);
  });

  it("窗口末日无数据时 latestSnapshotDate 取最近实际采样日而非末日", () => {
    repo.createBatch([hi("2026-11-20", "overall", 55)]);

    const r = readRhiScoreHistory(repo, { startDate: "2026-11-20", endDate: "2026-11-24" });

    expect(r.latestSnapshotDate).toBe("2026-11-20");
    expect(r.missingDates).toEqual(["2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24"]);
  });

  it("非 health_index 行（cost_output 等）不混入；未知指标键忽略", () => {
    repo.createBatch([
      { snapshotDate: "2026-11-22", metricType: "cost_output", metricKey: "total_tokens", metricValue: 999 },
      hi("2026-11-22", "D1", 70),
      hi("2026-11-22", "experimental_key", 1),
    ]);

    const r = readRhiScoreHistory(repo, { startDate: "2026-11-22", endDate: "2026-11-22" });

    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]!.dimensions.map((d) => d.dimension)).toEqual(["D1"]);
    expect(r.entries[0]!.overall).toBeNull();
    expect(JSON.stringify(r)).not.toContain("999");
    expect(JSON.stringify(r)).not.toContain("experimental_key");
  });

  it("unknown 键落在窗口最后一行/全窗仅未知键：latestSnapshotDate 只认实际有已知健康分的日子", () => {
    repo.createBatch([
      hi("2026-11-20", "overall", 55),
      hi("2026-11-23", "experimental_key", 1), // unknown-only 且更晚
    ]);

    const r = readRhiScoreHistory(repo, { startDate: "2026-11-20", endDate: "2026-11-24" });

    // 最近有效采样日 = 有已知健康分的 11-20，不是 unknown 键所在的 11-23
    expect(r.latestSnapshotDate).toBe("2026-11-20");
    expect(r.missingDates).toContain("2026-11-23");
    expect(r.entries.map((e) => e.date)).toEqual(["2026-11-20"]);

    // 全窗仅未知键 → null
    const r2 = readRhiScoreHistory(repo, { startDate: "2026-11-23", endDate: "2026-11-24" });
    expect(r2.latestSnapshotDate).toBeNull();
    expect(r2.entries).toEqual([]);
  });

  it("窗口内零采样：成功空结果（entries 空、全窗 missing、latestSnapshotDate null）", () => {
    const r = readRhiScoreHistory(repo, { startDate: "2026-11-22", endDate: "2026-11-23" });

    expect(r.entries).toEqual([]);
    expect(r.missingDates).toEqual(["2026-11-22", "2026-11-23"]);
    expect(r.latestSnapshotDate).toBeNull();
  });
});
