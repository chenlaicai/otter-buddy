import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as readline from "node:readline";

export const MAX_PAIR_GAP_MS = 15 * 60 * 1000; // 3 个 5min flush 周期
export const COUNTER_VALUE_KEY = "__counter__";

export interface HistogramLoadResult {
  /** tMs -> (seriesKey -> (le -> 累计值；counter 模式存 COUNTER_VALUE_KEY)) */
  snapshots: Map<number, Map<string, Map<string, number>>>;
  seriesLabels: Map<string, Record<string, string>>;
  timeline: number[];
  latestSnapshotTs: number | null;
  totalLines: number;
  badLines: number;
  filesRead: string[];
  missingFiles: string[];
  parseDurationMs: number;
}

/** 对非 le labels 规范化 JSON（键排序），保证同 labelset 跨文件聚合稳定 */
export function nonLeLabelKey(labels: Record<string, unknown>, excludeKeys: string[] = []): string {
  const entries = Object.entries(labels)
    .filter(([k]) => k !== "le" && !excludeKeys.includes(k))
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries(entries));
}

function utcDateStrings(fromMs: number, toMs: number): string[] {
  const out: string[] = [];
  const startDay = Date.UTC(new Date(fromMs).getUTCFullYear(), new Date(fromMs).getUTCMonth(), new Date(fromMs).getUTCDate());
  const endDay = Date.UTC(new Date(toMs).getUTCFullYear(), new Date(toMs).getUTCMonth(), new Date(toMs).getUTCDate());
  for (let t = startDay; t <= endDay; t += 24 * 3600 * 1000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

interface ParsedMetricPoint {
  tMs: number;
  sKey: string;
  le: string;
  value: number;
  labels: Record<string, string>;
}

interface RawMetricRow { ts?: string; metric?: string; labels?: Record<string, unknown>; value?: number }

function tryParseJson(line: string): { row: RawMetricRow | null; bad: boolean } {
  try {
    const r = JSON.parse(line) as RawMetricRow;
    return { row: r && typeof r === "object" ? r : null, bad: false };
  } catch {
    return { row: null, bad: true };
  }
}

function extractBucketKey(labels: Record<string, unknown>, value: unknown, counterMode: boolean): string | null {
  if (typeof value !== "number") return null;
  const leRaw = labels.le;
  if (counterMode) return leRaw === undefined ? COUNTER_VALUE_KEY : null;
  if (leRaw === undefined) return null; // 跳过 _sum/_count 撞键行
  return String(leRaw);
}

function parseMetricPoint(line: string, wanted: Set<string>, counterMode: boolean): { point?: ParsedMetricPoint; bad: boolean } {
  const parsed = tryParseJson(line);
  if (parsed.bad) return { bad: true };
  const row = parsed.row;
  if (!row || typeof row.metric !== "string" || !wanted.has(row.metric)) return { bad: false };
  const labels = row.labels ?? {};
  const le = extractBucketKey(labels, row.value, counterMode);
  if (le === null) return { bad: false };
  const tMs = Date.parse(row.ts ?? "");
  if (!Number.isFinite(tMs)) return { bad: true };
  const sKey = `${row.metric}|${nonLeLabelKey(labels)}`;
  return { point: { tMs, sKey, le, value: row.value as number, labels: labels as Record<string, string> }, bad: false };
}

function storePoint(result: HistogramLoadResult, point: ParsedMetricPoint): void {
  let snap = result.snapshots.get(point.tMs);
  if (!snap) {
    snap = new Map();
    result.snapshots.set(point.tMs, snap);
    result.timeline.push(point.tMs);
    if (result.latestSnapshotTs === null || point.tMs > result.latestSnapshotTs) result.latestSnapshotTs = point.tMs;
  }
  let bucketMap = snap.get(point.sKey);
  if (!bucketMap) {
    bucketMap = new Map();
    snap.set(point.sKey, bucketMap);
  }
  bucketMap.set(point.le, point.value);
  result.seriesLabels.set(point.sKey, point.labels);
}

export interface ReadHistogramOptions {
  metricsDir: string;
  startMs: number;
  endMs: number;
  metricNames: string[];
  /** 向前回溯锚点毫秒数（默认 35min，保证窗口首对差值有 prev 快照） */
  anchorLookbackMs?: number;
  /** histogram（默认，只读 le 桶行）或 counter（只读无 le 计数器行） */
  mode?: "histogram" | "counter";
}

/**
 * 流式读取跨 UTC 日 metrics-YYYY-MM-DD.jsonl（5min flush）。
 * 同 ts 同桶行覆盖去重；坏行跳过计数；不同 ts 差值由 computeHistogramWindowDeltas 计算。
 */
export async function readHistogramSnapshots(opts: ReadHistogramOptions): Promise<HistogramLoadResult> {
  const t0 = Date.now();
  const anchorMs = opts.anchorLookbackMs ?? 35 * 60 * 1000;
  const lowerTs = opts.startMs - anchorMs;
  const dates = utcDateStrings(lowerTs, opts.endMs);
  const wanted = new Set(opts.metricNames);
  const counterMode = opts.mode === "counter";
  const result: HistogramLoadResult = {
    snapshots: new Map(), seriesLabels: new Map(), timeline: [],
    latestSnapshotTs: null, totalLines: 0, badLines: 0,
    filesRead: [], missingFiles: [], parseDurationMs: 0,
  };

  for (const dateStr of dates) {
    const filePath = path.join(opts.metricsDir, `metrics-${dateStr}.jsonl`);
    try {
      await fsp.access(filePath);
    } catch {
      result.missingFiles.push(path.basename(filePath));
      continue;
    }
    result.filesRead.push(path.basename(filePath));
    const rl = readline.createInterface({ input: fs.createReadStream(filePath, "utf8"), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      result.totalLines++;
      const parsed = parseMetricPoint(line, wanted, counterMode);
      if (parsed.bad) result.badLines++;
      if (parsed.point) storePoint(result, parsed.point);
    }
  }

  result.timeline.sort((a, b) => a - b);
  result.timeline = result.timeline.filter((t) => t >= lowerTs && t <= opts.endMs + 60_000);
  result.parseDurationMs = Date.now() - t0;
  return result;
}

export interface HistogramWindowDelta {
  /** groupKey -> (le -> 窗口累计桶差值)；'+Inf' 即窗口总样本 n */
  byGroup: Map<string, Map<string, number>>;
  coveredMs: number;
  windowMs: number;
  coverageRatio: number;
  validPairCount: number;
  skippedGapCount: number;
  resetSeriesSkipCount: number;
}

function isSeriesReset(prev: Map<string, number> | undefined, cur: Map<string, number>): boolean {
  if (!prev) return false;
  for (const [le, val] of cur) {
    const pv = prev.get(le);
    if (pv !== undefined && val < pv) return true;
  }
  for (const le of prev.keys()) {
    if (!cur.has(le)) return true;
  }
  return false;
}

function accumulateSeriesDiff(cur: Map<string, number>, prev: Map<string, number> | undefined, groupBuckets: Map<string, number>): void {
  for (const [le, cv] of cur) {
    const pv = prev?.get(le) ?? 0;
    groupBuckets.set(le, (groupBuckets.get(le) ?? 0) + Math.max(0, cv - pv));
  }
}

interface PairWindowArgs {
  data: Pick<HistogramLoadResult, "snapshots" | "seriesLabels">;
  metricName: string;
  groupBy: (labels: Record<string, string>) => string;
  labelFilter?: (labels: Record<string, string>) => boolean;
}

function accumulateSeriesForPair(curSnap: Map<string, Map<string, number>>, prevSnap: Map<string, Map<string, number>> | undefined, args: PairWindowArgs, result: HistogramWindowDelta): void {
  const prefix = `${args.metricName}|`;
  for (const [sKey, curBuckets] of curSnap) {
    if (!sKey.startsWith(prefix)) continue;
    const prevBuckets = prevSnap?.get(sKey);
    if (isSeriesReset(prevBuckets, curBuckets)) {
      result.resetSeriesSkipCount++;
      continue;
    }
    const labels = args.data.seriesLabels.get(sKey) ?? {};
    if (args.labelFilter && !args.labelFilter(labels)) continue;
    const groupKey = args.groupBy(labels);
    let groupBuckets = result.byGroup.get(groupKey);
    if (!groupBuckets) {
      groupBuckets = new Map();
      result.byGroup.set(groupKey, groupBuckets);
    }
    accumulateSeriesDiff(curBuckets, prevBuckets, groupBuckets);
  }
}

/**
 * 序列级原子差分（Q10/Q11 共用）：
 * - labelset 桶值任一后退或桶消失 → 该序列整对跳过（保单调）
 * - 首现 prev 视为 0（不丢新工具首样）
 * - dt > 15min 长空档 → 整对跳过且不计入有效覆盖时长
 */
export interface WindowDeltasOptions {
  startMs: number;
  endMs: number;
  labelFilter?: (labels: Record<string, string>) => boolean;
}

export function computeHistogramWindowDeltas(
  data: Pick<HistogramLoadResult, "snapshots" | "timeline" | "seriesLabels">,
  metricName: string,
  groupBy: (labels: Record<string, string>) => string,
  opts: WindowDeltasOptions,
): HistogramWindowDelta {
  const { startMs: windowStartMs, endMs: windowEndMs, labelFilter } = opts;
  const result: HistogramWindowDelta = {
    byGroup: new Map(), coveredMs: 0, windowMs: Math.max(1, windowEndMs - windowStartMs),
    coverageRatio: 0, validPairCount: 0, skippedGapCount: 0, resetSeriesSkipCount: 0,
  };
  const pairArgs: PairWindowArgs = { data, metricName, groupBy, labelFilter };

  for (let i = 1; i < data.timeline.length; i++) {
    const tA = data.timeline[i - 1];
    const tB = data.timeline[i];
    if (tB <= windowStartMs || tA >= windowEndMs) continue;
    const dt = tB - tA;
    if (dt <= 0 || dt > MAX_PAIR_GAP_MS) {
      if (dt > MAX_PAIR_GAP_MS) result.skippedGapCount++;
      continue;
    }
    result.coveredMs += Math.max(0, Math.min(tB, windowEndMs) - Math.max(tA, windowStartMs));
    result.validPairCount++;
    const curSnap = data.snapshots.get(tB);
    if (curSnap) accumulateSeriesForPair(curSnap, data.snapshots.get(tA), pairArgs, result);
  }
  result.coverageRatio = Math.min(1, result.coveredMs / result.windowMs);
  return result;
}

export interface QuantileEstimate {
  value: number | null;
  overflow: boolean;
  /** 桶区间说明，如 `10–30s 桶插值` 或 `>120s（超最高桶）` */
  bucketLabel: string;
  lowBound: number | null;
  highBound: number | null;
}

function formatBound(v: number, unitScale: "ms" | "raw"): string {
  if (unitScale === "ms") return v >= 1000 ? `${Number((v / 1000).toFixed(1))}s` : `${v}ms`;
  return `${v}`;
}

/** 标准 histogram_quantile（分桶计数为累计桶值；落入 +Inf 时标 overflow 不返回封顶假值） */
export function histogramQuantile(
  quantile: number,
  buckets: Map<string, number>,
  unitScale: "ms" | "raw" = "ms",
): QuantileEstimate {
  const total = buckets.get("+Inf") ?? 0;
  if (total <= 0) return { value: null, overflow: false, bucketLabel: "无样本", lowBound: null, highBound: null };
  const finiteLes = [...buckets.keys()]
    .filter((k) => k !== "+Inf" && Number.isFinite(Number(k)))
    .map(Number)
    .sort((a, b) => a - b);
  const rank = quantile * total;
  let prevLe = 0;
  let prevCum = 0;

  for (const le of finiteLes) {
    const cum = buckets.get(String(le)) ?? 0;
    if (cum >= rank) {
      const bucketCount = cum - prevCum;
      const value = bucketCount > 0 ? prevLe + ((rank - prevCum) / bucketCount) * (le - prevLe) : le;
      return {
        value, overflow: false,
        bucketLabel: `${formatBound(prevLe, unitScale)}–${formatBound(le, unitScale)} 桶插值`,
        lowBound: prevLe, highBound: le,
      };
    }
    prevLe = le;
    prevCum = cum;
  }
  return {
    value: finiteLes.length > 0 ? finiteLes[finiteLes.length - 1] : null,
    overflow: true,
    bucketLabel: `>${formatBound(finiteLes[finiteLes.length - 1] ?? 0, unitScale)}（超最高桶）`,
    lowBound: finiteLes[finiteLes.length - 1] ?? null,
    highBound: null,
  };
}
