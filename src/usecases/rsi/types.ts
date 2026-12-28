/**
 * RSI v1 软指标共享类型契约（F20261228rsipn）。
 * 本目录全部指标只作观察，不作 CI / 合入 / BugFix 硬闸。
 */

export type RsiLevel = "red" | "orange" | "yellow" | "blue" | "green" | "unknown";
export type RsiQuality = "ok" | "partial" | "stale" | "unavailable" | "insufficient";
export type RsiMetricId = "Q1" | "Q2" | "Q3" | "Q4" | "Q5" | "Q6" | "Q7" | "Q8" | "Q9" | "Q10" | "Q11" | "Q12";

export const RSI_METRIC_IDS: readonly RsiMetricId[] = [
  "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10", "Q11", "Q12",
];

export const RSI_LEVEL_ORDER: Record<RsiLevel, number> = {
  red: 5,
  orange: 4,
  yellow: 3,
  blue: 2,
  green: 1,
  unknown: 0,
};

export interface RsiMetricResult {
  id: RsiMetricId;
  group: "A" | "B" | "C" | "D";
  title: string;
  /** 一句人话归因（不解析颜色） */
  summary: string;
  /** 展示用主数值文案（带正确单位） */
  primaryValue: string;
  /** 数值序列（sparkline 用；trendKind='none' 时不画趋势） */
  primaryNumber: number;
  trendKind: "line" | "none";
  unit: string;
  level: RsiLevel;
  quality: RsiQuality;
  denominator: number;
  denominatorUnit: string;
  denominatorDetail: string;
  collectedAt: string;
  codeRef: string;
  refName: string;
  /** unavailable / partial / insufficient / stale 原因 */
  reason?: string;
  /** 附加提示徽标文案 */
  highlights: string[];
  /** 下钻证据载荷（名单 / commit sha / file:line 等） */
  details: Record<string, unknown>;
  /** 数据自身时间锚（如 metrics 最新快照 ts 或 Q9 拉取时间），供 stale 判定 */
  dataTimestamp?: string;
}

export interface RsiSnapshotMeta {
  collectedAt: string;
  codeRefWorktree: string;
  codeRefOriginMain: string;
  headBehindOriginMain: number;
  headAheadOriginMain: number;
  durationMs: number;
}

export interface RsiSnapshot {
  version: 1;
  collectedAt: string;
  codeRefWorktree: string;
  codeRefOriginMain: string;
  meta: RsiSnapshotMeta;
  metrics: Record<RsiMetricId, RsiMetricResult>;
}

export interface RsiBaselineInfo {
  worktreeHead: string;
  originMain: string;
  headBehindOriginMain: number;
  headAheadOriginMain: number;
  checkedAt: string;
}

export interface RsiOverviewResponse {
  status: "ready" | "collecting";
  message?: string;
  scanning: boolean;
  baseline: RsiBaselineInfo | null;
  snapshot: RsiSnapshot | null;
  levelCounts: Record<RsiLevel, number>;
  okCount: number;
}

export interface RsiHistoryPoint {
  collectedAt: string;
  values: Partial<Record<RsiMetricId, number>>;
}

export interface RsiHistoryResponse {
  days: number;
  pointCount: number;
  points: RsiHistoryPoint[];
}

export interface ModelThresholdInfo {
  alias: string;
  contextWindow: number;
  handoffThresholdTokens: number;
  sdkOverflowReserveTokens: number;
}

/** 采集上下文：每轮扫描共享一次 git / refs / 历史快照查询 */
export interface RsiCollectContext {
  rootDir: string;
  dataDir: string;
  nowMs: number;
  collectedAtIso: string;
  worktreeHead: string;
  originMainSha: string;
  prevSnapshot: RsiSnapshot | null;
  baseline7d: RsiSnapshot | null;
  modelThresholds: ModelThresholdInfo[];
  getToolDescriptions: () => Array<{ name: string; description: string }>;
  getSkillsIndexText: () => string;
  trackedFiles: string[];
}
