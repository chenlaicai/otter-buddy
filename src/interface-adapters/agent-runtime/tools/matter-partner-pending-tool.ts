/**
 * list_partner_pending_matters 工具——跨对话全量「等待搭档」只读清单。
 * 从 matter-tools.ts 拆出（文件行数上限）；日报獭（big）专用数据源。
 */
import { textResponse } from "@usecases/ports/agent-tools";
import type { AgentTool, ToolContext } from "@usecases/ports/agent-tools";
import type { Matter } from "@entities/matter/matter";
import type { MatterRepository } from "@usecases/matter/matter-repository";
import { matterShortAnchor } from "@usecases/matter/register-matter";

/**
 * list_partner_pending_matters——跨对话全量「等待搭档」清单（只读，big 型专属）。
 *
 * 日报獭数据源：渲染「等你决定」段（事项 × 等几天 × 动作话术）与 >3 天决策卡重发。
 * 重发口径按数据形态分级：PR 事项（有 mergeTarget.sourceRef）经 sourceRef 下钻原 speak
 * 重放决策卡；非 PR 事项 payload 只是决策内容摘要（brief），重发时据实复述决策内容
 * 请搭档拍板，不伪造按钮或 submit 参数。
 *
 * 跨对话 payload/originMessageId/mergeTarget 属决策证据，仅 big 型可见——small 型
 * 不在工具名单（与 matter_sweep 同权限口径：跨对话查询是大獭专属）。
 *
 * 等待起点口径：COALESCE(waiting_since, created_at)——存量 NULL 行回退登记时间并显式标注 fallback，
 * 排序与 >3 天超期判定同口径（首日旧事项可计算 N 天，不静默丢）。
 */

/** 超期标记：按经过时长直判（>72h 即标）——先取整天数再比较会把 3 天 1 小时错判成「3 天未超期」 */
function overdueMark(elapsedMs: number): string {
  return elapsedMs > 3 * 86_400_000 ? ' · ⚠️超3天建议重发决策卡' : '';
}

/** 重发口径提示：PR 事项经 sourceRef 下钻重放原卡；非 PR 事项 payload 只是摘要，不伪造按钮 */
function replayHint(m: Matter): string {
  return m.mergeTarget
    ? `  重发口径: 经 sourceRef=${m.mergeTarget.sourceRef} 下钻原 speak 重放决策卡`
    : '  重发口径: 非 PR 事项，payload 为决策内容摘要——据实复述决策内容请搭档拍板（无原卡可重放，不伪造按钮）';
}

/** 单件渲染（拆出控 exec 复杂度） */
function renderPendingMatter(m: Matter, now: number): string {
  const since = m.waitingSince ?? m.createdAt;
  const fallback = m.waitingSince ? false : true;
  const elapsedMs = now - new Date(since).getTime();
  const waitedDays = Math.floor(elapsedMs / 86_400_000);
  const waitedHours = Math.floor(elapsedMs / 3_600_000);
  const waited = waitedDays >= 1 ? `${waitedDays} 天` : `${waitedHours} 小时`;
  const target = m.mergeTarget
    ? `  合入目标: https://github.com/${m.mergeTarget.repository}/pull/${m.mergeTarget.number}（repository=${m.mergeTarget.repository}, number=${m.mergeTarget.number}, sourceRef=${m.mergeTarget.sourceRef}）`
    : '  合入目标: 无';
  return [
    `[${matterShortAnchor(m.id)}] ${m.title}`,
    `  会话: ${m.conversationId.slice(0, 8)} · 状态: ${m.state}${m.level ? ` · ${m.level}` : ''} · 等待起点: ${since}${fallback ? '（回退 createdAt，waitingSinceFallback=true）' : ''} · 已等 ${waited}${overdueMark(elapsedMs)}`,
    target,
    `  originMessageId: ${m.originMessageId ?? '无'} · owner: ${m.ownerOtterId ?? '无'}`,
    m.payload ? `  payload 原文（重发决策内容用）: ${m.payload}` : '  payload: 无',
    m.waitingFor ? `  等待动作: ${m.waitingFor}` : '',
    replayHint(m),
  ].filter(Boolean).join('\n');
}

export function createListPartnerPendingMattersTool(ctx: ToolContext, matterRepo: MatterRepository): AgentTool {
  void ctx;
  const exec = async (_id: string, params: Record<string, unknown>): Promise<ReturnType<typeof textResponse>> => {
    void params;
    const matters = await matterRepo.findWaitingOnPartner();
    if (matters.length === 0) {
      return textResponse('（无等待搭档的事项——全部待办均已闭环或不在等待搭档态）');
    }
    const now = Date.now();
    const lines = matters.map(m => renderPendingMatter(m, now));
    return textResponse(`等待搭档事项（${matters.length} 件，按等待起点升序——等最久的在前；超 3 天的已标 ⚠️ 供重发决策卡）：\n${lines.join('\n\n')}`);
  };
  return {
    name: "list_partner_pending_matters",
    description: "跨对话查询全部「等待搭档」事项（WAITING_PARTNER / DONE_PENDING_CONFIRM，只读；big 型专属——跨对话决策证据不对 small 开放）。注意区分两态：WAITING_PARTNER 才是「等搭档拍板决定」；DONE_PENDING_CONFIRM 是「已交付/已执行完的收尾知会（非拍板、无异议无需回复）」，呈现给搭档时应归入交付知会而非待拍板决定，不得混作阻塞审批或写成「等你决定」标题下无区分的列表项。When: 日报渲染「等你决定」段、>3 天事项重发决策卡、需要全局欠账视角时；搭档问「把所有待办列清楚」时的跨对话呈报面（只含等搭档动作的活件——与 list_matters 本对话板搭配覆盖搭档视野，勿用 matter_sweep 充数）. Not for: 本对话清单（用 list_matters）/ 迁移状态（用 transition_matter）. Output: 按等待起点升序的全量清单——含 payload 原文、originMessageId、mergeTarget.sourceRef（PR 事项经 sourceRef 下钻重放原决策卡；非 PR 事项 payload 为摘要，复述决策内容请拍板）、已等天数与超 3 天标记；存量行 waiting_since=NULL 时回退 createdAt 并标注 fallback.",
    parameters: { type: "object", properties: {} },
    execute: exec,
  };
}
