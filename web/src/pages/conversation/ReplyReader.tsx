import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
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

/** 输入框上方的一键直达入口：定位最近一次本人发言，不打开回看面板。 */
export function JumpToMyLastButton() {
  const reader = useContext(Reader)
  const busy = reader?.locatingMine ?? false
  return <button
    type="button"
    data-testid="jump-my-last"
    title="在主时间线定位我最近一次发送的消息"
    disabled={busy || !reader}
    aria-busy={busy}
    className={`${actionStyle} absolute right-3 bottom-full z-10 mb-1 shrink-0 rounded-full border border-stone-200/90 bg-white/95 shadow-sm`}
    onPointerDown={event => event.stopPropagation()}
    onClick={event => reader?.jumpLatestMine(event.currentTarget)}
  >{busy ? '定位中…' : '跳到我的最近发言'}</button>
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
  useEffect(() => () => {
    alive.current = false
    mineAbort.current?.abort()
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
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
    }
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
  async function jumpLatestMine(button: HTMLButtonElement) {
    mineAbort.current?.abort()
    const abort = new AbortController()
    mineAbort.current = abort
    const token = ++mineToken.current
    const stale = () => abort.signal.aborted || !alive.current || mineToken.current !== token
    setLocatingMine(true)
    try {
      // 与「我的发言」面板同源：服务端按本人 web 实发且 sequence_num DESC 排好序，第一条即最近一次。
      const page = await readReplies<ReplyReaderPageDTO>(conversationId, { mode: 'mine' }, abort.signal)
      if (stale()) return
      const latest = page.items[0]
      if (!latest) { notifyMine('暂无可定位的我的发言'); return }
      show(latest.id, button)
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
