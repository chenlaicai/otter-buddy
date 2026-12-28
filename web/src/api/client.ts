import type {
  ConversationDTO,
  ConversationListItemDTO,
  ConversationListResponseDTO,
  CreateConversationRequestDTO,
  UnreadStateDTO,
  MarkReadResponseDTO,
  SendMessageRequestDTO,
  OtterDTO,
  CreateOtterRequestDTO,
  OtterSessionDTO,
  SearchResultDTO,
  MemoryEntryDTO,
  KeyInfoDTO,
  SettingsDTO,
  UpdateSettingsRequestDTO,
  LinkedResourceDTO,
  ParticipantDTO,
  OtterProfileDTO,
  UploadAttachmentResponseDTO,
  InvokeListResponseDTO,
  InvokeEventsResponseDTO,
  EntriesResponseDTO,
  HealingEventsResponseDTO,
  SignalEventsResponseDTO,
  DispatchRecordsResponseDTO,
  ConnectionDTO,
  ConnectionSessionDTO,
  EnterConversationRequestDTO,
  ActiveConversationDTO,
} from '@contract/api'
import { identityHeaders } from './identity'

const BASE = '/api'

export class ApiError extends Error {
  status: number
  /** 透传服务端可机读错误码（如 invoke_not_running），
   *  前端据此走专属提示而非兜底文案 */
  code?: string
  /** delta（）：409 携带的 invoke 真实终态，
   *  调用方据此直接收敛气泡（等效补发错失的 invoke.end） */
  invokeStatus?: 'completed' | 'failed' | 'aborted'
  constructor(message: string, status: number, code?: string, invokeStatus?: 'completed' | 'failed' | 'aborted') {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.invokeStatus = invokeStatus
  }
}

/** abort 失败时携带服务端错误码的专属错误类，
 * 区分「目标并非真实运行（假行动中，范围）」与「中断链路本身故障（方向②）」 */
export class InvokeAbortError extends ApiError {
  constructor(message: string, status: number, code?: string, invokeStatus?: 'completed' | 'failed' | 'aborted') {
    super(message, status, code, invokeStatus)
    this.name = 'InvokeAbortError'
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  // 身份随会话 cookie（同源 fetch 默认携带）；identityHeaders() 现返回 {}。
  // 调用方自带 headers 时整体替换语义保留
  //（如 uploadAttachments 传 {} = 不设 Content-Type 让浏览器带 multipart boundary）
  const { headers: initHeaders, ...initRest } = init ?? {}
  const res = await fetch(`${BASE}${url}`, {
    ...initRest,
    credentials: 'same-origin',
    headers: { ...(initHeaders ?? { 'Content-Type': 'application/json' }), ...identityHeaders() },
  })
  if (!res.ok) {
    // 未登录/会话失效：广播给会话门，主布局切回登录屏（而不是每页各自弹 401）
    if (res.status === 401) {
      window.dispatchEvent(new CustomEvent('otter:unauthorized'))
    }
    const body = await res.json().catch(() => ({ error: res.statusText }))
    throw new ApiError(body.error ?? res.statusText, res.status, body.code, body.invoke_status)
  }
  if (res.status === 204) return undefined as T
  return res.json()
}

export interface BackgroundResponseDTO { url: string }

export function saveBackground(dataUrl: string): Promise<BackgroundResponseDTO> {
  return request('/settings/background', {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: dataUrl,
  })
}

export function deleteBackground(): Promise<void> {
  return request('/settings/background', { method: 'DELETE' })
}

// ── Conversations ──

export function listConversations(options?: {
  limit?: number
  offset?: number
  search?: string
  /** 按状态过滤（active | archived）；缺省 = 仅 active */
  status?: 'active' | 'archived'
  /** 按类别过滤（assistant = IM 助理；normal = 普通对话）。
   * 联合从契约单源派生（原双值硬编码已落后缺 web-assistant，收敛后自动补齐） */
  kind?: ConversationListItemDTO['kind'] | 'normal'
  /** delta：置顶过滤（false = 仅非置顶——普通区分页用，计数口径对齐） */
  pinned?: boolean
}): Promise<ConversationListResponseDTO> {
  const qs = new URLSearchParams();
  if (options?.limit) qs.set('limit', String(options.limit));
  if (options?.offset) qs.set('offset', String(options.offset));
  if (options?.search) qs.set('search', options.search);
  if (options?.status) qs.set('status', options.status);
  if (options?.kind) qs.set('kind', options.kind);
  if (options?.pinned !== undefined) qs.set('pinned', String(options.pinned));
  return request(`/conversations?${qs}`)
}

/** 创建对话（普通对话传 title；web 助理首唤传 {kind:'web-assistant'}——后端幂等开户，返回列表项 DTO） */
export function createConversation(body: CreateConversationRequestDTO): Promise<ConversationListItemDTO> {
  return request('/conversations', { method: 'POST', body: JSON.stringify(body) })
}

export function getConversation(id: string): Promise<ConversationDTO> {
  return request(`/conversations/${id}`)
}

export function archiveConversation(id: string): Promise<{ status: string }> {
  return request(`/conversations/${id}/archive`, { method: 'PATCH' })
}

export function pinConversation(id: string): Promise<{ status: string }> {
  return request(`/conversations/${id}/pin`, { method: 'PATCH' })
}

export function unpinConversation(id: string): Promise<{ status: string }> {
  return request(`/conversations/${id}/unpin`, { method: 'PATCH' })
}

export function getParticipants(conversationId: string): Promise<ParticipantDTO[]> {
  return request(`/conversations/${conversationId}/participants`)
}

// ── Messages（彻底切换：只保留发言/未读/已读，历史读取/事件/中止/重试已迁 entries+invokes）──

/** 未读状态 */
export function getUnreadState(conversationId: string): Promise<UnreadStateDTO> {
  return request(`/conversations/${conversationId}/unread`)
}

/** 标记已读 */
export function markRead(conversationId: string, messageSeq: number): Promise<MarkReadResponseDTO> {
  return request(`/conversations/${conversationId}/read`, { method: 'POST', body: JSON.stringify({ messageSeq }) })
}

export function sendMessage(conversationId: string, body: SendMessageRequestDTO): Promise<Response> {
  return fetch(`${BASE}/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...identityHeaders() },
    body: JSON.stringify(body),
  })
}

/** 多模态：附件上传（multipart）——后端返回 { attachments: AttachmentDTO[] }（含服务端分配的 id）。
 *  用原生 fetch 不走 request()：multipart 禁止手动设 Content-Type（boundary 由浏览器生成） */
export function uploadAttachments(conversationId: string, files: File[], uploaderId = 'user'): Promise<UploadAttachmentResponseDTO> {
  const form = new FormData()
  // Chrome escapes quotes in multipart filename=, conflating a quote with literal %22.
  // The versioned field name travels on the same file part (not a separate ordered field).
  for (const f of files) {
    const exactName = encodeURIComponent(Array.from(f.name).slice(0, 255).join(''))
    form.append(`files.name.v1.${exactName}`, f, f.name)
  }
  return request(`/conversations/${conversationId}/attachments?uploaderId=${encodeURIComponent(uploaderId)}`, {
    method: 'POST',
    body: form,
    headers: {}, // 覆盖默认 Content-Type，让浏览器带 boundary
  })
}

// ── Invokes（Session 弹窗 + 獭状态面板数据源）──

/** 拉取会话内 invoke 记录列表（before 游标分页，otterId 可选过滤单獭） */
export function listInvokes(conversationId: string, options?: { limit?: number; before?: string; otterId?: string }): Promise<InvokeListResponseDTO> {
  const qs = new URLSearchParams({ limit: String(options?.limit ?? 50) })
  if (options?.before) qs.set('before', options.before)
  if (options?.otterId) qs.set('otterId', options.otterId)
  return request(`/conversations/${conversationId}/invokes?${qs}`)
}

/** 拉取单次 invoke 的全部流式过程事件（Session 弹窗展开态数据源） */
export function getInvokeEvents(invokeId: string): Promise<InvokeEventsResponseDTO> {
  return request(`/invokes/${invokeId}/events`)
}

/** 切换清扫：拉取会话时间线条目（entries 历史数据源，替代 messages 渲染路径） */
export function listEntries(conversationId: string, limit = 50, before?: string): Promise<EntriesResponseDTO> {
  const qs = new URLSearchParams({ limit: String(limit) })
  if (before) qs.set('before', before)
  return request(`/conversations/${conversationId}/entries?${qs}`)
}

/** 过程明细开关——includeEvents=true 批量投影工具调用明细 */
export function listEntriesWithEvents(conversationId: string, limit = 50, before?: string): Promise<EntriesResponseDTO> {
  const qs = new URLSearchParams({ limit: String(limit), includeEvents: 'true' })
  if (before) qs.set('before', before)
  return request(`/conversations/${conversationId}/entries?${qs}`)
}

/** 彻底切换：after 游标向下分页（增量刷新用，升序） */
export function listEntriesAfter(conversationId: string, after: string, limit = 100): Promise<EntriesResponseDTO> {
  const qs = new URLSearchParams({ limit: String(limit), after })
  return request(`/conversations/${conversationId}/entries?${qs}`)
}

/** 彻底切换：中止运行中 invoke（Session 弹窗/右栏停止按钮）
 * 失败统一抛 InvokeAbortError（携带 status/code），
 *  调用方据此区分「假行动中 409」与「中断链路故障」 */
export async function abortInvoke(invokeId: string, otterId: string): Promise<{ status: string }> {
  try {
    return await request(`/invokes/${invokeId}/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ otterId }),
    })
  } catch (err) {
    if (err instanceof ApiError) {
      throw new InvokeAbortError(err.message, err.status, err.code, err.invokeStatus)
    }
    throw err
  }
}

/** 彻底切换：重试失败 invoke（前端气泡重试按钮；返回 SSE 流） */
export function retryInvoke(invokeId: string): Promise<Response> {
  return fetch(`${BASE}/invokes/${invokeId}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...identityHeaders() },
  })
}

/** test17（搭档拍板）：獭锚重试——重试的是獭的 session（上下文载体），
 *  invoke 只是执行记录。右栏重试按钮用此（无需 invokeId，天然避开 otterId/invokeId 错位坑） */
export function retryOtter(otterId: string, conversationId: string): Promise<Response> {
  return fetch(`${BASE}/otters/${otterId}/retry?conversationId=${encodeURIComponent(conversationId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...identityHeaders() },
  })
}

// ── Otters ──

export function getOtter(id: string): Promise<OtterDTO> {
  return request(`/otters/${id}`)
}

/** conversationId 走 query 注入（出生挑色域——服务端 controller 层读取） */
export function createOtter(body: CreateOtterRequestDTO, conversationId?: string): Promise<OtterDTO> {
  const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''
  return request(`/otters${qs}`, { method: 'POST', body: JSON.stringify(body) })
}

export function dissolveOtter(id: string, summary?: string): Promise<{ status: string }> {
  return request(`/otters/${id}`, { method: 'DELETE', body: summary ? JSON.stringify({ summary }) : undefined })
}

export function getSessionHistory(otterId: string): Promise<OtterSessionDTO[]> {
  return request(`/otters/${otterId}/sessions`)
}

/** synthesizePast（缺省 true=后台由引擎合成前世叙事档案；false=仅自总结+机械档案） */
export function restartOtter(otterId: string, summary?: string, modelAlias?: string, synthesizePast?: boolean): Promise<OtterSessionDTO> {
  const body: { summary?: string; modelAlias?: string; synthesizePast?: boolean } = {}
  if (summary) body.summary = summary
  if (modelAlias) body.modelAlias = modelAlias
  if (synthesizePast === false) body.synthesizePast = false // 仅显式 false 下发——缺省 true 向后兼容旧后端
  return request(`/otters/${otterId}/restart`, { method: 'POST', body: Object.keys(body).length ? JSON.stringify(body) : undefined })
}

/** PR-2: Otter 面板 profile（聚合端点） */
export function fetchOtterProfile(otterId: string): Promise<OtterProfileDTO> {
  return request(`/otters/${otterId}/profile`)
}

// ── Key Resources ──

export function getKeyResources(conversationId: string): Promise<KeyInfoDTO> {
  return request(`/conversations/${conversationId}/key-resources`)
}

export function linkResource(conversationId: string, body: { resourceType: string; url?: string; title?: string; content?: string; category?: string; linkedBy: string; otterId?: string; autoLinked: boolean }): Promise<LinkedResourceDTO> {
  return request(`/conversations/${conversationId}/resources`, { method: 'POST', body: JSON.stringify(body) })
}

export function flagResource(conversationId: string, resourceId: string, flagged: boolean): Promise<{ status: string }> {
  return request(`/conversations/${conversationId}/resources/${resourceId}`, { method: 'PATCH', body: JSON.stringify({ flagged }) })
}

export function deleteLinkedResource(conversationId: string, resourceId: string): Promise<void> {
  return request(`/conversations/${conversationId}/resources/${resourceId}`, { method: 'DELETE' })
}

// ── Memory ──

export function searchMemory(params: {
  query: string;
  limit?: number;
  layer?: string;
  granularity?: string;
  conversationId?: string;
  detail_level?: 'summary' | 'snippet' | 'full';
  library?: string;
  /** 多条件查询补齐（后端 //已支持，UI 本次暴露） */
  content_type?: string[];
  created_after?: string;
  expand_context?: boolean;
  debug?: boolean;
}): Promise<SearchResultDTO> {
  const qs = new URLSearchParams()
  qs.set('query', params.query)
  if (params.limit) qs.set('limit', String(params.limit))
  if (params.layer) qs.set('layer', params.layer)
  if (params.granularity) qs.set('granularity', params.granularity)
  if (params.conversationId) qs.set('conversationId', params.conversationId)
  if (params.detail_level) qs.set('detail_level', params.detail_level)
  if (params.library) qs.set('library', params.library)
  if (params.content_type?.length) qs.set('content_type', params.content_type.join(','))
  if (params.created_after) qs.set('created_after', params.created_after)
  if (params.expand_context) qs.set('expand_context', 'true')
  if (params.debug) qs.set('debug', 'true')
  return request(`/memory/search?${qs}`)
}

export function getMemoryById(id: string): Promise<MemoryEntryDTO> {
  return request(`/memory/${id}`)
}

export function searchSimilar(memoryEntryId: string, limit = 10): Promise<SearchResultDTO> {
  return request('/memory/search/similar', {
    method: 'POST',
    body: JSON.stringify({ memoryEntryId, limit }),
  })
}

// ── Health  ──

export interface MemoryGapReason {
  id: string
  file: string
  errors: string[]
}

export interface MemoryHealthDTO {
  healthy: boolean
  documentsOnDisk: number
  documentsInDb: number
  reconcileGaps: string[]
  /** 每个 gap 文档的 validator 失败原因，让 banner 直接显示根因 */
  gapReasons?: MemoryGapReason[]
  embeddingAvailable: boolean
  embeddingModel: string
  error?: string
}

export function getMemoryHealth(): Promise<MemoryHealthDTO> {
  return request('/health/memory')
}

export function flagMemory(id: string, flagged: boolean): Promise<{ status: string }> {
  return request(`/memory/${id}/flag`, { method: 'PATCH', body: JSON.stringify({ flagged }) })
}

/** 最近记忆——记忆召回页初始态数据源 */
export function getRecentMemory(limit = 10): Promise<{ entries: MemoryEntryDTO[]; total: number }> {
  return request(`/memory/recent?limit=${limit}`)
}

// ── Settings ──

export function getSettings(): Promise<SettingsDTO> {
  return request('/settings')
}

export function updateSettings(body: UpdateSettingsRequestDTO): Promise<SettingsDTO> {
  return request('/settings', { method: 'PUT', body: JSON.stringify(body) })
}

// ── Scheduled Tasks ──

export interface CreateScheduledTaskRequestDTO {
  name: string
  scheduleType?: 'cron' | 'once'
  cron?: string
  triggerAt?: string
  timezone?: string
  body: string
  /** 人类可读任务描述（可选） */
  description?: string | null
  executorRole?: string
  talkingStonePassedTo?: string[]
  senderId?: string
  restartBeforeInvoke?: boolean
  timeoutMinutes?: number | null
}

export interface UpdateScheduledTaskRequestDTO {
  name?: string
  cron?: string
  timezone?: string
  body?: string
  /** 任务描述。传 null 清除 */
  description?: string | null
  /** watchlist-only patch——只替换 body JSON 中的 watchlist 字段，无需携带 prompt 全文。与 body 互斥。 */
  watchlist?: string[]
  executorRole?: string
  talkingStonePassedTo?: string[]
  status?: 'active' | 'disabled' | 'error'
  restartBeforeInvoke?: boolean
  timeoutMinutes?: number | null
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
  /** 人类可读任务描述（未设置为 null，前端回退渲染 body） */
  description: string | null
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

export function listScheduledTasks(conversationId: string): Promise<ScheduledTaskDTO[]> {
  return request(`/conversations/${conversationId}/scheduled-tasks`)
}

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
  /** 合入对账只读证据关联；不代表事项已经具备闭环裁决 */
  mergeTarget: { host: string; repository: string; number: number; sourceRef: string } | null
  state: string
  waitingOn: string | null
  waitingFor: string | null
  payload: string | null
  resolution: string | null
  resolvedBy: string | null
  /** 本轮等待起点（NULL=存量行，面板回退 createdAt） */
  waitingSince: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

/** 只读 + 近期闭环区——列出对话 matters（默认 open；includeClosed 含终态） */
export function listMatters(conversationId: string, options?: { includeClosed?: boolean }): Promise<MatterDTO[]> {
  const qs = options?.includeClosed ? '?includeClosed=1' : ''
  return request(`/conversations/${conversationId}/matters${qs}`)
}

export function createScheduledTask(conversationId: string, body: CreateScheduledTaskRequestDTO): Promise<ScheduledTaskDTO> {
  return request(`/conversations/${conversationId}/scheduled-tasks`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function getScheduledTask(taskId: string): Promise<ScheduledTaskDTO> {
  return request(`/scheduled-tasks/${taskId}`)
}

export function updateScheduledTask(taskId: string, body: UpdateScheduledTaskRequestDTO): Promise<ScheduledTaskDTO> {
  return request(`/scheduled-tasks/${taskId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export function deleteScheduledTask(taskId: string): Promise<void> {
  return request(`/scheduled-tasks/${taskId}`, { method: 'DELETE' })
}

export function triggerScheduledTask(taskId: string): Promise<{ executionId: string }> {
  return request(`/scheduled-tasks/${taskId}/trigger`, { method: 'POST' })
}

export function listExecutions(taskId: string, options?: { limit?: number; offset?: number }): Promise<{ executions: ScheduledTaskExecutionDTO[]; total: number; limit: number; offset: number }> {
  const qs = new URLSearchParams()
  if (options?.limit) qs.set('limit', String(options.limit))
  if (options?.offset) qs.set('offset', String(options.offset))
  return request(`/scheduled-tasks/${taskId}/executions?${qs}`)
}

// ── Connections (IM 大厅) ──
// 契约类型迁 @contract/api/connection（契约同步，双端单一真相源）

export type { ConnectionDTO, ConnectionSessionDTO, EnterConversationRequestDTO } from '@contract/api'

export function getConnection(id: string): Promise<ConnectionDTO> {
  return request(`/connections/${id}`)
}

export function enterConversation(connectionId: string, body: EnterConversationRequestDTO): Promise<ConnectionSessionDTO> {
  return request(`/connections/${connectionId}/enter`, { method: 'POST', body: JSON.stringify(body) })
}

export function listActiveConversations(): Promise<ActiveConversationDTO[]> {
  return request('/connections/any/conversations')
}

// ── 微信连接管理──

export interface WeixinLoginSessionDTO {
  id: string
  status: 'pending' | 'waiting_scan' | 'scaned' | 'success' | 'already_connected' | 'expired' | 'error' | 'cancelled'
  qrcodePng?: string
  qrcodeUrl?: string
  accountId?: string
  ilinkUserId?: string
  error?: string
  createdAt: string
}

export interface WeixinAccountDTO {
  id: string
  ilinkBotId?: string
  ilinkUserId?: string
  addedAt: string
  hasToken: boolean
  /** 助理线投影（账号→活跃对话绑定；后端真相源，取代前端 title 启发式） */
  assistantLine?: { conversationId: string }
  /** 扫码人自报称呼（connection.metadata.userName 投影；存量线未设置时 undefined） */
  userName?: string
}

/** 同号识别（扫码前/后探测已有账号）。
 * 预留：扫码前预探测场景；当前前端走列表本地匹配，暂未消费（检视 标注） */
export function lookupWeixinAccount(ilinkUserId: string): Promise<{ account?: { id: string; assistantLine?: { conversationId: string } } }> {
  return request('/weixin/accounts/lookup', { method: 'POST', body: JSON.stringify({ ilinkUserId }) })
}

export function startWeixinLogin(): Promise<WeixinLoginSessionDTO> {
  return request('/weixin/login', { method: 'POST' })
}

// ── 飞书扫码接入 ──

/** 飞书登录会话（SDK registerApp 无 scanned 态——waiting_scan 直达终态） */
export interface FeishuLoginSessionDTO {
  id: string
  status: 'pending' | 'waiting_scan' | 'success' | 'expired' | 'error' | 'cancelled'
  qrcodePng?: string
  qrcodeUrl?: string
  appId?: string
  ownerOpenId?: string
  error?: string
  createdAt: string
}

export interface FeishuAppDTO {
  /** 掩码 appId（cli_a****z9k2；完整凭证不出网） */
  appId: string
  ownerOpenId?: string
  name?: string
  addedAt: string
  hasSecret: boolean
  assistantLine?: { conversationId: string }
}

export function startFeishuLogin(name?: string): Promise<FeishuLoginSessionDTO> {
  return request('/feishu/login', { method: 'POST', ...(name && { body: JSON.stringify({ name }) }) })
}

export function getFeishuLogin(id: string): Promise<FeishuLoginSessionDTO> {
  return request(`/feishu/login/${id}`)
}

export function cancelFeishuLogin(id: string): Promise<{ ok: boolean }> {
  return request(`/feishu/login/${id}/cancel`, { method: 'POST' })
}

export function listFeishuApps(): Promise<FeishuAppDTO[]> {
  return request('/feishu/apps')
}

export function deleteFeishuApp(appId: string): Promise<{ ok: boolean }> {
  return request(`/feishu/apps/${appId}`, { method: 'DELETE' })
}

export function getWeixinLogin(id: string): Promise<WeixinLoginSessionDTO> {
  return request(`/weixin/login/${id}`)
}

export function cancelWeixinLogin(id: string): Promise<{ status: string }> {
  return request(`/weixin/login/${id}/cancel`, { method: 'POST' })
}

export function listWeixinAccounts(): Promise<WeixinAccountDTO[]> {
  return request('/weixin/accounts')
}

/** 扫码登录后按名建助理线（名字必填）。userName 可选——扫码人自报称呼，存 connection.metadata */
export function provisionWeixinAssistantLine(accountId: string, name: string, userName?: string): Promise<{ conversationId: string; title: string }> {
  return request(`/weixin/accounts/${accountId}/assistant-line`, { method: 'POST', body: JSON.stringify({ name, ...(userName ? { userName } : {}) }) })
}

/** 存量线补/改称呼（空串 = 清除，维持裸 ID 展示） */
export function updateWeixinUserName(accountId: string, userName: string): Promise<{ userName?: string }> {
  return request(`/weixin/accounts/${accountId}/user-name`, { method: 'PATCH', body: JSON.stringify({ userName }) })
}

export function deleteWeixinAccount(id: string): Promise<{ status: string }> {
  return request(`/weixin/accounts/${id}`, { method: 'DELETE' })
}

// ── RHI 健康面板（增补 trends）──
// DTO 单一真相源收口到 @contract/api/rhi——以下均为契约层 re-export
export type {
  RhiSignalDTO,
  RhiSignalEvidenceDetailDTO,
  RhiSignalEvidenceDetailCommitsDTO,
  RhiOverviewDTO,
  RhiTrendPointDTO,
  RhiTrendsDTO,
  RhiTrendsDistributionsDTO,
  RhiChainDTO,
  RhiChainCommitLiteDTO,
  RhiChainDetailDTO,
  RhiChainDetailCommitDTO,
} from '@contract/api/rhi'
import type { RhiSignalDTO, RhiOverviewDTO, RhiChainDTO, RhiChainDetailDTO, RhiTrendsDTO } from '@contract/api/rhi'

export function getRhiOverview(signal?: AbortSignal): Promise<RhiOverviewDTO> {
  return request('/health/overview', { signal })
}

export function getRhiSignals(status = 'open', signal?: AbortSignal): Promise<{ signals: RhiSignalDTO[]; count: number }> {
  return request(`/health/signals?status=${encodeURIComponent(status)}`, { signal })
}

export function getRhiChains(signal?: AbortSignal): Promise<{ chains: RhiChainDTO[]; stateCounts: Record<string, number>; total: number; fanInExcludedFiles: Array<{ file: string; fanIn: number }> }> {
  return request('/health/chains', { signal })
}

/** 链详情（全类型 commit 序列——泳道时间线/链详情抽屉数据源） */
export function getRhiChainDetail(featureId: string, signal?: AbortSignal): Promise<{ chain: RhiChainDetailDTO }> {
  return request(`/health/chains/${encodeURIComponent(featureId)}`, { signal })
}

export function getRhiTrends(days = 30, signal?: AbortSignal): Promise<RhiTrendsDTO> {
  return request(`/health/trends?days=${days}`, { signal })
}

/** 扫描失败时后端返回 500，request() 抛 ApiError——响应体不再有 ok:false 分支 */
export function triggerRhiScan(): Promise<{ result: Record<string, unknown> }> {
  return request('/health/scan', { method: 'POST' })
}

/** 面板处置队列写路径（与 agent 工具 triage_signal 共享 repo.triage() 单一方法） */
export function triageRhiSignal(
  id: number,
  body: { action: 'bind_issue' | 'in_progress' | 'dismiss'; issueNumber?: number; note?: string },
): Promise<{ ok: boolean; record: RhiSignalDTO }> {
  return request(`/health/signals/${id}/triage`, { method: 'POST', body: JSON.stringify(body) })
}

export interface RhiCostOutputTrendPointDTO {
  date: string
  totalTokens: number
  callCount: number
  errorCalls: number
  cacheHitRate: number
  messageCount: number
}

/** per-model 汇总（面板主维度） */
export interface RhiModelUsageDTO {
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  callCount: number
  errorCalls: number
  cacheHitRate: number
}

/** 单次问答均值（per-model + _total） */
export interface RhiInvokeStatsDTO {
  model: string
  invokeCount: number
  avgToolCalls: number
  avgDurationSec: number
  avgInputTokens: number | null
  avgOutputTokens: number | null
}

export interface RhiCostOutputOtterDTO {
  otterId: string
  otterName: string
  otterType: string
  totalTokens: number
  costTotal: number
  callCount: number
  cacheHitRate: number
  messageCount: number
  models: Array<{ model: string; totalTokens: number; costTotal: number }>
}

export interface RhiCostOutputDTO {
  days: number
  series: RhiCostOutputTrendPointDTO[]
  models: RhiModelUsageDTO[]
  invokeStats: RhiInvokeStatsDTO[]
  otters: RhiCostOutputOtterDTO[]
  totals: {
    totalTokens: number
    callCount: number
    errorCalls: number
    messageCount: number
    otterCount: number
    dispatchCount: number
  }
  latestSnapshotDate: string | null
}

export function getRhiCostOutput(days = 30, includeAllOtters = false, signal?: AbortSignal): Promise<RhiCostOutputDTO> {
  return request(`/health/cost-output?days=${days}&includeAllOtters=${includeAllOtters}`, { signal })
}

// ─── 工作账本 + 模型效率 ───

/** 工作账本：token 四分量汇总 */
export interface WorkTokenSummaryDTO {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
}

/** 检视轮次；新数据由 reviewer 完成 yield 自动留痕 */
export interface WorkReviewRoundDTO {
  roundNo: number
  reviewerOtterId: string
  state: 'reviewing' | 'awaiting-fix' | 'delta-review' | 'passed' | 'open-unknown' | 'completed'
  startedInvokeId?: string | null
  deltaInvokeId?: string | null
  startedAt?: string | null
  deltaAt?: string | null
  passedAt?: string | null
  completedInvokeId?: string | null
  completedAt?: string | null
}

export interface WorkReportItemDTO {
  workId: string
  title: string
  status: 'active' | 'delivered' | 'merged' | 'closed' | 'cancelled'
  originKind: 'feature' | 'matter' | 'manual' | 'inferred-historical'
  originId: string | null
  evidenceQuality: 'tracked' | 'historical-partial'
  createdAt: string
  closedAt: string | null
  tokens: WorkTokenSummaryDTO
  participants: Array<{ otterId: string }>
  reviewRounds: WorkReviewRoundDTO[]
  roundsRecorded: boolean
  invokeCount: number
}

export interface WorkLedgerDTO {
  works: WorkReportItemDTO[]
  attributionCoverage: number | null
  unassigned: {
    invokeCount: number
    tokens: WorkTokenSummaryDTO
    unboundTraceCount: number
    noTraceCount: number
  }
  usageGapInvokeCount: number
  pricingAvailable: boolean
}

export interface WorkDetailDTO {
  work: {
    id: string
    title: string
    originKind: WorkReportItemDTO['originKind']
    originId: string | null
    status: WorkReportItemDTO['status']
    evidenceQuality: WorkReportItemDTO['evidenceQuality']
    createdAt: string
    closedAt: string | null
    reviewRounds: WorkReviewRoundDTO[]
  }
  tokens: WorkTokenSummaryDTO
  participants: Array<{ otterId: string; invokeCount: number }>
  traces: Array<{ traceId: string; boundAt: string; boundVia: string }>
  invokeEvidence: Array<{
    invokeId: string
    otterId: string
    conversationId: string
    startedAt: string
    tokens: WorkTokenSummaryDTO
    hasUsage: boolean
  }>
  /** 复审 证据截断数（超 evidenceLimit 未显示的条数；0 = 无截断） */
  truncatedCount: number
  /** 复审 全部 invoke 数（与列表口径同源） */
  totalInvokeCount: number
  /** 复审 per-work usage 缺口数（四分量全 null——与真实零区分） */
  usageGapCount: number
  pricingAvailable: boolean
}

export interface ModelEfficiencyCellDTO {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheHitRate: number | null
  callCount: number
  errorCalls: number
}

export interface ModelEfficiencyDTO {
  timezone: 'Asia/Shanghai'
  windows: {
    day: { start: string; end: string }
    week: { start: string; end: string }
    month: { start: string; end: string }
  }
  rows: Array<{
    provider: string
    model: string
    day: ModelEfficiencyCellDTO | null
    week: ModelEfficiencyCellDTO | null
    month: ModelEfficiencyCellDTO | null
  }>
  totals: { day: ModelEfficiencyCellDTO | null; week: ModelEfficiencyCellDTO | null; month: ModelEfficiencyCellDTO | null }
  snapshotDays: number
}

export function getWorkLedger(signal?: AbortSignal): Promise<WorkLedgerDTO> {
  return request('/health/work-ledger', { signal })
}

export function getWorkDetail(workId: string, signal?: AbortSignal): Promise<WorkDetailDTO> {
  return request(`/health/work-ledger/${encodeURIComponent(workId)}`, { signal })
}

export function getModelEfficiency(signal?: AbortSignal): Promise<ModelEfficiencyDTO> {
  return request('/health/model-efficiency', { signal })
}

/** 健康评分 DTO（GET /api/health/score，PR2）*/
export interface RhiScoreDimensionDTO {
  dimension: 'D1' | 'D2' | 'D3' | 'D4' | 'D5'
  name: string
  score: number | null
  status: 'green' | 'yellow' | 'red' | null
}

export interface RhiScoreDTO {
  available: boolean
  snapshotDate: string | null
  overall: number | null
  overallStatus: 'green' | 'yellow' | 'red' | null
  dimensions: RhiScoreDimensionDTO[]
  /** 后端 TrendDirection：improving/stable/declining；不足 8 数据点为 null */
  trend: Partial<Record<string, 'improving' | 'stable' | 'declining' | null>>
  attribution: string | null
}

export function getRhiScore(signal?: AbortSignal): Promise<RhiScoreDTO> {
  return request('/health/score', { signal })
}

// ── 通道状态（统一 IM 页 + 真实健康状态）──

export interface ChannelStatusDTO {
  channelId: string;
  kind: "weixin" | "feishu" | (string & {});
  state: {
    kind: string;
    since: number;
    lastInboundAt?: number;
    degraded?: boolean;
    errmsg?: string;
    errorMsg?: string;
    nextRetryAt?: number;
    reason?: string;
    /** 连续重连次数（飞书长连接 error_backoff 时携带，成功归零） */
    reconnectAttempts?: number;
  };
  account?: { id: string; nickname?: string };
  /** 掩码后的飞书 app_id（凭证确认用，形如 cli_a****z9k2） */
  appIdMasked?: string;
}

export interface ChannelStatusResponseDTO {
  channels: ChannelStatusDTO[];
}

export function getChannelStatus(): Promise<ChannelStatusResponseDTO> {
  return request('/channels/status')
}

// ── 活动页三域台账（全只读）──

/** healing 事件列表（status 默认 open） */
export function getActivityHealing(params?: { status?: string; errorType?: string; conversationId?: string; limit?: number }, signal?: AbortSignal): Promise<HealingEventsResponseDTO> {
  const q = new URLSearchParams()
  if (params?.status) q.set('status', params.status)
  if (params?.errorType) q.set('errorType', params.errorType)
  if (params?.conversationId) q.set('conversationId', params.conversationId)
  if (params?.limit) q.set('limit', String(params.limit))
  const qs = q.toString()
  return request(`/activity/healing${qs ? `?${qs}` : ''}`, { signal })
}

/** 獭间信号列表 */
export function getActivitySignals(params?: { status?: string; type?: string; limit?: number }, signal?: AbortSignal): Promise<SignalEventsResponseDTO> {
  const q = new URLSearchParams()
  if (params?.status) q.set('status', params.status)
  if (params?.type) q.set('type', params.type)
  if (params?.limit) q.set('limit', String(params.limit))
  const qs = q.toString()
  return request(`/activity/signals${qs ? `?${qs}` : ''}`, { signal })
}

/** 派工台账列表 */
export function getActivityDispatch(params?: { conversationId?: string; status?: string; limit?: number }, signal?: AbortSignal): Promise<DispatchRecordsResponseDTO> {
  const q = new URLSearchParams()
  if (params?.conversationId) q.set('conversationId', params.conversationId)
  if (params?.status) q.set('status', params.status)
  if (params?.limit) q.set('limit', String(params.limit))
  const qs = q.toString()
  return request(`/activity/dispatch${qs ? `?${qs}` : ''}`, { signal })
}

// ── Quota（三家控制台余量统一展示，纯展示不进观测） ──



export function readReplies<T>(conversationId: string, query: Record<string, string>, signal: AbortSignal): Promise<T> {
  return request(`/conversations/${encodeURIComponent(conversationId)}/reply-reader?${new URLSearchParams(query)}`, { signal })
}

// ───────────────────────────── RSI v1 软指标观察面板（F20261228rsipn，独立 /api/rsi/* 命名空间） ─────────────────────────────

export type RsiMetricId = 'Q1' | 'Q2' | 'Q3' | 'Q4' | 'Q5' | 'Q6' | 'Q7' | 'Q8' | 'Q9' | 'Q10' | 'Q11' | 'Q12'
export type RsiLevel = 'red' | 'orange' | 'yellow' | 'blue' | 'green' | 'unknown'
export type RsiQuality = 'ok' | 'partial' | 'stale' | 'unavailable' | 'insufficient'
export type RsiGroup = 'A' | 'B' | 'C' | 'D'

export interface RsiMetricResult {
  id: RsiMetricId
  group: RsiGroup
  title: string
  summary: string
  primaryValue: string
  primaryNumber: number
  trendKind: 'line' | 'none'
  unit: string
  level: RsiLevel
  quality: RsiQuality
  denominator: number
  denominatorUnit: string
  denominatorDetail: string
  collectedAt: string
  codeRef: string
  refName: string
  reason?: string
  highlights: string[]
  details: Record<string, unknown>
  dataTimestamp?: string
}

export interface RsiBaselineInfo {
  worktreeHead: string
  originMain: string
  headBehindOriginMain: number
  headAheadOriginMain: number
  checkedAt: string
}

export interface RsiSnapshot {
  version: 1
  collectedAt: string
  codeRefWorktree: string
  codeRefOriginMain: string
  meta: {
    collectedAt: string
    codeRefWorktree: string
    codeRefOriginMain: string
    headBehindOriginMain: number
    headAheadOriginMain: number
    durationMs: number
  }
  metrics: Record<RsiMetricId, RsiMetricResult>
}

export interface RsiOverviewResponse {
  status: 'ready' | 'collecting'
  message?: string
  scanning: boolean
  baseline: RsiBaselineInfo | null
  snapshot: RsiSnapshot | null
  levelCounts: Record<RsiLevel, number>
  okCount: number
}

export interface RsiHistoryPoint {
  collectedAt: string
  values: Partial<Record<RsiMetricId, number>>
}

export interface RsiHistoryResponse {
  days: number
  pointCount: number
  points: RsiHistoryPoint[]
}

export interface RsiDetailResponse {
  metric: RsiMetricResult | null
  collectedAt: string | null
  history: Array<{ collectedAt: string; value: number }>
}

export async function fetchRsiOverview(): Promise<RsiOverviewResponse> {
  return request<RsiOverviewResponse>('/rsi/overview')
}

export async function fetchRsiHistory(days = 7): Promise<RsiHistoryResponse> {
  return request<RsiHistoryResponse>(`/rsi/history?days=${encodeURIComponent(String(days))}`)
}

export async function fetchRsiDetail(metric: RsiMetricId): Promise<RsiDetailResponse> {
  return request<RsiDetailResponse>(`/rsi/detail?metric=${encodeURIComponent(metric)}`)
}

export type RsiScanResponse =
  | { ok: true; started: boolean; scanning: boolean; collectedAt?: string }

export async function triggerRsiScan(wait = false): Promise<RsiScanResponse> {
  return request<RsiScanResponse>(`/rsi/scan${wait ? '?wait=1' : ''}`, { method: 'POST' })
}
