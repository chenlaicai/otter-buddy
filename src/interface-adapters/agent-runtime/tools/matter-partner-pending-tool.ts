/**
 * list_partner_pending_matters 工具（F20261222mtred M2b）——跨对话全量「等待搭档」只读清单。
 * 从 matter-tools.ts 拆出（文件行数上限）；数据与行为同方案 M2b。
 */
import { textResponse } from "@usecases/ports/agent-tools";
import type { AgentTool, ToolContext } from "@usecases/ports/agent-tools";
import type { MatterRepository } from "@usecases/matter/matter-repository";
import { matterShortAnchor } from "@usecases/matter/register-matter";

/**
 * list_partner_pending_matters——跨对话全量「等待搭档」清单（F20261222mtred M2b，只读）。
 *
 * 日报獭数据源：渲染「等你决定」段（事项 × 等几天 × 动作话术）与 >3 天决策卡重发；
 * 输出含 payload 原文 / originMessageId / mergeTarget.sourceRef——足以重放原决策卡
 * （submit 参数/按钮/三层简报）。普通对话獭也可调用（查看全局欠账）。
 *
 * 等待起点口径：COALESCE(waiting_since, created_at)——存量 NULL 行回退登记时间并显式标注 fallback，
 * 排序与 >3 天超期判定同口径（首日旧事项可计算 N 天，不静默丢）。
 */
export function createListPartnerPendingMattersTool(ctx: ToolContext, matterRepo: MatterRepository): AgentTool {
  const exec = async (_id: string, params: Record<string, unknown>): Promise<ReturnType<typeof textResponse>> => {
    void params;
    const matters = await matterRepo.findWaitingOnPartner();
    if (matters.length === 0) {
      return textResponse('（无等待搭档的事项——全部待办均已闭环或不在等待搭档态）');
    }
    const now = Date.now();
    const lines = matters.map(m => {
      const since = m.waitingSince ?? m.createdAt;
      const fallback = m.waitingSince ? false : true;
      const waitedDays = Math.floor((now - new Date(since).getTime()) / 86_400_000);
      const waitedHours = Math.floor((now - new Date(since).getTime()) / 3_600_000);
      const waited = waitedDays >= 1 ? `${waitedDays} 天` : `${waitedHours} 小时`;
      const overdue = waitedDays > 3 ? ' · ⚠️超3天建议重发决策卡' : '';
      const lines2 = [
        `[${matterShortAnchor(m.id)}] ${m.title}`,
        `  会话: ${m.conversationId.slice(0, 8)} · 状态: ${m.state}${m.level ? ` · ${m.level}` : ''} · 等待起点: ${since}${fallback ? '（回退 createdAt，waitingSinceFallback=true）' : ''} · 已等 ${waited}${overdue}`,
        m.mergeTarget ? `  合入目标: https://github.com/${m.mergeTarget.repository}/pull/${m.mergeTarget.number}（repository=${m.mergeTarget.repository}, number=${m.mergeTarget.number}, sourceRef=${m.mergeTarget.sourceRef}）` : '  合入目标: 无',
        `  originMessageId: ${m.originMessageId ?? '无'} · owner: ${m.ownerOtterId ?? '无'}`,
        m.payload ? `  payload 原文（重发决策卡用）: ${m.payload}` : '  payload: 无',
        m.waitingFor ? `  等待动作: ${m.waitingFor}` : '',
      ].filter(Boolean);
      return lines2.join('\n');
    });
    return textResponse(`等待搭档事项（${matters.length} 件，按等待起点升序——等最久的在前；超 3 天的已标 ⚠️ 供重发决策卡）：\n${lines.join('\n\n')}`);
  };
  return {
    name: "list_partner_pending_matters",
    description: "跨对话查询全部「等待搭档」事项（WAITING_PARTNER / DONE_PENDING_CONFIRM，只读）。When: 日报渲染「等你决定」段、>3 天事项重发决策卡、或需要全局欠账视角时. Not for: 本对话清单（用 list_matters）/ 迁移状态（用 transition_matter）. Output: 按等待起点升序的全量清单——含 payload 原文、originMessageId、mergeTarget.sourceRef（重放原决策卡所需全字段）、已等天数与超 3 天标记；存量行 waiting_since=NULL 时回退 createdAt 并标注 fallback.",
    parameters: { type: "object", properties: {} },
    execute: exec,
  };
}
