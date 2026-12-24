import type { Matter, MatterMergeTarget } from '@entities/matter/matter';

/** matter 响应（只读——右侧栏「待办」tab 数据源） */
export interface MatterDTO {
  id: string;
  conversationId: string;
  title: string;
  originMessageId: string | null;
  ownerOtterId: string | null;
  level: 'L1' | 'L2' | null;
  /** 闭环口径——fact=机器可验证事实可 owner 携证据直关；decision/null=搭档确认闸 */
  closureKind: 'fact' | 'decision' | null;
  /** 载体声明——「这件事靠谁/什么触发」一眼可见（深潜成本落点）；null=无载体祖父债 */
  carrierKind: 'scheduled_task' | 'issue' | 'partner_board' | null;
  carrierRef: string | null;
  /** 合入对账只读证据关联；不代表事项已经具备闭环裁决。 */
  mergeTarget: MatterMergeTarget | null;
  state: string;
  waitingOn: string | null;
  waitingFor: string | null;
  payload: string | null;
  resolution: string | null;
  resolvedBy: string | null;
  /** 本轮等待起点（进 WAITING_PARTNER 写入；NULL=存量行，前端回退 createdAt） */
  waitingSince: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

/** Entity -> DTO（只读投影，字段全集透传——payload 供裁决界面渲染 用） */
export function toMatterDTO(matter: Matter): MatterDTO {
  return {
    id: matter.id,
    conversationId: matter.conversationId,
    title: matter.title,
    originMessageId: matter.originMessageId,
    ownerOtterId: matter.ownerOtterId,
    level: matter.level,
    closureKind: matter.closureKind,
    carrierKind: matter.carrierKind,
    carrierRef: matter.carrierRef,
    mergeTarget: matter.mergeTarget,
    state: matter.state,
    waitingOn: matter.waitingOn,
    waitingFor: matter.waitingFor,
    payload: matter.payload,
    resolution: matter.resolution,
    resolvedBy: matter.resolvedBy,
    waitingSince: matter.waitingSince,
    createdAt: matter.createdAt,
    updatedAt: matter.updatedAt,
    closedAt: matter.closedAt,
  };
}
