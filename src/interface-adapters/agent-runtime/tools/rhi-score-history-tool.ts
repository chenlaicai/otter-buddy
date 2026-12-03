/**
 * get_rhi_score_history（F20261203bizqr）：UTC 日期范围的每日健康分历史查询。
 *
 * 业务读在 usecases/health/rhi-score-history（与 /api/health/score 同口径），
 * 本工具只做参数转接与错误分流：窗口非法 → isError（validation）；
 * 查询故障 → isError；成功无历史（entries 空）不置 isError——三者可区分。
 *
 * 只读；仅 big 型可见（session-helpers / tool-manifest 白名单控制，本工具不判角色——
 * 执行不信任参数中的角色或对话）。
 */

import type { AgentTool, ToolContext } from "@usecases/ports/agent-tools";
import { textResponse, errorResponse } from "@usecases/ports/agent-tools";
import { DomainError } from "@entities/errors";
import type { HealthSnapshotRepository } from "@usecases/health/health-snapshot-repository";
import { resolveRhiHistoryWindow, readRhiScoreHistory, RHI_HISTORY_DEFAULT_DAYS, RHI_HISTORY_MAX_DAYS } from "@usecases/health/rhi-score-history";

export function createGetRhiScoreHistoryTool(_ctx: ToolContext, repo: HealthSnapshotRepository): AgentTool {
  return {
    name: "get_rhi_score_history",
    description:
      `查询 UTC 日期范围内的每日健康分（综合分 overall + D1…D5 五维，与面板 /api/health/score 同口径）. ` +
      `When: 排查健康分跳变/核对某天分数/看缺采样日——查分数历史用本工具；查告警用 list_rhi_signals（告警≠分数）. ` +
      `Not for: 重算历史公式（只读已采样快照）；实时归因/走向（面板端点职责，本工具不重复）. ` +
      `Output: 窗口（含天数）+ 有采样日的分数条目（同日以最近写入为准，真实 0 保留，缺维度标 missingDimensions）` +
      `+ 缺采样日期清单 missingDates + 最近实际采样日 latestSnapshotDate（≠窗口末日）. ` +
      `缺省窗口 = UTC 今天向前共 ${RHI_HISTORY_DEFAULT_DAYS} 日；startDate/endDate 必须同传、真实 UTC 日历日（YYYY-MM-DD）、` +
      `首尾含、最多 ${RHI_HISTORY_MAX_DAYS} 日. GOTCHA: 成功无历史（entries 空）与查询故障（isError）可区分.`,
    parameters: {
      type: "object",
      properties: {
        startDate: { type: "string", description: "UTC YYYY-MM-DD（必须与 endDate 同传；都不传 = 默认窗口）" },
        endDate: { type: "string", description: "UTC YYYY-MM-DD（含当日；startDate <= endDate，窗口 ≤ 90 日）" },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      try {
        const window = resolveRhiHistoryWindow(
          params.startDate as string | undefined,
          params.endDate as string | undefined,
          new Date(),
        );
        return textResponse(JSON.stringify(readRhiScoreHistory(repo, window)));
      } catch (err) {
        if (err instanceof DomainError && err.kind === "validation") {
          return errorResponse(`[错误] ${err.message}`);
        }
        return errorResponse(`[错误] 健康分历史查询失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
