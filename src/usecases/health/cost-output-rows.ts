/**
 * CostOutputRows: cost_output 快照行构建
 *
 * 将 LLMCallCollector 和 OtterOutputCollector 的采集结果转为
 * health_snapshots 表的 CreateSnapshotRow 格式。
 *
 * metric_type = "cost_output"，metric_key 为指标名，metadata 含 otter 标识。
 * 所有行的 snapshotDate 一律取记录自带的真实日期（rec.date），逐日 replaceForDate 写入（幂等）。
 * ⚠️ 不得把「扫描日」当作行日期——否则每次扫描会把 60 天窗口的全部用量覆盖到当天，
 *   历史日期只剩全局行，趋势图永远只有 1 个点（2026-09-09 搭档报障实证）。
 *
 * 数据边界：usage/统计类字段入库，会话内容不入库。
 * Goodhart 防线：成本/产出只作信号不作 KPI——行内不含任何排名/评分/百分位。
 */

import { TURN_DELTA_TOKEN_USAGE_SEMANTICS } from "@entities/conversation/invoke";
import type { InvokeStatsRecord } from "./invoke-stats-collector";
import type {
  OtterCostRecord,
  OtterOutputRecord,
  PrCountRecord,
  FdocCountRecord,
  DispatchCountRecord,
} from "./cost-output-collector";

/** 与 HealthSnapshotRepository.CreateHealthSnapshot 同构 */
export interface CreateCostOutputRow {
  snapshotDate: string;
  metricType: string;
  metricKey: string;
  metricValue: number;
  metadata?: string;
}

/** metadata 中的 otter 标识（per-otter per-model 行用） */
interface OtterMeta {
  otterId: string;
  otterName: string;
  otterType?: string;
  model?: string;
  /** 真实 provider（null/unknown 省略——报告层归 unknown 桶） */
  provider?: string;
}

/** 标准指标键清单（metric_key 值） */
export const COST_OUTPUT_KEYS = {
  INPUT_TOKENS: "input_tokens",
  OUTPUT_TOKENS: "output_tokens",
  CACHE_READ_TOKENS: "cache_read_tokens",
  CACHE_WRITE_TOKENS: "cache_write_tokens",
  TOTAL_TOKENS: "total_tokens",
  COST_INPUT: "cost_input",
  COST_OUTPUT: "cost_output",
  COST_CACHE_READ: "cost_cache_read",
  COST_CACHE_WRITE: "cost_cache_write",
  COST_TOTAL: "cost_total",
  LLM_CALL_COUNT: "llm_call_count",
  ERROR_CALL_COUNT: "error_call_count",
  // cache_hit_rate 行已删除：消费端统一从 cache_read_tokens/input_tokens 推导，
  // 该行成为无消费者死数据——保留只会造成口径分裂陷阱（谁再消费它就绕过统一推导口径）
  MESSAGE_COUNT: "message_count",
  TOOL_CALL_COUNT: "tool_call_count",
  INVOKE_COUNT: "invoke_count",
  AVG_TOOL_CALLS: "avg_tool_calls",
  AVG_DURATION_SEC: "avg_duration_sec",
  AVG_INPUT_TOKENS: "avg_input_tokens",
  AVG_OUTPUT_TOKENS: "avg_output_tokens",
  PR_COUNT: "pr_count",
  FDOC_COUNT: "fdoc_count",
  DISPATCH_COUNT: "dispatch_count",
} as const;

/** invoke stats 行的 metadata（per-model 单次问答均值） */
interface InvokeStatsMeta {
  model: string;
  tokenUsageSemantics?: typeof TURN_DELTA_TOKEN_USAGE_SEMANTICS;
}

/** 全局 per-date 行集（PR/F 文档/dispatch） */
interface GlobalRecords {
  prRecords?: PrCountRecord[];
  fdocRecords?: FdocCountRecord[];
  dispatchRecords?: DispatchCountRecord[];
}

/**
 * 构建 invoke stats 快照行集。
 *
 * 每条 InvokeStatsRecord 生成 3–5 行；token 均值无样本时不写 0。
 * token 均值行携带 turn_delta_v1 语义标记，读者不会误用旧差分快照。
 * model="_total" 为全模型合计行，metadata.model 同值（消费端按需过滤）。
 */
export function buildInvokeStatsRows(statsRecords: InvokeStatsRecord[]): CreateCostOutputRow[] {
  const rows: CreateCostOutputRow[] = [];
  for (const rec of statsRecords) {
    const metaStr = JSON.stringify({ model: rec.model } satisfies InvokeStatsMeta);
    const tokenMetaStr = JSON.stringify({ model: rec.model, tokenUsageSemantics: TURN_DELTA_TOKEN_USAGE_SEMANTICS } satisfies InvokeStatsMeta);
    rows.push(
      makeRow(rec.date, COST_OUTPUT_KEYS.INVOKE_COUNT, rec.invokeCount, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.AVG_TOOL_CALLS, rec.avgToolCalls, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.AVG_DURATION_SEC, rec.avgDurationSec, metaStr),
    );
    if (rec.avgInputTokens !== null) rows.push(makeRow(rec.date, COST_OUTPUT_KEYS.AVG_INPUT_TOKENS, rec.avgInputTokens, tokenMetaStr));
    if (rec.avgOutputTokens !== null) rows.push(makeRow(rec.date, COST_OUTPUT_KEYS.AVG_OUTPUT_TOKENS, rec.avgOutputTokens, tokenMetaStr));
  }
  return rows;
}

/**
 * 构建 cost_output 快照行集。
 *
 * 每条 OtterCostRecord 生成 11 行（11 个指标键），
 * 每条 OtterOutputRecord 生成 2 行（message_count + tool_call_count），
 * PR 数、F 文档数、dispatch 任务数各生成 1 行（全局 per-date，无 per-otter 维度）。
 * 行日期全部来自记录自身的 date 字段。
 */
export function buildCostOutputSnapshotRows(
  costRecords: OtterCostRecord[],
  outputRecords: OtterOutputRecord[],
  globalRecords?: GlobalRecords,
): CreateCostOutputRow[] {
  const rows: CreateCostOutputRow[] = [];

  // 1. Per-otter per-model cost 行（日期取记录真实日期）
  for (const rec of costRecords) {
    // provider 恒写入（unknown 显式标记）——新旧口径的幂等判据
    //（旧行无 provider 字段；新行有 provider 或显式 unknown）
    const meta: OtterMeta = {
      otterId: rec.otterId,
      otterName: rec.otterName,
      otterType: rec.otterType,
      model: rec.model,
      provider: rec.provider ?? "unknown",
    };
    const metaStr = JSON.stringify(meta);

    rows.push(
      makeRow(rec.date, COST_OUTPUT_KEYS.INPUT_TOKENS, rec.inputTokens, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.OUTPUT_TOKENS, rec.outputTokens, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.CACHE_READ_TOKENS, rec.cacheReadTokens, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.CACHE_WRITE_TOKENS, rec.cacheWriteTokens, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.TOTAL_TOKENS, rec.totalTokens, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.COST_INPUT, rec.costInput, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.COST_OUTPUT, rec.costOutput, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.COST_CACHE_READ, rec.costCacheRead, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.COST_CACHE_WRITE, rec.costCacheWrite, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.COST_TOTAL, rec.costTotal, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.LLM_CALL_COUNT, rec.callCount, metaStr),
      makeRow(rec.date, COST_OUTPUT_KEYS.ERROR_CALL_COUNT, rec.errorCalls, metaStr),
    );
  }

  // 2. Per-otter output 行（message_count + tool_call_count，日期取记录真实日期）
  for (const rec of outputRecords) {
    const meta: OtterMeta = { otterId: rec.otterId, otterName: rec.otterName };
    rows.push(
      makeRow(rec.date, COST_OUTPUT_KEYS.MESSAGE_COUNT, rec.messageCount, JSON.stringify(meta)),
      makeRow(rec.date, COST_OUTPUT_KEYS.TOOL_CALL_COUNT, rec.toolCallCount, JSON.stringify(meta)),
    );
  }

  // 3. 全局行（PR/F 文档/dispatch）
  appendGlobalRows(rows, globalRecords);

  return rows;
}

/** 追加全局 per-date 行 */
function appendGlobalRows(rows: CreateCostOutputRow[], global?: GlobalRecords): void {
  if (!global) return;

  if (global.prRecords) {
    for (const rec of global.prRecords) {
      rows.push(makeRow(rec.date, COST_OUTPUT_KEYS.PR_COUNT, rec.prCount, "{}"));
    }
  }

  if (global.fdocRecords) {
    for (const rec of global.fdocRecords) {
      rows.push(makeRow(rec.date, COST_OUTPUT_KEYS.FDOC_COUNT, rec.fdocCount, "{}"));
    }
  }

  if (global.dispatchRecords) {
    for (const rec of global.dispatchRecords) {
      rows.push(makeRow(rec.date, COST_OUTPUT_KEYS.DISPATCH_COUNT, rec.dispatchCount, "{}"));
    }
  }
}

function makeRow(
  snapshotDate: string,
  metricKey: string,
  metricValue: number,
  metadata: string,
): CreateCostOutputRow {
  return { snapshotDate, metricType: "cost_output", metricKey, metricValue, metadata };
}
