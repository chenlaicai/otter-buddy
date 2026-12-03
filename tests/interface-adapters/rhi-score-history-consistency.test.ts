/**
 * 面板对照一致性（F20261203bizqr）：get_rhi_score_history 的业务读与
 * /api/health/score 同范围同数据时，最近采样日与最后日数值必须一致。
 *
 * 验收锚点（特性文档「D2 原题」行）：「同范围和面板数值一致」。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb } from "../helpers/db";
import { HealthSnapshotRepository } from "@usecases/health/health-snapshot-repository";
import { RhiController } from "@interface-adapters/http/controllers/rhi-controller";
import type { RhiScanWorker } from "@usecases/health/rhi-scan-worker";
import { readRhiScoreHistory } from "@usecases/health/rhi-score-history";

function makeCtx() {
  return {
    req: { query: () => undefined },
    json: (data: unknown) => new Response(JSON.stringify(data), { status: 200 }),
  } as never;
}

describe("RHI 历史业务读 vs 面板 score 端点（同范围一致性）", () => {
  let db: Database.Database;
  let repo: HealthSnapshotRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
    db = createTestDb();
    repo = new HealthSnapshotRepository(db);
  });
  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  it("同一 14 日窗口：最近采样日、overall、五维分与面板一致（含同日覆盖、真零、末日无数据）", async () => {
    // 日期从钉死的假时钟派生（scanner-safe），窗口末日 = 今天（无数据）
    const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const sampleDate = dayAgo(3); // 采样日 = 3 天前
    const hi = (date: string, key: string, value: number) =>
      ({ snapshotDate: date, metricType: "health_index", metricKey: key, metricValue: value });
    // 采样日：全维；同日覆盖走生产写路径 replaceForDate（删旧插新，唯一行）；D2 真零
    repo.replaceForDate(sampleDate, [hi(sampleDate, "D1", 10), hi(sampleDate, "D2", 55)], "health_index");
    repo.replaceForDate(sampleDate, [
      hi(sampleDate, "D1", 88), hi(sampleDate, "D2", 0), hi(sampleDate, "D3", 83.9),
      hi(sampleDate, "D4", 74.4), hi(sampleDate, "D5", 97),
      { ...hi(sampleDate, "overall", 66.8), metadata: JSON.stringify({ overallStatus: "yellow" }) },
    ], "health_index");
    // 窗口末日（12-03）无数据 → 最近采样日必须是 11-30

    const controller = new RhiController(repo, undefined as never, undefined as unknown as RhiScanWorker, console as never);
    const res = await controller.score(makeCtx());
    const panel = await res.json() as {
      available: boolean; snapshotDate: string; overall: number;
      dimensions: Array<{ dimension: string; score: number }>;
    };

    const history = readRhiScoreHistory(repo, { startDate: dayAgo(13), endDate: dayAgo(0) });

    expect(panel.available).toBe(true);
    expect(history.latestSnapshotDate).toBe(panel.snapshotDate);
    expect(history.latestSnapshotDate).toBe(sampleDate);
    const last = history.entries[history.entries.length - 1]!;
    expect(last.date).toBe(sampleDate);
    expect(last.overall).toBeCloseTo(panel.overall, 5);
    for (const dim of panel.dimensions) {
      expect(last.dimensions.find((d) => d.dimension === dim.dimension)?.score).toBeCloseTo(dim.score, 5);
    }
    // 同日覆盖口径一致：D1 = 88（后写赢），D2 真零保留
    expect(last.dimensions.find((d) => d.dimension === "D1")!.score).toBe(88);
    expect(last.dimensions.find((d) => d.dimension === "D2")!.score).toBe(0);
  });
});
