import * as fs from "node:fs";
import * as path from "node:path";
import type { RsiCollectContext, RsiMetricResult, RsiLevel, RsiQuality, ModelThresholdInfo } from "./types";
import { readHistogramSnapshots, computeHistogramWindowDeltas, histogramQuantile, COUNTER_VALUE_KEY } from "./metrics-parser";

const DAY_MS = 24 * 3600 * 1000;
const METRIC_CTX = "agent_context_tokens";
const METRIC_COMPACT = "agent_compaction_total";

const CORE_MD_SPECS = [
  { path: ".pi/SYSTEM.md", budget: 21971 },
  { path: "prompts/identity/BIG_OTTER.md", budget: 8597 },
  { path: "prompts/identity/SMALL_OTTER.md", budget: 6254 },
];

interface CoreMdRow { path: string; bytes: number; budgetBytes: number; remainingBytes: number; deltaBytes7d: number | null }
interface ModelCtxRow {
  model: string; n: number; over200kCount: number; over200kRatio: number;
  p50Tokens: number | null; p50Overflow: boolean; coverageRatio: number;
  included: boolean; hitYellow: boolean;
  contextWindow: number | null; handoffThresholdTokens: number | null; sdkOverflowLine: number | null;
}
interface Q11StaticStats {
  coreRows: CoreMdRow[]; mdMissingCount: number; mdYellow: boolean;
  skillsIndexBytes: number; skillsGrowth: number | null; skillsYellow: boolean;
  toolsTotalBytes: number; toolsTop10: Array<{ name: string; bytes: number }>; toolsOver1500Count: number;
}
interface Q11RuntimeStats {
  noMetrics: boolean; latestSnapshotTs: number | null; modelRows: ModelCtxRow[];
  includedCount: number; yellowModels: ModelCtxRow[]; totalN: number;
  coverageRatio: number; badLineRatio: number; compaction24h: number;
}

function collectCoreMdRows(ctx: RsiCollectContext, prevCore: Array<{ path: string; bytes: number }>): { coreRows: CoreMdRow[]; mdMissingCount: number; mdYellow: boolean } {
  const prevMap = new Map(prevCore.map((f) => [f.path, f.bytes]));
  const coreRows: CoreMdRow[] = [];
  let mdMissingCount = 0;
  let mdYellow = false;
  for (const spec of CORE_MD_SPECS) {
    try {
      const bytes = fs.statSync(path.join(ctx.rootDir, spec.path)).size;
      const delta = prevMap.size > 0 && prevMap.has(spec.path) ? bytes - prevMap.get(spec.path)! : null;
      if (delta !== null && delta > 2000) mdYellow = true;
      coreRows.push({ path: spec.path, bytes, budgetBytes: spec.budget, remainingBytes: spec.budget - bytes, deltaBytes7d: delta });
    } catch {
      mdMissingCount++;
    }
  }
  return { coreRows, mdMissingCount, mdYellow };
}

function safeSkillsBytes(ctx: RsiCollectContext): number {
  try {
    const text = ctx.getSkillsIndexText();
    if (text) return Buffer.byteLength(text, "utf8");
  } catch { /* fallback */ }
  // 启动首轮巡检早于 ResourceLoader warmup 时：按磁盘 SKILL.md frontmatter description 估算索引字节（明确标 approximate）
  try {
    const skillsDir = path.join(ctx.rootDir, ".pi/skills");
    let total = 64;
    for (const name of fs.readdirSync(skillsDir)) {
      try {
        const content = fs.readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8");
        const m = content.match(/description:\s*([\s\S]*?)(?:\n[a-zA-Z_-]+:|\n---)/);
        const desc = m ? m[1].trim() : "";
        total += Buffer.byteLength(`<skill><name>${name}</name><description>${desc}</description><location>${path.join(skillsDir, name, "SKILL.md")}</location></skill>`, "utf8");
      } catch { /* skip non-dir */ }
    }
    return total;
  } catch {
    return 0;
  }
}

function safeToolByteList(ctx: RsiCollectContext): Array<{ name: string; bytes: number }> {
  try {
    const list = ctx.getToolDescriptions().map((t) => ({ name: t.name, bytes: Buffer.byteLength(t.description ?? "", "utf8") }));
    return list.sort((a, b) => b.bytes - a.bytes);
  } catch {
    return [];
  }
}

function collectStaticQ11(ctx: RsiCollectContext): Q11StaticStats {
  const prevDetails = ctx.baseline7d?.metrics?.Q11?.details as { coreFiles?: Array<{ path: string; bytes: number }>; skillsIndexBytes?: number } | undefined;
  const core = collectCoreMdRows(ctx, prevDetails?.coreFiles ?? []);
  const skillsIndexBytes = safeSkillsBytes(ctx);
  const prevSkills = prevDetails?.skillsIndexBytes;
  const skillsGrowth = prevSkills && prevSkills > 0 ? (skillsIndexBytes - prevSkills) / prevSkills : null;
  const toolList = safeToolByteList(ctx);
  return {
    ...core, skillsIndexBytes, skillsGrowth,
    skillsYellow: skillsIndexBytes > 12000 || (skillsGrowth !== null && skillsGrowth >= 0.2),
    toolsTotalBytes: toolList.reduce((s, x) => s + x.bytes, 0), toolsTop10: toolList.slice(0, 10),
    toolsOver1500Count: toolList.filter((x) => x.bytes > 1500).length,
  };
}

function safeRatio(numer: number, denom: number): number {
  return denom > 0 ? numer / denom : 0;
}

function extractModelLines(info: ModelThresholdInfo | undefined): { contextWindow: number | null; handoffThresholdTokens: number | null; sdkOverflowLine: number | null } {
  const win = info?.contextWindow || null;
  return {
    contextWindow: win,
    handoffThresholdTokens: info?.handoffThresholdTokens ?? null,
    sdkOverflowLine: info && info.contextWindow > 0 ? info.contextWindow - info.sdkOverflowReserveTokens : null,
  };
}

function buildOneModelRow(model: string, buckets: Map<string, number>, coverageRatio: number, info: ModelThresholdInfo | undefined): ModelCtxRow {
  const n = buckets.get("+Inf") ?? 0;
  const overCount = Math.max(0, n - (buckets.get("200000") ?? 0));
  const ratio = safeRatio(overCount, n);
  const p50 = histogramQuantile(0.5, buckets, "raw");
  const lines = extractModelLines(info);
  return {
    model, n, over200kCount: overCount, over200kRatio: Number(ratio.toFixed(4)),
    p50Tokens: p50.value !== null ? Math.round(p50.value) : null, p50Overflow: p50.overflow,
    coverageRatio: Number(coverageRatio.toFixed(3)), included: n >= 20,
    hitYellow: n >= 20 && ratio >= 0.2 && coverageRatio >= 0.5,
    ...lines,
  };
}

async function collectRuntimeQ11(ctx: RsiCollectContext): Promise<Q11RuntimeStats> {
  const data = await readHistogramSnapshots({
    metricsDir: path.join(ctx.dataDir, "metrics"), startMs: ctx.nowMs - DAY_MS, endMs: ctx.nowMs, metricNames: [METRIC_CTX],
  });
  const noMetrics = data.snapshots.size === 0 || data.latestSnapshotTs === null;
  if (noMetrics) {
    return { noMetrics: true, latestSnapshotTs: null, modelRows: [], includedCount: 0, yellowModels: [], totalN: 0, coverageRatio: 0, badLineRatio: 0, compaction24h: 0 };
  }
  const delta = computeHistogramWindowDeltas(data, METRIC_CTX, (l) => l.model ?? "unknown", { startMs: ctx.nowMs - DAY_MS, endMs: ctx.nowMs });
  const coverageRatio = delta.coverageRatio;
  const modelRows = [...delta.byGroup.entries()]
    .map(([model, buckets]) => buildOneModelRow(model, buckets, coverageRatio, ctx.modelThresholds.find((t) => t.alias === model)))
    .sort((a, b) => b.over200kRatio - a.over200kRatio || b.n - a.n);
  const includedModels = modelRows.filter((m) => m.included);

  const cData = await readHistogramSnapshots({
    metricsDir: path.join(ctx.dataDir, "metrics"), startMs: ctx.nowMs - DAY_MS, endMs: ctx.nowMs,
    metricNames: [METRIC_COMPACT], mode: "counter",
  });
  const cDelta = computeHistogramWindowDeltas(cData, METRIC_COMPACT, (l) => l.reason ?? "unknown", {
    startMs: ctx.nowMs - DAY_MS, endMs: ctx.nowMs, labelFilter: (l) => l.aborted !== "true",
  });
  let compaction24h = 0;
  for (const b of cDelta.byGroup.values()) compaction24h += b.get(COUNTER_VALUE_KEY) ?? 0;

  return {
    noMetrics: false, latestSnapshotTs: data.latestSnapshotTs, modelRows,
    includedCount: includedModels.length, yellowModels: modelRows.filter((m) => m.hitYellow),
    totalN: modelRows.reduce((s, m) => s + m.n, 0), coverageRatio,
    badLineRatio: data.totalLines > 0 ? data.badLines / data.totalLines : 0,
    compaction24h: Math.round(compaction24h),
  };
}

function classifyQ11(s: Q11StaticStats, r: Q11RuntimeStats): { level: RsiLevel; quality: RsiQuality } {
  const anyYellow = r.yellowModels.length > 0 || s.skillsYellow || s.mdYellow;
  const level: RsiLevel = anyYellow ? "yellow" : (r.noMetrics || r.includedCount === 0 ? "unknown" : "green");
  const quality: RsiQuality = r.noMetrics ? "partial" : (r.includedCount === 0 ? "insufficient"
    : (r.badLineRatio > 0.01 || r.coverageRatio < 0.5 || s.mdMissingCount > 0 ? "partial" : "ok"));
  return { level, quality };
}

function buildQ11Summary(s: Q11StaticStats, r: Q11RuntimeStats): string {
  if (r.noMetrics) return `metrics 上下文数据未采集，仅静态读数可用（skill 索引 ${s.skillsIndexBytes}B）`;
  if (r.yellowModels.length > 0) return `${r.yellowModels.map((m) => m.model).join("、")} 近 24h 超 200k token 占比 ≥20%（${r.yellowModels.map((m) => `${(m.over200kRatio * 100).toFixed(1)}%`).join("/")}），建议主动交接换世减负`;
  if (s.skillsYellow) return `skill 索引 ${s.skillsIndexBytes}B 超预算（>12,000B 或周增 ≥20%）`;
  if (s.mdYellow) return "核心规则 md 近 7 天净增 >2,000B，触发快速膨胀提示";
  if (r.includedCount === 0) return `纳入模型 n<20 样本不足；skill 索引 ${s.skillsIndexBytes}B（样本不足不画绿灯）`;
  return `${r.includedCount} 个纳入模型 over200kRatio 均 <20%，skill 索引 ${s.skillsIndexBytes}B 在预算内`;
}

export async function collectQ11(ctx: RsiCollectContext): Promise<RsiMetricResult> {
  const s = collectStaticQ11(ctx);
  const r = await collectRuntimeQ11(ctx);
  const { level, quality } = classifyQ11(s, r);
  const primaryNum = Number((Math.max(0, ...r.modelRows.filter((m) => m.included).map((m) => m.over200kRatio)) * 100).toFixed(2));
  const reason = quality === "partial"
    ? (r.noMetrics ? "metrics 上下文样本未采集（仅静态数据）" : "metrics 覆盖率 <50% 或坏行率 >1% 或核心 md 缺失")
    : (quality === "insufficient" ? "无模型满足 24h n≥20 门槛" : undefined);

  return {
    id: "Q11", group: "D", title: "全链路上下文预算灯（五层 + over200k）",
    summary: buildQ11Summary(s, r),
    primaryValue: r.includedCount > 0 ? `最高超200k ${(Math.max(...r.modelRows.filter((m) => m.included).map((m) => m.over200kRatio)) * 100).toFixed(1)}%` : `skill ${s.skillsIndexBytes}B`,
    primaryNumber: primaryNum, trendKind: "line", unit: "最高纳入模型超 200k 占比 %",
    level, quality, denominator: r.totalN, denominatorUnit: "有效调用次数",
    denominatorDetail: `近 24h context_tokens 有效样本 ${r.totalN} 次，纳入 n≥20 模型 ${r.includedCount} 个，有效覆盖 ${(r.coverageRatio * 24).toFixed(1)}h/24h`,
    collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead, refName: "HEAD",
    dataTimestamp: r.latestSnapshotTs !== null ? new Date(r.latestSnapshotTs).toISOString() : undefined,
    reason,
    highlights: [
      "over200kRatio = (infΔ − le200000Δ) / infΔ 精确分子，不用被 200k 桶顶压扁的 P90",
      `24h 成功压缩（aborted≠true）${r.compaction24h} 次（附列不作灯）；工具描述 >1.5KB 共 ${s.toolsOver1500Count} 个（附列蓝标提示，不盖主绿）`,
    ],
    details: {
      coreFiles: s.coreRows, skillsIndexBytes: s.skillsIndexBytes, skillsGrowth7d: s.skillsGrowth !== null ? Number(s.skillsGrowth.toFixed(4)) : null,
      models: r.modelRows, compaction24hSuccess: r.compaction24h, coverageRatio: Number(r.coverageRatio.toFixed(3)),
      badLineRatio: r.badLineRatio, toolDescriptionsTop10: s.toolsTop10, toolDescriptionTotalBytes: s.toolsTotalBytes, toolDescriptionsOver1500Count: s.toolsOver1500Count,
    },
  };
}
