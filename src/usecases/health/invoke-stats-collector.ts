/**
 * InvokeStatsCollector: 单次问答均值采集（从 cost-output-collector 拆出守 max-lines）。
 *
 * invokes 四列的历史值混合累计快照与增量，不能按日期猜边界。只有与四列原子写入
 * metadata.tokenUsageSemantics="turn_delta_v1" 的完整新行参与 token 均值，且直接求均值；
 * 调用数、工具数和耗时仍覆盖全部 invoke。无同口径 token 样本时返回 null，不伪造零。
 * 分组：per-day per-model（metadata.model，无则 "unknown"）+ per-day 全模型合计（"_total"）。
 */

import type Database from "better-sqlite3";
import { TURN_DELTA_TOKEN_USAGE_SEMANTICS } from "@entities/conversation/invoke";

/** per-day（全或按 model）的单次问答均值记录 */
export interface InvokeStatsRecord {
  date: string;
  /** 模型名；"_total" 为全模型合计行 */
  model: string;
  invokeCount: number;
  avgToolCalls: number;
  avgDurationSec: number;
  /** null=窗口内没有带 turn_delta_v1 语义证据的完整 token 样本。 */
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
}

interface InvokeStatsRow {
  status: string;
  started_at: string;
  ended_at: string | null;
  tool_call_count: number;
  token_usage_input: number | null;
  token_usage_output: number | null;
  metadata: string | null;
}

/** collectInvokeStats 内部累加器 */
interface InvokeStatsAcc {
  invokeCount: number;
  toolCalls: number;
  durationSec: number;
  durationCount: number;
  inputTokens: number;
  outputTokens: number;
  tokenCount: number;
}

function readMetadata(metadata: string | null): { model: string; turnDelta: boolean } {
  if (!metadata) return { model: "unknown", turnDelta: false };
  try {
    const meta = JSON.parse(metadata) as { model?: string; tokenUsageSemantics?: string };
    return { model: meta.model ?? "unknown", turnDelta: meta.tokenUsageSemantics === TURN_DELTA_TOKEN_USAGE_SEMANTICS };
  } catch {
    return { model: "unknown", turnDelta: false };
  }
}

/** 从 invokes 表采集 per-day 单次问答均值。耗时分母仅包含有终态的行。 */
export function collectInvokeStats(
  db: Database.Database,
  options?: { since?: string },
): InvokeStatsRecord[] {
  const since = options?.since ?? new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const rows = db.prepare(`
    SELECT status, started_at, ended_at, tool_call_count,
           token_usage_input, token_usage_output, metadata
    FROM invokes
    WHERE DATE(started_at) >= ?
    ORDER BY started_at ASC
  `).all(since) as InvokeStatsRow[];

  const acc = new Map<string, InvokeStatsAcc>();
  const getAcc = (key: string): InvokeStatsAcc => {
    let a = acc.get(key);
    if (!a) {
      a = { invokeCount: 0, toolCalls: 0, durationSec: 0, durationCount: 0, inputTokens: 0, outputTokens: 0, tokenCount: 0 };
      acc.set(key, a);
    }
    return a;
  };

  for (const row of rows) {
    const date = row.started_at.slice(0, 10);
    const { model, turnDelta } = readMetadata(row.metadata);
    const durationSec = row.ended_at
      ? (new Date(row.ended_at).getTime() - new Date(row.started_at).getTime()) / 1000
      : null;
    const hasTurnDelta = turnDelta && row.token_usage_input !== null && row.token_usage_output !== null;

    for (const modelKey of [model, "_total"]) {
      const a = getAcc(`${date}|${modelKey}`);
      a.invokeCount += 1;
      a.toolCalls += row.tool_call_count;
      if (durationSec !== null) {
        a.durationSec += durationSec;
        a.durationCount += 1;
      }
      if (hasTurnDelta) {
        a.inputTokens += row.token_usage_input!;
        a.outputTokens += row.token_usage_output!;
        a.tokenCount += 1;
      }
    }
  }

  return [...acc.entries()].map(formatInvokeStatsAcc);
}

/** 累加器 → InvokeStatsRecord */
function formatInvokeStatsAcc([key, a]: [string, InvokeStatsAcc]): InvokeStatsRecord {
  const [date, model] = key.split("|");
  return {
    date,
    model,
    invokeCount: a.invokeCount,
    avgToolCalls: Number((a.toolCalls / a.invokeCount).toFixed(1)),
    avgDurationSec: a.durationCount > 0 ? Number((a.durationSec / a.durationCount).toFixed(1)) : 0,
    avgInputTokens: a.tokenCount > 0 ? Math.round(a.inputTokens / a.tokenCount) : null,
    avgOutputTokens: a.tokenCount > 0 ? Math.round(a.outputTokens / a.tokenCount) : null,
  };
}
