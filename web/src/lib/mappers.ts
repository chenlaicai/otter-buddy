import type { ReplyOriginDTO } from "@contract/api/entry"
import type { OtterDTO, ConversationDTO, ConversationListItemDTO, MessageDTO, OtterSessionDTO, LinkedResourceDTO, ParticipantDTO, EntryDTO, FoldedStepDTO } from '@contract/api'

/** 前端本地 Otter 类型（UI 渲染用） */
export interface LocalOtter {
  id: string
  name: string
  type: 'big' | 'small'
  /** 出生颜色（色板 key；大獭/未回填为 null——resolveOtterVisual 消费） */
  color?: string | null
  createdAt: string
  role?: { name: string; resp: string[] }
  parentOtterId?: string
  /** 模型别名（有效模型解析后，恒非空——默认模型回退后也有值） */
  modelAlias?: string
  /** true = 配置未显式指定，跟随默认 */
  modelIsDefault?: boolean
}

/** 前端本地 Conversation 类型 */
export interface LocalConversation {
  id: string
  title: string
  /** 弱状态两态——completed 退役 */
  status: 'active' | 'archived'
  pinned: boolean
  /** 助理对话标识（IM 自动开户；缺省 = 普通对话。左侧栏分组依据）。
   * 扩 web-assistant（web 浮动獭全局唯一对话，独立分组）。
   * 本地视图类型从 DTO 契约派生（非 normal 值，DTO 缺省 = normal）——
   * 后端新增枚举值时前端零改动，消除本地平行声明（同型成因） */
  kind?: NonNullable<ConversationListItemDTO['kind']>
  otterIds: string[]
  /** 未读消息计数（消息级） */
  unreadCount?: number
  /** 最后一条消息预览 */
  lastMessagePreview?: string | null
  /** 最后一条消息时间戳 */
  lastMessageTs?: string | null
  /** 实时活动状态（派生字段） */
  activityStatus?: 'processing' | 'awaiting_user' | 'idle'
}

/** 前端本地消息信号（徽章数据，后端 MessageSignalDTO 投影） */
export interface LocalMessageSignal {
  id: string
  type: 'objection' | 'blocked' | 'halt'
  severity: 'low' | 'medium' | 'high'
  status: 'pending' | 'resolved' | 'dismissed'
  payload: string
  fromOtterId: string
  targetOtterId?: string | null
  resolution?: string | null
  resolvedBy?: string | null
  createdAt: string
  /** 渲染时由在场獭名映射补全（DTO 不携带名字，避免后端二次查询） */
  fromName?: string
  targetName?: string
}

/** 前端本地消息事件 */
export interface LocalMessageEvent {
  ts: string
  eventType: string
  payload: Record<string, unknown>
}

/** 前端本地消息状态（对齐后端 MessageStatus） */
export type LocalMessageStatus = 'streaming' | 'speaking' | 'completed' | 'failed' | 'aborted'

/** 前端本地消息分段（F-multi-speak-bubble） */
export interface LocalMessageSegment {
  id: string
  body: string
  sequenceNum: number
}

/** 前端本地附件（多模态；扩 kind 值域）——与 AttachmentDTO 同构，历史/乐观两条路径共用 */
export interface LocalAttachment {
  id: string
  kind: 'image' | 'document' | 'audio' | 'video'
  originalName: string
  mimeType: string
  sizeBytes: number
  width?: number | null
  height?: number | null
}

/** 前端本地 Message 类型 */
export interface LocalMessage {
  replyOrigin?: ReplyOriginDTO
  verifiedCardId?: string;
  id: string
  st: 'user' | 'otter' | 'system'
  si: string
  /** 发送者显示名（otter 消息来自后端投影，实时消息来自 message.start） */
  sn?: string
  /** 发送者出生色（SSE 事件携带 / entries DTO 投影；
   *  缺失时 resolveOtterVisual 展示回退。otterType 走 SSE 事件字段/名册，不入 LocalMessage） */
  scolor?: string | null
  /** entries DTO 携带的发送者类型；优先于名册查询。 */
  stype?: 'big' | 'small'
  content: string
  /** 消息生命周期状态；仅历史查询（DTO）路径携带，SSE 实时构造的消息为 undefined（视同 completed/对应事件态） */
  status?: LocalMessageStatus
  /** 服务端序列号（时序依据）；tmp 乐观消息无 seq */
  seq?: number
  ts: string
  dur: string | null
  events?: LocalMessageEvent[]
  ctx?: number
  ctxMax?: number
  /** 消息来源 "web" | "feishu" */
  src?: 'web' | 'feishu'
  /** 消息分段（F-multi-speak-bubble）；历史消息可能无此字段 */
  segments?: LocalMessageSegment[]
  /** 消息关联信号（徽章）；历史消息可能无此字段 */
  signals?: LocalMessageSignal[]
  /** 发言石目标（信号轨迹判定用）；乐观消息/SSE 实时消息无此字段 */
  tsp?: string[] | null
  /** 多模态：随消息携带的附件 */
  atts?: LocalAttachment[]
  /** 时间线条目类型（speak/user 气泡渲染，其余居中特殊渲染）。
   *  旧 messages 表数据无此字段（undefined）——按 st 回退推导，历史兼容零迁移 */
  entryType?: TimelineEntryType
  /** invoke 关联（SSE entry.* 事件携带；旧数据无） */
  invokeId?: string
  /** test17：invoke 真实终态（invoke_end entry 的 metadata.invokeStatus 透出；
   *  entries.status 是死字段全部 completed，重试按钮等终态 UI 靠它判断） */
  invokeStatus?: 'failed' | 'aborted'
  /** yield 条目专有——行动权传递目标 */
  yieldTargets?: string[] | null
  /** yield 交棒给搭档时的说明（来自 yield reason，非 interrupt）——直接展示给搭档 */
  handoffNote?: string
  /** yield 是否显式请搭档拍板（expects_partner_decision） */
  expectsPartnerDecision?: boolean
  /** html-card schema版本（保留字段，供未来默认状态变化用；当前所有卡默认折叠）。
   *  ≥2 → 默认 expanded；缺失 → 默认 collapsed */
  cardSchemaVersion?: number
  /** 过程明细（?includeEvents=true 批量投影——foldInvokeEvents 同源
   *  折叠步；仅 invoke 关联条目携带；开关关闭时不存在此字段） */
  foldedEvents?: FoldedStepDTO[]
}

// ── 时间线条目类型 ──

/** 时间线条目类型（与后端 EntryType 对齐） */
export type TimelineEntryType =
  | 'speak'
  | 'user'
  | 'invoke_start'
  | 'invoke_end'
  | 'yield'
  | 'system'

/** TimelineEntry：时间线渲染视角的条目（LocalMessage 超集，向后兼容）。
 *  实现采用「字段下沉」而非新类型替换——LocalMessage 全链路（batcher/insertBySeq/
 * 乐观消息/轮询）不动，entryType 驱动 MessageList 的渲染分収；特性文档 
 *  历史数据兼容优先，旧 messages 数据原样可读 */
export type TimelineEntry = LocalMessage

/** 旧消息按 st 回退推导 entryType（历史兼容：无 entryType 字段的旧数据） */
export function deriveEntryType(m: LocalMessage): TimelineEntryType {
  if (m.entryType) return m.entryType
  return m.st === 'user' ? 'user' : m.st === 'system' ? 'system' : 'speak'
}

/** invoke 边界/yield/system 条目是否居中特殊渲染（非气泡） */
export function isCenteredEntry(m: LocalMessage): boolean {
  const t = deriveEntryType(m)
  return t === 'invoke_start' || t === 'invoke_end' || t === 'yield' || t === 'system'
}

/** invoke 边界/yield/system 条目文案（entry.body 为空时按约定文案渲染）。
 *  yield 给獭目标：「大獭 → 交给 小獭」；给搭档（user）目标区分「请你拍板」与「交棒给搭档」，不再一律渲染「交给 user」任务指派 */
export function centeredEntryText(m: LocalMessage): string {
  const t = deriveEntryType(m)
  const name = m.sn || m.si || '獭'
  // yield 不回退 content：DB 落库 body 是「→ 交给 xxx」（无来源），历史数据同样缺来源——
  // 统一用 sn（senderName 透出）+ yieldTargets 构造「来源 → 交给 目标」
  if (m.content && t !== 'yield') return m.content
  switch (t) {
    case 'invoke_start': return `🦦 ${name}开始行动～`
    case 'invoke_end': return `🦦 ${name}先休息一下～`
    case 'yield': {
      const targets = m.yieldTargets ?? []
      if (targets.includes('user')) {
        const others = targets.filter(t => t !== 'user')
        const suffix = others.length ? `（另有獭目标：${others.join('、')}）` : ''
        if (m.expectsPartnerDecision) return `${name} 请你拍板${suffix}`
        return `${name} · 交棒给搭档${suffix}`
      }
      return `${name} → 交给 ` + (targets.length ? targets.join('、') : '…')
    }
    default: return m.content || ''
  }
}

/** 交棒给搭档的首屏三态判定（纯函数——只读本条交棒自身携带的字段，同输入恒同输出）：
 *  交棒条目只呈现本条交棒携带的 expectsPartnerDecision / handoffNote；会话待办与
 *  确认收尾由左栏状态与右侧待办面板承载，不混进单条历史交棒。未附说明的交棒给
 *  中性指引（看上方汇报正文），绝不替系统断言「无需你操作」。 */
export interface YieldPartnerPresentation {
  kind: 'decision' | 'note' | 'plain'
  /** 标题行（含来源名前缀，与 centeredEntryText 同风格） */
  title: string
  /** 正文（decision 为说明或汇报指引；note 为交棒说明原文；plain 为中性提示） */
  note?: string
  /** 底部操作入口提示 */
  hint?: string
}

const DECISION_HINT = '到对话区回复你的决定即可'
const NOTE_HINT = '如需处理或回复，直接在本对话回复即可'
const PLAIN_BODY = '本次交棒未附说明，请以上方汇报正文为准'
const PLAIN_HINT = '若汇报正文请你处理或确认，直接在本对话回复；纯告知则无需操作'

export function classifyYieldPartner(m: LocalMessage): YieldPartnerPresentation {
  const name = m.sn || m.si || '獭'
  const targets = m.yieldTargets ?? []
  const others = targets.filter(t => t !== 'user')
  const suffix = others.length ? `（另有獭目标：${others.join('、')}）` : ''
  // 1. L2 显式拍板（琥珀）——说明 > 固定汇报指引，回复提示始终给出
  if (m.expectsPartnerDecision === true) {
    const note = m.handoffNote?.trim() || '请查看上方本轮汇报，确认要你拍板的具体事项'
    return { kind: 'decision', title: `${name} 请你拍板${suffix}`, note, hint: DECISION_HINT }
  }
  // 2. 非 L2 带交棒说明（中性蓝 Info）——原文直达，不做系统断言
  if (m.handoffNote?.trim()) {
    return { kind: 'note', title: `${name} · 交棒给搭档${suffix}`, note: m.handoffNote, hint: NOTE_HINT }
  }
  // 3. 未附说明（历史条目同此）——中性提示看上方汇报正文，不用琥珀/绿勾，
  //    正文不含任何「无需你操作」类系统断言短语
  return { kind: 'plain', title: `${name} · 交棒给搭档${suffix}`, note: PLAIN_BODY, hint: PLAIN_HINT }
}

/** 前端本地 LinkedResource 类型（统一产物模型）
 *  新旧词映射：关键资源（现名）= 链接资源/关键事实（旧称）；machine name 保留 linked_resource */
export interface LocalLinkedResource {
  id: string
  type: string
  url: string | null
  title: string
  content: string | null
  category: string | null
  flagged: boolean
  auto: boolean
  /** 产物状态（active 才混排——superseded/archived 是退役产物，
   * 与继任者并排出现会误导「存在两个现行 PR」） */
  status: 'active' | 'superseded' | 'archived'
  /** 登记时间——中间栏产物卡按时间轴混排的定位依据 */
  createdAt?: string
  /** unfurl join 投影（PR 卡 diff stat + 状态徽章数据源；
   * null = 未抓取/落空）。（检视 严重 1）：形状从 api-contract
   *  派生而非内联——本次内联拷贝漏改 isDraft 致 tsc 断链，单一真相源根治再发。 */
  unfurl?: LinkedResourceDTO['unfurl']
}

/** 前端本地 OtterSession 类型 */
export interface LocalOtterSession {
  id: string
  otterId: string
  status: 'active' | 'archived' | 'restarted'
  previousSessionId: string | null
  startedAt: string
  archivedAt: string | null
  archiveReason: string | null
  isNegativeCase: boolean
  summary: string | null
  /** 该世生效的模型 alias（null = 存量历史数据未快照） */
  modelAlias?: string | null
}

export function mapOtterDTO(dto: OtterDTO): LocalOtter {
  return {
    id: dto.id,
    name: dto.name,
    type: dto.type as 'big' | 'small',
    ...(dto.color !== undefined && { color: dto.color }),
    createdAt: dto.createdAt.split('T')[0],
    role: dto.role ? { name: dto.role.name, resp: dto.role.responsibilities } : undefined,
    parentOtterId: dto.parentOtterId ?? undefined,
    ...(dto.modelAlias !== undefined && { modelAlias: dto.modelAlias }),
    ...(dto.modelIsDefault !== undefined && { modelIsDefault: dto.modelIsDefault }),
  }
}

export function mapConversationDTO(dto: ConversationListItemDTO | ConversationDTO): LocalConversation {
  return {
    id: dto.id,
    title: dto.title,
    status: dto.status as 'active' | 'archived',
    pinned: dto.pinned,
    // kind 联合类型只含非 normal 值（DTO 缺省 = normal）
    ...(dto.kind && { kind: dto.kind }),
    otterIds: 'otterIds' in dto ? dto.otterIds : [],
    ...('unreadCount' in dto && { unreadCount: dto.unreadCount }),
    ...('lastMessagePreview' in dto && { lastMessagePreview: dto.lastMessagePreview }),
    ...('lastMessageTs' in dto && { lastMessageTs: dto.lastMessageTs }),
    ...('activityStatus' in dto && { activityStatus: dto.activityStatus as LocalConversation['activityStatus'] }),
  }
}

export function mapMessageDTO(dto: MessageDTO): LocalMessage {
  return {
    id: dto.id,
    st: dto.st as 'user' | 'otter' | 'system',
    si: dto.si,
    sn: dto.sn,
    content: dto.content ?? '',
    status: dto.status as LocalMessageStatus,
    seq: dto.seq,
    ts: dto.ts,
    dur: dto.dur,
    ctx: dto.ctx,
    ctxMax: dto.ctxMax,
    // 发言石目标透出（信号轨迹判定）
    tsp: dto.tsp,
    src: dto.src as 'web' | 'feishu' | undefined,
    // F-multi-speak-bubble: 历史消息分段数据
    segments: dto.segments,
    // 消息关联信号（徽章数据）
    signals: dto.signals?.map(s => ({ ...s })),
    // 多模态：附件透出（仅非空时携带）
    ...(dto.atts && { atts: dto.atts }),
  }
}

/** 切换清扫：EntryDTO → LocalMessage（时间线历史数据源）。
 *  entryType 直接携带（speak/user/invoke_start/invoke_end/yield/system），驱动 MessageList 渲染分流；
 *  居中条目（invoke 边界/yield）的 content 用 entry.body（后端已填约定文案）。 */
export function mapEntryDTO(dto: EntryDTO): LocalMessage {
  const isCentered = dto.entryType === 'invoke_start' || dto.entryType === 'invoke_end' || dto.entryType === 'yield'
  const confirmation = dto.metadata?.verifiedMergeCard as { cardId?: unknown } | undefined
  return {
    ...(typeof confirmation?.cardId === 'string' && { verifiedCardId: confirmation.cardId }),
    id: dto.id,
    st: dto.senderType ?? (isCentered ? 'system' : 'otter'),
    si: dto.senderId ?? '',
    sn: dto.senderName || undefined,
    content: dto.body ?? '',
    status: dto.status as LocalMessageStatus,
    seq: dto.sequenceNum,
    ts: dto.createdAt,
    dur: null,
    ctx: dto.contextTokens ?? undefined,
    ctxMax: dto.contextTokensMax ?? undefined,
    src: (dto.source ?? undefined) as 'web' | 'feishu' | undefined,
    entryType: dto.entryType,
    ...(dto.replyOrigin && { replyOrigin: dto.replyOrigin }),
    invokeId: dto.invokeId ?? undefined,
    // 发送者出生色透出（repo join otters 投影；大獭/未回填 null）。
    scolor: dto.senderColor ?? null,
    // entry 自带 type 优先，名册只作缺失时兜底。
    stype: dto.senderOtterType,
    // test17：invoke_end 的 metadata.invokeStatus 透出（重试按钮数据源）
    ...(dto.metadata?.invokeStatus === 'failed' || dto.metadata?.invokeStatus === 'aborted' ? { invokeStatus: dto.metadata.invokeStatus } : {}),
    // html-card schema版本透出
    ...(dto.metadata?.cardSchemaVersion != null ? { cardSchemaVersion: Number(dto.metadata.cardSchemaVersion) } : {}),
    // yieldTargets 双用途：yield 条目的传递目标 + user entry 的发言石目标（传递行数据源）
    yieldTargets: dto.yieldTargets ?? undefined,
    ...(typeof dto.metadata?.handoffNote === 'string' && dto.metadata.handoffNote.trim() ? { handoffNote: dto.metadata.handoffNote } : {}),
    ...(dto.metadata?.expectsPartnerDecision === true ? { expectsPartnerDecision: true } : {}),
    // 快照字段条件展开 + string 过滤——绝不写 undefined 键，保证同 id {...prev, ...msg} 合并不抹掉 prev
    // 终审修复：附件透出（与 mapMessageDTO 的 atts 映射同款）
    ...(dto.attachments && { atts: dto.attachments }),
    // 过程明细投影（includeEvents=true 时携带——foldInvokeEvents 同源折叠步）
    ...(dto.events && { foldedEvents: dto.events }),
  }
}

/** 参与者 DTO → LocalOtter（ParticipantDTO 投影已含 type/roleName/modelAlias） */
export function mapParticipantDTO(p: ParticipantDTO): LocalOtter {
  return {
    id: p.otterId,
    name: p.otterName,
    type: (p.otterType as 'big' | 'small') ?? 'small',
    ...(p.otterColor !== undefined && { color: p.otterColor }),
    createdAt: '',
    role: p.roleName ? { name: p.roleName, resp: [] } : undefined,
    ...(p.modelAlias !== undefined && { modelAlias: p.modelAlias }),
    ...(p.modelIsDefault !== undefined && { modelIsDefault: p.modelIsDefault }),
  }
}

export function mapLinkedResourceDTO(dto: LinkedResourceDTO): LocalLinkedResource {
  return {
    id: dto.id,
    type: dto.resourceType,
    url: dto.url,
    title: dto.title ?? dto.content ?? dto.url ?? '',
    content: dto.content,
    category: dto.category,
    flagged: dto.userFlagged,
    auto: dto.autoLinked,
    // 登记时间透出（产物卡混排时间轴定位）
    createdAt: dto.createdAt,
    status: dto.status,
    // unfurl join 投影直透（PR 卡 diff stat/状态徽章数据源）
    unfurl: dto.unfurl ?? null,
  }
}

export function mapSessionDTO(dto: OtterSessionDTO): LocalOtterSession {
  return {
    id: dto.id,
    otterId: dto.otterId,
    status: dto.status as 'active' | 'archived' | 'restarted',
    previousSessionId: dto.previousSessionId,
    startedAt: dto.startedAt,
    archivedAt: dto.archivedAt,
    archiveReason: dto.archiveReason,
    isNegativeCase: dto.isNegativeCase,
    summary: dto.summary,
    // 透传 session 快照的 modelAlias（null = 存量未快照）
    modelAlias: dto.modelAlias,
  }
}

// ── Scheduled Task 类型 ──

/** 前端本地 ScheduledTask 类型 */
export interface LocalScheduledTask {
  id: string
  conversationId: string
  name: string
  scheduleType: 'cron' | 'once'
  cron: string
  triggerAt: string | null
  timezone: string
  body: string
  /** 人类可读任务描述（可选），面板优先显示 */
  description: string | null
  executorRole: string
  talkingStonePassedTo: string[]
  senderId: string
  status: 'active' | 'disabled' | 'error'
  consecutiveFailures: number
  lastTriggeredAt: string | null
  restartBeforeInvoke: boolean
  timeoutMinutes: number | null
  nextTriggerAt: string | null
  createdAt: string
  updatedAt: string
}

/** 前端本地 ScheduledTaskExecution 类型 */
export interface LocalScheduledTaskExecution {
  id: string
  taskId: string
  triggeredAt: string
  completedAt: string | null
  status: 'running' | 'completed' | 'failed' | 'skipped'
  errorMessage: string | null
  messageId: string | null
}

export interface ScheduledTaskDTO {
  id: string
  conversationId: string
  name: string
  scheduleType: 'cron' | 'once'
  cron: string
  triggerAt: string | null
  timezone: string
  body: string
  description: string | null
  /** 新后端透出；旧服务端/缓存 DTO 可缺省，由 mapper 默认大獭。 */
  executorRole?: string
  talkingStonePassedTo: string[]
  senderId: string
  status: string
  consecutiveFailures: number
  lastTriggeredAt: string | null
  restartBeforeInvoke: boolean
  timeoutMinutes: number | null
  nextTriggerAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ScheduledTaskExecutionDTO {
  id: string
  taskId: string
  triggeredAt: string
  completedAt: string | null
  status: string
  errorMessage: string | null
  messageId: string | null
}

export function mapScheduledTaskDTO(dto: ScheduledTaskDTO): LocalScheduledTask {
  return {
    id: dto.id,
    conversationId: dto.conversationId,
    name: dto.name,
    scheduleType: dto.scheduleType,
    cron: dto.cron,
    triggerAt: dto.triggerAt,
    timezone: dto.timezone,
    body: dto.body,
    description: dto.description ?? null,
    executorRole: dto.executorRole ?? '大獭',
    talkingStonePassedTo: dto.talkingStonePassedTo,
    senderId: dto.senderId,
    status: dto.status as 'active' | 'disabled' | 'error',
    consecutiveFailures: dto.consecutiveFailures,
    lastTriggeredAt: dto.lastTriggeredAt,
    restartBeforeInvoke: dto.restartBeforeInvoke,
    timeoutMinutes: dto.timeoutMinutes,
    nextTriggerAt: dto.nextTriggerAt,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  }
}

export function mapExecutionDTO(dto: ScheduledTaskExecutionDTO): LocalScheduledTaskExecution {
  return {
    id: dto.id,
    taskId: dto.taskId,
    triggeredAt: dto.triggeredAt,
    completedAt: dto.completedAt,
    status: dto.status as 'running' | 'completed' | 'failed' | 'skipped',
    errorMessage: dto.errorMessage,
    messageId: dto.messageId,
  }
}
