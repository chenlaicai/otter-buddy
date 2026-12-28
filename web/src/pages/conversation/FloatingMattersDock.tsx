/**
 * 悬浮待办台（v6 悬浮待办栏定稿落地）。
 *
 * 定位与纪律（沿用 MattersPanel 的只读透明窗口原则，平移到对话区右下角）：
 * - 数据源全部真实：待办走既有 useMatters（open + 近期闭环，30s 轮询），产物走 linkedResources；
 *   主按钮琥珀计数只统计 WAITING_PARTNER（DONE_PENDING_CONFIRM 是交付收尾知会，不冒充待拍板）。
 * - 不在面板里做「假裁决」：前端不调接口改 matter 状态、不编造「N合入」口令、不做本地已合并状态。
 *   拍板卡主按钮「去对话拍板」收起浮层并定位到真实简报卡/来源消息（卡片按钮经 useCardBridge
 *   强制预览闸门核验后发送），搭档在对话区拍板、獭用工具代执行迁移（SYSTEM.md 待办裁决纪律）。
 * - 「再看看」只是组件内存态单行折叠（刷新即失、不写 localStorage/DB），tooltip 明示不改待办状态。
 * - 「回来继续拍」轻胶囊挂在 ChatView <main> 内（稳定容器，不随浮层关闭销毁），5s 自动消失，点击重开。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  Inbox, ChevronDown, ChevronRight, X, ArrowUpRight, Pause, CircleCheck, Check,
  GitPullRequest, FileText, Lightbulb, Gamepad2, ExternalLink,
} from 'lucide-react'
import type { MatterDTO } from '../../api/client'
import type { LocalLinkedResource, LocalMessage, LocalOtter } from '../../lib/mappers'
import { fmtTimeShort } from '../../lib/utils'
import { useMatters, effectiveWaitingSince } from './hooks/useMatters'

const STATE_LABEL: Record<string, string> = {
  OPEN: '待认领',
  WAITING_OTTER: '獭办理中',
  WAITING_PARTNER: '等你决定',
  DONE_PENDING_CONFIRM: '已交付·待确认',
  CLOSED: '已闭环',
  SUPERSEDED: '已被取代',
  ABANDONED: '不做',
}

function fmtWaited(since: string, now: number): string {
  const ms = now - new Date(since).getTime()
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '刚更新'
  if (minutes < 60) return `已等 ${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `已等 ${hours} 小时`
  return `已等 ${Math.floor(hours / 24)} 天`
}

function formatCarrierLabel(kind: string | null, ref: string | null): string {
  if (kind === 'scheduled_task') return `定时任务${ref ? ` ${ref.slice(0, 8)}` : ''}`
  if (kind === 'issue') return `issue ${ref ?? ''}`
  if (kind === 'partner_board') return '搭档看板'
  return ''
}

/** 从 payload 中提取简报摘要（yield 登记为 {"brief": reason}，手动登记可能非 JSON——容错返回 null） */
function extractBrief(payload: string | null): string | null {
  if (!payload) return null
  try {
    const parsed: unknown = JSON.parse(payload)
    if (parsed && typeof parsed === 'object' && typeof (parsed as { brief?: unknown }).brief === 'string') {
      const brief = (parsed as { brief: string }).brief.trim()
      return brief || null
    }
  } catch {
    // 非 JSON payload 静默降级为 waitingFor / title
  }
  return null
}

function dpcResultLabel(matter: MatterDTO): string | null {
  const raw = matter.resolution?.split('\n')[0]?.trim() || matter.waitingFor?.trim() || ''
  return raw ? raw.slice(0, 50) : null
}

/** DPC 主标题沿用旧面板口径：交付结果作主标题，旧方案标题不冒充确认对象 */
function dpcHeadline(matter: MatterDTO): string {
  return `已交付收尾：${dpcResultLabel(matter) ?? '待补充交付结果说明'}`
}

/**
 * 拍板卡「去对话拍板」的目标消息：
 * - mergeTarget.sourceRef 指向 PR 决策卡来源条目，且已在本地消息中 → 优先直达原卡；
 * - 否则 originMessageId 是发起拍板的 yield 条目，其前方最近的 html-card 消息即 L2 简报卡；
 *   找不到简报卡则落回 yield 条目本身（上下文紧邻）。
 */
export function findDecisionTargetId(
  matter: MatterDTO,
  messages: ReadonlyArray<Pick<LocalMessage, 'id' | 'content'>>,
): string | null {
  const sourceRef = matter.mergeTarget?.sourceRef
  if (sourceRef && messages.some(m => m.id === sourceRef)) return sourceRef
  if (!matter.originMessageId) return sourceRef ?? null
  const idx = messages.findIndex(m => m.id === matter.originMessageId)
  if (idx < 0) return matter.originMessageId
  for (let i = idx - 1; i >= 0 && i >= idx - 8; i--) {
    if (messages[i].content.includes('```html-card')) return messages[i].id
  }
  return matter.originMessageId
}

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return value.replace(/"/g, '')
}

function isHttpUrl(url: string | null): url is string {
  return !!url && /^https?:\/\//i.test(url)
}

const TIMELINE_ARTIFACT_TYPES = new Set(['pr', 'file', 'fact', 'game'])

const ARTIFACT_TYPE_META: Record<string, { label: string; Icon: typeof FileText }> = {
  pr: { label: 'PR', Icon: GitPullRequest },
  file: { label: '文档', Icon: FileText },
  fact: { label: '事实', Icon: Lightbulb },
  game: { label: '游戏', Icon: Gamepad2 },
}

/** PR 状态文字只认 unfurl 真实状态，未抓取时不猜（ArtifactCard 同口径） */
function artifactPrState(resource: LocalLinkedResource): { text: string; color: string } {
  if (resource.type !== 'pr') return { text: '', color: '#78716c' }
  // 与 PrStateBadge / UnfurlCard 同口径：只认 github-api 结构化投影，og 兜底即使带 state 也不展示
  if (resource.unfurl?.source !== 'github-api') return { text: '', color: '#78716c' }
  const state = resource.unfurl?.state?.toUpperCase()
  if (state === 'MERGED') return { text: '已合并', color: '#0f766e' }
  if (state === 'CLOSED') return { text: '已关闭', color: '#78716c' }
  if (state === 'OPEN') {
    return resource.unfurl?.isDraft
      ? { text: '草稿', color: '#78716c' }
      : { text: '开放中', color: '#15803d' }
  }
  return { text: '', color: '#78716c' }
}

export interface FloatingMattersDockProps {
  conversationId: string
  messages: LocalMessage[]
  otters: LocalOtter[]
  linkedResources?: LocalLinkedResource[]
  onEnsureLoaded?: (messageId: string, maxBatches?: number) => Promise<boolean>
  inputOverlayRef: RefObject<HTMLDivElement | null>
  /** 外部请求打开浮层的信号计数（递增即打开「待办」tab——供发言下方拍板注记点击唤起） */
  openSignal?: number
}

export function FloatingMattersDock({
  conversationId,
  messages,
  otters,
  linkedResources,
  onEnsureLoaded,
  inputOverlayRef,
  openSignal,
}: FloatingMattersDockProps) {
  const { matters, loading, recentClosed } = useMatters(conversationId || null)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'todo' | 'artifacts'>('todo')
  /** 本地「再看看」折叠态（仅内存态，不落持久化、不改 matter 状态） */
  const [heldIds, setHeldIds] = useState<ReadonlySet<string>>(() => new Set())
  const [overlayHeight, setOverlayHeight] = useState(0)
  const [mainHeight, setMainHeight] = useState(0)
  const [returnCount, setReturnCount] = useState<number | null>(null)
  /** 独立等待时钟：每分钟一跳 + 回前台立即校正（沿用旧面板，防挂置多日等待时长冻结） */
  const [tickNow, setTickNow] = useState(() => Date.now())

  const rootRef = useRef<HTMLDivElement>(null)
  const toastTimerRef = useRef<number | null>(null)
  const flashTimerRef = useRef<number | null>(null)

  // 输入覆盖层与 <main> 实高观测——FAB 动态吸附输入覆盖层上方 10px，浮层位于 FAB 上方 10px
  useEffect(() => {
    const overlay = inputOverlayRef.current
    const main = rootRef.current?.closest('main') ?? overlay?.parentElement ?? null
    const measure = () => {
      if (overlay) setOverlayHeight(Math.round(overlay.getBoundingClientRect().height))
      if (main) setMainHeight(Math.round(main.getBoundingClientRect().height))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const ro = new ResizeObserver(measure)
    if (overlay) ro.observe(overlay)
    if (main) ro.observe(main)
    return () => ro.disconnect()
  }, [inputOverlayRef])

  // 独立等待时钟
  useEffect(() => {
    const bump = () => setTickNow(Date.now())
    const timer = window.setInterval(bump, 60_000)
    window.addEventListener('visibilitychange', bump)
    window.addEventListener('focus', bump)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('visibilitychange', bump)
      window.removeEventListener('focus', bump)
    }
  }, [])

  // 点外部 / Esc 关闭浮层
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // 切会话重置本地 UI 状态（不把上一对话的折叠/浮层/胶囊带过来）
  useEffect(() => {
    setOpen(false)
    setTab('todo')
    setHeldIds(new Set())
    setReturnCount(null)
    if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current)
  }, [conversationId])

  // 外部唤起信号（对话内「在右下角悬浮台处理 →」按钮）
  useEffect(() => {
    if (openSignal != null && openSignal > 0) {
      setOpen(true)
      setTab('todo')
    }
  }, [openSignal])

  // 卸载清理定时器与临时高亮类（捕获 root 元素引用，避免 cleanup 时 ref 已变更）
  useEffect(() => {
    const rootEl = rootRef.current
    return () => {
      if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current)
      if (flashTimerRef.current != null) window.clearTimeout(flashTimerRef.current)
      const main = rootEl?.closest('main')
      main?.querySelectorAll('.ux-dock-flash').forEach(n => n.classList.remove('ux-dock-flash'))
    }
  }, [])

  const getMainEl = useCallback((): HTMLElement | null => {
    return rootRef.current?.closest('main') ?? inputOverlayRef.current?.closest('main') ?? null
  }, [inputOverlayRef])

  const flashTarget = useCallback((el: HTMLElement) => {
    if (flashTimerRef.current != null) window.clearTimeout(flashTimerRef.current)
    const main = getMainEl()
    main?.querySelectorAll('.ux-dock-flash').forEach(n => n.classList.remove('ux-dock-flash'))
    el.classList.add('ux-dock-flash')
    flashTimerRef.current = window.setTimeout(() => el.classList.remove('ux-dock-flash'), 2400)
  }, [getMainEl])

  const openReturnToast = useCallback((count: number) => {
    if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current)
    setReturnCount(count)
    toastTimerRef.current = window.setTimeout(() => setReturnCount(null), 5000)
  }, [])

  const scrollToMessage = useCallback(async (targetId: string) => {
    const findEl = () => {
      const root = getMainEl()
      if (!root) return null
      return root.querySelector<HTMLElement>(`[data-message-id="${cssEscape(targetId)}"]`)
        ?? root.querySelector<HTMLElement>(`[data-linked-entry-ids~="${cssEscape(targetId)}"]`)
        ?? null
    }
    let el = findEl()
    if (!el && onEnsureLoaded) {
      await onEnsureLoaded(targetId, 8)
      el = findEl()
    }
    if (!el) return
    if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    flashTarget(el)
  }, [getMainEl, onEnsureLoaded, flashTarget])

  // 防御非数组响应/宿主 mock（如未给 listMatters 配默认返回值的测试）：异常响应降级空列表，绝不打挂对话页
  const safeMatters = useMemo(() => (Array.isArray(matters) ? matters : []), [matters])
  const safeRecentClosed = useMemo(() => (Array.isArray(recentClosed) ? recentClosed : []), [recentClosed])

  const { approvals, followUps } = useMemo(() => {
    const byWaitStart = (a: MatterDTO, b: MatterDTO) => {
      const sa = effectiveWaitingSince(a)
      const sb = effectiveWaitingSince(b)
      if (sa !== sb) return sa < sb ? -1 : 1
      return a.id < b.id ? -1 : 1
    }
    const appr = safeMatters.filter(m => m.state === 'WAITING_PARTNER').sort(byWaitStart)
    const follow = safeMatters.filter(m => m.state !== 'WAITING_PARTNER').sort(byWaitStart)
    return { approvals: appr, followUps: follow }
  }, [safeMatters])

  const activeArtifacts = useMemo(() => {
    return (linkedResources ?? [])
      .filter(r => TIMELINE_ARTIFACT_TYPES.has(r.type) && r.status === 'active')
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
      .slice(0, 50)
  }, [linkedResources])

  const ownerName = useCallback(
    (id: string | null) => (id ? otters.find(o => o.id === id)?.name ?? '' : ''),
    [otters],
  )

  /** 「去对话拍板」：定位原简报卡（不经面板直接改状态，裁决口令与真实性由对话内卡片/发言承担） */
  const handleGoDecide = useCallback((matter: MatterDTO) => {
    const targetId = findDecisionTargetId(matter, messages) ?? messages[messages.length - 1]?.id ?? null
    setOpen(false)
    openReturnToast(approvals.length)
    if (targetId) void scrollToMessage(targetId)
  }, [messages, approvals.length, openReturnToast, scrollToMessage])

  /** 「对照上下文」：定位 yield 上下文条目（originMessageId），收起浮层 + 回来继续拍胶囊 */
  const handleContext = useCallback((matter: MatterDTO) => {
    const targetId = matter.originMessageId
      ?? matter.mergeTarget?.sourceRef
      ?? messages[messages.length - 1]?.id
      ?? null
    setOpen(false)
    openReturnToast(approvals.length)
    if (targetId) void scrollToMessage(targetId)
  }, [messages, approvals.length, openReturnToast, scrollToMessage])

  const handleLocateArtifact = useCallback((resourceId: string) => {
    setOpen(false)
    const main = getMainEl()
    const el = main?.querySelector<HTMLElement>(`[data-artifact-id="${cssEscape(resourceId)}"]`)
    if (!el) return
    if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    flashTarget(el)
  }, [getMainEl, flashTarget])

  const handleHold = useCallback((matterId: string) => {
    setHeldIds(prev => {
      const next = new Set(prev)
      next.add(matterId)
      return next
    })
  }, [])

  const handleUnhold = useCallback((matterId: string) => {
    setHeldIds(prev => {
      const next = new Set(prev)
      next.delete(matterId)
      return next
    })
  }, [])

  const windowFloor = messages.length ? messages[0].ts : ''
  const fabBottom = overlayHeight + 10
  const panelBottom = fabBottom + 34 + 10
  const toastBottom = fabBottom + 34 + 8
  const panelMaxHeight = mainHeight > 0 ? Math.max(160, mainHeight - panelBottom - 12) : 480

  const renderApprovalCard = (m: MatterDTO) => {
    const primarySmall = (
      <button
        type="button"
        className="ux-primary-btn ux-dock-primary-sm"
        data-testid="dock-decide-primary"
        onClick={() => handleGoDecide(m)}
        title="收起面板并定位到原简报卡，在对话区完成拍板"
      >
        去对话拍板
      </button>
    )
    if (heldIds.has(m.id)) {
      return (
        <div key={m.id} className="ux-dock-held-row" data-matter-id={m.id} data-testid="dock-matter-held">
          <span className="ux-dock-muted-icon"><Pause size={12} /></span>
          <span className="ux-dock-ellipsis" style={{ fontSize: 12, color: '#57534e', flex: 1 }}>{m.title}</span>
          <button type="button" className="ux-dock-text-btn" data-testid="dock-unhold" onClick={() => handleUnhold(m.id)}>
            展开
          </button>
          {primarySmall}
        </div>
      )
    }

    const brief = extractBrief(m.payload)
    const waitingFor = m.waitingFor?.trim() || ''
    const summaryText = brief || waitingFor
    const recText = brief && waitingFor && brief !== waitingFor ? waitingFor : ''
    const kindLabel = m.mergeTarget ? `PR #${m.mergeTarget.number}` : m.level ? `${m.level} 拍板` : '待拍板'
    const who = ownerName(m.ownerOtterId)
    const hasDetail = (summaryText && summaryText !== m.title) || (recText && recText !== m.title)

    return (
      <div key={m.id} className="ux-dock-card" data-matter-id={m.id} data-testid="dock-matter-card" data-state={m.state}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span className="ux-dock-kind-badge">{kindLabel}</span>
          <span style={{ fontSize: 10.5, color: '#a8a29e', whiteSpace: 'nowrap' }}>
            {who ? `${who} · ` : ''}{fmtWaited(effectiveWaitingSince(m), tickNow)}
          </span>
        </div>
        <div style={{ fontSize: 13, fontWeight: 600, color: '#292524', lineHeight: 1.42, marginTop: 7 }}>
          {m.title}
        </div>
        {recText && recText !== m.title && <div className="ux-dock-rec">{recText}</div>}
        {summaryText && summaryText !== m.title && <div className="ux-dock-brief">{summaryText}</div>}
        {!hasDetail && (
          <div className="ux-dock-brief">到对话区回话即可裁决，也可点「对照上下文」先看讨论</div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
          <button
            type="button"
            className="ux-primary-btn"
            data-testid="dock-decide-primary"
            onClick={() => handleGoDecide(m)}
            title="收起面板并定位到原简报卡，在对话区完成拍板（本面板不直接改待办状态）"
          >
            去对话拍板
          </button>
          <button
            type="button"
            className="ux-ghost-btn"
            data-testid="dock-hold"
            onClick={() => handleHold(m.id)}
            title="仅在本浮层暂时收起为单行（不改待办状态，刷新恢复）"
          >
            再看看
          </button>
          <button
            type="button"
            className="ux-ctx-link"
            style={{ marginLeft: 'auto' }}
            data-testid="dock-context"
            onClick={() => handleContext(m)}
            title="收起面板，定位到相关讨论上下文；裁决请在对话区回复"
          >
            <span>对照上下文</span>
            <ArrowUpRight size={12} strokeWidth={1.8} />
          </button>
        </div>
      </div>
    )
  }

  return (
    <div ref={rootRef} style={{ display: 'contents' }} data-testid="floating-matters-dock">
      {/* 悬浮按钮：常驻层零 backdrop-filter（globals.css 性能宪法），用 --overlay-bg 近实渐变 */}
      <button
        type="button"
        className={`ux-dock-fab${open ? ' is-open' : ''}`}
        style={{ bottom: fabBottom }}
        aria-expanded={open}
        aria-label="打开悬浮待办"
        title={approvals.length
          ? `待办：${approvals.length} 件等你拍板 · ${followUps.length} 项跟进中 · ${activeArtifacts.length} 项产物`
          : `待办：已清空拍板 · ${followUps.length} 项跟进中 · ${activeArtifacts.length} 项产物`}
        data-testid="floating-matters-fab"
        onClick={() => setOpen(v => !v)}
      >
        <span style={{ display: 'inline-flex', color: '#57534e', marginRight: 6 }}>
          <Inbox size={15} strokeWidth={1.8} />
        </span>
        <span style={{ fontSize: 12.5, fontWeight: 500, color: '#292524', letterSpacing: '.01em', whiteSpace: 'nowrap' }}>
          待办
        </span>
        {approvals.length > 0 && (
          <span className="ux-seg-num amber" data-testid="floating-matters-count" style={{ marginLeft: 6, minWidth: 18, textAlign: 'center', fontSize: 11, padding: '3px 6px' }}>
            {approvals.length}
          </span>
        )}
        <span className="ux-fab-chev" style={{ marginLeft: 5 }}>
          <ChevronDown size={13} strokeWidth={1.8} />
        </span>
      </button>

      {/* 浮层：原生 .glass-overlay 材质（瞬态真玻璃） */}
      <div
        className={`ux-dock-panel glass-overlay${open ? ' is-open' : ''}`}
        style={{ bottom: panelBottom, maxHeight: panelMaxHeight }}
        aria-hidden={!open}
        role="dialog"
        aria-label="事项与产物"
        data-testid="floating-matters-panel"
      >
        <div style={{ padding: '10px 14px 9px', borderBottom: '1px solid rgba(42,32,20,.06)', flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, fontWeight: 600, color: '#292524' }}>
              <span style={{ color: '#78716c', display: 'inline-flex' }}><Inbox size={14} /></span>
              <span>事项与产物</span>
            </div>
            <button
              type="button"
              className="ux-icon-btn"
              style={{ width: 24, height: 24 }}
              aria-label="关闭"
              data-testid="floating-matters-close"
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>
          <div style={{ display: 'flex', gap: 2, padding: 3, borderRadius: 10, background: 'rgba(120,113,108,.085)' }} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'todo'}
              className={`ux-seg-tab${tab === 'todo' ? ' on' : ''}`}
              data-testid="dock-tab-todo"
              onClick={() => setTab('todo')}
            >
              <span>待办</span>
              {approvals.length > 0 && <span className="ux-seg-num amber">{approvals.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'artifacts'}
              className={`ux-seg-tab${tab === 'artifacts' ? ' on' : ''}`}
              data-testid="dock-tab-artifacts"
              onClick={() => setTab('artifacts')}
            >
              <span>产物索引</span>
              {activeArtifacts.length > 0 && <span className="ux-seg-num">{activeArtifacts.length}</span>}
            </button>
          </div>
        </div>

        {tab === 'artifacts' ? (
          <div className="ux-dock-scroll" style={{ flex: 1, overflowY: 'auto', padding: '10px 12px 12px' }} data-testid="dock-artifact-list">
            {activeArtifacts.length === 0 && (
              <div style={{ fontSize: 12, color: '#a8a29e', textAlign: 'center', padding: '16px 8px' }}>本对话暂无登记产物</div>
            )}
            {activeArtifacts.map(r => {
              const meta = ARTIFACT_TYPE_META[r.type] ?? { label: r.type, Icon: FileText }
              const Icon = meta.Icon
              const prState = artifactPrState(r)
              // 与 MessageList 混排窗口一致：窗口下界之前的产物未在当前 DOM 中，不渲染「定位」假入口
              const canLocate = (r.createdAt ?? '') >= windowFloor
              return (
                <div key={r.id} className="ux-art-row" data-testid="dock-artifact-row" data-resource-id={r.id}>
                  <span style={{ width: 28, height: 28, borderRadius: 8, background: 'rgba(120,113,108,.08)', color: '#57534e', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <Icon size={14} strokeWidth={1.75} />
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="ux-dock-ellipsis" style={{ fontSize: 12, fontWeight: 500, color: '#292524' }}>{r.title}</div>
                    <div className="ux-dock-ellipsis" style={{ fontSize: 10.5, color: '#a8a29e', marginTop: 2 }}>
                      {meta.label} · {r.createdAt ? fmtTimeShort(r.createdAt) : '时间未知'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 3, flexShrink: 0 }}>
                    {prState.text && <span style={{ fontSize: 10.5, fontWeight: 500, color: prState.color }}>{prState.text}</span>}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 2, marginRight: -4 }}>
                      <span style={{ width: 22, display: 'inline-flex', justifyContent: 'center', flexShrink: 0 }}>
                        {isHttpUrl(r.url) && (
                          <a
                            href={r.url}
                            target="_blank"
                            rel="noreferrer"
                            className="ux-icon-btn"
                            style={{ width: 22, height: 22 }}
                            title="在新标签打开"
                            aria-label={`打开 ${r.title}`}
                            data-testid={`dock-art-open-${r.id}`}
                          >
                            <ExternalLink size={12} />
                          </a>
                        )}
                      </span>
                      <span style={{ width: 28, display: 'inline-flex', justifyContent: 'flex-end', flexShrink: 0 }}>
                        {canLocate && (
                          <button
                            type="button"
                            className="ux-ctx-link"
                            style={{ fontSize: 10.5, padding: '1px 0', margin: 0, justifyContent: 'flex-end' }}
                            title="定位到时间线产物卡"
                            data-testid={`dock-art-locate-${r.id}`}
                            onClick={() => handleLocateArtifact(r.id)}
                          >
                            定位
                          </button>
                        )}
                      </span>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="ux-dock-scroll" style={{ flex: 1, overflowY: 'auto', padding: '10px 11px 11px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 2px 7px' }}>
              <span style={{ fontSize: 11, fontWeight: 500, color: '#78716c' }}>等你拍板</span>
              <span style={{ fontSize: 10.5, color: '#a8a29e' }}>裁决请到对话区回复</span>
            </div>
            {approvals.length > 0 ? approvals.map(renderApprovalCard) : (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '14px 10px', fontSize: 12, color: '#0f766e', background: 'rgba(20,184,166,.07)', borderRadius: 10, marginBottom: 8 }} data-testid="dock-empty-approvals">
                <span style={{ display: 'inline-flex' }}><CircleCheck size={15} /></span>
                <span>拍板已清空，獭们继续干活</span>
              </div>
            )}

            {/* 跟进与收尾（轻列表行，不套厚卡） */}
            <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid rgba(42,32,20,.06)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 2px 6px' }}>
                <span style={{ fontSize: 11, fontWeight: 500, color: '#78716c' }}>跟进中 · 处理与收尾</span>
                <span style={{ fontSize: 10.5, color: '#a8a29e' }}>{followUps.length} 项</span>
              </div>
              <div style={{ background: 'rgba(255,255,255,.55)', border: '1px solid rgba(42,32,20,.05)', borderRadius: 10, padding: '2px 10px' }}>
                {followUps.length === 0 && (
                  <div style={{ fontSize: 11.5, color: '#a8a29e', padding: '7px 0' }}>暂无跟进中事项</div>
                )}
                {followUps.map((f, idx) => {
                  const isDpc = f.state === 'DONE_PENDING_CONFIRM'
                  const dotColor = f.state === 'WAITING_OTTER' ? '#14b8a6' : '#d97706'
                  const metaText = isDpc
                    ? (dpcResultLabel(f) ?? f.waitingFor ?? '')
                    : [formatCarrierLabel(f.carrierKind, f.carrierRef), ownerName(f.ownerOtterId)].filter(Boolean).join(' · ')
                  return (
                    <div
                      key={f.id}
                      style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '6.5px 0', ...(idx > 0 ? { borderTop: '1px solid rgba(42,32,20,.045)' } : {}) }}
                      data-testid="dock-follow-item"
                      data-state={f.state}
                    >
                      <span style={{ width: 6, height: 6, borderRadius: '50%', background: dotColor, flexShrink: 0 }} />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="ux-dock-ellipsis" style={{ fontSize: 12, fontWeight: 500, color: '#44403c' }}>
                          {isDpc ? dpcHeadline(f) : f.title}
                        </div>
                        {metaText && f.title !== metaText && (
                          <div className="ux-dock-ellipsis" style={{ fontSize: 10.5, color: '#a8a29e', marginTop: 2 }}>{metaText}</div>
                        )}
                      </div>
                      <span style={{ fontSize: 10.5, color: '#78716c', flexShrink: 0 }}>{STATE_LABEL[f.state] ?? f.state}</span>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* 近期闭环（真实终态：CLOSED / SUPERSEDED / ABANDONED，默认收起） */}
            {safeRecentClosed.length > 0 && (
              <details className="ux-closed-sec" style={{ marginTop: 8, padding: '6px 2px 0', borderTop: '1px solid rgba(42,32,20,.06)' }}>
                <summary style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#78716c', userSelect: 'none' }}>
                  <span className="ux-closed-chev"><ChevronRight size={12} /></span>
                  <span>近期闭环（{safeRecentClosed.length}）· 留痕</span>
                </summary>
                <div style={{ marginTop: 7, display: 'flex', flexDirection: 'column', gap: 5 }} data-testid="dock-closed-list">
                  {safeRecentClosed.map(m => {
                    const label = STATE_LABEL[m.state] ?? m.state
                    const isClosed = m.state === 'CLOSED'
                    return (
                      <div
                        key={m.id}
                        title={m.resolution ?? undefined}
                        style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#57534e', background: isClosed ? 'rgba(20,184,166,.07)' : 'rgba(120,113,108,.07)', borderRadius: 7, padding: '6px 8px' }}
                        data-testid="dock-closed-item"
                        data-state={m.state}
                      >
                        <span style={{ color: isClosed ? '#0d9488' : '#78716c', display: 'inline-flex' }}>
                          <Check size={12} strokeWidth={2} />
                        </span>
                        <span className="ux-dock-ellipsis" style={{ flex: 1 }}>{m.title}</span>
                        <span style={{ color: isClosed ? '#0f766e' : '#78716c', fontWeight: 500, whiteSpace: 'nowrap' }}>{label}</span>
                      </div>
                    )
                  })}
                </div>
              </details>
            )}
            {loading && <div style={{ fontSize: 10, color: '#a8a29e', textAlign: 'center', marginTop: 6 }}>刷新中…</div>}
          </div>
        )}
      </div>

      {/* 「回来继续拍」轻胶囊：挂在 <main> 内，收起浮层后独立于浮层存活 */}
      {returnCount !== null && (
        <button
          type="button"
          className="ux-dock-toast"
          style={{ bottom: toastBottom }}
          data-testid="floating-matters-return-toast"
          onClick={() => {
            if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current)
            setReturnCount(null)
            setOpen(true)
          }}
        >
          <span>正在看上下文</span>
          <span style={{ color: '#0f766e', fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 2 }}>
            <span>回来继续拍（{returnCount}）</span>
            <ArrowUpRight size={11} strokeWidth={1.8} />
          </span>
        </button>
      )}
    </div>
  )
}
