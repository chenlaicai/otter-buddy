import * as path from "node:path";
import type { RsiCollectContext, RsiMetricResult, RsiLevel, RsiQuality } from "./types";
import { readHistogramSnapshots, computeHistogramWindowDeltas, histogramQuantile } from "./metrics-parser";

const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const METRIC_TOOL = "agent_tool_duration_ms";
const METRIC_FBT = "agent_first_byte_latency_ms";

interface ToolRow {
  tool: string;
  n2: number;
  nBase: number;
  p50Recent: number | null;
  p50Base: number | null;
  p90Recent: number | null;
  p90RecentLabel: string;
  p90Base: number | null;
  p90BaseLabel: string;
  qualified: boolean;
  slow: boolean;
}

function roundOrNull(v: number | null): number | null {
  return v !== null ? Math.round(v) : null;
}

function buildOneToolRow(tool: string, rb: Map<string, number>, bb: Map<string, number>): ToolRow {
  const n2 = rb.get("+Inf") ?? 0;
  const nBase = bb.get("+Inf") ?? 0;
  const p50r = histogramQuantile(0.5, rb, "ms");
  const p90r = histogramQuantile(0.9, rb, "ms");
  const p50b = histogramQuantile(0.5, bb, "ms");
  const p90b = histogramQuantile(0.9, bb, "ms");
  const qualified = n2 >= 20 && nBase >= 100;
  const diffMs = p90r.value !== null && p90b.value !== null ? p90r.value - p90b.value : 0;
  const pct = p90b.value && p90b.value > 0 ? diffMs / p90b.value : 0;
  return {
    tool, n2, nBase,
    p50Recent: roundOrNull(p50r.value), p50Base: roundOrNull(p50b.value),
    p90Recent: roundOrNull(p90r.value), p90RecentLabel: p90r.bucketLabel,
    p90Base: roundOrNull(p90b.value), p90BaseLabel: p90b.bucketLabel,
    qualified, slow: qualified && diffMs >= 500 && pct >= 0.5,
  };
}

function buildToolRows(recentMap: Map<string, Map<string, number>>, baseMap: Map<string, Map<string, number>>): ToolRow[] {
  const tools = new Set([...recentMap.keys(), ...baseMap.keys()]);
  return [...tools]
    .map((tool) => buildOneToolRow(tool, recentMap.get(tool) ?? new Map(), baseMap.get(tool) ?? new Map()))
    .sort((a, b) => Number(b.slow) - Number(a.slow) || (b.p90Recent ?? 0) - (a.p90Recent ?? 0));
}

function classifyQ10(qualifiedCount: number, slowCount: number, badLineRatio: number, lowCoverage: boolean): { level: RsiLevel; quality: RsiQuality } {
  if (qualifiedCount === 0) return { level: "unknown", quality: "insufficient" };
  return { level: slowCount > 0 ? "yellow" : "green", quality: badLineRatio > 0.01 || lowCoverage ? "partial" : "ok" };
}

function buildQ10Summary(level: RsiLevel, total: number, qualifiedCount: number, slowTools: ToolRow[]): string {
  if (level === "unknown") return `近 2h n≥20 且前 22h n≥100 的达标工具为 0（共 ${total} 个 labelset，样本普遍不足不画绿灯）`;
  if (level === "yellow") return `${slowTools.length} 个工具 P90 较基线涨 ≥50% 且 ≥500ms：${slowTools.slice(0, 3).map((t) => `${t.tool}(${((t.p90Recent ?? 0) / 1000).toFixed(1)}s)`).join("、")}`;
  return `${qualifiedCount} 个工具达标受监测均正常，${total - qualifiedCount} 个低频工具样本不足仅展示`;
}

function buildQ10Reason(quality: RsiQuality, badLineRatio: number): string | undefined {
  if (quality === "partial") return badLineRatio > 0.01 ? `metrics 坏行率 ${(badLineRatio * 100).toFixed(1)}% >1%` : "窗口有效覆盖率 <60%（含停机/重启空档）";
  if (quality === "insufficient") return "无工具满足 n≥20 / 基线 n≥100 门槛";
  return undefined;
}

function unavailableQ10(ctx: RsiCollectContext, filesRead: string[], missingFiles: string[], badLines: number, metricsDir: string): RsiMetricResult {
  return {
    id: "Q10", group: "D", title: "工具与运行耗时退化（海獭版 runtime-slow）",
    summary: "未读到 data/metrics 桶快照数据（禁止填 0 假绿）",
    primaryValue: "未采集", primaryNumber: 0, trendKind: "line", unit: "变慢工具数",
    level: "unknown", quality: "unavailable", denominator: 0, denominatorUnit: "有效调用次数",
    denominatorDetail: `metrics 目录 ${metricsDir} 近 24h 无有效桶行`, collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead, refName: "HEAD",
    reason: "metrics 快照为空或文件缺失", highlights: [],
    details: { filesRead, missingFiles, badLines },
  };
}

export async function collectQ10(ctx: RsiCollectContext): Promise<RsiMetricResult> {
  const metricsDir = path.join(ctx.dataDir, "metrics");
  const data = await readHistogramSnapshots({
    metricsDir, startMs: ctx.nowMs - DAY_MS, endMs: ctx.nowMs, metricNames: [METRIC_TOOL, METRIC_FBT],
  });
  if (data.snapshots.size === 0 || data.latestSnapshotTs === null) {
    return unavailableQ10(ctx, data.filesRead, data.missingFiles, data.badLines, metricsDir);
  }

  const recent = computeHistogramWindowDeltas(data, METRIC_TOOL, (l) => l.tool ?? "unknown", { startMs: ctx.nowMs - 2 * HOUR_MS, endMs: ctx.nowMs });
  const base = computeHistogramWindowDeltas(data, METRIC_TOOL, (l) => l.tool ?? "unknown", { startMs: ctx.nowMs - 24 * HOUR_MS, endMs: ctx.nowMs - 2 * HOUR_MS });
  const tools = buildToolRows(recent.byGroup, base.byGroup);
  const qualifiedCount = tools.filter((t) => t.qualified).length;
  const slowTools = tools.filter((t) => t.slow);
  const badLineRatio = data.totalLines > 0 ? data.badLines / data.totalLines : 0;
  const { level, quality } = classifyQ10(qualifiedCount, slowTools.length, badLineRatio, recent.coverageRatio < 0.6 || base.coverageRatio < 0.6);

  const fbtRecent = computeHistogramWindowDeltas(data, METRIC_FBT, () => "all", { startMs: ctx.nowMs - 2 * HOUR_MS, endMs: ctx.nowMs });
  const fbtP90 = histogramQuantile(0.9, fbtRecent.byGroup.get("all") ?? new Map(), "ms");
  const totalN2 = tools.reduce((s, t) => s + t.n2, 0);
  const fbtText = fbtP90.overflow ? ">60s（超最高桶）" : (fbtP90.value !== null ? `${(fbtP90.value / 1000).toFixed(2)}s` : "无样本");

  return {
    id: "Q10", group: "D", title: "工具与运行耗时退化（海獭版 runtime-slow）",
    summary: buildQ10Summary(level, tools.length, qualifiedCount, slowTools),
    primaryValue: `${slowTools.length} 变慢 / ${qualifiedCount} 达标`,
    primaryNumber: slowTools.length, trendKind: "line", unit: "变慢工具数",
    level, quality, denominator: totalN2, denominatorUnit: "有效调用次数",
    denominatorDetail: `近 2h 有效调用合计 ${totalN2} 次；近 2h 覆盖率 ${(recent.coverageRatio * 100).toFixed(0)}%、前 22h 覆盖率 ${(base.coverageRatio * 100).toFixed(0)}%`,
    collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead, refName: "HEAD",
    dataTimestamp: new Date(data.latestSnapshotTs).toISOString(),
    reason: buildQ10Reason(quality, badLineRatio),
    highlights: [
      "窗口 [T−2h,T] vs [T−24h,T−2h] 不重叠；序列原子差分跳过重启/回退对与 >15min 长空档",
      `首字节 P90（附列，最高桶 60s 封顶不作灯判）：${fbtText}`,
    ],
    details: {
      filesRead: data.filesRead, badLines: data.badLines, totalLines: data.totalLines, parseDurationMs: data.parseDurationMs,
      recentCoverageRatio: Number(recent.coverageRatio.toFixed(3)), baseCoverageRatio: Number(base.coverageRatio.toFixed(3)),
      skippedGapCount: recent.skippedGapCount + base.skippedGapCount,
      resetSeriesSkipCount: recent.resetSeriesSkipCount + base.resetSeriesSkipCount,
      qualifiedCount, insufficientCount: tools.length - qualifiedCount,
      slowTools, tools: tools.slice(0, 80),
      firstByteP90Ms: roundOrNull(fbtP90.value), firstByteOverflow: fbtP90.overflow,
    },
  };
}
