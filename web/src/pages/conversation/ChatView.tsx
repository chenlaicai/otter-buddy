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
  /** 底部流内输入分区 ref——作为分割条/输入框容器与包含块，读取父级 <main> 高度做比例 clamp */
  const composerRef = useRef<HTMLDivElement>(null)
  /** 分割条拖动中的输入框高度——与输入内容无关（固定边界拍板），仅拖动/恢复时变化 */
  const [inputHeight, setInputHeight] = useState(INPUT_HEIGHT_DEFAULT)
  const [dockOpenSignal, setDockOpenSignal] = useState(0)

  /** mount/首帧：恢复持久化高度（需 overlay 已挂载才能 clamp 容器比例上限）。
   * -恢复也过卡片态收紧 clamp——卡片在场时存的旧高度（可能超收紧上限）
   *  开场即收回，不等首次拖动 */
  useEffect(() => {
    const overlay = composerRef.current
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
    const overlay = composerRef.current
    if (!overlay) return
    const { limit, floor } = cardAwareInputLimit(overlay)
    cardLimitRef.current = limit
    setCardFloorPx(floor)
    setInputHeight(h => Math.min(h, limit))
  }, [cardId])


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
    const overlay = composerRef.current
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
    // relative 作为消息区内部浮窗与 ReplyReader 绝对定位提示的 containing block；
    // 底部输入分区已改为流内 shrink-0 子项，不再靠 absolute 叠在 main 底部。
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
        onOpenMattersDock={() => setDockOpenSignal(n => n + 1)}
      />

      {/* 底部流内输入分区：作为 <main> flex 列的最后一个 shrink-0 子元素固定在底部，
          上方消息区 flex-1 min-h-0 独立滚动，滚动视口底边与输入分区顶边天然齐平（不再悬浮遮挡）。
          保留 max-h-[60%] 与卡片态收紧 clamp：大卡片 + 高输入时总高不超过 main 的 60%，
          消息区恒留 ≥40% 可视高度，卡片内容区内部滚动、发送/拒绝按钮恒可见。 */}
      <div ref={composerRef} data-chat-composer className="relative z-10 shrink-0 max-h-[60%] flex flex-col">
        {/* 分割条热区：输入分区顶沿流内热区（不向上负 margin 压消息区），拖动改变输入框固定高度 */}
        <div
          onPointerDown={handleSplitterPointerDown}
          className="group relative h-2 cursor-row-resize touch-none z-20 shrink-0"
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
        {/* 卡片提交预览槽位：位于分割条下方、输入框上方，随输入分区一起在流内占据底部空间 */}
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
        {/* 悬浮待办台挂在流内输入分区（relative）内，FAB/面板/toast 以 CSS bottom:calc(100% + …)
            相对分区顶沿定位，不依赖 JS 测量分区高度 */}
        {props.conversation && (
          <FloatingMattersDock
            conversationId={props.conversationId}
            messages={props.messages}
            otters={props.otters}
            linkedResources={props.linkedResources}
            onEnsureLoaded={props.onEnsureLoaded}
            openSignal={dockOpenSignal}
          />
        )}
      </div>
      {showMachineModal && (
        <ExecutionMachineModal
          conversationId={props.conversationId}
          onClose={() => setShowMachineModal(false)}
        />
      )}
      </ReplyReader>
    </main>
  )
}
