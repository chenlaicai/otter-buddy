import type { RsiMetricResult, RsiMetricId, RsiQuality, RsiLevel, RsiBaselineInfo } from "./types";
import { RSI_METRIC_IDS } from "./types";

const HOUR_MS = 3600 * 1000;
const TWO_HOURS_MS = 2 * HOUR_MS;
const FOUR_HOURS_MS = 4 * HOUR_MS;
const FIFTEEN_MIN_MS = 15 * 60 * 1000;

export interface StalenessEnv {
  nowMs: number;
  currentHead: string;
  originMainAdvance: (codeRef: string) => number | null;
}

export const METRIC_TITLES: Record<RsiMetricId, string> = {
  Q1: "文件与函数规模超标（不看豁免）",
  Q2: "前端组件状态复杂度",
  Q3: "新增运行时文件环",
  Q4: "反复返工文件与根因治理闭环",
  Q5: "短期推翻重写率 churnRate 与净膨胀 mass20",
  Q6: "跨业务域耦合面（影响半径体检）",
  Q7: "单 PR 业务体量与「借修复行大改」",
  Q8: "测试跳过与类型防线豁免（AST 精确分类）",
  Q9: "CI 验证耗时退化",
  Q10: "工具与运行耗时退化（海獭版 runtime-slow）",
  Q11: "全链路上下文预算灯（五层 + over200k）",
  Q12: "数据缺失与过期诚实灯（观测器自诚实）",
};

const GROUP_MAP: Record<RsiMetricId, "A" | "B" | "C" | "D"> = {
  Q1: "A", Q2: "A", Q3: "A",
  Q4: "B", Q5: "B", Q6: "B", Q7: "B",
  Q8: "C", Q9: "C",
  Q10: "D", Q11: "D", Q12: "D",
};

const STATIC_HEAD_IDS = new Set<RsiMetricId>(["Q1", "Q2", "Q3", "Q8"]);
const GIT_WINDOW_IDS = new Set<RsiMetricId>(["Q4", "Q5", "Q6", "Q7"]);
const METRICS_TS_IDS = new Set<RsiMetricId>(["Q10", "Q11"]);

function guardQ1Rules(m: RsiMetricResult): RsiMetricResult {
  if (m.id === "Q1" && m.quality !== "unavailable" && m.details.rulesActive !== true) {
    return { ...m, level: "unknown", quality: "unavailable", reason: "rulesActive 未确认为 true，拒绝假绿" };
  }
  return m;
}

function guardDenominatorAndQualityGreen(m: RsiMetricResult): RsiMetricResult {
  if (m.level !== "green") return m;
  if (m.quality === "unavailable") return { ...m, level: "unknown", reason: m.reason ?? "quality=unavailable 禁止绿灯" };
  if (m.denominator <= 0) {
    return { ...m, level: "unknown", quality: m.quality === "insufficient" ? "insufficient" : "unavailable", reason: m.reason ?? "分母为 0，禁止亮绿灯" };
  }
  return m;
}

function guardMissingTriple(m: RsiMetricResult): RsiMetricResult {
  if ((!m.collectedAt || !m.codeRef || m.codeRef === "unknown") && m.quality === "ok") {
    return { ...m, quality: "partial", reason: "缺少 codeRef 或 collectedAt 三元组字段" };
  }
  return m;
}

/** 假绿拦截双保险：分母=0 禁绿灯；Q1 rulesActive=false 强制 unavailable；三元组缺失降级 */
export function applyFalseGreenGuard(input: RsiMetricResult): RsiMetricResult {
  return [guardQ1Rules, guardDenominatorAndQualityGreen, guardMissingTriple].reduce((m, fn) => fn(m), input);
}

function staticStalenessReason(m: RsiMetricResult, env: StalenessEnv, ageMs: number): string | null {
  if (!STATIC_HEAD_IDS.has(m.id)) return null;
  if (ageMs > TWO_HOURS_MS) return "静态扫描距采集已超 2h TTL";
  if (m.refName === "HEAD" && env.currentHead && env.currentHead !== "unknown" && m.codeRef !== env.currentHead) {
    return `本地 HEAD 已变化（采集 ${m.codeRef.slice(0, 9)} → 当前 ${env.currentHead.slice(0, 9)}），静态结果待复验`;
  }
  return null;
}

function gitWindowStalenessReason(m: RsiMetricResult, env: StalenessEnv, ageMs: number): string | null {
  if (!GIT_WINDOW_IDS.has(m.id)) return null;
  if (ageMs > TWO_HOURS_MS) return `git 窗口指标采集于 ${m.collectedAt.slice(11, 16)} UTC，距现在超 2h`;
  const adv = env.originMainAdvance(m.codeRef);
  if (adv !== null && adv >= 5) return `origin/main 自采集后前进 ${adv} 笔（≥5 笔阈值），窗口统计已过期`;
  return null;
}

function metricsFreshnessReason(m: RsiMetricResult, env: StalenessEnv, ageMs: number): string | null {
  if (m.id === "Q11" && ageMs > TWO_HOURS_MS) return "Q11 静态部分采集超 2h";
  if (!METRICS_TS_IDS.has(m.id)) return null;
  const dataTs = m.dataTimestamp ? Date.parse(m.dataTimestamp) : NaN;
  if (!Number.isFinite(dataTs) || env.nowMs - dataTs > FIFTEEN_MIN_MS) {
    return `metrics 最新快照（${m.dataTimestamp ? m.dataTimestamp.slice(11, 16) : "无"} UTC）距现在超 15 分钟（3 个 flush 周期）`;
  }
  return null;
}

function findStaleReason(m: RsiMetricResult, env: StalenessEnv): string | null {
  const collectedMs = Date.parse(m.collectedAt);
  if (!Number.isFinite(collectedMs)) return "collectedAt 时间戳无法解析";
  const ageMs = env.nowMs - collectedMs;
  if (m.id === "Q9" && ageMs > FOUR_HOURS_MS) return `Q9 缓存已超 4h TTL（拉取于 ${m.collectedAt.slice(11, 16)} UTC）`;
  return staticStalenessReason(m, env, ageMs)
    ?? gitWindowStalenessReason(m, env, ageMs)
    ?? metricsFreshnessReason(m, env, ageMs);
}

/** 应用 stale 判定（保留上次业务 level 与读数，只改 quality + reason 水印文案） */
export function applyStalenessAtRead(m: RsiMetricResult, env: StalenessEnv): RsiMetricResult {
  if (m.quality === "unavailable" || m.quality === "stale") return m;
  const reason = findStaleReason(m, env);
  if (!reason) return m;
  return { ...m, quality: "stale", reason, summary: `${m.summary}（过期快照待复验）` };
}

export function makeUnavailableMetric(id: RsiMetricId, reason: string, collectedAtIso: string, codeRef: string, refName: string): RsiMetricResult {
  return {
    id, group: GROUP_MAP[id], title: METRIC_TITLES[id],
    summary: `未采集：${reason}`, primaryValue: "未采集", primaryNumber: 0, trendKind: "none", unit: "",
    level: "unknown", quality: "unavailable", denominator: 0, denominatorUnit: "",
    denominatorDetail: "本轮未产出有效分母", collectedAt: collectedAtIso, codeRef: codeRef || "unknown", refName,
    reason, highlights: ["严禁填 0 冒充正常；可点「立即重算」补采"], details: {},
  };
}

function countQuality(list: RsiMetricResult[], q: RsiQuality, selfExtra: number): number {
  return list.filter((m) => m.quality === q).length + (q === "ok" ? selfExtra : 0);
}

function buildQ12Notes(baseline: RsiBaselineInfo, remoteInfo: { originMainBehindRemoteBy: number | null }): string[] {
  const notes: string[] = [];
  if (baseline.headBehindOriginMain > 0) notes.push(`本地工作树 HEAD 落后 origin/main ${baseline.headBehindOriginMain} 笔：静态扫描反映本地 HEAD，git 窗口反映 origin/main`);
  if (remoteInfo.originMainBehindRemoteBy !== null && remoteInfo.originMainBehindRemoteBy > 5) {
    notes.push(`本地 origin/main 落后 GitHub 远端 main ${remoteInfo.originMainBehindRemoteBy} 笔（>5 笔）：Q4–Q7 窗口基准偏旧`);
  }
  return notes;
}

/** Q12 自诚实卡：统计 12 项 quality，产出顶部基准横幅与 quality 降级清单 */
export function buildQ12Metric(
  others: Record<Exclude<RsiMetricId, "Q12">, RsiMetricResult>,
  baseline: RsiBaselineInfo,
  remoteInfo: { remoteMainSha: string | null; originMainBehindRemoteBy: number | null },
  collectedAtIso: string,
): RsiMetricResult {
  const list = Object.values(others) as RsiMetricResult[];
  const selfOk = Boolean(baseline.worktreeHead && baseline.worktreeHead !== "unknown");
  const selfExtra = selfOk ? 1 : 0;
  const okCount = countQuality(list, "ok", selfExtra);
  const unavailableCount = countQuality(list, "unavailable", 0);
  const staleCount = countQuality(list, "stale", 0);
  const degradedCount = list.filter((m) => m.quality !== "ok").length;
  const nonOkList = list.filter((m) => m.quality !== "ok").map((m) => ({ id: m.id, quality: m.quality, reason: m.reason ?? m.summary }));
  const qualityCounts: Record<RsiQuality, number> = {
    ok: okCount, partial: countQuality(list, "partial", 0), stale: staleCount,
    unavailable: unavailableCount, insufficient: countQuality(list, "insufficient", 0),
  };
  const level: RsiLevel = unavailableCount > 0 || staleCount > 0 ? "yellow" : degradedCount > 0 ? "blue" : "green";
  const notes = buildQ12Notes(baseline, remoteInfo);
  const summary = level === "green"
    ? `12/12 指标 quality=ok，双 codeRef 基准透明${baseline.headBehindOriginMain > 0 ? `（HEAD 落后 origin/main ${baseline.headBehindOriginMain} 笔）` : ""}`
    : `12 项中 ${12 - okCount} 项非完全新鲜/完整（unavailable ${unavailableCount}、stale ${staleCount}、partial/insufficient ${degradedCount - unavailableCount - staleCount}）`;

  return {
    id: "Q12", group: "D", title: METRIC_TITLES.Q12, summary,
    primaryValue: `${okCount}/12 quality=ok`, primaryNumber: okCount, trendKind: "line", unit: "quality=ok 指标个数",
    level, quality: selfOk ? "ok" : "partial", denominator: 12, denominatorUnit: "指标个数",
    denominatorDetail: `固定分母 12：quality=ok 共 ${okCount} 个；质量与业务灯色正交展示，永不产综合总分`,
    collectedAt: collectedAtIso, codeRef: baseline.worktreeHead || "unknown", refName: "HEAD",
    highlights: [
      ...notes,
      notes.length === 0 ? "缺数据写未采集、旧了写已过期；红灯提示在 stale 期间降级为待复验" : "过期卡片上的新增问题提示降级为待复验，不据此自动派工",
    ],
    details: { okCount, qualityCounts, nonOkList, baseline, ...remoteInfo, bannerNotes: notes },
  };
}

export function computeLevelCounts(metrics: Record<RsiMetricId, RsiMetricResult>): Record<RsiLevel, number> {
  const counts: Record<RsiLevel, number> = { red: 0, orange: 0, yellow: 0, blue: 0, green: 0, unknown: 0 };
  for (const id of RSI_METRIC_IDS) {
    const m = metrics[id];
    if (m && m.quality !== "unavailable") counts[m.level]++;
  }
  return counts;
}

export function computeOkCount(metrics: Record<RsiMetricId, RsiMetricResult>): number {
  return RSI_METRIC_IDS.filter((id) => metrics[id]?.quality === "ok").length;
}
