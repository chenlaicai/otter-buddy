/**
 * HealthScore: 健康指标评分（原设计 ）
 *
 * 在可观测数据（overview/distribution 快照行 + 信号计数）之上计算语义层：
 * 五维度健康分（0-100 + 绿/黄/红）+ 加权综合分 + 拖累归因 + 走向判定。
 *
 * 全确定性规则（无 LLM 判定，与信号引擎同一哲学）；纯函数零副作用，
 * worker 旁路（rhi-scan-worker.persistSnapshot）与 score 端点共用同一实现。
 *
 * 维度口径（实测校准版）：
 * - 质量成本: bugfix_ratio 分段线性 min(100, 100×max(0,(0.55-ratio)/0.30))
 *   三档锚点：≤25% 满分 / 40% = 50 / ≥55% 归零
 * - 架构稳定: 100 - bugfixReworkRate×250 - 失衡连续惩罚 clamp((ratio−2)×40, 0, 20)（返工率，与占比面、单文件复发信号错位：占比测「修 bug 的量」，返工率测「修了没修好」）
 * - 交付活力: active占比×100 - regressed（×1.5）/stalled（×0.5，pr-stalled 投影）占比扣分（四态：
 * pr-stalled 投影 stalled 顶上原 zombie 权重位，降至 ×50；分母口径不变——
 *   active+stalled 仍为「活跃+停滞中」链）
 * - 流程合规: compliance_rate×100（线性）
 * - 信号压力: 100-(critical密度×40+warning密度×30)（clamp）；
 * 活跃链 = state∈{active,stalled}（zombie/orphan 积压由 惩罚，不重复压）
 *
 * 无数据维度（如回填历史无 chain_states）：score=null（「—」），
 * 不参与综合分加权，综合分按其余维度权重归一。
 */

/** 走向：向好 / 持平 / 恶化；数据不足为 null（面板显示「—」） */
export type TrendDirection = "improving" | "stable" | "declining";

export type DimensionId = "D1" | "D2" | "D3" | "D4" | "D5";

export type HealthStatus = "green" | "yellow" | "red";

/** 综合分权重（设计定稿；实测校准确认权重不变） */
export const DIMENSION_WEIGHTS: Record<DimensionId, number> = {
  D1: 0.25,
  D2: 0.2,
  D3: 0.25,
  D4: 0.1,
  D5: 0.2,
};

export const DIMENSION_NAMES: Record<DimensionId, string> = {
  D1: "质量成本",
  D2: "架构稳定",
  D3: "交付活力",
  D4: "流程合规",
  D5: "信号压力",
};

/** 归因句用大白话维度名（检视 主标题消费场景不说黑话）。改此文案须同步前端 web/src/pages/health/VerdictPanel.tsx 的 DIMENSION_PLAIN */
export const DIMENSION_PLAIN_NAMES: Record<DimensionId, string> = {
  D1: "修 bug 比例",
  D2: "架构晃动",
  D3: "交付节奏",
  D4: "流程纪律",
  D5: "告警处置",
};

/** 链状态枚举 → 中文（归因句不裸奔英文枚举值）。改此文案须同步前端 chain-state-meta.ts 的 CHAIN_STATE_PROGRESS */
const CHAIN_STATE_ZH: Record<string, string> = {
  active: "推进中",
  stalled: "卡住",
  regressed: "出过回退",
  orphan: "烂尾风险",
};

/** 走向判定阈值：近 7 天均值 vs 前 7 天均值，差值绝对值超过此值判 ↑/↓ */
export const TREND_THRESHOLD = 5;

/** 单日评分输入（全部来自既有快照行 + 信号表，零新采集） */
export interface HealthScoreInput {
  snapshotDate: string;
  /** overview：bugfix_ratio（0-1）与合规分子分母 */
  bugfixRatio: number | null;
  totalCommits: number;
  compliantCommits: number;
  /** distribution.file_hotspots 的 metadata（热区文件列表，Top-N 截断，用于 UI 展示） */
  hotspotFiles: Array<{ file: string; count: number }>;
  /** Bugfix 返工率：60 天内被 bugfix 碰 ≥2 次的文件数 / 被 bugfix 碰过的文件总数（0-1） */
  bugfixReworkRate: number;
  /** distribution.change_types 的 metadata（各 changeType 计数） */
  changeTypes: Record<string, number>;
  /** distribution.chain_states 的 metadata（五态计数）；null=当日无链数据 */
  chainStates: Record<string, number> | null;
  /** 当前 open 信号计数（按 severity） */
  openSignals: { critical: number; warning: number };
}

export interface DimensionScore {
  dimension: DimensionId;
  name: string;
  /** 0-100；null=无数据（「—」） */
  score: number | null;
  status: HealthStatus | null;
  /** 拖累归因：该维度内扣分最大的因子一句话（null=无或满分） */
  attribution: string | null;
}

export interface HealthScoreResult {
  snapshotDate: string;
  dimensions: DimensionScore[];
  /** 加权综合分（无数据维度权重归一）；全维度无数据为 null */
  overall: number | null;
  overallStatus: HealthStatus | null;
  /** 拖累归因：最低维度 + 其最大扣分项（全无数据/全满分为 null） */
  attribution: string | null;
}

/** 状态分级：≥75 绿 / 50-74 黄 / <50 红 */
export function statusFromScore(score: number): HealthStatus {
  if (score >= 75) return "green";
  if (score >= 50) return "yellow";
  return "red";
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, n));
}

/** 质量成本：ratio≤20% 满分，线性降至 40% 归零（审视 定稿：分段线性 + clamp）
 *  2026-09-20 搭档裁决：37.9% bugfix 占比是 harness 完工质量的持续信号，保留原锚点不放宽。
 *  「排除特性变化后一直改得多，就是完工质量不好、返工率高，就是要反思改进的信号」 */
export function scoreD1(bugfixRatio: number): number {
  return clamp(100 * Math.max(0, (0.4 - bugfixRatio) / 0.2));
}

/** 架构稳定：bugfix 返工率线性扣分 + bugfix:feature 失衡连续惩罚（2.0 起线性爬升，2.5 封顶 20）
 * 搭档裁决（2026-09-20）：从「修改集中度」换为「bugfix 返工率」——直接测「补丁失效」，
 * 天然剥离 feature 活跃度（feature 改动不进分子），与 （bugfix 占比面）和 bug_recurrence
 * 信号（同文件反复出 bug）错位：测「修 bug 的占比」，返工率测「修了没修好」。
 *  实测 60 天窗口：457 个文件被 bugfix 碰过，127 个 ≥2 次，返工率 27.8%。
 *  公式锚点：100 − reworkRate×250 − imbalancePenalty
 *    10%→75（绿）——「10 个修复 1 个返工」
 *    20%→50（黄）——「5 个修复 1 个返工」
 *    40%→ 0（红）——「近半修复在返工」
 *  与 bug_recurrence 信号区分：返工率是宏观统计（全仓口径），recurrence 是微观信号（单文件 3 次/30 天）
 * 2026-12-01 排查（日报误报现场，重放数据见特性文档）：失衡项原为布尔阶跃（比值≥2 全额扣 20），比值压线时
 * 单日翻转造成 ±20 分阶跃（11-23 比值 2.0→评分 7.75，11-24 比值 1.94→26.38，
 * 跳幅 18.6 超噪声带误报）。连续化后压线微扰 ≈±4 分以内，
 * 封顶锚点（ratio≥2.5 罚满 20）与原布尔全额等值。
 * 教训：锚点宣称数字必须用公式反推验证，不能拍脑袋写——本 PR 因此栽了三轮 */
export function scoreD2(bugfixReworkRate: number, imbalancePenaltyValue: number): number {
  const penalty = bugfixReworkRate * 250 + imbalancePenaltyValue;
  return clamp(100 - penalty);
}

/** 交付活力：active 占比给分，regressed（×1.5）/stalled（×0.5，pr-stalled 投影）占比扣分
 * zombie 删除，stalled 顶上原 zombie 权重位
 * 校准：stalled 权重从 ×100 降至 ×50（建议），与 zombie/orphan 分级；
 *  当前 stalled=0（9/3后），但为未来 stalled 复现预留中间惩罚系数 */
export function scoreD3(chainStates: Record<string, number>, stalledWeight = 50): number {
  const total = Object.values(chainStates).reduce((s, n) => s + n, 0);
  if (total <= 0) return 0;
  const pct = (k: string) => (chainStates[k] ?? 0) / total;
  return clamp(pct("active") * 100 - pct("regressed") * 150 - pct("stalled") * stalledWeight);
}

/** 信号压力：open 信号按活跃链（active+stalled）归一后的密度扣分 */
export function scoreD5(critical: number, warning: number, activeChains: number): number {
  if (activeChains <= 0) return 0;
  const cd = critical / activeChains;
  const wd = warning / activeChains;
  return clamp(100 - (cd * 40 + wd * 30));
}

/** bugfix:feature 失衡连续惩罚（0-20）：ratio 2.0 起线性爬升，2.5 封顶 20 分。
 * 阈值语义与信号引擎 hotspot_imbalance 同源（≥2 判失衡），但惩罚幅度随超阈程度线性增长，
 * 消除布尔阶跃在压线区的 ±20 跳变（2026-12-01 排查结论）。
 * 锚点：2.0→0、2.125→5、2.25→10、2.5→20（封顶，与原布尔全额等值）。 */
export function imbalancePenalty(bugfix: number, feature: number): number {
  if (feature <= 0) return 0;
  const ratio = bugfix / feature;
  return Math.max(0, Math.min(20, (ratio - 2) * 40));
}

function dimensionD1(input: HealthScoreInput): DimensionScore {
  if (input.bugfixRatio === null || input.totalCommits <= 0) {
    return { dimension: "D1", name: DIMENSION_NAMES.D1, score: null, status: null, attribution: null };
  }
  const score = scoreD1(input.bugfixRatio);
  return {
    dimension: "D1",
    name: DIMENSION_NAMES.D1,
    score,
    status: statusFromScore(score),
    attribution: score < 100 ? `bugfix 占比 ${(input.bugfixRatio * 100).toFixed(1)}%（${input.totalCommits} 提交中修 bug 占比偏高）` : null,
  };
}

function dimensionD2(input: HealthScoreInput): DimensionScore {
  // 搭档裁决：从「修改集中度」换为「bugfix 返工率」——直接测「补丁失效」
  const reworkRate = input.bugfixReworkRate;
  const bugfix = input.changeTypes["BugFix"] ?? 0;
  const feature = (input.changeTypes["New Feature"] ?? 0) + (input.changeTypes["Feature Update"] ?? 0);
  const penalty = imbalancePenalty(bugfix, feature);
  const score = scoreD2(reworkRate, penalty);
  const parts: string[] = [];
  if (reworkRate > 0 && input.hotspotFiles.length > 0) {
    const top = input.hotspotFiles[0]!;
    parts.push(`bugfix 返工率 ${(reworkRate * 100).toFixed(1)}%（${top.file} 等修了又修）`);
  }
  // 归因带比值与扣分并落快照 metadata：排查可直接解释架构稳定分构成（教训：metadata 无比值时只能重放反推）
  if (penalty > 0 && feature > 0) {
    parts.push(`bugfix:feature ${(bugfix / feature).toFixed(2)} 失衡（−${penalty.toFixed(1)} 分）`);
  }
  return {
    dimension: "D2",
    name: DIMENSION_NAMES.D2,
    score,
    status: statusFromScore(score),
    attribution: parts.length > 0 ? parts.join("；") : null,
  };
}

function dimensionD3(input: HealthScoreInput): DimensionScore {
  const chainStates = input.chainStates;
  const total = chainStates ? Object.values(chainStates).reduce((s, n) => s + n, 0) : 0;
  if (!chainStates || total <= 0) {
    return { dimension: "D3", name: DIMENSION_NAMES.D3, score: null, status: null, attribution: null };
  }
  const score = scoreD3(chainStates);
  const WORST_ORDER = ["regressed", "stalled", "orphan"] as const;
  const worstState = WORST_ORDER.find((s) => (chainStates[s] ?? 0) > 0);
  const worst = worstState ? `${CHAIN_STATE_ZH[worstState] ?? worstState} ${chainStates[worstState] ?? 0} 条` : null;
  return {
    dimension: "D3",
    name: DIMENSION_NAMES.D3,
    score,
    status: statusFromScore(score),
    attribution: score < 100 ? worst : null,
  };
}

function dimensionD4(input: HealthScoreInput): DimensionScore {
  if (input.totalCommits <= 0) {
    return { dimension: "D4", name: DIMENSION_NAMES.D4, score: null, status: null, attribution: null };
  }
  const rate = input.compliantCommits / input.totalCommits;
  const score = clamp(rate * 100);
  return {
    dimension: "D4",
    name: DIMENSION_NAMES.D4,
    score,
    status: statusFromScore(score),
    attribution: score < 100 ? `${input.totalCommits - input.compliantCommits} 个提交未走规范格式` : null,
  };
}

function dimensionD5(input: HealthScoreInput): DimensionScore {
  const activeChains = input.chainStates
    ? (input.chainStates["active"] ?? 0) + (input.chainStates["stalled"] ?? 0)
    : 0;
  if (activeChains <= 0) {
    return { dimension: "D5", name: DIMENSION_NAMES.D5, score: null, status: null, attribution: null };
  }
  const score = scoreD5(input.openSignals.critical, input.openSignals.warning, activeChains);
  const parts: string[] = [];
  if (input.openSignals.critical > 0) parts.push(`critical 信号 ${input.openSignals.critical} 条未处置`);
  if (input.openSignals.warning > 0) parts.push(`warning 信号 ${input.openSignals.warning} 条未处置`);
  return {
    dimension: "D5",
    name: DIMENSION_NAMES.D5,
    score,
    status: statusFromScore(score),
    attribution: parts.length > 0 ? parts.join("；") : null,
  };
}

/** 五维度评分主入口：纯函数，无数据维度 score=null */
export function computeHealthScore(input: HealthScoreInput): HealthScoreResult {
  const dimensions = [
    dimensionD1(input),
    dimensionD2(input),
    dimensionD3(input),
    dimensionD4(input),
    dimensionD5(input),
  ];

  // 综合分：无数据维度剔除后按剩余权重归一
  const scored = dimensions.filter((d): d is DimensionScore & { score: number } => d.score !== null);
  let overall: number | null = null;
  if (scored.length > 0) {
    const weightSum = scored.reduce((s, d) => s + DIMENSION_WEIGHTS[d.dimension], 0);
    overall = Number((scored.reduce((s, d) => s + d.score! * DIMENSION_WEIGHTS[d.dimension], 0) / weightSum).toFixed(1));
  }

  // 拖累归因：最低维度 + 其扣分因子
  let attribution: string | null = null;
  if (scored.length > 0) {
    const worst = scored.reduce((a, b) => (a.score! <= b.score! ? a : b));
    if (worst.score! < 100 && worst.attribution) {
      attribution = `${DIMENSION_PLAIN_NAMES[worst.dimension]}只有 ${Math.round(worst.score!)} 分：${worst.attribution}——这是主要拖累`;
    }
  }

  return {
    snapshotDate: input.snapshotDate,
    dimensions,
    overall,
    overallStatus: overall !== null ? statusFromScore(overall) : null,
    attribution,
  };
}

/**
 * 走向判定：近 7 天均值 vs 前 7 天均值，差值 >±TREND_THRESHOLD 判 ↑/↓。
 * 序列按时间升序（日期对齐，null=无数据日）。
 * 修正：null 过滤改为窗口内剔除——先按日期分割窗口再剔除各窗口内 null，
 * 避免 null 穿孔导致前窗口日期被后窗口数据「借用」（原实现全序列 filter 后切分）。
 * @param minRecentValid recent 窗口最少有效值数（默认 3；生产调用点传 3 防噪声）
 */
export function judgeTrend(series: Array<number | null>, minRecentValid = 3): TrendDirection | null {
  if (series.length < 8) return null;
  const recent = series.slice(-7).filter((v): v is number => v !== null);
  const prior = series.slice(-14, -7).filter((v): v is number => v !== null);
  if (recent.length < minRecentValid || prior.length < 7) return null;
  const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const delta = avg(recent) - avg(prior);
  if (delta > TREND_THRESHOLD) return "improving";
  if (delta < -TREND_THRESHOLD) return "declining";
  return "stable";
}

/** health_index 快照行（metricType=health_index）：每维度一行（无数据维度跳过）+ 综合一行 */
export function buildHealthIndexRows(result: HealthScoreResult): Array<{
  snapshotDate: string;
  metricType: string;
  metricKey: string;
  metricValue: number;
  metadata?: string;
}> {
  const rows: Array<{ snapshotDate: string; metricType: string; metricKey: string; metricValue: number; metadata?: string }> = [];
  for (const d of result.dimensions) {
    if (d.score === null) continue;
    rows.push({
      snapshotDate: result.snapshotDate,
      metricType: "health_index",
      metricKey: d.dimension,
      metricValue: d.score,
      // 维度行落归因明细：非最低维度也能从快照直接排查（原仅 overall 行落，排查时只能重放反推）
      metadata: d.attribution ? JSON.stringify({ attribution: d.attribution }) : undefined,
    });
  }
  if (result.overall !== null) {
    rows.push({
      snapshotDate: result.snapshotDate,
      metricType: "health_index",
      metricKey: "overall",
      metricValue: result.overall,
      metadata: JSON.stringify({ attribution: result.attribution, overallStatus: result.overallStatus }),
    });
  }
  return rows;
}
