/**
 * Matter 实体。
 *
 * 待办——per-conversation 承诺台账的一等实体。对话流是通信不是承诺：
 * matter 把「未完成之事」从消息流升格为带状态机的持续工作单元。
 *
 * 设计依据：docs/features/2026/10/05/-matter-loop-closure.md
 * 实体模型（字段表）+ 状态机（迁移矩阵 + 等待方生命周期规则）。
 *
 * 与 signal_event 的分工：signal = 瞬时协调信号（objection/blocked/halt），
 * matter = 持续工作单元（有 owner、有生命周期、有宣告权分权）——同构先例，不同物。
 */

/** 决策分级（沿用 轴；L0 不产生 matter——准入白名单三条均产生不了 L0） */
export type MatterLevel = 'L1' | 'L2';

/**
 * 闭环口径（）：区分两类闭环的宣告权语义。
 * - 'fact'：事实型——完成状态机器可验证（PR MERGED / issue CLOSED / 产物入库），
 * L2 闭环时 owner 可携机器证据直关（resolution 必含 号 / commit sha 锚点）
 * - 'decision'：判断型——完成质量由人认定（效果/方向验收），L2 闭环必须搭档确认
 * - null：存量行未标注——保守视同 decision（守卫不放开，不许弱化）
 */
export type MatterClosureKind = 'fact' | 'decision';

/**
 * 载体（carrier）：matter 的「靠什么触发」声明。
 * - 'scheduled_task'：定时任务承载（carrierRef=任务 UUID/短锚）——观察窗/到日回看类
 * - 'issue'：正式 issue 承载（carrierRef=#号）——有后续工作类，闭环由 issue 生命周期承载
 * - 'partner_board'：搭档看板承载（carrierRef=null）——WAITING_PARTNER 初始登记自动 stamp；
 *   搭档手动登记（板上「+」）也落此载体（搭档注意力承载，stalled 口径仍盯）
 * - null：存量行未声明——无载体祖父债务，sweep carrierlessOpen 口径每日点名直至处置
 *
 * 写入规则：只在两处写——①登记时；②transition 可选 patch 显式补救。
 * 所有状态迁移不自动改写 carrier（carrier=登记来源/触发机制，waiting_on=当前等谁——两字段正交）。
 */
export type MatterCarrierKind = 'scheduled_task' | 'issue' | 'partner_board';

/**
 * 状态机当前态（五存续态 + 两终态出口）。
 * 合法迁移矩阵见 matter-transitions.ts——未列入矩阵的迁移一律非法，
 * usecase 单入口（transition-matter.ts）拒绝。
 */
export type MatterState =
  | 'OPEN'                    /** 已登记待认领（「回头再说」/跨日未收尾任务入此态） */
  | 'WAITING_OTTER'           /** 獭处理中（waiting_on=otter:<id>） */
  | 'WAITING_PARTNER'         /** 待搭档裁决（L2 显式拍板项生而此态） */
  | 'DONE_PENDING_CONFIRM'    /** 獭宣称完成，等闭环确认 */
  | 'CLOSED'                  /** 终态：已闭环 */
  | 'SUPERSEDED'              /** 终态：被新 matter 取代 */
  | 'ABANDONED';              /** 终态：搭档明确不做 */

/** 存续态集合（终态出口 = CLOSED / SUPERSEDED / ABANDONED） */
export const MATTER_OPEN_STATES: readonly MatterState[] = [
  'OPEN',
  'WAITING_OTTER',
  'WAITING_PARTNER',
  'DONE_PENDING_CONFIRM',
];

/**
 * 当前在等谁：
 * - 'partner'：等搭档（裁决/确认闭环）
 * - 'otter:<id>'：等指定獭（续办）
 * - 'none'：无明确等待方
 */
export type MatterWaitingOn = string;

/**
 * 履行本事项所对应的合入目标。与载体不同：载体说明事项挂在哪里，
 * 本结构只把明确的 PR 交付与原始同会话证据关联起来，不代表搭档已经裁决闭环。
 */
export interface MatterMergeTarget {
  host: 'github.com';
  /** owner/name，小写规范形式 */
  repository: string;
  number: number;
  /** 同一会话 entries.id；条目正文须含与目标一致的 canonical PR URL */
  sourceRef: string;
}

/** Matter 实体（字段严格按字段表） */
export interface Matter {
  id: string;
  conversationId: string;
  /** 一句话事情名 */
  title: string;
  /** 发起消息锚点（溯源回流；准入路径 3 的去重键） */
  originMessageId: string | null;
  /** 负责獭——打回/唤醒/重派三处路由依据（WAITING_PARTNER 态下保留） */
  ownerOtterId: string | null;
  level: MatterLevel | null;
  /** 闭环口径：fact=机器可验证事实可 owner 直关；decision/null=保留 partner 确认闸 */
  closureKind: MatterClosureKind | null;
  /** 载体声明：登记时写入（OPEN 必填显式；WAITING_PARTNER/搭档手动登记 stamp partner_board） */
  carrierKind: MatterCarrierKind | null;
  /** 载体引用：scheduled_task=任务 UUID/短锚；issue=#号；partner_board=null */
  carrierRef: string | null;
  /** 可空的结构化合入关联；null=没有足够强的证据，不从标题或裸号猜测 */
  mergeTarget: MatterMergeTarget | null;
  state: MatterState;
  waitingOn: MatterWaitingOn | null;
  /** 在等什么动作（一句话） */
  waitingFor: string | null;
  /** 决策请求挂点内容（L2 时 = 简报卡三层结构 JSON；真相在 payload，流内卡片是渲染投影） */
  payload: string | null;
  /** 本轮等待起点：进 WAITING_PARTNER 时写入/重开时重置；NULL=存量行（回退 createdAt）——
   *  F20261222mtred M2a：createdAt 是登记年龄、updatedAt 是最近任意更新，都不是等待起点 */
  waitingSince: string | null;
  /** 裁决/闭环结果回写 */
  resolution: string | null;
  /** 闭环宣告者（partner / otter:<id>）——宣告权分权的可审计留痕 */
  resolvedBy: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

/** 按对话查询 matter 的过滤条件 */
export interface MatterQueryFilter {
  state?: MatterState;
  /** 查询 open 列表（右侧栏只读 tab + 机械供料数据源） */
  openOnly?: boolean;
  ownerOtterId?: string;
  waitingOn?: string;
}
