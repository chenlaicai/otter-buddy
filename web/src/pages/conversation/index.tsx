import type { ReplyOriginDTO } from "@contract/api/entry"
import { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { PanelLeft, PanelRight } from 'lucide-react'

import type { LocalOtter, LocalConversation, LocalMessage, LocalLinkedResource, LocalOtterSession, LocalScheduledTask, LocalAttachment } from '../../lib/mappers'

import { mapOtterDTO, mapConversationDTO, mapEntryDTO, mapLinkedResourceDTO, mapSessionDTO, mapParticipantDTO } from '../../lib/mappers'
import { isInFlight, upsertMessage, upsertUserEntryMessage, insertBySeq, upsertTerminalMessage, insertCenteredByTs, mergeMessages, settleInvokeToTerminal, rollbackOptimisticAbort } from '../../lib/message-stream'
import { applyInvokeStart, applyInvokeEnd, applyInvokeTick, mergeInvokesFromServer, conversationInvokes, updateInvokeViews, type InvokeStates, type InvokeViews } from '../../lib/invoke-tracker'
import { MessageBatcher } from '../../lib/batch-update'
import { nowTs } from '../../lib/utils'
import { showToast } from '../../components/Toast'
import { LeftPanel } from './LeftPanel'
import { ChatView } from './ChatView'
import { RightPanel } from './RightPanel'
import { ConversationModals, type ModalState, type CreateOtterFormValue } from './Modals'
import { setOtterAvatarOverride } from '../../lib/otter-avatars'
import { mergeOttersIfChanged } from '../../lib/shallow-equal-otters'
import { useMediaQuery } from '../../hooks/use-media-query'
import { useConversationListPolling } from '../../hooks/use-conversation-list-polling'
import { ScheduledTaskModal } from './ScheduledTaskModal'
import { ExecutionHistoryModal } from './ExecutionHistoryModal'
import { SessionModal, type SessionLiveItem } from './SessionModal'
import { useScheduledTasks } from './hooks/useScheduledTasks'
import { useCardBridge } from './hooks/useCardBridge'
import * as api from '../../api/client'
import { ApiError, InvokeAbortError } from '../../api/client'
import { consumeSSE } from '../../api/sse'

async function loadInitialData(): Promise<{
  conversations: LocalConversation[]
}> {
  // listConversations 返回 { items, total }（分组分页）；
  // 首屏全量拉 active（IM 助理组 + 置顶区数据源；普通区由 LeftPanel 内部分页自拉）
  const { items } = await api.listConversations({ limit: 500 })
  return { conversations: items.map(mapConversationDTO) }
}

export default function ConversationPage() {
  const { id: urlConvId } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [conversations, setConversations] = useState<LocalConversation[]>([])
  /** activeId 直接从路由参数派生——SPA 下切换对话只变 urlConvId，
   *  不再经由 useState 中转（旧链路每次切换重跑 loadInitialData 全量重拉列表+设置）。
   *  深链接指向不存在对话时，mount 初始化 effect 会 navigate(replace) 兑底为列表首个。 */
  const activeId = urlConvId ?? null
  /** 判定换轨：activeId 镜像 ref——focus/visibilitychange 监听器闭包读最新值 */
  const activeIdRef = useRef<string | null>(null)
  useEffect(() => { activeIdRef.current = activeId }, [activeId])
  const [allMessages, setAllMessages] = useState<Record<string, LocalMessage[]>>({})
  const [invokeViews, setInvokeViews] = useState<InvokeViews>({ byOtter: {}, byConversation: {} })
  const invokeStates = invokeViews.byOtter
  const activeInvokes = conversationInvokes(invokeViews, activeId)
  const runningInvokes = useMemo(() => Object.values(activeInvokes).filter(invoke => invoke.status === 'running'), [activeInvokes])
  const [allOtters, setAllOtters] = useState<Record<string, LocalOtter[]>>({})
  const [sessions, setSessions] = useState<Record<string, LocalOtterSession[]>>({})
  const [allLinkedRes, setAllLinkedRes] = useState<Record<string, LocalLinkedResource[]>>({})
  const [modal, setModal] = useState<ModalState>({ type: 'none' })
  const [pageState, setPageState] = useState<'normal' | 'empty' | 'loading' | 'error' | 'no-llm'>('loading')
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; cid: string } | null>(null)

  /** 响应式断点——lg(1024px) 以上三栏全开；md(768px) 以上左栏常驻。
   *  窄屏时面板抽屉化（悬浮不挤压聊天区），按钮切换展开。 */
  const isLgUp = useMediaQuery('(min-width: 1024px)')
  const isMdUp = useMediaQuery('(min-width: 768px)')
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false)
  const [rightDrawerOpen, setRightDrawerOpen] = useState(false)
  /** 跨回宽屏断点时复位抽屉状态（避免 resize 后按钮 aria-expanded 与实际不符） */
  useEffect(() => {
    if (isMdUp) setLeftDrawerOpen(false)
    if (isLgUp) setRightDrawerOpen(false)
  }, [isLgUp, isMdUp])

  // 滚动状态（更名 pinRef——语义从几何快照升级为 scroll-pin 状态机的贴底跟随标志）
  const pinRef = useRef(true)
  const [newMessagesCount, setNewMessagesCount] = useState(0)
  // 双向分页状态
  const [hasMoreBefore, setHasMoreBefore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  /** loadMoreBefore 失败态——之前 catch 只 console.error，
   *  加载历史失败（网络断/服务端错/游标失效）用户零感知；错误态驱动按钮反馈 + 重试入口 */
  const [loadMoreError, setLoadMoreError] = useState(false)
  const loadingMoreRef = useRef(false)
  // 未读状态
  const [, setUnreadState] = useState<{ lastReadSeq: number; unreadCount: number; firstUnreadMessageId: string | null; firstUnreadSeq: number | null } | null>(null)
  const [unreadSeparatorSeq, setUnreadSeparatorSeq] = useState<number | null>(null)
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null)
  /** 用户在设置中配置的称呼，用于消息气泡旁的名称显示 */
  const [userName, setUserName] = useState('')
  /** 判定换轨：已读 ack 防抖 ref（打开/聚焦/聚焦期新消息到达共用）。
   * 「底部即已读」与「滚到底已读」机制已退役——已读判定输入
   *  从滚动几何换轨为会话状态（打开+聚焦，Slack/Discord 同型）：
   *  · 会话打开即 ack（loadConversationDetail 成功后）
   *  · 窗口聚焦/切回可见即 ack（focus + visibilitychange）
   *  · 聚焦期间新消息到达即 ack（activeMessages.length effect）
   *  滚动信息只服务视觉（自动滚底门控/未读分隔线定位），不再进已读判定。 */
  const ackReadDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** abort toast 同步去重（第三轮检视 S-1）：发送流与常驻通道共享广播总线，
   *  message.aborted 会双通道投递；不能用 updater 闭包标志——React 有 pending update 时
   *  updater 延迟执行，同步读取恒为 false（零 toast）。ref Set 绕开调度时序 */
  const abortNotifiedRef = useRef<Set<string>>(new Set())
  const allMessagesRef = useRef<Record<string, LocalMessage[]>>({})
  // 同步 allMessages 到 ref，供回调函数读取（解除闭包依赖）
  useEffect(() => {
    allMessagesRef.current = allMessages
  }, [allMessages])
  /** invokeViews / otters 镜像 ref——SSE handler 闭包读最新值
   *  （handler 在 activeId effect 内创建，若直接读 state 会闭包性过期） */
  const invokeViewsRef = useRef(invokeViews)
  useEffect(() => { invokeViewsRef.current = invokeViews }, [invokeViews])
  const ottersRef = useRef<Record<string, LocalOtter[]>>({})
  useEffect(() => { ottersRef.current = allOtters }, [allOtters])
  useEffect(() => () => {
    if (ackReadDebounceRef.current) clearTimeout(ackReadDebounceRef.current)
  }, [])

  /** 判定换轨：已读统一 ack 函数——会话状态（打开/聚焦/聚焦期新消息到达）
   *  触发，不依赖滚动几何。fire-and-forget；服务端 MAX 钐制游标只进不退；
   *  游标越过 invoke_start/invoke_end/yield 安全（未读统计口径只数 speak/system）。
   *  msgsOverride：打开路径刚拉到的新 msgs 直通（setState 异步，ref 尚未同步，读旧值会 ack 到过期 seq）。 */
  const ackActiveRead = useCallback((convId: string, msgsOverride?: LocalMessage[]) => {
    const msgs = msgsOverride ?? allMessagesRef.current[convId] ?? []
    const realMsgs = msgs.filter(m => !m.id.startsWith('tmp-') && !m.id.startsWith('err-') && m.seq != null)
    if (realMsgs.length === 0) return
    const maxSeq = Math.max(...realMsgs.map(m => m.seq!))
    api.markRead(convId, maxSeq).catch(() => {})
  }, [])

  // 批量更新机制：50ms 窗口内的 SSE 事件合并为一次 setAllMessages，减少消息列表重渲染
  // 选择依据：≥16ms 保证至少一帧合并，≤100ms 保证流式体感（人类感知延迟阈值约 100ms）
  // 50ms 是平衡点：既减少重渲染频率，又不明显影响流式文本的实时感
  // 改为 MessageBatcher 暂存副本链式执行——旧实现在 setState updater 内
  // 执行业务 updater 且返回 prev，窗口内后续 updater 读到的是原始列表，中间更新丢失
  // 三轮：materialize 在 setState 函数式 updater 内调用（prev=队列最新值），
  // 消除 allMessagesRef 镜像在 commit→passive-effect 间隙的引用比较盲区
  const BATCH_WINDOW_MS = 50
  const batcher = useMemo(() => new MessageBatcher({
    windowMs: BATCH_WINDOW_MS,
    getBase: (convId) => allMessagesRef.current[convId] ?? [],
    apply: (updates) => {
      setAllMessages(prev => {
        let next: Record<string, LocalMessage[]> | null = null
        for (const [convId, materialize] of updates) {
          const result = materialize(prev[convId])
          if (result === prev[convId]) continue
          next = next ?? { ...prev }
          next[convId] = result
        }
        return next ?? prev
      })
    },
  }), [])
  useEffect(() => () => {
    batcher.dispose()
  }, [batcher])
  const batchUpdateMessages = useCallback((convId: string, updater: (prev: LocalMessage[]) => LocalMessage[]) => {
    batcher.update(convId, updater)
  }, [batcher])

  // urlConvId 现在由 React Router useParams 提供

  // 定时任务状态
  const [scheduledTaskModal, setScheduledTaskModal] = useState<{
    type: 'none' | 'create' | 'edit'
    task?: LocalScheduledTask
  }>({ type: 'none' })
  const [executionHistoryTaskId, setExecutionHistoryTaskId] = useState<string | null>(null)
  /** Session 弹窗（点击獭头像弹出，展示该獭 invoke 历史与流式过程） */
  const [sessionModalOtter, setSessionModalOtter] = useState<LocalOtter | null>(null)
  /** Session 弹窗实时事件通道（事件驱动，无定时器）。
   *  SSE invoke.event 落进 buffer（不直接 setState——避免无关事件驱动主界面 re-render）；
   *  SessionModal 挂载时拉空 buffer 并注册 onChange 订阅后续增量。
   *  invoke.end 到达即 flush（防事件乱序覆盖终态前最后几帧） */
  const sessionLiveEvents = useRef<SessionLiveItem[]>([])
  const sessionLiveListeners = useRef(new Set<(e: SessionLiveItem) => void>())
  /** SSE 连接状态（弹窗断连提示数据源） */
  const sseConnectedRef = useRef(true)
  /** 参与者占位 upsert（fill-only 幂等）：SSE 事件驱动，浅比较保引用。
   * 历史：曾按「弹窗期攒队列、关窗 flush」延迟执行（防 scrim 采样闪烁）；
   * 改内容自模糊语义后冻结失去服务对象，拆冻结链恢复直行 */
  const upsertOtterIfAbsent = useCallback((otterId: string, otterName?: string, convId?: string, identity?: { type?: string | null; color?: string | null }) => {
    const apply = (prev: Record<string, LocalOtter[]>) => {
      const cid = convId || activeId
      if (!cid || !otterId) return prev
      const convOtters = prev[cid] || []
      if (convOtters.some(o => o.id === otterId)) return prev
      // 占位身份用事件携带的 otterType/otterColor（不再硬编码 'small'；
      //  事件字段缺席时回退 small + color undefined，resolveOtterVisual 展示回退承接）
      const newOtter: LocalOtter = { id: otterId, name: otterName || '', type: (identity?.type === 'big' ? 'big' : 'small') as 'big' | 'small', ...(identity?.color != null && { color: identity.color }), createdAt: '' }
      return { ...prev, [cid]: [...convOtters, newOtter] }
    }
    setAllOtters(apply)
  }, [activeId])


  // 定时任务 Hook
  const {
    tasks: scheduledTasks,
    loading: scheduledTasksLoading,
    toggleStatus: toggleScheduledTaskStatus,
    create: createScheduledTask,
    update: updateScheduledTask,
    remove: deleteScheduledTask,
    trigger: triggerScheduledTask,
  } = useScheduledTasks(activeId)

  /** SSE 断连重连后补偿拉取 invoke 状态——重连窗口内丢失的 invoke.end
   *  会导致右栏永久卡在「运行中」。合并逻辑提取为纯函数 mergeInvokesFromServer（invoke-tracker），
   *  幂等（无变更返回原引用）。
   * 兼作 loadConversationDetail 内联 listInvokes 失败时的重试兜底——
   * 门控与重试链退役——弱合并换轨后双拉无害化，防双拉补丁失去
   *  存在理由；对账统一走无门控的 syncInvokeStatesFromServer。 */
  /** （旧补丁退役）：统一拉取对账（原 syncInvokeStatesFromServer（带门控）+
   *  syncInvokeStatesOnReconnect（无门控）双函数收敛为单函数，无门控）。
   *  缓存模型下 mergeInvokesFromServer 幂等，任何时机重复拉取都安全；历史上为防
   *  初始双拉设的 invokeStatesLoadedRef 门控已退役（弱合并退役后双拉无害，门控失去
   * 存在理由）。曾因门控错误覆盖补偿路径引入回归，拆双函数过渡，本阶段收敛。 */
  const syncInvokeStatesFromServer = useCallback(async (convId: string) => {
    try {
      const resp = await api.listInvokes(convId, { limit: 50 })
      setInvokeViews(prev => updateInvokeViews(prev, convId, states => mergeInvokesFromServer(states, resp.invokes)))
    } catch (err) {
      console.error('[invokeStates] 拉取对账失败:', err)
    }
  }, [])

  /** listInvokes 重试兜底链的定时器句柄——
   *  切对话时清理，防滞后重试把旧会话 invoke 记录 merge 进新会话 invokeStates（同 otterId 跨会话可见）。 */
  const invokeRetryTimersRef = useRef<ReturnType<typeof setTimeout>[]>([])

  /** dissolve/create/restart 等参与者变更工具执行完成后刷新右栏参与者列表。
   * 原版走 SSE tool.result 钩子；后 tool.result 停发 SSE（仅落 invoke_events），
   *  改为在常驻通道 invoke.event（tool_result 类）里按 payload.name 触发本函数。 */
  const refreshParticipantsAfterDissolve = useCallback((toolName: string) => {
    if (!activeId) return
    if (!['dissolve_otter', 'create_otter', 'restart_otter'].includes(toolName)) return
    api.getParticipants(activeId).then(participants => {
      const apply = (prev: Record<string, LocalOtter[]>) =>
        mergeOttersIfChanged(prev, activeId, participants.map(p => mapParticipantDTO(p)))
      setAllOtters(apply)
    }).catch(err => console.error('Failed to refresh participants after dissolve:', err))
  }, [activeId])

  useEffect(() => {
    // mount-only 初始化——拉列表 + 设置 + 首次 pageState 判定。
    // 旧代码依赖 [urlConvId]，SPA 下每次切换对话都会重跑（全量重拉列表+设置）；
    // 列表新鲜度由 useConversationListPolling 的 5s 轮询保障，切换无需重拉。
    let disposed = false
    loadInitialData()
      .then(({ conversations: convs }) => {
        if (disposed) return
        setConversations(convs)
        if (convs.length > 0) {
          // 深链接指向不存在/已删除的对话：URL 替换为列表首个（可刷新可分享，视图一致）。
          // 注：不 early-return——pageState 判定不依赖 navigate 完成，否则卡在 loading 态
          if (urlConvId && !convs.some(c => c.id === urlConvId)) {
            navigate(`/conversation/${convs[0]!.id}`, { replace: true })
          }
          setPageState('normal')
        } else {
          setPageState('empty')
        }
      })
      .catch(() => { if (!disposed) setPageState('error') })

    // 获取用户设置（用于消息气泡旁的名称显示）——mount 一次即可
    api.getSettings()
      .then(s => { if (!disposed) setUserName(s.userName ?? '') })
      .catch(() => console.warn('[ConversationPage] Failed to load userName setting'))
    return () => { disposed = true }
    // urlConvId 只在兑底分支读一次（首次 mount）；故意不进依赖——避免 SPA 切换对话重跑本 effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 活动状态轮询：每 5 秒刷新对话列表（仅在页面可见时）。
  // visibleIds 传入当前列表 id 集合——分页追加的对话不被首屏轮询冲掉
  const visibleConvIds = useMemo(() => new Set(conversations.map(c => c.id)), [conversations])
  useConversationListPolling(pageState !== 'loading' && pageState !== 'error', setConversations, visibleConvIds)

  /** 「加载更多」机制退役——分组分页由 LeftPanel 内部管理（每页 20 条页码跳转） */
  /** 过程明细开关（内存态——刷新回默认关闭；不持久化偏好） */
  const [showProcessDetail, setShowProcessDetail] = useState(false)

  const loadConversationDetail = useCallback(async (convId: string) => {
    // 切对话时清理上一会话未触发的重试定时器（防旧会话 invoke 状态滞后写进新会话）
    invokeRetryTimersRef.current.forEach(clearTimeout)
    invokeRetryTimersRef.current = []
    try {
      // 彻底切换：时间线唯一数据源 = entries（messages 渲染路径退役）
      // listInvokes 从依赖链拆出并行发——原实现排在 Promise.all 之后，
      // listEntries/participants 慢时右栏状态恢复被拖住；且 .catch(() => null) 静默吞失败，
      // 切对话发现右栏状态错、手动刷新才恢复（入口 A）。
      const invokesPromise = api.listInvokes(convId, { limit: 50 })
      const [entriesResp, keyInfo, participants] = await Promise.all([
        // 开关打开时批量投影工具调用明细（includeEvents=true）
        showProcessDetail ? api.listEntriesWithEvents(convId, 50) : api.listEntries(convId, 50),
        api.getKeyResources(convId),
        api.getParticipants(convId),
      ])
      // 未读状态独立加载，失败不阻塞会话展示（降级为无未读）
      const unread = await api.getUnreadState(convId).catch(() => ({
        lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null,
      }))
      // entries 全量映射（ASC；单一 sequenceNum 排序天然单调——跨表排序问题消失）
      const msgs = entriesResp.entries.map(mapEntryDTO)
      /** test17：刷新恢复 invokeStates——右栏中断/重试按钮依赖该獭最新 invoke 状态。
       * 缓存模型换轨——内联恢复改用 mergeInvokesFromServer（同獭
       *  startedAt 最新者胜，服务端可覆盖本地旧状态）。旧「本地已有即 continue」弱合并退役：
       *  SPA 切对话组件不卸载、invokeStates 不清空，旧实现把服务端正确状态原样丢弃，
       *  是右栏卡「运行中」直到手动刷新的根因（listInvokes 200 但 UI 不修）。 */
      try {
        const invokesResp = await invokesPromise
        setInvokeViews(prev => updateInvokeViews(prev, convId, states => mergeInvokesFromServer(states, invokesResp.invokes)))
      } catch {
        // 重试链降级——双次延迟重试（600ms/2500ms）降为单次 600ms；
        // 2500ms 二次重试退役（60s 周期对账 + focus/导航读点已是更强兑底，短链无增量价值）。
        // 定时器句柄入 ref，切对话时清理（防旧会话状态滞后写进新会话）。
        console.warn('[invokeStates] 初始拉取失败，600ms 后重试:', convId)
        invokeRetryTimersRef.current.push(setTimeout(() => { void syncInvokeStatesFromServer(convId) }, 600))
      }
      setHasMoreBefore(entriesResp.hasMore)
      setUnreadState(unread)
      // 判定换轨：打开会话即 ack（Slack/Discord 同型语义）——取代旧
      // 「首次访问初始化已读」条件路径；未读分隔线仍在（视觉定位用），红点即时消散
      ackActiveRead(convId, msgs)
      setUnreadSeparatorSeq(null)
      // 未读定位：第一条未读条目
      if (unread.firstUnreadSeq != null) {
        setUnreadSeparatorSeq(unread.firstUnreadSeq)
      }
      setAllMessages(prev => ({
        ...prev,
        [convId]: msgs,
      }))
      setAllLinkedRes(prev => ({
        ...prev,
        [convId]: keyInfo.resources.map(mapLinkedResourceDTO),
      }))
      // 更新 allOtters，按对话存储（浅比较保引用，防轮询/重进对话时 hover 卡微闪）
      setAllOtters(prev => mergeOttersIfChanged(prev, convId, participants.map(p => mapParticipantDTO(p))))
    } catch (err) {
      console.error('Failed to load conversation detail:', err)
      showToast('加载对话详情失败', 'error')
    }
  }, [ackActiveRead, syncInvokeStatesFromServer, showProcessDetail])

  /** 静默刷新消息列表（轮询/对账用，失败不打扰用户，下轮重试） */
  /** 增量刷新；重构：尾页快照 + mergeMessages 幂等合并。
   *  Why 弃用 after 游标（listEntriesAfter）：①游标取「列表末位带 seq 条目」——丢失条目
   *  seq 低于本地尾部时永久漏补（本案 15:55 speak seq=780 丢失后，15:56 yield 无 seq 居中
   *  条目先到，末位游标反指更早条目）；②列表非全局 seq 有序时末位非最大 seq 同样漏。
   *  尾页快照 + 幂等合并不依赖游标假设，低位缺口/乱序一概能补（同 id 幂等，窗口外终态
   *  允许丢弃——与整页重载同语义）。 */
  /**
   * （三轮上跳根治）：快照窗口对齐——刷新拉取的条目必须 ⊆ 当前已加载窗口 ∪ 新条目。
   * 旧版固定拉尾页 100 条：首屏只装 50 条的长会话，周期审计（60s）/焦点对账/SSE 重连补偿
   * 任一触发都会把窗口外的 50 条历史塞进列表（实测 sh +8817px、贴底用户被推离），
   * 且每分钟重复暴增——「历史对话更容易跳」的根因。
   * 修复：after=oldest 游标升序拉取（listEntriesAfter）——拉已加载窗口头部之后的全部条目
   * （窗口内状态更新 + 新条目），快照下界 ≡ 已加载下界，永不引入窗口外历史。
   * Why after 而非历史弃用决策：F20260921 弃的是「末位游标」（列表尾部 seq——低位缺口时反指
   * 更早条目漏补）；头部游标无此问题——窗口内条目已在本地，低位缺口不存在，新条目 seq 恒 > oldest。
   * 边界：①游标取首个非 tmp-/err- 真实条目（乐观条目无后端 seq，查不到会 fail-closed 返空，
   * 刷新退化但无害）；②oldest 后超 200 条（断连数小时后首刷等极端态）：ASC+LIMIT 截断的是
   * 最新端（检视 实锤：注释初版写的「尾部恒在快照内」方向反了）——循环翻页拉到尾，
   * 上限 5 轮（首请求 200 + 5 轮翻页，封顶 1200 条/6 请求）防失控：仍超限则放弃窗口对齐、
   * 使用已拉到的部分快照（保最旧侧 1200 条、丢最新端缺口——无额外请求，不存在回退拉取分支；
   * 最新端缺口无法自愈——游标恒锚窗口头，静止窗口下刷新恒返回同一 1200 条，SSE 只补
   * 断连后新产生的条目；补齐靠重进会话（首屏拉尾页盖住最新）或上翻扩窗（游标前移扩大
   * 可达范围））。
   * 进循环条件：游标后条目总数 > 200——与单轮增量无关。用户上翻 loadMoreBefore 扩窗后
   * （每批 50 条，起），窗口 >200 时每轮审计都会进循环（每轮 2+ 请求、O(窗口) 传输）——
   * 这是 after=oldest 设计的已知取舍（F20260921 末位游标低位缺口风险不可回退）。
   * in-flight 游标语义：tmp-/err- 乐观条目按 id 前缀排除、不作游标，但游标本身可以是
   * in-flight 状态的真实条目（如活跃獭正在流式的 speak 是窗口最旧真实条目时）——无 correctness
   * 问题：该条目在后端存在（sqlite-entry-repository getEntriesAfter 查得到），拉它之后的
   * 增量恰是所需；其自身状态收敛由 mergeMessages 保活逻辑承担（message-stream.ts isLocalOnly：
   * 快照未覆盖的 in-flight 保留）。 */
  const refreshMessages = useCallback(async (convId: string) => {
    try {
      const loaded = allMessagesRef.current[convId] || []
      const oldestId = loaded.find(m => !m.id.startsWith('tmp-') && !m.id.startsWith('err-'))?.id
      let resp = oldestId
        ? await api.listEntriesAfter(convId, oldestId, 200)
        : await api.listEntries(convId, 100)
      // 修复：hasMore=true 说明截断了最新端——游标推进到快照末位继续拉，直到取全或达上限。
      // 不能 fallback 尾页拉取（会放弃窗口对齐，极端场景窗口外暴增回归——本案要杀的形态）
      if (oldestId) {
        let pages = 0
        while (resp.hasMore && pages < 5) {
          const last = resp.entries[resp.entries.length - 1]
          if (!last?.id) break
          const next = await api.listEntriesAfter(convId, last.id, 200)
          resp = { entries: [...resp.entries, ...next.entries], hasMore: next.hasMore }
          pages++
        }
      }
      if (resp.entries.length > 0) {
        const snapshot = resp.entries.map(mapEntryDTO)
        /** delta D（检视獭-1292 三轮，同类回归修复）：合并计算全部
         *  移进函数式 updater——对 fresh prev（批队列最新值）重算，消除 stale-base
         *  clobber 竞态（SSE batcher 新消息先入队时，闭包 result 基于 allMessagesRef
         *  旧值算出，直写会覆盖丢新条目——本库 37.5s 静默丢失实证教训同型）。
         *  无变化 return prev（引用相等 bail out，零写入目标保留）；对比维度含 events
         *  （mergeMessages「保留 events 更长一方」的修复通路不被静默跳过）。 */
        setAllMessages(prev => {
          const before = prev[convId] || []
          const merged = mergeMessages(before, snapshot)
          /** delta A：回填 mergeMessages 丢弃的窗口外终态条目（翻页历史不清空） */
          const snapshotIds = new Set(snapshot.map(m => m.id))
          const keepOutside = before.filter(m =>
            !snapshotIds.has(m.id) && !m.id.startsWith('tmp-') && !m.id.startsWith('err-') && !isInFlight(m))
          let result = merged
          if (keepOutside.length > 0) {
            const mergedIds = new Set(merged.map(m => m.id))
            for (const m of keepOutside) {
              if (mergedIds.has(m.id)) continue
              result = insertBySeq(result, m)
            }
          }
          /** delta B：无实际变化返回 prev 原引用——React bail out，免全列表重渲染 */
          const changed = result.length !== before.length
            || result.some((m, i) => m.id !== before[i]?.id || m.status !== before[i]?.status
              || m.content !== before[i]?.content || m.events !== before[i]?.events
              || m.replyOrigin?.entryId !== before[i]?.replyOrigin?.entryId || m.replyOrigin?.kind !== before[i]?.replyOrigin?.kind)
          if (!changed) return prev
          return { ...prev, [convId]: result }
        })
        /** 判定换轨：拉到快照后，若对话处于打开且聚焦状态则 ack。
         *  ack 游标语义保守：基于快照实体（用户应读到的最新内容）取游标，
         *  不依赖 updater 内合并结果（setState 异步）。 */
        if (convId === activeIdRef.current && document.visibilityState === 'visible' && document.hasFocus()) {
          ackActiveRead(convId, snapshot)
        }
      }
    } catch (err) {
      console.error('Failed to refresh entries:', err)
    }
  }, [ackActiveRead])

  /** 判定换轨：窗口聚焦/切回可见时 ack（300ms 防抖，快速切换不抖）。
   *  document.hasFocus() 兼容 focus 事件与 visibilitychange 双通道；后台 tab 收到
   *  新消息不 ack（红点保留，切回时消散）。
   *  ack 前先 refreshMessages：失焦期间落库的新条目（SSE 未投递/断连）先拉进
   *  state 再 ack 到最新——否则 focus ack 只能到本地已知 seq，失焦期新消息红点
   *  会僵到下一轮数据到达（切回场景必现）。refreshMessages 内部拉到新条目后聚焦态
   *  会自行 ack，此处直接 ack 是竞态兑底（state 未更新前先用旧 maxSeq 发一次无害——MAX 钐制）。 */
  useEffect(() => {
    const ack = () => {
      if (!activeIdRef.current) return
      if (ackReadDebounceRef.current) clearTimeout(ackReadDebounceRef.current)
      ackReadDebounceRef.current = setTimeout(() => {
        const convId = activeIdRef.current
        if (convId && document.visibilityState === 'visible' && document.hasFocus()) {
          refreshMessages(convId)
          ackActiveRead(convId)
          /** 窗口聚焦/切回可见时同步对账右栏 invoke 状态——
           *  失焦/后台窗口期间的 invoke.end 可能因订阅断开丢失（无回放），切回时
           * 用权威数据拉齐（无门控对账；门控已随退役）。 */
          void syncInvokeStatesFromServer(convId)
        }
        ackReadDebounceRef.current = null
      }, 300)
    }
    window.addEventListener('focus', ack)
    document.addEventListener('visibilitychange', ack)
    return () => {
      window.removeEventListener('focus', ack)
      document.removeEventListener('visibilitychange', ack)
    }
  }, [ackActiveRead, refreshMessages, syncInvokeStatesFromServer])

  /** 点击"新消息 N 条"浮窗：滚动与置 pin 由 MessageList 内部完成（ref 直连，修复死按钮）；
   *  此处只清计数。旧 querySelector('[data-message-list]') 路径已删除（属性渲染端不存在） */
  const handleJumpToBottom = useCallback(() => {
    setNewMessagesCount(0)
  }, [])

  /** 回锚清零——floating→pinned 转换时清浮窗计数（转换时机
   *  =「新消息+视觉贴底」与显式动作，旧「滚回底部」路径已随「到底即回锚」机制移除）。
   *  修「计数僵死」：旧实现只有点浮窗/发言两个清零入口，均要求按钮可点；输入覆盖层
   * 遮挡按钮后清零路径全断——左栏红点已被聚焦 ack 消掉，
   *  浮窗仍挂“新消息 N 条”僵死。回锚=用户已在底部看到全部新消息，清零语义等同已读 */
  const handlePinnedToBottom = useCallback(() => {
    setNewMessagesCount(0)
  }, [])

  /** 彻底切换：向上加载更旧历史（entries before 游标） */
  const loadMoreBefore = useCallback(async () => {
    if (!activeId || loadingMoreRef.current || !hasMoreBefore) return
    const list = allMessagesRef.current[activeId] || []
    const oldest = list[0]
    if (!oldest?.id) return
    loadingMoreRef.current = true
    setLoadingMore(true)
    setLoadMoreError(false) // 开始加载即清错误态（重试语义——手动按钮点击即重试）
    try {
      // 每批 20→50 条（与 Telegram 一致：ChatActivity.java loadMessages 50 条/批；
      // 50 条 ≈ 2-3 屏，兼顾请求数与 prepend 高度稳定性）
      const resp = await api.listEntries(activeId, 50, oldest.id)
      if (resp.entries.length === 0) { setHasMoreBefore(false); return }
      const olderMsgs = resp.entries.map(mapEntryDTO) // ASC
      setHasMoreBefore(resp.hasMore)
      setAllMessages(prev => ({
        ...prev,
        [activeId]: [...olderMsgs, ...(prev[activeId] || [])],
      }))
    } catch (err) {
      console.error('Failed to load more history:', err)
      // 失败置错误态——按钮进入「加载失败，点击重试」态
      // （哨兵自动通道失败同样只在按钮体现，不弹窗不打断阅读）。
      // 会话归属判权（检视）：请求发起后切会话，旧请求迟到失败不得把错误旗标泄入新会话 UI——
      // activeIdRef 是当前会话即时值，与本次请求闭包捕获的 activeId 不一致即丢弃
      if (activeIdRef.current === activeId) setLoadMoreError(true)
    } finally {
      loadingMoreRef.current = false
      setLoadingMore(false)
    }
  }, [activeId, hasMoreBefore])

  /** 引用定位补历史：按 50 条/批向前补主时间线直到目标条目出现（有界批次），返回是否已在本地数组中 */
  const ensureMessageLoaded = useCallback(async (messageId: string, maxBatches = 5): Promise<boolean> => {
    if (!activeId) return false
    const convId = activeId
    const has = () => (allMessagesRef.current[convId] || []).some(m => m.id === messageId)
    if (has()) return true
    while (loadingMoreRef.current) await new Promise(resolve => setTimeout(resolve, 50))
    loadingMoreRef.current = true
    try {
      for (let batch = 0; batch < maxBatches && !has(); batch++) {
        if (activeIdRef.current !== convId) return false
        const oldest = (allMessagesRef.current[convId] || [])[0]
        if (!oldest?.id) break
        const resp = await api.listEntries(convId, 50, oldest.id)
        if (activeIdRef.current !== convId) return false
        if (resp.entries.length === 0) { setHasMoreBefore(false); break }
        const existingIds = new Set((allMessagesRef.current[convId] || []).map(m => m.id))
        const olderMsgs = resp.entries.map(mapEntryDTO).filter(m => !existingIds.has(m.id))
        const nextList = [...olderMsgs, ...(allMessagesRef.current[convId] || [])]
        allMessagesRef.current = { ...allMessagesRef.current, [convId]: nextList }
        setHasMoreBefore(resp.hasMore)
        setAllMessages(prev => ({ ...prev, [convId]: nextList }))
        if (!resp.hasMore) break
      }
      if (!has()) return false
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      return has()
    } catch (err) {
      console.error('Failed to load history for reply jump:', err)
      return false
    } finally {
      loadingMoreRef.current = false
    }
  }, [activeId])

  /** 跳转到消息：已加载则滚动定位，未加载则 expand 加载后定位；高亮 2s */
  const handleJumpToMessage = useCallback((messageId: string) => {
    if (!activeId) return
    const msgs = allMessages[activeId] || []
    const targetIndex = msgs.findIndex(m => m.id === messageId)
    if (targetIndex >= 0) {
      // 找到目标消息的 DOM 元素，滚动到可视区域
      const msgEl = document.querySelector(`[data-message-id="${messageId}"]`)
      if (msgEl) {
        msgEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
      setHighlightMessageId(messageId)
      setTimeout(() => setHighlightMessageId(null), 2000)
    }
  }, [activeId, allMessages])

  /** D-1：计数只归 activeId 所有；不随过程明细触发的详情加载重跑而误清 */
  useEffect(() => {
    setNewMessagesCount(0)
  }, [activeId])

  useEffect(() => {
    if (activeId) {
      loadConversationDetail(activeId)
    }
    // 切会话清失败态——错误属于上一会话的那一次请求，不得阻断新会话自动通道
    setLoadMoreError(false)
    // SPA 路由切换对话时组件不重挂载，旧守门条件 `!allMessages[activeId]`
    // 在缓存命中时跳过拉取——切走期间海獭的新发言永久不可见（SSE 只订当前对话且无回放）。
    // 修法：恢复 MPA 时代「进入对话即拉最新」语义，activeId 变化就拉。
    // 注：allMessages 不在依赖里——避免拉取结果 setState 反过来重触发本 effect。
  }, [activeId, loadConversationDetail])

  /** 订阅消息广播（支持飞书消息实时同步到 Web，含 agent streaming 事件） */
  useEffect(() => {
    if (!activeId) return

    // invoke 生命周期跟踪（invokeStates 独立 reducer，不进消息列表）
    const syncInvokeState = (updater: (prev: InvokeStates) => InvokeStates, scope?: 'right-panel') => {
      setInvokeViews(prev => updateInvokeViews(prev, activeId, updater, scope))
    }

    // 彻底切换：事件分发器——单通道（entry.* / invoke.*；message.* 已退役）
    const handlers: Record<string, (data: Record<string, unknown>) => void> = {
      'entry.user': (data) => {
        const d = data as { entryId: string; sequenceNum?: number; senderId?: string; body?: string; createdAt?: string; yieldTargets?: string[]; senderName?: string; attachments?: LocalAttachment[]; verifiedCardId?: string }
        const userMsg: LocalMessage = {
          id: d.entryId, st: 'user', si: d.senderId || 'user', verifiedCardId: d.verifiedCardId,
          content: d.body ?? '', status: 'completed', seq: d.sequenceNum, ts: d.createdAt || nowTs(), dur: null,
          // 收尾：yieldTargets = 发言石目标（user 气泡「→ 目标」传递行）
          yieldTargets: d.yieldTargets ?? null,
          // 终审修复：senderName（IM 用户身份链，防实时窗口显示「我」）+ atts（附件实时投影）
          sn: d.senderName || undefined,
          ...(d.attachments && d.attachments.length > 0 && { atts: d.attachments }),
        }
        // 统一走 upsertUserEntryMessage——即使真 entry 已先由快照/另一通道插入，也顺带清掉同内容残留 tmp
        batchUpdateMessages(activeId!, (current) => upsertUserEntryMessage(current, userMsg))
      },
      'entry.speak': (data) => {
        /** speak entry 全量 body——speak 是原子工具调用（无流式生命周期），落库即 completed。
         * 语义清理：entry.start 伪事件已退役，entry.speak 自包含——
         *  气泡不存在则插入 completed 完整气泡（无占位、无 streaming 中间态），存在则填 body 收敛终态。
         * 契约收口：sequenceNum/createdAt 必接（后端已贯通）——seq 是
         *  已读游标与排序数据源，缺席即红点僵死。 */
        const d = data as { replyOrigin?: ReplyOriginDTO; entryId: string; invokeId?: string; otterId?: string; body?: string; otterName?: string; createdAt?: string; sequenceNum?: number; otterType?: string; otterColor?: string | null }
        if (!d.body) return
        const body = d.body
        let added = false
        batchUpdateMessages(activeId!, (list) => {
          if (!list.some(m => m.id === d.entryId)) {
            added = true
            const msg: LocalMessage = {
              id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
              // 事件携带出生色（占位/渲染双用）
              scolor: d.otterColor ?? null,
              content: body, status: 'completed', seq: d.sequenceNum, ts: d.createdAt || nowTs(), dur: null,
              invokeId: d.invokeId, ...(d.replyOrigin && { replyOrigin: d.replyOrigin }),
            }
            return insertBySeq(list, msg)
          }
          return list.map(m => m.id === d.entryId ? { ...m, content: d.body ?? m.content, status: 'completed' as const, sn: m.sn || d.otterName || '', ...(d.replyOrigin && { replyOrigin: d.replyOrigin }) } : m)
        })
        if (d.otterId) {
          upsertOtterIfAbsent(d.otterId, d.otterName, activeId, { type: d.otterType, color: d.otterColor })
        }
        if (added) { if (!pinRef.current) setNewMessagesCount(c => c + 1) }
      },
      // 收尾：entry.complete 事件已退役（后端无发射点；speak 气泡终态由 invoke.end 收敛）
      'entry.failed': (data) => {
        const d = data as { entryId: string; invokeId?: string; body?: string; otterId?: string; otterName?: string; otterType?: string; otterColor?: string | null }
        /** invoke 级失败（invokeId 锚）——刷新后由 invoke_end entry 呈现，实时阶段：
         *  无对应 speak 气泡时插一条 failed 消息（重试按钮数据源）；有则置 failed */
        const failedMsg: LocalMessage = {
          id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
          scolor: d.otterColor ?? null,
          content: d.body ?? '[未完成]', status: 'failed', ts: nowTs(), dur: null,
          invokeId: d.invokeId,
        }
        batchUpdateMessages(activeId!, (list) => upsertTerminalMessage(list, failedMsg))
        showToast(d.body ? `执行失败: ${String(d.body).slice(0, 60)}` : '执行失败', 'error')
      },
      'entry.retry': (data) => {
        /** invoke 内自动重试——前端提示（invokeStates 仍 running；右栏「思考中」持续） */
        const d = data as { invokeId?: string; reason?: string; attempt?: number }
        showToast(`第 ${d.attempt ?? '?'} 次自动重试：${d.reason ?? ''}`, 'info')
      },
      'entry.aborted': (data) => {
        const d = data as { entryId: string; invokeId?: string; body?: string; otterId?: string; otterName?: string; otterType?: string; otterColor?: string | null }
        const otterId = d.otterId || ''
        const otterName = d.otterName
        if (otterId && otterName && activeId) {
          upsertOtterIfAbsent(otterId, otterName, activeId, { type: d.otterType, color: d.otterColor })
        }
        /** invoke 级中止——失败气泡（可重试）；speak entry 若已存在则保留（发言有效） */
        const abortedMsg: LocalMessage = {
          id: d.entryId, st: 'otter', si: otterId, sn: otterName,
          scolor: d.otterColor ?? null,
          content: d.body ?? '[中断]', status: 'aborted', ts: nowTs(), dur: null,
          invokeId: d.invokeId,
        }
        batchUpdateMessages(activeId!, (list) => upsertTerminalMessage(list, abortedMsg))
        if (!abortNotifiedRef.current.has(d.entryId)) {
          abortNotifiedRef.current.add(d.entryId)
          showToast('回复已中断', 'info')
        }
      },
      'error': (data) => {
        const d = data as { message?: string; invokeId?: string; otterId?: string }
        const errMsg: LocalMessage = {
          id: d.invokeId || `err-${crypto.randomUUID()}`, st: 'otter', si: (d.otterId as string) || 'unknown',
          content: `[错误] ${d.message}`, status: 'failed', ts: nowTs(), dur: null,
        }
        batchUpdateMessages(activeId!, (list) => upsertMessage(list, errMsg))
        showToast(`Agent 错误: ${d.message}`, 'error')
      },
      // ── invoke 生命周期（右栏状态面板数据源；同时驱动时间线居中条目与 speak 气泡终态）──
      // invoke 过程事件实时通道——仅 Session 弹窗消费。事件进 buffer +
      // 通知已挂载的弹窗；主界面零 setState（弹窗关着时只有 ref push，无 re-render）
      'invoke.event': (data) => {
        const d = data as { invokeId: string; otterId: string; event: { id: string; eventType: SessionLiveItem['ev'] extends infer T ? T extends { eventType: infer E } ? E : never : never; payload: Record<string, unknown>; sequenceNum: number; createdAt: string } }
        const item: SessionLiveItem = {
          invokeId: d.invokeId, otterId: d.otterId,
          ev: { id: d.event.id, invokeId: d.invokeId, eventType: d.event.eventType, payload: d.event.payload, sequenceNum: d.event.sequenceNum, createdAt: d.event.createdAt },
        }
        sessionLiveEvents.current.push(item)
        if (sessionLiveEvents.current.length > 400) sessionLiveEvents.current.splice(0, sessionLiveEvents.current.length - 400)
        for (const fn of sessionLiveListeners.current) fn(item)
        /** 参与者变更工具（dissolve/create/restart）实时刷新右栏。
         * 后 tool.result 不再广播 SSE，invoke.event 是唯一实时通道。 */
        if (d.event.eventType === 'tool_result') {
          const toolName = (d.event.payload as { name?: string }).name
          if (toolName) {
            refreshParticipantsAfterDissolve(toolName)
          } else {
            // payload.name 理论可空（SDK 字段变更时静默失效），留日志便于排查
            console.warn('[invoke.event] tool_result payload missing name:', d.event.payload)
          }
        }
      },
      'invoke.start': (data) => {
        const d = data as { invokeId: string; otterId: string; otterName?: string; triggerEntryId?: string; startedAt?: string; otterType?: string; otterColor?: string | null }
        const startTs = d.startedAt || nowTs()
        syncInvokeState(prev => applyInvokeStart(prev, {
          invokeId: d.invokeId, otterId: d.otterId, otterName: d.otterName || '',
          conversationId: activeId, startedAt: startTs,
        }))
        /** 收尾：invoke_start 居中条目（DB 已落，前端实时插入——id 锚 triggerEntryId）。
         *  entry.body（如「🦦 大獭开始行动～」）不在事件载荷里，前端用约定文案回退，
         *  刷新后走 entries 历史接口拿到真实 body */
        const triggerEntryId = d.triggerEntryId
        if (triggerEntryId) {
          batchUpdateMessages(activeId!, (list) => insertCenteredByTs(list, {
            id: triggerEntryId, st: 'otter', si: d.otterId, sn: d.otterName,
            scolor: d.otterColor ?? null,
            content: '', ts: startTs, dur: null,
            entryType: 'invoke_start', invokeId: d.invokeId, status: 'completed',
          }))
        }
        /** 獭可能在 chain 中新建，保证右栏参与者列表能见 */
        if (d.otterId) upsertOtterIfAbsent(d.otterId, d.otterName, activeId, { type: d.otterType, color: d.otterColor })
        /** Session 弹窗——新行动开始信号（列表自动冒行 + 自动展开） */
        const startItem: SessionLiveItem = { invokeId: d.invokeId, otterId: d.otterId, ev: null, start: true }
        sessionLiveEvents.current.push(startItem)
        if (sessionLiveEvents.current.length > 400) sessionLiveEvents.current.splice(0, sessionLiveEvents.current.length - 400)
        for (const fn of sessionLiveListeners.current) fn(startItem)
      },
      // invoke 过程心跳——ctx 窗口占用 + 工具计数实时化（右栏 xx/xx 数据源）
      'invoke.tick': (data) => {
        const d = data as { invokeId: string; otterId: string; conversationId?: string; ctxWindowUsed: number; ctxMax: number; toolCallCount?: number }
        syncInvokeState(prev => applyInvokeTick(prev, {
          invokeId: d.invokeId, otterId: d.otterId,
          conversationId: d.conversationId ?? activeId ?? '',
          ctxWindowUsed: d.ctxWindowUsed, ctxMax: d.ctxMax,
          ...(d.toolCallCount != null && { toolCallCount: d.toolCallCount }),
        }), 'right-panel')
      },
      'invoke.end': (data) => {
        const d = data as { invokeId: string; otterId?: string; status: 'completed' | 'failed' | 'aborted'; endedAt?: string; invokeEndEntryId?: string; endBody?: string; otterName?: string; otterType?: string; otterColor?: string | null }
        const otterId = d.otterId
        /** invoke 终态即 flush 实时通道（弹窗收到 ev:null 信号后全量拉取收敛，防乱序丢帧） */
        for (const fn of sessionLiveListeners.current) fn({ invokeId: d.invokeId, otterId: otterId || '', ev: null as never })
        if (!otterId) return
        const endedAt = d.endedAt || nowTs()
        syncInvokeState(prevStates => applyInvokeEnd(prevStates, {
          invokeId: d.invokeId, otterId, status: d.status, endedAt,
        }))
        /** 收尾（问题 3 根因）：invoke 结束 = 该 invoke 名下 speak 气泡终态收敛。
         *  后端无 entry.complete 发射点（speak entry 落库即 completed）——此前气泡 status
         *  停留 streaming，「停止生成」按钮永久残留。invokeId 驱动批量收敛（非 entryId 逐条）。 */
        batchUpdateMessages(activeId!, (list) => list.map(m =>
          m.invokeId === d.invokeId && isInFlight(m)
            ? { ...m, status: d.status === 'completed' ? 'completed' as const : d.status === 'aborted' ? 'aborted' as const : 'failed' as const, content: m.content || (d.status === 'completed' ? '' : d.status === 'aborted' ? '[中断]' : '[未完成]') }
            : m))
        /** test17：带真实条目 ID 的 invoke_end（房间移交仍由
         *  entry.yield 顺带插入）。endBody = invoke_end entry 真实 body（如「[搭档中断]…」），
         *  实时渲染与历史渲染同源同文案 */
        if (d.invokeEndEntryId) {
          const otterName = d.otterName ?? ottersRef.current[activeId!]?.find(o => o.id === otterId)?.name
          batchUpdateMessages(activeId!, (list) => insertCenteredByTs(list, {
            id: d.invokeEndEntryId!, st: 'otter', si: otterId, sn: otterName,
            scolor: d.otterColor ?? null,
            content: d.endBody ?? '', ts: endedAt, dur: null,
            entryType: 'invoke_end', invokeId: d.invokeId, status: 'completed',
            invokeStatus: d.status === 'failed' || d.status === 'aborted' ? d.status : undefined,
          }))
        }
      },
      'entry.yield': (data) => {
        const d = data as { entryId: string; invokeId?: string; otterId?: string; otterName?: string; yieldTargets?: string[]; invokeEndEntryId?: string; otterType?: string; otterColor?: string | null; handoffNote?: string; expectsPartnerDecision?: boolean; sequenceNum?: number; createdAt?: string}
        const targets = (d.yieldTargets || []).map((t: string) => ottersRef.current[activeId]?.find(o => o.id === t)?.name || t)
        batchUpdateMessages(activeId!, (list) => {
          let next = insertCenteredByTs(list, {
            id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
            scolor: d.otterColor ?? null,
            content: '', ts: d.createdAt || nowTs(), dur: null,
            ...(typeof d.sequenceNum === 'number' ? { seq: d.sequenceNum } : {}),
            entryType: 'yield', invokeId: d.invokeId, yieldTargets: targets,
            ...(d.handoffNote ? { handoffNote: d.handoffNote } : {}),
            ...(d.expectsPartnerDecision ? { expectsPartnerDecision: true } : {}),
          })
          /** 仅房间移交同批创建 yield 与 invoke_end，顺带 invokeEndEntryId，
           *  此处同插「休息」居中条目（实时可见，刷新后由 entries 历史接口接管真实 body）。 */
          if (d.invokeEndEntryId) {
            next = insertCenteredByTs(next, {
              id: d.invokeEndEntryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
              scolor: d.otterColor ?? null,
              content: '', ts: nowTs(), dur: null,
              entryType: 'invoke_end', invokeId: d.invokeId, status: 'completed',
            })
          }
          return next
        })
      },
      'entry.system': (data) => {
        // 契约收口：字段统一 sequenceNum（与 entry.user/entry.speak 一致）+ createdAt
        // senderName 透传（scheduler:<任务名>）——定时任务触发消息折叠识别依据
        const d = data as { entryId: string; content: string; sequenceNum?: number; createdAt?: string; senderName?: string }
        const sysMsg: LocalMessage = {
          id: d.entryId, st: 'system', si: 'system', content: d.content,
          sn: d.senderName || undefined,
          status: 'completed', seq: d.sequenceNum, ts: d.createdAt || nowTs(), dur: null, entryType: 'system',
        }
        batchUpdateMessages(activeId!, (list) => upsertMessage(list, sysMsg))
      },
      // ── 通用事件 ──
      'agent.idle': () => { /* 信息性事件，不做处理 */ },
    }
    // SSE 订阅：用 XMLHttpRequest 流式读取，带指数退避重连
    let xhr: XMLHttpRequest | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let reconnectDelay = 1000
    const maxDelay = 30000
    let disposed = false
    /** 补偿拉取只在「重连后首次 onprogress」触发——
     *  断连窗口是唯一会丢 invoke.end 的时段；正常心跳期无事件丢失风险，不重复请求。 */
    let needsSyncAfterReconnect = false
    // 首连不补偿——初始恢复归 loadConversationDetail 内联拉取+重试链全权负责；
    // 初值 true 会让首连 onprogress 与内联拉取并发双拉。仅断连后的重连才置 true（scheduleReconnect）。

    /** 活性看门狗——XHR 流式读取在网络闪断下会「静默半截」：TCP 已死
     *  但浏览器不触发 onerror/onload（readyState=3 悬挂），onprogress 永久停止，
     * scheduleReconnect 与 needsSyncAfterReconnect 补偿链永不激活（入口 B）。
     *  服务端有 15s keep-alive，正常连接下 onprogress ≤15s 必触发一次——
     *  哨兵超 40s 未见回调即认定连接静默死亡，主动 abort 走既有重连+补偿链路。 */
    const SSE_LIVENESS_TIMEOUT_MS = 40_000
    let lastProgressAt = Date.now()
    let livenessTimer: ReturnType<typeof setInterval> | null = null

    function notifyConn(connected: boolean): void {
      if (sseConnectedRef.current === connected) return
      sseConnectedRef.current = connected
      const item: SessionLiveItem = { invokeId: '', otterId: '', ev: null, conn: connected }
      for (const fn of sessionLiveListeners.current) fn(item)
    }

    function connect() {
      if (disposed) return
      // 看门狗只在首个有效连接上安装一次（防重连叠加多个 interval）
      if (!livenessTimer) {
        livenessTimer = setInterval(() => {
          if (disposed) return
          if (Date.now() - lastProgressAt > SSE_LIVENESS_TIMEOUT_MS) {
            console.warn('[SSE-subscribe] 活性超时（>40s 无数据），判定静默断连，主动重连')
            notifyConn(false)
            try { xhr?.abort() } catch { /* abort 已完成/未连接的 xhr 不抛，防御兜底 */ }
            scheduleReconnect()
          }
        }, 10_000)
      }
      xhr = new XMLHttpRequest()
      xhr.open('GET', `/api/conversations/${activeId}/subscribe`)
      // SSE 订阅身份随会话 cookie（同源 XHR 自动携带），不再发声明式身份头
      let buffer = ''
      let currentEvent = ''
      let currentData = ''
      /** 已消费的 responseText 字节数。responseText 是累积全量，而 buffer 处理完行后会
       *  变短——若用 buffer.length 做偏移，每次 onprogress（含 15s keep-alive 心跳）都会
       * 从头重放整个流，追加型 handler（speak.intermediate 累积）每跳一次翻一倍。
       *  cursor 只增不减，buffer 仅承载跨 chunk 的不完整尾行。 */
      let processedLen = 0

      xhr.onprogress = () => {
        if (!xhr) return
        // 活性看门狗心跳记账——每次 onprogress（含 15s keep-alive 注释行）刷新时间戳
        lastProgressAt = Date.now()
        if (xhr.responseText.length <= processedLen) return
        buffer += xhr.responseText.slice(processedLen)
        processedLen = xhr.responseText.length
        const lines = buffer.split('\n')
        buffer = lines.pop()!

        for (const line of lines) {
          if (line.startsWith('event: ')) {
            currentEvent = line.slice(7)
          } else if (line.startsWith('data: ')) {
            currentData = line.slice(6)
          } else if (line === '' && currentEvent) {
            try {
              const data = JSON.parse(currentData)
              handlers[currentEvent]?.(data)
            } catch (err) { console.warn('[SSE-subscribe] malformed JSON:', currentEvent, currentData.slice(0, 80), err) }
            currentEvent = ''
            currentData = ''
          }
        }
        // 收到数据后重置重连延迟
        reconnectDelay = 1000
        notifyConn(true)
        if (activeId && needsSyncAfterReconnect) {
          needsSyncAfterReconnect = false
          void syncInvokeStatesFromServer(activeId)
          /** （实时渲染丢失现场）：断连窗口不仅丢 invoke 终态，也丢
           *  entry.speak/entry.user 消息事件（SSE 无回放）——补偿链只对账右栏状态
           *  不补消息列表，后台 tab 冻结/连接假死恢复后历史发言永远缺失，直到手动刷新。
           *  重连成功即增量拉取（refreshMessages 内部按本地最新 seq 游标，无新条目零写入）。 */
          void refreshMessages(activeId)
        }
      }

      xhr.onerror = () => { notifyConn(false); scheduleReconnect() }
      xhr.onload = () => { if (!disposed) { notifyConn(false); scheduleReconnect() } }

      // send 时重置时间戳——剔除 effect 安装到连接建立之间的耗时，
      // 防首个事件超 40s 的极端慢连接被看门狗误报
      lastProgressAt = Date.now()
      xhr.send()
    }

    function scheduleReconnect() {
      if (disposed) return
      needsSyncAfterReconnect = true
      reconnectTimer = setTimeout(() => {
        reconnectDelay = Math.min(reconnectDelay * 2, maxDelay)
        connect()
      }, reconnectDelay)
    }

    connect()

    /** 周期静默对账（60s）：SSE 仍活着但漏收终态时，补校聊天区和右栏。
     * 聊天区看当前对话的行动；右栏仍看跨对话最近行动，保留原来的读门。
     * activeIdRef 防 effect 换会话后由旧 interval 发起拉取。 */
    const PERIODIC_AUDIT_INTERVAL_MS = 60_000
    const auditTimer = setInterval(() => {
      if (disposed) return
      if (activeIdRef.current !== activeId) return
      const views = invokeViewsRef.current
      // 全局缓存为空时也拉，保留初始请求和重试全失败后的兜底。
      const globalInvokes = Object.values(views.byOtter)
      const needsAudit = globalInvokes.length === 0
        || globalInvokes.some(invoke => invoke.status === 'running')
        || Object.values(conversationInvokes(views, activeId)).some(invoke => invoke.status === 'running')
      if (needsAudit) void syncInvokeStatesFromServer(activeId)
      /** （检视处置严重 1+3）：消息对账也进周期审计——本案形态（连接健在、
       *  事件在渲染链路真丢）下 needsSyncAfterReconnect 永不触发，重连补偿链兜不住；
       *  周期审计在后台 tab 被 timer 节流但回前台即恢复，最迟一个周期内补齐消息列表。
       *  refreshMessages 已改尾页快照 + 幂等合并，无丢失时零写入，成本一单请求。 */
      void refreshMessages(activeId)
    }, PERIODIC_AUDIT_INTERVAL_MS)

    return () => {
      disposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      clearInterval(auditTimer)
      // 清理活性看门狗定时器
      if (livenessTimer) { clearInterval(livenessTimer); livenessTimer = null }
      if (xhr) xhr.abort()
    }
  }, [activeId, batchUpdateMessages, upsertOtterIfAbsent, refreshParticipantsAfterDissolve, syncInvokeStatesFromServer, refreshMessages])

  useEffect(() => {
    for (const otter of Object.values(allOtters).flat()) {
      if (!sessions[otter.id]) {
        api.getSessionHistory(otter.id)
          .then(dtos => setSessions(prev => ({ ...prev, [otter.id]: dtos.map(mapSessionDTO) })))
          .catch(err => console.error(`Failed to load sessions for otter ${otter.id}:`, err))
      }
    }
  }, [allOtters, sessions])

  const activeConv = conversations.find(c => c.id === activeId) || null
  const activeMessages = useMemo(() => activeId ? (allMessages[activeId] || []) : [], [activeId, allMessages])
  const activeLinkedRes = useMemo(() => activeId ? (allLinkedRes[activeId] || []) : [], [activeId, allLinkedRes])
  const activeOtters: LocalOtter[] = useMemo(() => activeId ? (allOtters[activeId] || []) : [], [activeId, allOtters])

  /** 判定换轨：聚焦期间新消息到达即 ack——消息数变化（SSE 常驻通道/
   *  POST 流/重试流统一经 setAllMessages 收拢）且窗口可见聚焦时推进已读游标。
   *  后台 tab 不 ack（红点保留，切回时 focus 监听消散）。 */
  useEffect(() => {
    if (activeId && activeMessages.length > 0 && document.visibilityState === 'visible' && document.hasFocus()) {
      ackActiveRead(activeId)
    }
  }, [activeId, activeMessages.length, ackActiveRead])

  const handleSend = useCallback(async (text: string, mentionOtterIds?: string[], attachments?: import('./hooks/useAttachmentStaging').StagedAttachment[], mode?: 'steer' | 'followUp', confirmation?: { cardId: string; pr: number }) => {
    if (!activeId) return
    /** 发言 = 已看完全部（聊天通用语义）——立即 ack 到当前最新 +
     *  强制回底部 + 清未读分隔线，消除「分隔线定位 × 自动滚底门控」竞争导致的视口上跳。
     * markRead 内联块收拢为 ackActiveRead 统一入口。 */
    pinRef.current = true // 发言 = 回底跟随（后续新消息经 content observer 贴底）
    setNewMessagesCount(0)
    setUnreadSeparatorSeq(null)
    ackActiveRead(activeId)
    /** 有 @ 则指定目标；无 @ 传空数组，由后端按规则解析（回复最后发言者，兜底大獭） */
    const targetOtterIds = mentionOtterIds ?? []
    /** 多模态：附件从 ChatView 中转区传入（上传已完成，此处只带服务端 id 引用） */
    const attachmentIds = attachments?.map(a => a.id)

    const userMsg: LocalMessage = {
      id: 'tmp-' + Date.now(), st: 'user', si: 'user',
      content: text, ts: nowTs(), dur: null,
      ...(attachments && attachments.length > 0 && { atts: attachments.map(({ localPreviewUrl: _u, uploading: _up, stagingId: _local, ...a }) => a) }),
    }
    setAllMessages(prev => ({
      ...prev,
      [activeId]: [...(prev[activeId] || []), userMsg],
    }))
    /** 发送失败时移除乐观 tmp 消息（避免幻影消息被轮询 merge 永久保留） */
    const removeTmpMsg = () => setAllMessages(prev => ({
      ...prev,
      [activeId]: (prev[activeId] || []).filter(m => m.id !== userMsg.id),
    }))

    let failureToastShown = false
    try {
      const response = confirmation ? await api.confirmMergeCard(activeId, confirmation) : await api.sendMessage(activeId, {
        senderId: 'user', talkingStonePassedTo: targetOtterIds, body: text,
        ...(mode && { mode }),
        ...(attachmentIds && attachmentIds.length > 0 && { attachmentIds }),
      })
      /** 修复：失败 rethrow 给调用方（ChatView）——此前失败只 toast 不抛出，
       *  ChatView 的 clearAll 无法区分成败，会在失败时也清空中转区、附件 blob 被 revoke、用户无法重试。 */
      if (!response.ok) {
        removeTmpMsg()
        let detail = ''
        try {
          const errBody = await response.clone().json() as { error?: unknown }
          if (typeof errBody.error === 'string' && errBody.error.trim()) detail = errBody.error.trim().slice(0, 160)
        } catch { /* 非 JSON 错误体退回状态码提示 */ }
        const msg = confirmation
          ? (detail ? `卡片确认未受理（${response.status}）：${detail}` : `卡片确认未受理（${response.status}），请刷新或让海獭重呈`)
          : (detail ? `发送失败（${response.status}）：${detail}` : '发送失败')
        showToast(msg, 'error')
        failureToastShown = true
        throw new Error('sendMessage failed')
      }

      // test12：Magic Word「停下」全场急停——后端 202 { status: 'halted', halted }
      //（不落库不点火）；前端移除 tmp 气泡 + 提示，被停 invoke 的终态条目经常驻通道到达
      if (response.status === 202) {
        removeTmpMsg()
        try {
          const r = await response.clone().json() as { halted?: number }
          showToast(r.halted != null && r.halted > 0 ? `已急停 ${r.halted} 只海獭` : '场上无运行中的海獭', 'info')
        } catch { showToast('已急停', 'info') }
        return
      }

      // 彻底切换：POST 发送流——单通道（entry.* / invoke.*；与常驻通道共用 handler 逻辑）
      // tmp 乐观消息由 entry.user 事件替换（同 id 幂等由后端保证——entryId 与 tmp id 不同，
      // 用户气泡以 tmp 呈现直到刷新；invoke 过程气泡走 entry.speak）
      const postHandlers: Record<string, (data: Record<string, unknown>) => void> = {
        'entry.user': (data) => {
          // 补漏：POST 流收到的 entry.user = 后端确认落库——替换 tmp 气泡
          //（真实 entryId + seq 接管排序；常驻通道同款去重逻辑幂等）
          const d = data as { entryId: string; sequenceNum?: number; senderId?: string; body?: string; createdAt?: string; yieldTargets?: string[]; senderName?: string; attachments?: LocalAttachment[]; verifiedCardId?: string }
          const realMsg: LocalMessage = {
            id: d.entryId, st: 'user', si: d.senderId || 'user', verifiedCardId: d.verifiedCardId,
            // 与常驻 SSE handler 对齐：senderName（IM 用户身份链）快照进 sn——
            // realMsg 直接替换 tmp 时无 sn 会回退全局名（IM 场景把访客显示成「我」）
            sn: d.senderName || undefined,
            content: d.body ?? '', status: 'completed', seq: d.sequenceNum, ts: d.createdAt || nowTs(), dur: null,
            yieldTargets: d.yieldTargets ?? null,
            ...(d.attachments && d.attachments.length > 0 ? { atts: d.attachments } : {}),
          }
          batchUpdateMessages(activeId!, (current) => {
            const hadReal = current.some(m => m.id === d.entryId)
            const next = upsertUserEntryMessage(current, realMsg)
            // 已存在的真 entry 若仅补 verifiedCardId 标记，保留原位更新
            if (hadReal && d.verifiedCardId) {
              return next.map(m => m.id === d.entryId ? { ...m, verifiedCardId: d.verifiedCardId } : m)
            }
            return next
          })
        },
        'entry.speak': (data) => {
          /** 同常驻通道：entry.speak 自包含（entry.start 已退役）——不存在则插入 completed 完整气泡。
           * 契约收口：sequenceNum/createdAt 必接 */
          const d = data as { replyOrigin?: ReplyOriginDTO; entryId: string; invokeId?: string; otterId?: string; body?: string; otterName?: string; createdAt?: string; sequenceNum?: number; otterType?: string; otterColor?: string | null }
          if (!d.body) return
          const body = d.body
          batchUpdateMessages(activeId!, (list) => {
            if (!list.some(m => m.id === d.entryId)) {
              const msg: LocalMessage = {
                id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
                scolor: d.otterColor ?? null,
                content: body, status: 'completed', seq: d.sequenceNum, ts: d.createdAt || nowTs(), dur: null,
                invokeId: d.invokeId, ...(d.replyOrigin && { replyOrigin: d.replyOrigin }),
              }
              return insertBySeq(list, msg)
            }
            return list.map(m => m.id === d.entryId ? { ...m, content: d.body ?? m.content, status: 'completed' as const, sn: m.sn || d.otterName || '', ...(d.replyOrigin && { replyOrigin: d.replyOrigin }) } : m)
          })
          if (d.otterId && activeId) {
            upsertOtterIfAbsent(d.otterId, d.otterName, activeId, { type: d.otterType, color: d.otterColor })
          }
        },
        // 收尾：entry.complete 事件已退役（后端无发射点；speak 气泡终态由 invoke.end 收敛）
        'invoke.start': (data) => {
          const d = data as { invokeId: string; otterId: string; otterName?: string; triggerEntryId?: string; startedAt?: string; otterType?: string; otterColor?: string | null }
          const startTs = d.startedAt || nowTs()
          const triggerEntryId = d.triggerEntryId
          if (triggerEntryId) {
            batchUpdateMessages(activeId!, (list) => insertCenteredByTs(list, {
              id: triggerEntryId, st: 'otter', si: d.otterId, sn: d.otterName,
              scolor: d.otterColor ?? null,
              content: '', ts: startTs, dur: null,
              entryType: 'invoke_start', invokeId: d.invokeId, status: 'completed',
            }))
          }
        },
        'invoke.end': (data) => {
          const d = data as { invokeId: string; otterId?: string; status: 'completed' | 'failed' | 'aborted'; endedAt?: string; invokeEndEntryId?: string; endBody?: string; otterName?: string; otterType?: string; otterColor?: string | null }
          batchUpdateMessages(activeId!, (list) => list.map(m =>
            m.invokeId === d.invokeId && isInFlight(m)
              ? { ...m, status: d.status === 'completed' ? 'completed' as const : d.status === 'aborted' ? 'aborted' as const : 'failed' as const, content: m.content || (d.status === 'completed' ? '' : d.status === 'aborted' ? '[中断]' : '[未完成]') }
              : m))
          if (d.invokeEndEntryId) {
            const otterId = d.otterId
            const otterName = d.otterName ?? ottersRef.current[activeId!]?.find(o => o.id === otterId)?.name
            batchUpdateMessages(activeId!, (list) => insertCenteredByTs(list, {
              id: d.invokeEndEntryId!, st: 'otter', si: otterId || '', sn: otterName,
              scolor: d.otterColor ?? null,
              content: d.endBody ?? '', ts: d.endedAt || nowTs(), dur: null,
              entryType: 'invoke_end', invokeId: d.invokeId, status: 'completed',
            }))
          }
        },
        'entry.yield': (data) => {
          const d = data as { entryId: string; invokeId?: string; otterId?: string; otterName?: string; yieldTargets?: string[]; invokeEndEntryId?: string; otterType?: string; otterColor?: string | null; handoffNote?: string; expectsPartnerDecision?: boolean; sequenceNum?: number; createdAt?: string}
          const targets = (d.yieldTargets || []).map((t: string) => ottersRef.current[activeId!]?.find(o => o.id === t)?.name || t)
          batchUpdateMessages(activeId!, (list) => {
            let next = insertCenteredByTs(list, {
              id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
              scolor: d.otterColor ?? null,
              content: '', ts: d.createdAt || nowTs(), dur: null,
              ...(typeof d.sequenceNum === 'number' ? { seq: d.sequenceNum } : {}),
              entryType: 'yield', invokeId: d.invokeId, yieldTargets: targets,
            ...(d.handoffNote ? { handoffNote: d.handoffNote } : {}),
            ...(d.expectsPartnerDecision ? { expectsPartnerDecision: true } : {}),
            })
            if (d.invokeEndEntryId) {
              next = insertCenteredByTs(next, {
                id: d.invokeEndEntryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
                scolor: d.otterColor ?? null,
                content: '', ts: nowTs(), dur: null,
                entryType: 'invoke_end', invokeId: d.invokeId, status: 'completed',
              })
            }
            return next
          })
        },
        'entry.failed': (data) => {
          const d = data as { entryId: string; invokeId?: string; body?: string; otterId?: string; otterName?: string; otterType?: string; otterColor?: string | null }
          const failedMsg: LocalMessage = {
            id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
            scolor: d.otterColor ?? null,
            content: d.body ?? '[未完成]', status: 'failed', ts: nowTs(), dur: null,
            invokeId: d.invokeId,
          }
          batchUpdateMessages(activeId!, (list) => upsertTerminalMessage(list, failedMsg))
        },
        'entry.aborted': (data) => {
          const d = data as { entryId: string; invokeId?: string; body?: string; otterId?: string; otterName?: string; otterType?: string; otterColor?: string | null }
          const abortedMsg: LocalMessage = {
            id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
            scolor: d.otterColor ?? null,
            content: d.body ?? '[中断]', status: 'aborted', ts: nowTs(), dur: null,
            invokeId: d.invokeId,
          }
          batchUpdateMessages(activeId!, (list) => upsertTerminalMessage(list, abortedMsg))
          if (!abortNotifiedRef.current.has(d.entryId)) {
            abortNotifiedRef.current.add(d.entryId)
            showToast('回复已中断', 'info')
          }
        },
        'error': (data) => {
          const d = data as { message?: string; invokeId?: string; otterId?: string }
          showToast(`Agent 错误: ${d.message}`, 'error')
        },
        'entry.system': (data) => {
          // 契约收口：字段统一 sequenceNum + createdAt
          // senderName 透传（scheduler:<任务名>）——定时任务触发消息折叠识别依据
          const d = data as { entryId: string; content: string; sequenceNum?: number; createdAt?: string; senderName?: string }
          const sysMsg: LocalMessage = {
            id: d.entryId, st: 'system', si: 'system', content: d.content,
            sn: d.senderName || undefined,
            status: 'completed', seq: d.sequenceNum, ts: d.createdAt || nowTs(), dur: null, entryType: 'system',
          }
          batchUpdateMessages(activeId!, (list) => insertBySeq(list, sysMsg))
        },
        'mention.feedback': (data) => {
          if ((data as { feedback?: string }).feedback) {
            showToast((data as { feedback: string }).feedback, 'info')
          }
        },
        'agent.idle': () => { /* 信息性事件 */ },
      }
      if (confirmation && response.headers.get('content-type')?.includes('application/json')) {
        const recorded = await response.json() as { status?: string; entry?: Record<string, unknown> }
        if (recorded.status !== 'already_recorded' || !recorded.entry || recorded.entry.verifiedCardId !== confirmation.cardId) {
          throw new Error('Missing recorded card confirmation')
        }
        // This is persistence readback only; do not restart the dispatch stream.
        postHandlers['entry.user']!(recorded.entry)
        removeTmpMsg()
        showToast('确认已记录', 'info')
        return
      }

      consumeSSE(response, postHandlers, { onError: () => {
        showToast('SSE 连接中断', 'error')
        /** SSE 中断不代表发言停止（刷新≠停止）：拉取快照播种进行中消息，让轮询续看接管 */
        if (activeId) refreshMessages(activeId)
      }, onDone: () => {
        /** 流结束后刷新参与者列表（agent 可能创建/解散了小獭）。浅比较保引用。
   * 历史：曾延迟到关窗 flush（防 scrim 采样闪烁）；
   * 拆冻结链后恢复直行（模糊语义已换轨为内容自模糊） */
        if (activeId) {
          api.getParticipants(activeId).then(participants => {
            const apply = (prev: Record<string, LocalOtter[]>) =>
              mergeOttersIfChanged(prev, activeId, participants.map(p => mapParticipantDTO(p)))
            setAllOtters(apply)
          }).catch(() => {})
          /** POST 流结束时对账右栏 invoke 状态——POST 流不驱动
           *  invokeStates（通道分工：右栏单一时钟 = GET 订阅事件 + 拉取对账），
           *  流内触发的 invoke 终态若 GET 通道未投递，在此用权威数据拉齐（无门控对账）。 */
          void syncInvokeStatesFromServer(activeId)
        }
      } })
    } catch (err) {
      console.error('Failed to send message:', err)
      removeTmpMsg()
      if (!failureToastShown) showToast(confirmation ? '卡片确认结果校验失败，请刷新确认' : '发送失败', 'error')
      throw err // 失败信号传出，ChatView 据此跳过 clearAll、保留附件供重试
    }
  }, [activeId, ackActiveRead, refreshMessages, batchUpdateMessages, upsertOtterIfAbsent, syncInvokeStatesFromServer])

  /** 卡片提交 → 强制预览 → 回执复用 handleSend 整条 SSE 管线（显式路由卡片作者） */
  const { cardPreview, confirmCardPreview, rejectCardPreview } = useCardBridge({
    activeId,
    messages: activeMessages,
    onSendReply: (body, authorId, confirmation) => {
      void handleSend(body, authorId ? [authorId] : undefined, undefined, undefined, confirmation).catch(() => { /* 已提示 */ })
    },
  })

  /** 彻底切换：停止按钮——abort invoke（invokeId 锚）。
   *  流式中的 speak 气泡保留（发言有效）；invoke 置 aborted 后右栏收敛。 */
  const stopStream = useCallback((messageId: string) => {
    if (!activeId) return
    const msgs = allMessagesRef.current[activeId] || []
    const target = msgs.find(m => m.id === messageId)
    const invokeId = target?.invokeId
    if (!invokeId) {
      showToast('找不到对应的执行记录，无法中断', 'error')
      return
    }
    /** 乐观置 aborted（即时反馈；服务端 invoke.end aborted 事件会收敛） */
    setAllMessages(prev => {
      const list = prev[activeId]
      if (!list?.some(m => m.id === messageId)) return prev
      return { ...prev, [activeId]: list.map(m => m.id === messageId && isInFlight(m)
        ? { ...m, status: 'aborted' as const, content: m.content || '[中断]' }
        : m) }
    })
    /** 乐观快照：abort 请求前 in-flight 气泡引用（非 409 失败按快照精确回滚，
     *  旧实现 status==='aborted' 匹配误伤同 invokeId 历史真实终态气泡） */
    const before = (allMessagesRef.current[activeId] || []).filter(m => m.invokeId === invokeId && isInFlight(m))
    api.abortInvoke(invokeId, target?.si || '')
      .then(() => {
        showToast('已暂停本会话新任务，发新消息即恢复', 'info')
      })
      .catch((err) => {
        console.error('Failed to abort invoke:', err)
        // delta：旧实现无差别回滚 streaming + 清空 content，
        // 但 409 场景无未来 invoke.end（已终态不再发），气泡永久假 streaming——复刻 issue 症状。
        // （复核发现死链）：入口已在发请求前乐观置 'aborted'，settle 必须按快照匹配
        // （并集当前 in-flight），否则 409 回来时零匹配、服务端真实终态被静默丢弃。
        // 分流：409 按服务端真实终态收敛（等效补发错失的 invoke.end）；
        // 非 409 回滚乐观态（invoke 仍在跑，后续 entry.*/end 事件会接管收敛）且保留 content
        if (!activeId) return
        if (err instanceof InvokeAbortError && err.code === 'invoke_not_running') {
          const terminal = err.invokeStatus === 'failed' || err.invokeStatus === 'completed' ? err.invokeStatus : 'aborted'
          setAllMessages(prev => {
            const list = prev[activeId]
            if (!list) return prev
            return { ...prev, [activeId]: settleInvokeToTerminal(list, invokeId, terminal, before) }
          })
          showToast('该行动已不在运行状态（可能是显示状态滞后），无法中断', 'info')
        } else {
          setAllMessages(prev => {
            const list = prev[activeId]
            if (!list) return prev
            return { ...prev, [activeId]: rollbackOptimisticAbort(list, invokeId, before) }
          })
          showToast('中断请求失败，请稍后重试', 'error')
        }
      })
  }, [activeId])

  /** 右栏中断按钮——invokeId 直锚（无气泡依赖），乐观收敛该 invoke 名下
   *  in-flight 气泡，服务端 invoke.end aborted 事件会接管终态 + 中断条目实时到达 */
  const handleAbortInvoke = useCallback((otterId: string, invokeId: string) => {
    if (!activeId) return
    setAllMessages(prev => {
      const list = prev[activeId]
      if (!list) return prev
      return { ...prev, [activeId]: list.map(m => m.invokeId === invokeId && isInFlight(m)
        ? { ...m, status: 'aborted' as const, content: m.content || '[中断]' }
        : m) }
    })
    /** 乐观快照：同 stopStream（非 409 失败按快照精确回滚） */
    const before = (allMessagesRef.current[activeId] || []).filter(m => m.invokeId === invokeId && isInFlight(m))
    api.abortInvoke(invokeId, otterId)
      .then(() => showToast('已中断该獭当前行动', 'info'))
      .catch((err) => {
        console.error('Failed to abort invoke:', err)
        // delta：同 stopStream 分流——409 按服务端真实终态
        // 收敛（快照匹配，乐观置位后的气泡也收敛）/ 非 409 快照回滚
        if (!activeId) return
        if (err instanceof InvokeAbortError && err.code === 'invoke_not_running') {
          const terminal = err.invokeStatus === 'failed' || err.invokeStatus === 'completed' ? err.invokeStatus : 'aborted'
          setAllMessages(prev => {
            const list = prev[activeId]
            if (!list) return prev
            return { ...prev, [activeId]: settleInvokeToTerminal(list, invokeId, terminal, before) }
          })
          showToast('该獭当前无真实运行中的行动（显示状态可能滞后），无法中断', 'info')
        } else {
          setAllMessages(prev => {
            const list = prev[activeId]
            if (!list) return prev
            return { ...prev, [activeId]: rollbackOptimisticAbort(list, invokeId, before) }
          })
          showToast('中断失败', 'error')
        }
      })
  }, [activeId])

  /** 右栏重试按钮——复用 retry 端点，重试流事件经 broadcaster 到达
   *  常驻通道（retryHandlers 逻辑同型，右栏入口不接 POST 流——新 invoke 事件由
   *  常驻 SSE 订阅处理，切页/断连由轮询兑底） */
  /** test17（搭档拍板）：右栏重试改獭锚——重试的是獭的 session（上下文载体），
   *  无需 invokeId（天然避开 otterId/invokeId 双参错位坑）。RightPanel prop 简化为单参 otterId。 */
  const handleRetryInvoke = useCallback(async (otterId: string) => {
    if (!activeId) return
    try {
      const response = await api.retryOtter(otterId, activeId)
      if (!response.ok) { showToast('重试失败', 'error'); return }
      showToast('已重新派发该獭行动', 'info')
      response.body?.cancel()
    } catch {
      showToast('重试请求失败', 'error')
    }
  }, [activeId])

  /** 判定换轨退役：「滚到底标记已读」handleMarkRead + markReadDebounceRef
   *  删除——已读判定不再依赖滚动几何（打开/聚焦/新消息到达三接法接管），
   *  MessageList 的 onReachBottom prop 同步退役。 */

  /** 彻底切换：手动重试——invoke retry（invokeId 锚）。
   *  重试产生全新 invoke（新时间线），流内 entry.* 事件插入新气泡。 */
  const handleRetryMessage = useCallback(async (messageId: string) => {
    if (!activeId) return
    const msgs = allMessagesRef.current[activeId] || []
    const target = msgs.find(m => m.id === messageId)
    // test17（搭档拍板）：气泡重试改獭锚——si=otterId，重试该獭 session（无需 invokeId）
    const otterId = target?.si
    if (!otterId) {
      showToast('找不到对应的獭，无法重试', 'error')
      return
    }
    try {
      const response = await api.retryOtter(otterId, activeId)
      if (!response.ok) { showToast('重试失败', 'error'); return }

      // 重试流：单通道 entry.*（与发送流同型；新 invoke 的气泡经 entry.speak 插入）
      const retryHandlers: Record<string, (data: Record<string, unknown>) => void> = {
        'entry.speak': (data) => {
          /** 同常驻通道：entry.speak 自包含（entry.start 已退役）——不存在则插入 completed 完整气泡。
           * 契约收口：sequenceNum/createdAt 必接 */
          const d = data as { replyOrigin?: ReplyOriginDTO; entryId: string; invokeId?: string; otterId?: string; body?: string; otterName?: string; createdAt?: string; sequenceNum?: number; otterType?: string; otterColor?: string | null }
          if (!d.body) return
          const body = d.body
          batchUpdateMessages(activeId, (list) => {
            if (!list.some(m => m.id === d.entryId)) {
              const msg: LocalMessage = {
                id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
                scolor: d.otterColor ?? null,
                content: body, status: 'completed', seq: d.sequenceNum, ts: d.createdAt || nowTs(), dur: null,
                invokeId: d.invokeId, ...(d.replyOrigin && { replyOrigin: d.replyOrigin }),
              }
              return insertBySeq(list, msg)
            }
            return list.map(m => m.id === d.entryId ? { ...m, content: d.body ?? m.content, status: 'completed' as const, sn: m.sn || d.otterName || '', ...(d.replyOrigin && { replyOrigin: d.replyOrigin }) } : m)
          })
        },
        // 收尾：entry.complete 事件已退役（后端无发射点；speak 气泡终态由 invoke.end 收敛）
        'invoke.start': (data) => {
          const d = data as { invokeId: string; otterId: string; otterName?: string; triggerEntryId?: string; startedAt?: string; otterType?: string; otterColor?: string | null }
          const startTs = d.startedAt || nowTs()
          const triggerEntryId = d.triggerEntryId
          if (triggerEntryId) {
            batchUpdateMessages(activeId, (list) => insertCenteredByTs(list, {
              id: triggerEntryId, st: 'otter', si: d.otterId, sn: d.otterName,
              scolor: d.otterColor ?? null,
              content: '', ts: startTs, dur: null,
              entryType: 'invoke_start', invokeId: d.invokeId, status: 'completed',
            }))
          }
        },
        'invoke.end': (data) => {
          const d = data as { invokeId: string; otterId?: string; status: 'completed' | 'failed' | 'aborted'; endedAt?: string; invokeEndEntryId?: string; endBody?: string; otterName?: string; otterType?: string; otterColor?: string | null }
          batchUpdateMessages(activeId, (list) => list.map(m =>
            m.invokeId === d.invokeId && isInFlight(m)
              ? { ...m, status: d.status === 'completed' ? 'completed' as const : d.status === 'aborted' ? 'aborted' as const : 'failed' as const, content: m.content || (d.status === 'completed' ? '' : d.status === 'aborted' ? '[中断]' : '[未完成]') }
              : m))
          if (d.invokeEndEntryId) {
            const otterId = d.otterId
            const otterName = d.otterName ?? ottersRef.current[activeId]?.find(o => o.id === otterId)?.name
            batchUpdateMessages(activeId, (list) => insertCenteredByTs(list, {
              id: d.invokeEndEntryId!, st: 'otter', si: otterId || '', sn: otterName,
              scolor: d.otterColor ?? null,
              content: d.endBody ?? '', ts: d.endedAt || nowTs(), dur: null,
              entryType: 'invoke_end', invokeId: d.invokeId, status: 'completed',
            }))
          }
        },
        'entry.yield': (data) => {
          const d = data as { entryId: string; invokeId?: string; otterId?: string; otterName?: string; yieldTargets?: string[]; invokeEndEntryId?: string; otterType?: string; otterColor?: string | null; handoffNote?: string; expectsPartnerDecision?: boolean; sequenceNum?: number; createdAt?: string}
          const targets = (d.yieldTargets || []).map((t: string) => ottersRef.current[activeId]?.find(o => o.id === t)?.name || t)
          batchUpdateMessages(activeId, (list) => {
            let next = insertCenteredByTs(list, {
              id: d.entryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
              scolor: d.otterColor ?? null,
              content: '', ts: d.createdAt || nowTs(), dur: null,
              ...(typeof d.sequenceNum === 'number' ? { seq: d.sequenceNum } : {}),
              entryType: 'yield', invokeId: d.invokeId, yieldTargets: targets,
            ...(d.handoffNote ? { handoffNote: d.handoffNote } : {}),
            ...(d.expectsPartnerDecision ? { expectsPartnerDecision: true } : {}),
            })
            if (d.invokeEndEntryId) {
              next = insertCenteredByTs(next, {
                id: d.invokeEndEntryId, st: 'otter', si: d.otterId || '', sn: d.otterName,
                scolor: d.otterColor ?? null,
                content: '', ts: nowTs(), dur: null,
                entryType: 'invoke_end', invokeId: d.invokeId, status: 'completed',
              })
            }
            return next
          })
        },
        'entry.failed': (data) => {
          const d = data as { entryId: string; invokeId?: string; body?: string; otterId?: string; otterName?: string }
          batchUpdateMessages(activeId, (list) => list.map(m => m.id === d.entryId
            ? { ...m, status: 'failed' as const, content: d.body || m.content || '[未完成]' }
            : m))
        },
        'entry.aborted': (data) => {
          const d = data as { entryId: string; invokeId?: string; body?: string }
          batchUpdateMessages(activeId, (list) => list.map(m => m.id === d.entryId
            ? { ...m, status: 'aborted' as const, content: d.body || m.content || '[中断]' }
            : m))
        },
        'error': (data) => {
          showToast((data as { message?: string }).message || '重试出错', 'error')
        },
      }
      // retry 流结束对账读点——与 handleSend onDone 同款。
      // 重试按钮是右栏本职入口，流结束即「本地确知 invoke 结束」的强信号；若 GET 通道
      // 恰丢 invoke.end，右栏要等下一次 focus/导航/看门狗才纠正。幂等拉取，无副作用。
      consumeSSE(response, retryHandlers, { onDone: () => {
        if (activeId) void syncInvokeStatesFromServer(activeId)
      } })
    } catch {
      showToast('重试请求失败', 'error')
    }
  }, [activeId, batchUpdateMessages, syncInvokeStatesFromServer])

  const handleSelectConv = useCallback((id: string) => {
    setLeftDrawerOpen(false)
    navigate(`/conversation/${id}`)
  }, [navigate])
  const handleNewConv = () => setModal({ type: 'new-conv' })
  const handleArchive = () => activeId && setModal({ type: 'archive', cid: activeId })
  const handleCloseModal = useCallback(() => setModal({ type: 'none' }), [])
  const handleOpenRestart = useCallback((oid: string) => setModal({ type: 'restart', otterId: oid }), [])
  const handleOpenDissolve = useCallback((oid: string) => setModal({ type: 'dissolve', otterId: oid }), [])

  const handleContextMenu = (e: React.MouseEvent, cid: string) => {
    e.preventDefault()
    const x = Math.min(e.clientX, window.innerWidth - 168)
    const y = Math.min(e.clientY, window.innerHeight - 90)
    setCtxMenu({ x, y, cid })
  }
  function closeCtxMenu() { setCtxMenu(null) }

  async function confirmNewConv(title: string, modelAlias?: string) {
    try {
      const dto = await api.createConversation({ title, modelAlias })
      const conv = mapConversationDTO(dto)
      setConversations(prev => [conv, ...prev])
      setModal({ type: 'none' })
      showToast('对话已创建', 'success')
      setLeftDrawerOpen(false)
      navigate(`/conversation/${conv.id}`)
    } catch { showToast('创建对话失败', 'error') }
  }

  // delta：归档对象取 modal.cid 而非 activeId——
  // 右键非当前对话归档的应是该对话；仅当归档的恰是当前对话时才需跳转兑底
  async function confirmArchive(cid: string) {
    try {
      await api.archiveConversation(cid)
      setModal({ type: 'none' })
      if (cid === activeId) {
        // 归档后当前对话从列表消失（服务端列表排除 archived），
        // 轮询合并会将其移除导致 activeConv 为 null、RightPanel 串到其他对话——与 pin/unpin 一致整页跳转
        // toast 通过 URL 参数传递到目标页，避免跳转后来不及渲染
        navigate('/conversation?archived=1')
      } else {
        // 归档的是非当前对话：SPA 原地刷新列表（LeftPanel 分组随 conversations 变化重拉）
        const { items } = await api.listConversations({ limit: 500 })
        setConversations(items.map(mapConversationDTO))
        showToast('对话已归档', 'success')
      }
    } catch { showToast('操作失败', 'error') }
  }

  /** 创建小獭重写——重名前端预检 + 模型/头像自选 + 血缘交服务端诚实落 null */
  async function confirmCreateOtter(form: CreateOtterFormValue) {
    if (!activeId) return
    try {
      // 提交前预检在场同名（同名在场 toast 阻断，不发 POST；服务端无兜底，直接 API 调用不属目标场景）
      const participants = await api.getParticipants(activeId)
      const dup = participants.find(p => p.otterName === form.name)
      if (dup) {
        showToast(`在场已有同名小獭「${form.name}」，请换一个名字`, 'error')
        return
      }
      // modelAlias 自选（空串 = 默认模型，不下发字段）；不传 parentOtterId——
      // UI 创建的小獭没有獭召唤者，服务端血缘诚实落 null，前端不再猜测
      const dto = await api.createOtter({
        name: form.name,
        type: 'small',
        // 出生挑色域（query 注入当前对话）
        role: form.roleName || form.responsibilities.length > 0
          ? { name: form.roleName, responsibilities: form.responsibilities }
          : undefined,
        modelAlias: form.modelAlias || undefined,
        systemPrompt: form.systemPrompt,
      }, activeId)
      // （前端版）：自选头像写 localStorage override（随机 = 不写，走 hash 池）
      if (form.avatarName) setOtterAvatarOverride(dto.id, form.avatarName)
      const otter = mapOtterDTO(dto)
      setAllOtters(prev => ({ ...prev, [activeId]: [...(prev[activeId] || []), otter] }))
      setModal({ type: 'none' }); showToast(`小獭 ${form.name} 已创建`, 'success')
    } catch { showToast('创建小獭失败', 'error') }
  }

  async function confirmDissolve(summary: string) {
    if (modal.type !== 'dissolve') return
    try {
      await api.dissolveOtter(modal.otterId, summary)
      setAllOtters(prev => {
        const updated: Record<string, LocalOtter[]> = {}
        for (const [cid, otters] of Object.entries(prev)) {
          updated[cid] = otters.filter(o => o.id !== modal.otterId)
        }
        return updated
      })
      setConversations(prev => prev.map(c => ({ ...c, otterIds: c.otterIds.filter(id => id !== modal.otterId) })))
      setModal({ type: 'none' }); showToast('小獭已解散', 'success')
    } catch { showToast('解散失败', 'error') }
  }

  /** 确认即转后台交接。原实现 await api.restartOtter 完才关弹窗——
   *  合成前世档案 5-15s（最长约 1 分钟）期间 scrim 全屏锁定 = 搭档实证「停留在弹窗啥也干不了」。
   *  新语义：提交即关弹窗 + 即时 toast（告知后台进行中），API 在异步 task 中跑；
   *  成功/失败再各弹一次 toast，会话链数据不变（成功后照旧重拉 session 链）。 */
  function confirmRestart(summary: string, modelAlias?: string, synthesizePast?: boolean) {
    if (modal.type !== 'restart') return
    const otterId = modal.otterId
    const otterName = allOtters[activeId || '']?.find(o => o.id === otterId)?.name
    // 统一交接管线——synthesizePast 透传（undefined=缺省 true）；
    // 档案=引擎叙事（按勾选）+意图书（如填）+机械供料，前世记录完整保留
    const isSynth = synthesizePast !== false
    setModal({ type: 'none' })
    showToast(`正在为 ${otterName ?? '海獭'} ${isSynth ? '封装前世档案（预计 5-15s，最长约 1 分钟）…' : '重启…（秒级）'}`, 'info')
    void api.restartOtter(otterId, summary.trim() || undefined, modelAlias, synthesizePast)
      .then(async () => {
        /** 重启后重拉 session 链——加载 effect 有 `!sessions[id]` 守卫，
         *  不主动重拉的话弹窗/卡片一直显示旧数据直到刷新页面 */
        try {
          const dtos = await api.getSessionHistory(otterId)
          setSessions(prev => ({ ...prev, [otterId]: dtos.map(mapSessionDTO) }))
        } catch { /* 重启本身已成功；链拉取失败不阻断成功提示 */ }
        showToast(synthesizePast === false ? '前世已封存（机械档案），新一世獭生已开始' : '前世已封存，新一世携带完整前世档案开始', 'success')
      })
      .catch(err => {
        // 忙碌 409 → 明确提示（弹窗已关，toast 承接反馈）
        const isBusy = err instanceof Error && err.message.includes('忙碌')
        showToast(isBusy ? '该獭正在执行任务，忙碌中不允许重启，请稍后再试' : '重启失败，请重试', 'error')
      })
  }

  /* confirmLinkResource/addFact/toggleResourceFlag/deleteLinkedResource 四个管理函数
   *  随关键资源 tab 退役移除（无 UI 调用方）——操作改走对话通道。链接弹窗同步移除 */

  async function ctxAction(action: string, cid: string) {
    closeCtxMenu()
    // 混合架构：右键菜单操作时整页刷新，确保 URL 与内容一致
    if (action === 'archive') {
      setModal({ type: 'archive', cid })
    } else if (action === 'pin') {
      showToast('正在置顶...', 'info')
      try {
        await api.pinConversation(cid)
        // SPA 模式：重新加载对话列表而非整页刷新
        const { items } = await api.listConversations({ limit: 500 })
        setConversations(items.map(mapConversationDTO))
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : '置顶失败', 'error')
      }
    } else if (action === 'unpin') {
      showToast('正在取消置顶...', 'info')
      try {
        await api.unpinConversation(cid)
        // SPA 模式：重新加载对话列表而非整页刷新
        const { items } = await api.listConversations({ limit: 500 })
        setConversations(items.map(mapConversationDTO))
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) {
          showToast('系统对话不可取消置顶', 'error')
        } else {
          showToast(err instanceof ApiError ? err.message : '取消置顶失败', 'error')
        }
      }
    } else {
      navigate(`/conversation/${cid}`)
    }
  }

  // delta（右键归档组修复）：归档对话不在父组件 conversations（active-only）中——
  // find 落空时按 status='archived' 合成最小对象，菜单对归档项只提供「归档对话」（禁用态）
  const activeConvForMenu = ctxMenu
    ? (conversations.find(c => c.id === ctxMenu.cid) ?? {
        id: ctxMenu.cid, title: '', status: 'archived' as const, pinned: false, otterIds: [],
      })
    : null

  if (pageState === 'loading') {
    return (
      <>
        <div className="flex flex-1 items-center justify-center">
          <div className="flex gap-1">
            <span className="w-2 h-2 rounded-full bg-otter-400 animate-dot" />
            <span className="w-2 h-2 rounded-full bg-otter-400 animate-dot" style={{ animationDelay: '0.15s' }} />
            <span className="w-2 h-2 rounded-full bg-otter-400 animate-dot" style={{ animationDelay: '0.3s' }} />
          </div>
        </div>
      </>
    )
  }

  return (
    <>
      {/* 三栏布局响应式降级——外层 relative 为窄屏抽屉提供定位上下文。
          断点策略（Tailwind 默认）：≥lg(1024px) 三栏全开；md(768px)~lg 右栏折叠为悬浮抽屉；
          <md 左右栏均抽屉化，聊天区独占。面板组件保持挂载（状态不丢），仅容器显隐。 */}
      <div className="relative flex min-h-0 flex-1 gap-3 overflow-hidden p-3 max-sm:p-2">
        {((!isMdUp && leftDrawerOpen) || (!isLgUp && rightDrawerOpen)) && (
          <div aria-hidden="true" className="absolute inset-x-2 bottom-2 top-17 z-40 sm:inset-x-3 sm:bottom-3 sm:top-18 rounded-3xl bg-stone-950/20"
            onClick={() => { setLeftDrawerOpen(false); setRightDrawerOpen(false) }} />
        )}
        {/* 左栏：≥md 常驻；<md 抽屉化（absolute 悬浮，不挤压聊天区） */}
        <div
          id="left-panel-drawer"
          className={`${isMdUp ? 'contents' : `${leftDrawerOpen ? '' : 'hidden '}absolute bottom-2 left-2 top-17 z-50 sm:bottom-3 sm:left-3 sm:top-18`}`}
        >
          <LeftPanel conversations={conversations} activeId={activeId || ''} onSelect={handleSelectConv} onNewConversation={handleNewConv} onContextMenu={handleContextMenu} otters={Object.values(allOtters).flat()} />
        </div>
        <ChatView conversation={activeConv} messages={activeMessages} state={pageState} onSend={handleSend} onStopStream={stopStream} onRetryMessage={handleRetryMessage} onRetry={() => { setPageState('normal'); showToast('正在重试...', 'info') }} onGoToSettings={() => navigate('/settings')} onArchive={handleArchive} otters={activeOtters} runningInvokes={runningInvokes} conversationId={activeId || ''} pinRef={pinRef} newMessagesCount={newMessagesCount} onJumpToBottom={handleJumpToBottom} onPinnedToBottom={handlePinnedToBottom} onLoadMore={loadMoreBefore} onEnsureLoaded={ensureMessageLoaded} loadingMore={loadingMore} hasMoreBefore={hasMoreBefore} loadMoreError={loadMoreError} unreadSeparatorSeq={unreadSeparatorSeq} highlightMessageId={highlightMessageId} cardPreview={cardPreview} onConfirmCard={confirmCardPreview} onRejectCard={rejectCardPreview} userName={userName} linkedResources={activeLinkedRes} showProcessDetail={showProcessDetail} onToggleProcessDetail={() => setShowProcessDetail(v => !v)}
          panelControls={!isLgUp && (
            <>
              {!isMdUp && (
                <button
                  type="button"
                  onClick={() => { setLeftDrawerOpen(o => !o); setRightDrawerOpen(false) }}
                  title="对话列表"
                  aria-expanded={leftDrawerOpen}
                  aria-controls="left-panel-drawer"
                  aria-label={leftDrawerOpen ? '收起对话列表面板' : '展开对话列表面板'}
                  className="flex min-h-8 min-w-8 items-center justify-center rounded-lg drawer-fab text-stone-600"
                >
                  <PanelLeft className="size-4" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                onClick={() => { setRightDrawerOpen(o => !o); setLeftDrawerOpen(false) }}
                title="参与者"
                aria-expanded={rightDrawerOpen}
                aria-controls="right-panel-drawer"
                aria-label={rightDrawerOpen ? '收起参与者面板' : '展开参与者面板'}
                className="flex min-h-8 min-w-8 items-center justify-center rounded-lg drawer-fab text-stone-600"
              >
                <PanelRight className="size-4" aria-hidden="true" />
              </button>
            </>
          )}
        />
        {/* 右栏：≥lg 常驻；<lg 抽屉化。md~lg 区间聊天区 = 全宽 - 左栏(224px)，不再被右栏挤 <500px */}
        <div
          id="right-panel-drawer"
          className={`${isLgUp ? 'contents' : `${rightDrawerOpen ? '' : 'hidden '}absolute bottom-2 right-2 top-17 z-50 sm:bottom-3 sm:right-3 sm:top-18`}`}
        >
          <RightPanel
            conversation={activeConv || conversations[0]}
            otters={activeOtters}
            sessions={sessions}
            invokeStates={invokeStates}
            onOpenSession={(otterId) => {
              const otter = (allOtters[activeId || ''] || []).find(o => o.id === otterId)
              if (otter) setSessionModalOtter(otter)
            }}
            onAbortInvoke={handleAbortInvoke}
            onRetryInvoke={handleRetryInvoke}
            /* linkedResources 及其管理 props 随关键资源 tab 退役——
               产物展示走中间栏时间轴（ChatView），管理走对话通道 */
            onCreateSmallOtter={() => setModal({ type: 'create-otter' })}
            onDissolveOtter={(oid) => setModal({ type: 'dissolve', otterId: oid })}
            onRestartOtter={(oid) => setModal({ type: 'restart', otterId: oid })}
            onOpenOtterDetail={(oid) => setModal({ type: 'otter-detail', otterId: oid })}
            // 定时任务 props
            scheduledTasks={scheduledTasks}
            scheduledTasksLoading={scheduledTasksLoading}
            onToggleScheduledTask={toggleScheduledTaskStatus}
            onCreateScheduledTask={() => setScheduledTaskModal({ type: 'create' })}
            onEditScheduledTask={(task) => setScheduledTaskModal({ type: 'edit', task })}
            onDeleteScheduledTask={async (taskId) => {
              if (confirm('确定要删除这个定时任务吗？')) {
                await deleteScheduledTask(taskId)
              }
            }}
            onTriggerScheduledTask={triggerScheduledTask}
            onViewScheduledTaskHistory={(taskId) => setExecutionHistoryTaskId(taskId)}
          />
        </div>
      </div>

      {ctxMenu && activeConvForMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={closeCtxMenu} />
          <div className="fixed glass-overlay rounded-2xl p-1 z-50 min-w-[150px]" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
            {activeConvForMenu.status !== 'archived' && (
              <div onClick={() => ctxAction(activeConvForMenu.pinned ? 'unpin' : 'pin', ctxMenu.cid)} className="px-2.5 py-1.5 rounded-lg text-xs cursor-pointer hover:bg-white/40 text-stone-600">{activeConvForMenu.pinned ? '取消置顶' : '置顶'}</div>
            )}
            {/* delta（检视严重 3）：archived 对话禁用点击——className 置灰挡不住 onClick，
                本 PR 让 archived 对话首次可右键，不守卫则确认后走 400 报错路径 */}
            <div onClick={() => { if (activeConvForMenu.status !== 'archived') ctxAction('archive', ctxMenu.cid) }} className={`px-2.5 py-1.5 rounded-lg text-xs ${activeConvForMenu.status !== 'archived' ? 'cursor-pointer hover:bg-white/40 text-stone-600' : 'text-stone-300 cursor-not-allowed'}`}>归档对话</div>
          </div>
        </>
      )}

      <ConversationModals modal={modal} otters={activeOtters} sessions={sessions} onClose={handleCloseModal} onConfirmNewConv={confirmNewConv} onConfirmArchive={confirmArchive} onConfirmCreateOtter={confirmCreateOtter} onConfirmDissolve={confirmDissolve} onConfirmRestart={confirmRestart} onOpenRestart={handleOpenRestart} onOpenDissolve={handleOpenDissolve} />

      {/* 定时任务 Modal */}
      {scheduledTaskModal.type !== 'none' && (
        <ScheduledTaskModal
          mode={scheduledTaskModal.type === 'create' ? 'create' : 'edit'}
          task={scheduledTaskModal.task}
          onSave={async (data) => {
            if (scheduledTaskModal.type === 'create') {
              await createScheduledTask(data)
            } else if (scheduledTaskModal.task) {
              await updateScheduledTask(scheduledTaskModal.task.id, data)
            }
            setScheduledTaskModal({ type: 'none' })
          }}
          onClose={() => setScheduledTaskModal({ type: 'none' })}
        />
      )}

      {/* 执行历史 Modal */}
      {executionHistoryTaskId && (
        <ExecutionHistoryModal
          taskId={executionHistoryTaskId}
          onClose={() => setExecutionHistoryTaskId(null)}
          onJumpToMessage={handleJumpToMessage}
        />
      )}

      {/* Session 弹窗（獭 invoke 历史 + 流式过程） */}
      {sessionModalOtter && (
        <SessionModal
          otter={sessionModalOtter}
          conversationId={activeId || ''}
          onClose={() => setSessionModalOtter(null)}
          liveEvents={sessionLiveEvents}
          liveListeners={sessionLiveListeners}
        />
      )}
    </>
  )
}
