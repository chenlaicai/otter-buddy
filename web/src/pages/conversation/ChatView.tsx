import { JumpToMyLastButton, MyMessagesButton, ReplyReader } from "./ReplyReader"
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import {Archive, ShieldAlert, Activity, GripHorizontal, Cpu} from 'lucide-react'
import type { LocalConversation as Conversation, LocalOtter as Otter, LocalMessage as Message, LocalLinkedResource as LinkedResource } from '../../lib/mappers'
import type { OtterInvokeState } from '../../lib/invoke-tracker'
import type { CardPreview } from './hooks/useCardBridge'
import { MessageList } from './MessageList'
import { ExecutionMachineModal } from './ExecutionMachineModal'
import { MessageInput } from './MessageInput'
import { FloatingMattersDock } from './FloatingMattersDock'
import { useAttachmentStaging, type StagedAttachment } from './hooks/useAttachmentStaging'

interface ChatViewProps {
  panelControls?: ReactNode
  conversation: Conversation | null
  messages: Message[]
  state: 'normal' | 'empty' | 'loading' | 'error' | 'no-llm'
  onSend: (text: string, mentionOtterIds?: string[], attachments?: StagedAttachment[], mode?: 'steer' | 'followUp') => void | Promise<void>
  onStopStream: (messageId: string) => void
  onRetryMessage: (messageId: string) => void
  onRetry: () => void
  onGoToSettings: () => void
  onArchive: () => void
  otters: Otter[]
  runningInvokes?: ReadonlyArray<Pick<OtterInvokeState, 'otterId' | 'otterName'>>
  // 滚动 props 透传
  conversationId: string
  pinRef: RefObject<boolean>
  newMessagesCount?: number
  onJumpToBottom?: () => void
  /** 回锚清零——MessageList floating→pinned 转换时透传（清 newMessagesCount） */
  onPinnedToBottom?: () => void
  onLoadMore?: () => void
  onEnsureLoaded?: (messageId: string, maxBatches?: number) => Promise<boolean>
  loadingMore?: boolean
  hasMoreBefore?: boolean
  /** 加载历史失败态（透传给 MessageList 加载入口） */
  loadMoreError?: boolean
  unreadSeparatorSeq?: number | null
  highlightMessageId?: string | null
  /** 用户在设置中配置的称呼 */
  userName?: string
  /** 文类产物摘要卡数据源 */
  linkedResources?: LinkedResource[]
  /** 过程明细开关（内存态——刷新回默认关闭） */
  showProcessDetail?: boolean
  onToggleProcessDetail?: () => void
  /** 卡片提交待确认预览（输入框上方单槽位） */
  cardPreview?: CardPreview | null
  onConfirmCard?: () => void
  onRejectCard?: () => void
}

/** 输入框固定边界分割条常量。搭档拍板（微信式）：消息框与输入框之间隔离
 *  边界固定、两框各自滚动、输入内容不改变边界，用户可手动拖动分割条改变上下两框大小。
 *  localStorage 持久化——下次进入恢复；clamp 下限保单行可用，上限防输入框吃掉整个聊天区 */
const INPUT_SPLIT_KEY = 'otter.chat.inputHeight'
const INPUT_HEIGHT_DEFAULT = 120
const INPUT_HEIGHT_MIN = 64
/** -（检视獭-1552 ）：卡片在场时输入有效上限动态收紧的几何常量。
 *  实测校准（检视獭探针 + 本单复测）：
 *  - INPUT_ROOT_OVERHEAD 28 = MessageInput root 的 pt-2(8) + pb-5(20)；提示行在
 *    style={height:inputHeight} 盒内（MessageInput.tsx:226），故 root 高 = inputHeight + 28 恒等
 *  - SPLITTER_H 8 = 分割条热区 h-2
 *  - CARD_FLOOR_MAX 44 = 卡片按钮行(~30) + 警示行(~14)——封顶零和下卡片收缩的最低保障，
 *    极端大卡片时不再抬高地板（消息区优先） */
const INPUT_ROOT_OVERHEAD = 28
const SPLITTER_H = 8
/** 卡片地板 = py-3×2(24) + 警示行(~14) + 按钮行(~30)：按钮行可达是硬承诺（核心
 *  价值），警示行随地板一并保住；极端大卡片时不再抬高地板（消息区优先） */
const CARD_FLOOR_MAX = 68
/** 上限取容器高的 55%——不是常量而是容器实高的比例（拖动时实时 clamp） */
function inputHeightMax(overlayEl: HTMLElement): number {
  const containerH = overlayEl.parentElement?.clientHeight ?? 0
  // 未测量（clientHeight=0，如 jsdom）时不设上限——clamp 只在有真实容器尺寸时才有意义；
  // 否则会把持久化的合理高度误吞到回退档（真实浏览器 mount 后 clientHeight 恒 >0）
  return containerH > 0 ? Math.floor(containerH * 0.55) : Infinity
}
function clampInputHeight(px: number, overlayEl: HTMLElement): number {
  return Math.min(Math.max(px, INPUT_HEIGHT_MIN), inputHeightMax(overlayEl))
}
/** -卡片在场时输入有效上限 + 卡片地板。零和公式：输入高 + 固定开销
 *  （分割条 8 + root 28）+ 卡片高 ≤ 封顶 floor(60%·main)。谁让步：输入让步（大獭方向
 *  拍板，检视方案 a/c 组合）——卡片是即时任务（待决），输入高度是偏好。地板计算以
 *  「无地板上限 limitRaw」为参照（非用户当前值）：拖到无地板上限时也保证卡片按钮行可见，
 *  与当前拖到哪无关，拖动中卡片不变 → 地板稳定。无卡时 limit=Infinity（行为零变化）。
 *  返回 floor：卡片 minHeight 用——若 60% 预算装不下地板（矮视口极端态），宁可让 overlay
 * 溢出 main 底也不裁按钮（保消息区 vs 保按钮可点，不互相牺牲） */
function cardAwareInputLimit(overlayEl: HTMLElement): { limit: number; floor: number } {
  const card = overlayEl.querySelector('[data-testid="card-preview"]') as HTMLElement | null
  if (!card) return { limit: Infinity, floor: 0 }
  const mainH = overlayEl.parentElement?.clientHeight ?? 0
  if (mainH <= 0) return { limit: Infinity, floor: 0 } // 未测量（jsdom）不收紧，同 inputHeightMax 兜底
  const cap = Math.floor(mainH * 0.6)
  const limitRaw = Math.min(inputHeightMax(overlayEl), cap - SPLITTER_H - INPUT_ROOT_OVERHEAD)
  const cardBudget = cap - SPLITTER_H - INPUT_ROOT_OVERHEAD - limitRaw
  if (card.scrollHeight <= cardBudget) return { limit: limitRaw, floor: 0 } // 卡片全放下，零地板
  const floor = Math.min(CARD_FLOOR_MAX, card.scrollHeight - cardBudget)
  return { limit: limitRaw - floor, floor }
}
/** 读持久化高度，异常值（缺失/NaN/越界）回退默认——存储可能被外部篡改或来自旧版本 */
function loadInputHeight(overlayEl: HTMLElement): number {
  const rawStr = localStorage.getItem(INPUT_SPLIT_KEY)
  if (rawStr == null) return INPUT_HEIGHT_DEFAULT
  const raw = Number(rawStr)
  // 注意：Number(null)===0 非 NaN——getItem 缺失时已提前返回，这里只需拦真 NaN（'abc' 等）
  if (!Number.isFinite(raw)) return INPUT_HEIGHT_DEFAULT
  return clampInputHeight(raw, overlayEl)
}

export function ChatView(props: ChatViewProps) {
  const { conversation: c } = props
  const staging = useAttachmentStaging(props.conversationId || null)
  // 对话动作状态（全部执行机共用 central 台账）
  const [showMachineModal, setShowMachineModal] = useState(false)
  /** 输入覆盖层容器 ref——ResizeObserver 观测目标（实高含分割条+附件行+玻璃框+
   *  底部提示行），实高变化时同步 bottomSpacerPx 给 MessageList 做等高衬垫。首帧 mount 前
   *  为 null（0px 兜底），mount 后立即触发（无内容时玻璃框实高 = inputHeight，衬垫即就位） */
  const overlayRef = useRef<HTMLDivElement>(null)
  /** 分割条拖动中的输入框高度——与输入内容无关（固定边界拍板），仅拖动/恢复时变化 */
  const [inputHeight, setInputHeight] = useState(INPUT_HEIGHT_DEFAULT)
  const [bottomSpacerPx, setBottomSpacerPx] = useState(0)
  const [dockOpenSignal, setDockOpenSignal] = useState(0)

  /** mount/首帧：恢复持久化高度（需 overlay 已挂载才能 clamp 容器比例上限）。
   * -恢复也过卡片态收紧 clamp——卡片在场时存的旧高度（可能超收紧上限）
   *  开场即收回，不等首次拖动 */
  useEffect(() => {
    const overlay = overlayRef.current
    if (!overlay) return
    setInputHeight(clampInputHeight(loadInputHeight(overlay), overlay))
  }, [])

  /** -卡片出现/换卡时重算收紧上限，超限的当前高度立即收回（不等拖动）。
   *  依赖 cardId：同卡内容恒定（summary/data 不可变）scrollHeight 不变；换卡/卡片消失时
   *  重算。拖动中卡片不变 → 上限稳定，不会拖拽中途突变 */
  const cardLimitRef = useRef<number>(Infinity)
  const [cardFloorPx, setCardFloorPx] = useState(0)
  const cardId = props.cardPreview?.cardId ?? null
  useEffect(() => {
    const overlay = overlayRef.current
    if (!overlay) return
    const { limit, floor } = cardAwareInputLimit(overlay)
    cardLimitRef.current = limit
    setCardFloorPx(floor)
    setInputHeight(h => Math.min(h, limit))
  }, [cardId])

  /** overlay 实高 → bottomSpacerPx：动态衬垫的单一数据源。依赖 [inputHeight] 重跑无妨
   *  （ResizeObserver.observe 同一目标幂等）；RO 回调在内容真实变化时同步，不依赖 deps */
  useEffect(() => {
    const overlay = overlayRef.current
    if (typeof ResizeObserver === 'undefined' || !overlay) return
    const ro = new ResizeObserver(entries => {
      const entry = entries[entries.length - 1]
      const h = entry?.contentRect?.height ?? 0
      setBottomSpacerPx(Math.round(h))
    })
    ro.observe(overlay)
    return () => ro.disconnect()
  }, [inputHeight])

  /** 分割条拖动：pointerdown 捕获起点 → window 级 pointermove（拖出分割条热区仍跟踪，
   *  setPointerCapture 在 iframe/边界场景不可靠，window 监听 + pointerup 兜底更稳）→
   *  pointerup/pointercancel 持久化。拖动只写 inputHeight（玻璃框固定高），overlay 实高随之
   *  变化，衬垫经 RO 链同步。
   * 竞态修复（检视獭发现）：onUp 不得读 inputHeightRef（useEffect 镜像在 move 与 up
   *  同一 React batch 内未 flush，读到拖动前旧值——同帧松手持久化陈旧高度，CI flake 的
   *  「拖到 160 存 120/152」即此）：改为闭包内局部 latest 变量，move 同步写入，零 React
   *  时序依赖。pointercancel（触屏被电话/手势打断）与 up 同路径：按当前最新高度收尾，
   *  高度不随悬空指针漂移。 */
  const inputHeightRef = useRef(inputHeight)
  useEffect(() => { inputHeightRef.current = inputHeight }, [inputHeight])
  const handleSplitterPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const overlay = overlayRef.current
    if (!overlay) return
    const startY = e.clientY
    const startHeight = inputHeightRef.current
    let latestHeight = startHeight
    // -拖动 clamp 用卡片态收紧上限（无卡 = Infinity，即原 55% 上限）。
    // 拖动期间卡片不变 → 上限稳定；ref 镜像供卡片出现 effect 后的拖动读最新值，避免闭包旧值
    const maxHeight = Math.min(cardLimitRef.current, inputHeightMax(overlay))
    const onMove = (ev: PointerEvent) => {
      const delta = startY - ev.clientY
      latestHeight = Math.min(Math.max(startHeight + delta, INPUT_HEIGHT_MIN), maxHeight)
      setInputHeight(latestHeight)
    }
    const onFinish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onFinish)
      window.removeEventListener('pointercancel', onFinish)
      // 松手持久化：下次进入恢复。读闭包局部 latest（同帧 up 时 useEffect 镜像未 flush）
      localStorage.setItem(INPUT_SPLIT_KEY, String(latestHeight))
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerup', onFinish, { passive: true })
    window.addEventListener('pointercancel', onFinish, { passive: true })
  }, [])

  // Only remove the rows in this send. An upload or conversation switch may happen while it awaits ACK.
  async function handleSendWithStaging(text: string, mentionOtterIds?: string[], attachments?: StagedAttachment[], mode?: 'steer' | 'followUp') {
    try {
      await props.onSend(text, mentionOtterIds, attachments, mode)
      if (attachments) staging.removeSent(attachments.map(attachment => attachment.stagingId))
    } catch {
      // 发送失败：附件保留在中转区供重试（toast 已在 handleSend 内部出过）
    }
  }

  const chatRoot = useRef<HTMLElement>(null)
  const runningNames = props.runningInvokes?.map(invoke =>
    props.otters.find(otter => otter.id === invoke.otterId)?.name || invoke.otterName || '海獭'
  ).join('、')

  return (
    // relative 显式锚定输入覆盖层（absolute bottom-0）的 containing block。
    // 背景：dev 下 .glass 的标准 backdrop-filter（建 CB）锚 main 内盒；build 压缩丢弃标准
    // 属性只留 -webkit-（不建 CB）→ 覆盖层漂到外层 wrapper 底、探出 main 13px、死区 38px
    // （CI 实测，检视獭发现；本地 dev 25px 绿是环境差异掩盖的断言失实）。relative 使两
    // 环境一致锚 main，不依赖 backdrop-filter 副作用。
    <main ref={chatRoot} className="relative min-w-0 flex-1 glass rounded-3xl flex flex-col overflow-hidden">
      <ReplyReader key={props.conversationId} conversationId={props.conversationId} messages={props.messages} chatRoot={chatRoot} pinRef={props.pinRef} ensureLoaded={props.onEnsureLoaded}>
      {/* Chat Header */}
      <div className="px-1 py-3 flex items-center justify-between gap-1 border-b border-white/40 flex-shrink-0">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-sm font-semibold text-stone-700" title={c?.title}>{c?.title || '对话'}</h1>
          {c && (
            <span
              className={`shrink-0 text-[10px] font-medium px-2 py-0.5 rounded-full ${
                c.status === 'active'
                  ? 'bg-teal-400/15 text-teal-500'
                  : 'bg-stone-400/15 text-stone-400'
              }`}
            >
              {/* 弱状态两态——completed 退役，只剩 活跃 | 已归档 */}
              {c.status === 'active' ? '活跃' : '已归档'}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {props.panelControls}
          {c && <MyMessagesButton />}
          {c && (
            <>
              {/* 过程明细开关——内存态，刷新回默认关闭 */}
              {props.onToggleProcessDetail && (
                <button
                  onClick={props.onToggleProcessDetail}
                  className={`px-2.5 py-1 text-xs font-medium rounded-lg transition flex items-center gap-1 ${
                    props.showProcessDetail
                      ? 'bg-otter-400/20 text-otter-600'
                      : 'glass-card text-stone-600 hover:bg-white/50'
                  }`}
                  title="显示工具调用过程明细（刷新后恢复默认关闭）"
                >
                  <Activity className="w-3 h-3" />
                  <span className="hidden sm:inline">{props.showProcessDetail ? '过程明细 · 开' : '过程明细'}</span>
                </button>
              )}
              <button
                onClick={() => setShowMachineModal(true)}
                className="px-2.5 py-1 text-xs font-medium rounded-lg glass-card text-stone-600 hover:bg-white/50 transition flex items-center gap-1"
                title="动作状态（查看本对话在全部执行机上的动作）"
              >
                <Cpu className="w-3 h-3" />
              </button>
              <button
                aria-label="归档"
                onClick={props.onArchive}
                disabled={c.status === 'archived'}
                className="px-2.5 py-1 text-xs font-medium rounded-lg glass-card text-stone-600 hover:bg-white/50 transition flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Archive className="w-3 h-3" /> <span className="hidden sm:inline">归档</span>
              </button>
            </>
          )}
        </div>
      </div>
      <div role="status" className={runningNames ? 'flex shrink-0 border-b border-white/40 px-3 py-1.5 text-xs text-stone-600' : 'sr-only'}>
        {runningNames && <><span className="truncate" title={runningNames}>{runningNames}</span><span className="shrink-0">正在处理</span></>}
      </div>

      {/* Message List */}
      <MessageList
        messages={props.messages}
        state={props.state}
        onStopStream={props.onStopStream}
        onRetryMessage={props.onRetryMessage}
        onRetry={props.onRetry}
        onGoToSettings={props.onGoToSettings}
        otters={props.otters}
        conversationId={props.conversationId}
        pinRef={props.pinRef}
        newMessagesCount={props.newMessagesCount}
        onJumpToBottom={props.onJumpToBottom}
        onPinnedToBottom={props.onPinnedToBottom}
        onLoadMore={props.onLoadMore}
        loadingMore={props.loadingMore}
        hasMoreBefore={props.hasMoreBefore}
        loadMoreError={props.loadMoreError}
        unreadSeparatorSeq={props.unreadSeparatorSeq}
        highlightMessageId={props.highlightMessageId}
        userName={props.userName}
        linkedResources={props.linkedResources}
        bottomSpacerPx={bottomSpacerPx}
        onOpenMattersDock={() => setDockOpenSignal(n => n + 1)}
      />

      {/* Input：覆盖层 + 固定边界——absolute 悬浮底部，脱离
          文档流不挤压消息列表；顶部 8px 分割条热区（可拖），实高经 ResizeObserver 同步给
          MessageList 做等高衬垫（旧写死 170px 预留已删，死区归零）。
          卡片预览槽位也在覆盖层内（分割条下方、输入框上方）。
          ：覆盖层总高封顶容器高的 60%——把卡片迁入后，短视口
          + 大卡片（数据 JSON 展开态最坏 ~550px）+ 输入框拉满（55%）叠加可吃掉整个消息区。
          封顶用 max-h-[60%]（百分比锚 containing block = main，非 60vh——矮窗口里 vh 可能
          大于 main 实高，overflow-hidden 的 main 会直接裁掉溢出部分，把 bug 换个形态带回来）。
          常规态消息区恒留 ≥40%（极端态——矮视口装不下卡片地板时宁溢出不裁按钮，见
          cardAwareInputLimit）。溢出时卡片内容区内部滚动；输入让步/卡片地板见 几何。
          衬垫机制零改动自动正确：RO 观测 overlay 实高，max-h clamp 后实高 = 封顶值，衬垫
          同步封顶——不会出现衬垫按未封顶自然高度算、消息被吞进 overlay 背后的错位。
          ⚠️ 容器不加 overflow-hidden：分割条热区（h-2 -mt-2）靠负 margin 探出 overlay 顶沿
          8px，容器级裁切会把热区连同 hit-test 一起裁掉（拖拽失效，e2e 场景 2/3 实证）；
          溢出收敛由卡片自身 min-h-0 + overflow-hidden 承担（flex 收缩不需要容器裁切） */}
      <div ref={overlayRef} data-chat-input-overlay className="absolute bottom-0 left-0 right-0 z-10 max-h-[60%] flex flex-col">
        {/* 分割条热区：输入区顶沿，拖动改变固定高度（仅拖动可变——输入内容不改变边界）。
            卡片在分割条下方：分割条永远在整个输入区（含卡片）的顶沿，拖动语义不变 */}
        <div
          onPointerDown={handleSplitterPointerDown}
          className="group relative h-2 -mt-2 cursor-row-resize touch-none z-20 shrink-0"
          role="separator"
          aria-orientation="horizontal"
          aria-label="拖动调整输入框高度"
          title="拖动调整输入框高度"
        >
          {/* 视觉手柄：默认隐蔽，hover/拖动时显现 */}
          <span className="absolute inset-x-0 -top-0.5 bottom-1 flex items-start justify-center pointer-events-none">
            <GripHorizontal className="w-4 h-2 text-stone-300 opacity-0 group-hover:opacity-100 transition-opacity" aria-hidden="true" />
          </span>
        </div>
        {/* 卡片提交预览槽位（强制且永久，无直接发送开关）：summary 全文 +
            data JSON 全文默认可见。根治（搭档 10-16 报告「交互卡片触发的回答点不了」）：
            旧位置是 main 文档流子元素（MessageList 后 flex-shrink-0），与 起的输入
            覆盖层（absolute bottom-0 z-10）叠放——覆盖层透明但命中测试照吃，把发送/拒绝
            按钮的点击全吞了；卡片弹出还会压矮消息视口。现挪进覆盖层内（分割条下方、输入
            框上方）：覆盖层实高自然含卡片（ResizeObserver 同步给 MessageList 做等高衬垫，
            三笔账一次结清：按钮可点 + 衬垫含卡片 + 卡片不再压视口）。
            按钮行恒可见（检视獭-1552 实测打脸过绝对承诺：卡片 min-h-0 可塌到 0，按钮随之
            被裁——处置改为 JS 几何：卡片在场时输入有效上限动态收紧、给卡片留地板，见
            cardAwareInputLimit）。卡片地板动态设 minHeight（封顶零和下若 60% 预算装
            不下地板，宁可让 overlay 溢出 main 底也不裁按钮——保消息区优先，
            保按钮可点优先，两个保障不因封顶互相牺牲） */}
        {props.cardPreview && (
          <div data-testid="card-preview" className="mx-1 mb-2 rounded-2xl border border-amber-200/60 bg-amber-50/90 px-4 py-3 flex-shrink flex flex-col min-h-0 overflow-hidden" style={{ minHeight: cardFloorPx }}>
            <div className="flex items-start gap-1.5 text-[11px] text-amber-700 mb-2 shrink-0">
              <ShieldAlert className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
              <span>以下内容由水獭卡片生成，请核对后发送；已提交的卡片不可重复提交，修改答案请让水獭重发新卡</span>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto">
              <div className="text-sm text-stone-700 whitespace-pre-wrap break-all mb-2">{props.cardPreview.summary}</div>
              {props.cardPreview.dataJson !== null && (
                <details open className="mb-2">
                  <summary className="text-[11px] text-stone-500 cursor-pointer select-none">数据 JSON（全文）</summary>
                  <pre className="mt-1 text-[11px] text-stone-500 bg-white/60 rounded-lg px-3 py-2 whitespace-pre-wrap break-all">{props.cardPreview.dataJson}</pre>
                </details>
              )}
            </div>
            <div className="flex gap-2 shrink-0">
              <button
                onClick={props.onConfirmCard}
                className="px-3 py-1 text-xs font-medium text-white rounded-xl shadow-glow transition"
                style={{ background: 'linear-gradient(135deg,#A88260,#8B6F47)' }}
              >
                发送
              </button>
              <button
                onClick={props.onRejectCard}
                className="px-3 py-1 text-xs glass-card text-stone-500 rounded-xl transition hover:bg-white/50"
              >
                拒绝
              </button>
            </div>
          </div>
        )}
        <MessageInput
          onSend={handleSendWithStaging}
          disabled={c?.status === 'archived'}
          otters={props.otters}
          conversationId={props.conversationId}
          inputHeight={inputHeight}
          staged={staging.staged}
          onRemoveAttachment={staging.remove}
          onPickFiles={staging.addFiles}
          uploadError={staging.uploadError}
          onDismissUploadError={() => staging.setUploadError(null)}
          toolbarExtra={<JumpToMyLastButton />}
        />
      </div>
      {showMachineModal && (
        <ExecutionMachineModal
          conversationId={props.conversationId}
          onClose={() => setShowMachineModal(false)}
        />
      )}
      </ReplyReader>
      {/* 悬浮待办台挂在 <main> 直接子级（不进 ReplyReader 流内文档，不受消息滚动影响），
          面板/FAB/toast 全部 absolute 锚定 <main>，bottom 吸附输入覆盖层实测高度 */}
      {props.conversation && (
        <FloatingMattersDock
          conversationId={props.conversationId}
          messages={props.messages}
          otters={props.otters}
          linkedResources={props.linkedResources}
          onEnsureLoaded={props.onEnsureLoaded}
          inputOverlayRef={overlayRef}
          openSignal={dockOpenSignal}
        />
      )}
    </main>
  )
}
