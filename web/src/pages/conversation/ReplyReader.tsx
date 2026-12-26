import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { LoaderCircle, MessageSquareReply } from 'lucide-react'
import type { ReplyOriginDTO, ReplyReaderEntryDTO, ReplyReaderPageDTO, ReplyReaderWindowDTO } from '@contract/api/entry'
import { readReplies } from '../../api/client'
import type { LocalMessage } from '../../lib/mappers'

type View = { mode: 'mine' } | { mode: 'related' | 'window'; entryId: string }
type ReaderContextValue = { mine(button: HTMLButtonElement): void; jumpLatestMine(button: HTMLButtonElement): void; locatingMine: boolean; show(id: string, button?: HTMLButtonElement): void; previews: Record<string, ReplyReaderEntryDTO> }
const Reader = createContext<ReaderContextValue | null>(null)

const actionStyle = 'rounded-lg px-2 py-1 text-xs text-stone-700 hover:bg-stone-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-700'

export function MyMessagesButton() {
  const reader = useContext(Reader)
  return <button type="button" className={`${actionStyle} shrink-0`} onClick={event => reader?.mine(event.currentTarget)}>我的发言</button>
}

/** 输入框工具行内的一键直达图标按钮：定位最近一次本人发言，不悬浮压消息、不占额外高度。 */
export function JumpToMyLastButton() {
  const reader = useContext(Reader)
  const busy = reader?.locatingMine ?? false
  return <button
    type="button"
    data-testid="jump-my-last"
    aria-label="跳到我最近的发言"
    title="跳到我最近的发言"
    disabled={busy || !reader}
    aria-busy={busy}
    className="mb-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-2xl text-stone-400 transition hover:bg-white/40 hover:text-stone-600 disabled:cursor-not-allowed disabled:opacity-40"
    onPointerDown={event => event.stopPropagation()}
    onClick={event => reader?.jumpLatestMine(event.currentTarget)}
  >{busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <MessageSquareReply className="h-4 w-4" />}</button>
}

export function ReplyQuote({ origin }: { origin: ReplyOriginDTO }) {
  const reader = useContext(Reader)
  if (!reader) return null
  const preview = reader.previews[origin.entryId]
  const label = origin.kind === 'declared_reply' ? (preview?.mine ? '回复你' : `回复${preview?.author ?? '原话'}`)
    : origin.kind === 'handoff' ? `接棒自${preview?.author ?? '原发言'}` : '本次输入'
  return <button
    type="button"
    className="mb-2 block w-full min-w-0 truncate rounded-md border-l-2 border-stone-400 bg-stone-500/10 px-2 py-1 text-left text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-700"
    onClick={event => reader.show(origin.entryId, event.currentTarget)}
    aria-label={`${label}：查看原话`}
    title={preview?.text}
  >
    <strong>{label}</strong><span className="ml-2">{preview?.text ?? '查看原话'}</span>
  </button>
}

/** 本地可确定的本人 web 气泡：senderId 为 web 渠道本人常量（与 PartnerResolver.isPartner('user') 同口径）且非外部渠道；
 *  飞书/微信/colink 等其他 sender_id 的 st==='user' 条目不算本人，交回服务端 mode=mine 鉴权。 */
function isLocalOwnWebBubble(m: LocalMessage): boolean {
  return m.st === 'user' && m.si === 'user' && (!m.src || m.src === 'web')
}

function anchorInChat(root: HTMLElement | null, id: string) {
  return root?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`)
}

/** Keyed by conversation; all read state is local and never mutates the timeline. */
export function ReplyReader({ conversationId, messages, chatRoot, pinRef, ensureLoaded, children }: {
  conversationId: string
  messages: readonly LocalMessage[]
  chatRoot: RefObject<HTMLElement | null>
  pinRef: RefObject<boolean>
  ensureLoaded?: (id: string, maxBatches?: number) => Promise<boolean>
  children: ReactNode
}) {
  const [views, setViews] = useState<View[]>([])
  const view = views.at(-1)
  const [previews, setPreviews] = useState<Record<string, ReplyReaderEntryDTO>>({})
  const [jump, setJump] = useState<{ node: HTMLElement; list: HTMLElement; top: number }>()
  const [locating, setLocating] = useState(false)
  const [locatingMine, setLocatingMine] = useState(false)
  const [mineNotice, setMineNotice] = useState<string>()
  const from = useRef<HTMLButtonElement>(null)
  const focusPosition = useRef<{ list: HTMLElement; id: string; offset: number } | undefined>(undefined)
  const alive = useRef(true)
  const locateToken = useRef(0)
  const mineToken = useRef(0)
  const mineAbort = useRef<AbortController>(undefined)
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const highlightTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const highlightedNode = useRef<HTMLElement>(undefined)
  const jumpWasPinned = useRef(true)
  useEffect(() => () => {
    alive.current = false
    mineAbort.current?.abort()
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    if (highlightTimer.current) clearTimeout(highlightTimer.current)
  }, [])
  const previewIds = [...new Set(messages.flatMap(message => message.replyOrigin ? [message.replyOrigin.entryId] : []))].slice(-40).join(',')
  useEffect(() => {
    if (!conversationId || !previewIds) return
    const abort = new AbortController()
    void readReplies<ReplyReaderPageDTO>(conversationId, { mode: 'previews', ids: previewIds }, abort.signal).then(page => {
      if (!abort.signal.aborted) setPreviews(Object.fromEntries(page.items.map(item => [item.id, item])))
    }).catch(() => {})
    return () => abort.abort()
  }, [conversationId, previewIds])
  useEffect(() => () => {
    // Removing the keyed reader after conversation switch must not restore a position into the new chat.
    jump?.node.classList.remove('highlight-message')
  }, [jump])

  function holdChat() {
    const list = chatRoot.current?.querySelector<HTMLElement>('[data-reply-reader-scroll]')
    if (!list || jump) return
    const listTop = list.getBoundingClientRect().top
    const first = [...list.querySelectorAll<HTMLElement>('[data-message-id]')].find(el => el.getBoundingClientRect().bottom > listTop + 1)
    focusPosition.current = first ? { list, id: first.dataset.messageId!, offset: first.getBoundingClientRect().top - listTop } : undefined
    pinRef.current = false
  }

  function backToChat() {
    setViews([])
    if (jump) {
      jump.list.scrollTop = jump.top
      jump.node.classList.remove('highlight-message')
      setJump(undefined)
      pinRef.current = jumpWasPinned.current
    }
    if (highlightTimer.current) clearTimeout(highlightTimer.current)
    highlightedNode.current?.classList.remove('highlight-message')
    highlightedNode.current = undefined
    const pos = focusPosition.current
    focusPosition.current = undefined
    if (pos) requestAnimationFrame(() => {
      const node = anchorInChat(pos.list, pos.id) ?? pos.list.querySelector<HTMLElement>('[data-message-id]')
      if (node) pos.list.scrollTop += (node.getBoundingClientRect().top - pos.list.getBoundingClientRect().top) - pos.offset
    })
    requestAnimationFrame(() => from.current?.focus({ preventScroll: true }))
  }
  function scrollToNode(id: string): boolean {
    const node = anchorInChat(chatRoot.current, id)
    const list = node?.closest<HTMLElement>('[data-reply-reader-scroll]')
    if (!node || !list) return false
    jump?.node.classList.remove('highlight-message')
    const top = jump?.list === list ? jump.top : list.scrollTop
    pinRef.current = false
    node.classList.add('highlight-message')
    list.scrollTop += node.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 4
    setViews([])
    setJump({ node, list, top })
    return true
  }
  async function locateInTimeline(id: string, maxBatches: number): Promise<boolean> {
    if (!ensureLoaded) return false
    if (scrollToNode(id)) return true
    if (!focusPosition.current) holdChat()
    setLocating(true)
    try {
      const ok = await ensureLoaded(id, maxBatches).catch(() => false)
      return alive.current && ok && scrollToNode(id)
    } finally {
      if (alive.current) setLocating(false)
    }
  }
  function show(id: string, button?: HTMLButtonElement) {
    if (button) from.current = button
    if (scrollToNode(id)) return
    if (!ensureLoaded) {
      holdChat()
      setViews([{ mode: 'window', entryId: id }])
      return
    }
    const token = ++locateToken.current
    void locateInTimeline(id, 5).then(ok => {
      if (!ok && alive.current && token === locateToken.current) setViews([{ mode: 'window', entryId: id }])
    })
  }
  function notifyMine(message: string) {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    setMineNotice(message)
    noticeTimer.current = setTimeout(() => { if (alive.current) setMineNotice(undefined) }, 3000)
  }
  /** 短暂高亮（自动消隐），替代旧版跳完一直挂着高亮直到手动返回的悬挂态。 */
  function flashHighlight(node: HTMLElement, durationMs: number) {
    if (highlightTimer.current) clearTimeout(highlightTimer.current)
    if (highlightedNode.current !== node) highlightedNode.current?.classList.remove('highlight-message')
    node.classList.add('highlight-message')
    highlightedNode.current = node
    highlightTimer.current = setTimeout(() => {
      node.classList.remove('highlight-message')
      if (highlightedNode.current === node) highlightedNode.current = undefined
    }, durationMs)
  }

  /** 消息区未被悬浮输入覆盖层遮挡的安全可视带（左右留 16px / 12px 呼吸边距）。 */
  function safeBand(list: HTMLElement): { top: number; bottom: number } {
    const listRect = list.getBoundingClientRect()
    const overlay = chatRoot.current?.querySelector<HTMLElement>('[data-chat-input-overlay]')
    const overlayTop = overlay?.getBoundingClientRect().top
    const top = listRect.top + 16
    const bottom = overlayTop != null && overlayTop > top ? Math.min(listRect.bottom, overlayTop) - 12 : listRect.bottom
    return { top, bottom: Math.max(top + 1, bottom) }
  }

  /**
   * 跳到「我的最近发言」专用定位：
   * - 目标已完整落在安全可视带内 → 只高亮，不滚动、不动 pinRef、不出「回到刚才」。
   *   （旧版一律滚到列表顶 1/4 处并 pinRef=false，会把排在下面的最新回复压进输入框背后且不再贴底。）
   * - 目标在视口外或被输入框遮挡 → 滚到安全可视带中央，保存原锚点供「回到刚才」连同 pin 一并恢复。
   */
  function scrollMineToNode(id: string): boolean {
    const node = anchorInChat(chatRoot.current, id)
    const list = node?.closest<HTMLElement>('[data-reply-reader-scroll]')
    if (!node || !list) return false
    const band = safeBand(list)
    const rect = node.getBoundingClientRect()
    setViews([])
    if (rect.top >= band.top && rect.bottom <= band.bottom) {
      flashHighlight(node, 2500)
      return true
    }
    const wasPinned = jump?.list === list ? jumpWasPinned.current : pinRef.current
    jump?.node.classList.remove('highlight-message')
    const top = jump?.list === list ? jump.top : list.scrollTop
    if (!jump) holdChat()
    jumpWasPinned.current = wasPinned
    const bandHeight = band.bottom - band.top
    const visibleHeight = Math.min(rect.height, bandHeight)
    const desiredTop = band.top + (bandHeight - visibleHeight) / 2
    list.scrollTop += rect.top - desiredTop
    pinRef.current = false
    setJump({ node, list, top })
    flashHighlight(node, 3000)
    return true
  }

  async function locateMine(id: string, button?: HTMLButtonElement) {
    if (button) from.current = button
    if (scrollMineToNode(id)) return
    if (!ensureLoaded) { notifyMine('该发言尚未加载到当前时间线'); return }
    setLocating(true)
    try {
      const ok = await ensureLoaded(id, 5).catch(() => false)
      if (ok && alive.current && scrollMineToNode(id)) return
      if (alive.current) notifyMine('该发言尚未加载到当前时间线')
    } finally {
      if (alive.current) setLocating(false)
    }
  }

  /** 本地窗口内目标 DOM 尚未挂载时的重试：只等渲染帧与短延时，绝不调向上前插历史的 ensureLoaded。 */
  async function locatePendingLocalMine(id: string) {
    setLocating(true)
    try {
      await new Promise<void>(resolve => { requestAnimationFrame(() => resolve()) })
      if (!alive.current || scrollMineToNode(id)) return
      await new Promise<void>(resolve => setTimeout(resolve, 60))
      if (!alive.current) return
      if (scrollMineToNode(id)) return
      notifyMine('该发言正在加载到当前时间线，请稍候重试')
    } finally {
      if (alive.current) setLocating(false)
    }
  }

  async function jumpLatestMine(button: HTMLButtonElement) {
    // 优先用本地时间线最后一条可确定的本人 web 气泡（与 PartnerResolver.isPartner('user') 同口径）：
    // 即时定位、无网络往返，避开飞书/微信/colink 等其他 sender_id 的 st==='user' 条目，
    // 也不受 mode=mine 只认 authoredByUserId 导致历史消息漏配、或取到比本地窗口更旧条目的影响。
    const localLast = [...messages].reverse().find(isLocalOwnWebBubble)
    if (localLast) {
      if (anchorInChat(chatRoot.current, localLast.id)) {
        scrollMineToNode(localLast.id)
        return
      }
      await locatePendingLocalMine(localLast.id)
      return
    }
    mineAbort.current?.abort()
    const abort = new AbortController()
    mineAbort.current = abort
    const token = ++mineToken.current
    const stale = () => abort.signal.aborted || !alive.current || mineToken.current !== token
    setLocatingMine(true)
    try {
      const page = await readReplies<ReplyReaderPageDTO>(conversationId, { mode: 'mine' }, abort.signal)
      if (stale()) return
      const latest = page.items[0]
      if (!latest) { notifyMine('暂无可定位的我的发言'); return }
      await locateMine(latest.id, button)
    } catch {
      if (!stale()) notifyMine('定位我的最近发言失败，请重试')
    } finally {
      if (!stale()) setLocatingMine(false)
    }
  }
  return <Reader.Provider value={{ previews, show, jumpLatestMine, locatingMine, mine: button => { from.current = button; holdChat(); setViews([{ mode: 'mine' }]) } }}>
    {children}
    {locating && <div role="status" className="absolute left-1/2 top-14 z-20 -translate-x-1/2 rounded-xl bg-white px-3 py-1.5 text-xs text-stone-700 shadow">正在定位原话…</div>}
    {mineNotice && <div role="status" data-testid="jump-my-last-notice" className="absolute left-1/2 top-24 z-20 -translate-x-1/2 rounded-xl bg-white px-3 py-1.5 text-xs text-stone-700 shadow">{mineNotice}</div>}
    {jump && <button type="button" className="absolute right-4 top-14 z-10 rounded-xl bg-white px-3 py-1.5 text-xs shadow" onClick={backToChat}>回到刚才</button>}
    {view && <ReaderDialog view={view} conversationId={conversationId}
      close={backToChat} back={views.length > 1 ? () => setViews(current => current.slice(0, -1)) : undefined}
      locateInChat={ensureLoaded ? id => { void locateInTimeline(id, 40) } : undefined}
      open={next => {
        if (next.mode === 'window') show(next.entryId)
        else setViews(current => [...current, next])
      }} />}
  </Reader.Provider>
}

function ReaderDialog({ view, conversationId, close, back, open, locateInChat }: {
  view: View; conversationId: string; close(): void; back?: () => void; open(view: View): void; locateInChat?: (id: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  const entryId = view.mode === 'mine' ? undefined : view.entryId
  return <dialog ref={dialog} aria-labelledby="reply-reader-title" onCancel={event => { event.preventDefault(); close() }}
    className="fixed inset-y-0 right-0 m-0 ml-auto h-full max-h-full w-full max-w-lg overflow-y-auto bg-white p-4 text-stone-800 shadow-xl backdrop:bg-stone-900/20 sm:p-6">
    <header className="sticky top-0 mb-4 flex items-center gap-2 bg-white py-2">
      {back && <button type="button" className={actionStyle} onClick={back}>返回</button>}
      <h2 id="reply-reader-title" className="flex-1 font-semibold">{view.mode === 'mine' ? '我的发言' : view.mode === 'related' ? '已关联的后续' : '原话与附近消息'}</h2>
      {locateInChat && view.mode !== 'mine' && <button type="button" className={actionStyle} onClick={() => locateInChat(view.entryId)}>在时间线定位</button>}
      <button type="button" autoFocus className={actionStyle} onClick={close}>关闭回看</button>
    </header>
    <ReaderContent key={`${view.mode}:${entryId ?? ''}`} view={view} conversationId={conversationId} open={open} />
  </dialog>
}

function ReaderContent({ view, conversationId, open }: { view: View; conversationId: string; open(view: View): void }) {
  const [items, setItems] = useState<ReplyReaderEntryDTO[]>([])
  const [next, setNext] = useState<number>()
  const [cursor, setCursor] = useState<number>()
  const [attempt, reload] = useState(0)
  const [status, setStatus] = useState<'loading' | 'loaded' | 'missing' | 'failed'>('loading')
  const entryId = view.mode === 'mine' ? undefined : view.entryId
  useEffect(() => {
    const abort = new AbortController()
    const query = { mode: view.mode, ...(entryId && { target: entryId }), ...(cursor && { cursor: String(cursor) }) }
    setStatus('loading')
    void readReplies<ReplyReaderPageDTO | ReplyReaderWindowDTO>(conversationId, query, abort.signal).then(res => {
      if (abort.signal.aborted) return
      const page = 'around' in res ? { items: res.around, next: undefined } : res
      setItems(current => cursor ? [...current, ...page.items.filter(item => !current.some(previous => previous.id === item.id))] : page.items)
      setNext(page.next)
      setStatus('loaded')
    }).catch((error: { status?: number }) => {
      if (!abort.signal.aborted) setStatus(error.status === 404 ? 'missing' : 'failed')
    })
    return () => abort.abort()
  }, [attempt, conversationId, cursor, entryId, view.mode])
  return <>
    {status === 'loading' && <p role="status">正在加载…</p>}
    {status === 'missing' && <p role="status">原消息不可查看。</p>}
    {status === 'failed' && <p role="status">暂时无法加载。<button type="button" className={actionStyle} onClick={() => reload(n => n + 1)}>重试</button></p>}
    {status === 'loaded' && !items.length && <p>{view.mode === 'mine' ? '暂无可确认由你发出的消息。' : '没有已关联的条目，并不等于没有回复。'}</p>}
    <ol className="space-y-2">
      {items.map(item => <li key={item.id} className={`rounded-xl border p-3 ${view.mode === 'window' && item.id === entryId ? 'border-teal-500 bg-teal-50' : 'border-stone-200'}`}>
        <div className="text-xs text-stone-600">{item.mine ? '你' : item.author} · <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
          {view.mode === 'related' && (item.kind === 'declared_reply' ? ' · 明确回复' : ' · 输入关联')}
        </div>
        <p className="mt-1 whitespace-pre-wrap break-words text-sm">{item.text}</p>
        {view.mode !== 'window' && <button type="button" className={actionStyle} onClick={() => open({ mode: 'window', entryId: item.id })}>看这条</button>}
        {view.mode === 'mine' && <button type="button" className={actionStyle} onClick={() => open({ mode: 'related', entryId: item.id })}>看已关联的后续</button>}
      </li>)}
    </ol>
    {next && status === 'loaded' && <button type="button" className={actionStyle} onClick={() => setCursor(next)}>加载更多</button>}
  </>
}
