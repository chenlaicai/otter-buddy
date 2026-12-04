/**
 * RHI 健康分历史业务读（F20261203bizqr）。
 *
 * 与 /api/health/score 共用同一业务读口径：health_index 行按 (snapshot_date, id) 升序取，
 * 同日同指标最近写入为准；latestSnapshotDate = 窗口内最近一个有已知健康分
 * （overall/D1…D5）的日子（最近实际采样日，不是窗口末日/今天；未知指标键不算采样）。
 * 只投影 overall/D1…D5，不透传原始 metadata。
 */

import { DomainError } from "@entities/errors";
import { DIMENSION_NAMES, type DimensionId } from "./health-score";
import type { HealthSnapshotRepository } from "./health-snapshot-repository";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const RHI_HISTORY_MAX_DAYS = 90;
export const RHI_HISTORY_DEFAULT_DAYS = 14;
const DIMENSION_ORDER: readonly DimensionId[] = ["D1", "D2", "D3", "D4", "D5"];
const KNOWN_KEYS: ReadonlySet<string> = new Set(["overall", ...DIMENSION_ORDER]);

export interface RhiScoreHistoryWindow {
  startDate: string;
  endDate: string;
}

export interface RhiScoreDayEntry {
  date: string;
  overall: number | null;
  dimensions: Array<{ dimension: DimensionId; name: string; score: number }>;
  missingDimensions: DimensionId[];
}

export interface RhiScoreHistoryResult {
  window: { startDate: string; endDate: string; days: number };
  latestSnapshotDate: string | null;
  entries: RhiScoreDayEntry[];
  missingDates: string[];
}

function isRealUtcDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

function addDays(date: string, delta: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + delta)).toISOString().slice(0, 10);
}

function dayDiffInclusive(startDate: string, endDate: string): number {
  const [sy, sm, sd] = startDate.split("-").map(Number);
  const [ey, em, ed] = endDate.split("-").map(Number);
  return Math.round((Date.UTC(ey!, em! - 1, ed!) - Date.UTC(sy!, sm! - 1, sd!)) / 86_400_000) + 1;
}

/**
 * 窗口解析：startDate/endDate 同传或都不传；严格 UTC YYYY-MM-DD 真日历；
 * start <= end；首尾含、最多 90 个自然日；缺省 = now（UTC）向前共 14 日。
 */
export function resolveRhiHistoryWindow(
  startDate: string | undefined,
  endDate: string | undefined,
  now: Date,
): RhiScoreHistoryWindow {
  if ((startDate === undefined) !== (endDate === undefined)) {
    throw new DomainError("startDate 与 endDate 必须同传或都不传（缺省 = UTC 今天向前共 14 日）", "validation");
  }
  if (startDate === undefined && endDate === undefined) {
    const endDate = now.toISOString().slice(0, 10);
    return { startDate: addDays(endDate, -(RHI_HISTORY_DEFAULT_DAYS - 1)), endDate };
  }
  if (!isRealUtcDate(startDate!) || !isRealUtcDate(endDate!)) {
    throw new DomainError(`日期必须是真实存在的 UTC 日历日（YYYY-MM-DD 补齐格式）`, "validation");
  }
  if (startDate! > endDate!) {
    throw new DomainError("startDate 不能晚于 endDate", "validation");
  }
  if (dayDiffInclusive(startDate!, endDate!) > RHI_HISTORY_MAX_DAYS) {
    throw new DomainError(`窗口最多 ${RHI_HISTORY_MAX_DAYS} 个自然日（含首尾）`, "validation");
  }
  return { startDate: startDate!, endDate: endDate! };
}

/**
 * 读窗口内每日健康分：只返回已知 overall/D1…D5 的日期与分数；
 * 真实 0 保留，未采日期进 missingDates，未采维度进 missingDimensions。
 */
export function readRhiScoreHistory(
  repo: Pick<HealthSnapshotRepository, "findByDateRange">,
  window: RhiScoreHistoryWindow,
): RhiScoreHistoryResult {
  const rows = repo.findByDateRange(window.startDate, window.endDate, "health_index");
  // 同日同指标最近写入为准：findByDateRange 按 (snapshot_date, id) 升序，后写覆盖先写
  const byDate = new Map<string, Map<string, number>>();
  for (const row of rows) {
    if (!KNOWN_KEYS.has(row.metric_key)) continue;
    const day = byDate.get(row.snapshot_date) ?? new Map<string, number>();
    day.set(row.metric_key, row.metric_value);
    byDate.set(row.snapshot_date, day);
  }

  const entries: RhiScoreDayEntry[] = [...byDate.keys()].sort().map((date) => {
    const day = byDate.get(date)!;
    return {
      date,
      overall: day.get("overall") ?? null,
      dimensions: DIMENSION_ORDER.filter((d) => day.has(d))
        .map((d) => ({ dimension: d, name: DIMENSION_NAMES[d], score: day.get(d)! })),
      missingDimensions: DIMENSION_ORDER.filter((d) => !day.has(d)),
    };
  });

  const allDates: string[] = [];
  for (let d = window.startDate; ; d = addDays(d, 1)) {
    allDates.push(d);
    if (d === window.endDate) break;
  }

  return {
    window: { startDate: window.startDate, endDate: window.endDate, days: allDates.length },
    // 最近实际采样日只认有已知健康分（overall/D1…D5）的日子——未知指标键（实验性行）
    // 不算采样。正常生产数据全为已知键，与面板 /api/health/score 的「最后一行日期」口径一致；
    // 存在未知键时面板旧口径会把未知键所在日记为最近采样（旧 HTTP 契约不在本方案范围，差异已记录）
    latestSnapshotDate: entries.length > 0 ? entries[entries.length - 1]!.date : null,
    entries,
    missingDates: allDates.filter((d) => !byDate.has(d)),
  };
}
