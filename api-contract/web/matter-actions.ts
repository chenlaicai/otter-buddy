/** 待办板 matter（matters 表 open 清单，只读） */
export interface MatterDTO {
  id: string
  conversationId: string
  title: string
  originMessageId: string | null
  ownerOtterId: string | null
  level: 'L1' | 'L2' | null
  closureKind: 'fact' | 'decision' | null
  /** 载体声明——「这件事靠谁/什么触发」一眼可见；null=无载体祖父债 */
  carrierKind: 'scheduled_task' | 'issue' | 'partner_board' | null
  carrierRef: string | null
  state: string
  waitingOn: string | null
  waitingFor: string | null
  payload: string | null
  resolution: string | null
  resolvedBy: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

/** 板上裁决动作（按钮 → 目标态；to 由按钮声明、獭代执行透传——不让獭自由判映射） */
export type MatterAction = 'approve' | 'reject' | 'sendback' | 'confirm_close' | 'confirm_sendback' | 'reopen'

/** 动作 → 目标态（矩阵的 partner 专属迁移行） */
const ACTION_TO_STATE: Record<MatterAction, string> = {
  /** WAITING_PARTNER → DONE_PENDING_CONFIRM（批准，獭按裁决执行后转待确认） */
  approve: 'DONE_PENDING_CONFIRM',
  /** WAITING_PARTNER → ABANDONED（否决 = 明确不做） */
  reject: 'ABANDONED',
  /** WAITING_PARTNER → WAITING_OTTER（打回/再改） */
  sendback: 'WAITING_OTTER',
  /** DONE_PENDING_CONFIRM → CLOSED（确认闭环） */
  confirm_close: 'CLOSED',
  /** DONE_PENDING_CONFIRM → WAITING_OTTER（闭环打回） */
  confirm_sendback: 'WAITING_OTTER',
  /** CLOSED → OPEN（翻案） */
  reopen: 'OPEN',
}

/** 各动作的人可读搭档意图（回执正文 + resolution 留痕原文） */
export const ACTION_LABEL: Record<MatterAction, string> = {
  approve: '批准',
  reject: '否决（不做了）',
  sendback: '打回再改',
  confirm_close: '确认闭环',
  confirm_sendback: '打回续办',
  reopen: '翻案重开',
}

/** 构造板上裁决回执 body（人可读 + html-matter-action 围栏——獭解析 matter/to/on_behalf_of） */
export function buildMatterActionBody(matter: MatterDTO, action: MatterAction): string {
  const to = ACTION_TO_STATE[action]
  const label = ACTION_LABEL[action]
  const anchor = `M-${matter.id.slice(0, 8)}`
  const scope = action === 'confirm_close' ? '本次只确认该事项收尾，不授权续做、另派任务、实施或上线。迁移后回报板上结果即可。' : ''
  return (
    `【待办·板上${label}】${anchor}「${matter.title}」—— 请代我执行板上迁移：${matter.state} → ${to}。${scope}\n\n` +
    `\`\`\`html-matter-action matter="${anchor}" to="${to}" on_behalf_of="partner"\n` +
    `{"matter":"${matter.id}","to":"${to}","on_behalf_of":"partner","partner_intent":"${label}"}\n` +
    `\`\`\``
  )
}

/** 「+」登记回执 body（准入路径 2——搭档手动登记 initialState=OPEN，由被唤醒獭调 RegisterMatter）。
 * 载体声明：搭档手动登记的事由搭档注意力承载（搭档看板=载体，stalled 口径仍盯）——
 * 回执自带 partner_board 载体，獭调 register_matter 时照传；獭主动登记须用 scheduled_task/issue。 */
export function buildMatterRegisterBody(title: string): string {
  return (
    `【待办·登记一件事】${title} —— 请登记到本对话待办板（initialState=OPEN，准入路径 2：搭档手动登记）。\n\n` +
    `\`\`\`html-matter-action register="true" initial_state="OPEN"\n` +
    `{"title":"${title.replace(/"/g, "'")}","initial_state":"OPEN","origin":"partner-manual","carrier_kind":"partner_board"}\n` +
    `\`\`\``
  )
}
