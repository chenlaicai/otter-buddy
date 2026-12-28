// @vitest-environment jsdom
/**
 * POST 发送流 handler 接线组件级测试（来源：点击确认卡重复 user 消息修复的审视跟进）。
 *
 * 覆盖两条链路到 upsertUserEntryMessage 的接线时序，锁定用户气泡不重复残留：
 *   POST 先到：POST 流 entry.user 直接替换 tmp 乐观气泡（此时 realMsg 的 senderName
 *   映射被真实消费——快照进 sn，气泡显示快照名而非全局名），常驻 SSE 同 entryId 随后到达。
 *   SSE 先到：常驻 SSE entry.user 已替换 tmp，POST 流同 entryId 才到（去重幂等）。
 *   另有一条 POST 单独先到的 sn 映射用例。
 *
 * 后端证据：POST SSE 流复用 broadcaster，entry.user 载荷条件展开 senderName
 * （message-controller 的 broadcastEvent 与 subscribeBroadcasterForPostStream），
 * 前端 POST handler 收到的 data 与常驻通道同构。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'

document.body.innerHTML = '<div id="root"></div>'
const { default: ConversationPage } = await import('./index')

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

/** stub 的 XHR：常驻 SSE 通道（仿 sysmsg-fold-sse 测试惯例） */
class SSEStubXHR {
  static instances: SSEStubXHR[] = []
  responseText = ''
  onprogress: (() => void) | null = null
  onerror: (() => void) | null = null
  onload: (() => void) | null = null
  constructor() { SSEStubXHR.instances.push(this) }
  open() {}
  setRequestHeader() {}
  send() {}
  abort() {}
  tick(data: string) { this.responseText += data; this.onprogress?.() }
}

const conv = { id: 'conv-sn', title: 'SN映射验证', status: 'active', pinned: false, lastMessagePreview: '', updatedAt: '2026-12-24T00:00:00Z' }

function json(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 })
}

/** POST 发送流：受控 ReadableStream，测试侧手动推 SSE 帧 */
let postStream: { push(frame: string): void; close(): void } | null = null

function makePostStreamResponse(): Response {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
  const enc = new TextEncoder()
  postStream = {
    push: (frame) => controller.enqueue(enc.encode(frame)),
    close: () => controller.close(),
  }
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function entryUserFrame(d: Record<string, unknown>) {
  return `event: entry.user\ndata: ${JSON.stringify(d)}\n\n`
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  SSEStubXHR.instances = []
  postStream = null
  vi.stubGlobal('XMLHttpRequest', SSEStubXHR)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = (typeof input !== 'string' && (input as Request).method) || init?.method || 'GET'
    if (method === 'POST' && url.includes('/messages')) return makePostStreamResponse()
    if (method === 'POST') return json({})
    if (url.includes('/entries')) return json({ hasMore: false, entries: [] })
    if (url.includes('/participants')) return json([])
    if (url.includes('/unread')) return json({ lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null })
    if (url.includes('/invokes')) return json({ invokes: [] })
    if (url.includes('/key-resources')) return json({ resources: [] })
    if (url.includes('/scheduled-tasks') || url.includes('/attachments')) return json([])
    if (url.includes('/api/conversations/')) return json({})
    if (/^\/api\/otters\/[^/]+\/sessions/.test(url)) return json([])
    if (url.startsWith('/api/conversations?') || url === '/api/conversations') return json({ items: [conv], total: 1 })
    if (url.startsWith('/api/settings')) return json({ userName: '测试用户' })
    console.warn('[post-sn-dedupe-test] unmocked API call:', url)
    return json({})
  }))
})

afterEach(async () => {
  postStream?.close()
  act(() => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountPage() {
  const router = createMemoryRouter([{ path: '/conversation/:id', element: <ConversationPage /> }], { initialEntries: ['/conversation/conv-sn'] })
  await act(async () => { root.render(<RouterProvider router={router} />) })
  await act(async () => { await new Promise(r => setTimeout(r, 300)) })
}

/** 输入文本并点发送（steer 主按钮），等 tmp 乐观气泡落 DOM */
async function typeAndSend(text: string) {
  const textarea = container.querySelector('textarea')!
  expect(textarea, '输入框应已渲染').toBeTruthy()
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(textarea, text)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const sendBtn = [...container.querySelectorAll('button')].find(b => (b as HTMLButtonElement).title.startsWith('发送（steer'))
  expect(sendBtn, '发送按钮应已渲染').toBeTruthy()
  await act(async () => { sendBtn!.click() })
  // MessageBatcher 50ms 合并窗口——tmp 气泡 flush 后才落 state
  await act(async () => { await new Promise(r => setTimeout(r, 150)) })
}

/** 页面上全部 user 正文容器（全局无气泡后为 .msg-content[data-sender-kind=user]） */
function userBubbles(): HTMLElement[] {
  return [...container.querySelectorAll('.msg-content[data-sender-kind="user"]')] as HTMLElement[]
}

/** user 气泡所在消息行的显示名（header 的 font-semibold span） */
function bubbleName(bubble: HTMLElement): string {
  const header = bubble.parentElement!.querySelector('div > span.font-semibold')
  return header?.textContent ?? ''
}

async function flushBatcher() {
  await act(async () => { await new Promise(r => setTimeout(r, 120)) })
}

function postFrame(entryId: string, seq: number, body: string) {
  return entryUserFrame({
    entryId, sequenceNum: seq, senderId: 'ou_joy', body,
    createdAt: '2026-12-24T00:30:00.000Z', yieldTargets: [], senderName: 'joy',
  })
}

function sseFrame(entryId: string, seq: number, body: string) {
  return entryUserFrame({
    entryId, sequenceNum: seq, senderId: 'ou_joy', body,
    createdAt: '2026-12-24T00:30:00.000Z', yieldTargets: [], senderName: 'joy',
  })
}

describe('POST 发送流 realMsg 接线：sn 映射 + 双通道到达顺序去重不残留', () => {
  it('sn 映射：POST 流 entry.user 直接替换 tmp 时快照 senderName（变异目标：删 POST sn 单行应变红）', async () => {
    await mountPage()
    await typeAndSend('你好 sn 映射')
    // tmp 乐观气泡：默认显示全局名
    expect(userBubbles()).toHaveLength(1)
    expect(bubbleName(userBubbles()[0]!)).toBe('测试用户')

    // POST 流 entry.user（后端 broadcastEvent 携带 senderName——IM 身份链）
    act(() => { postStream!.push(postFrame('e-sn-1', 7, '你好 sn 映射')) })
    await flushBatcher()

    // 修复断言：realMsg 替换 tmp 后只有一条气泡，显示快照名（缺 sn 时回退「测试用户」）
    expect(userBubbles()).toHaveLength(1)
    expect(userBubbles()[0]!.textContent).toContain('你好 sn 映射')
    expect(bubbleName(userBubbles()[0]!)).toBe('joy')
  })

  it('POST 先到：POST 流 entry.user 替换 tmp 后常驻 SSE 同 entryId 随后到达 → 仅一条气泡（反向顺序去重）', async () => {
    await mountPage()
    await typeAndSend('POST先到消息')
    expect(userBubbles()).toHaveLength(1)
    expect(bubbleName(userBubbles()[0]!)).toBe('测试用户')

    // POST 流先到：realMsg 直接替换 tmp（senderName 映射在此被真实消费）
    act(() => { postStream!.push(postFrame('e-a-1', 8, 'POST先到消息')) })
    await flushBatcher()
    expect(userBubbles()).toHaveLength(1)
    expect(bubbleName(userBubbles()[0]!)).toBe('joy')

    // 常驻 SSE 同 entryId 随后到达：幂等，不重复不换名
    act(() => { SSEStubXHR.instances[0]!.tick(sseFrame('e-a-1', 8, 'POST先到消息')) })
    await flushBatcher()

    expect(userBubbles()).toHaveLength(1)
    expect(userBubbles()[0]!.textContent).toContain('POST先到消息')
    expect(bubbleName(userBubbles()[0]!)).toBe('joy')
  })

  it('SSE 先到：常驻 SSE 已替换 tmp → POST 流才到 → 不残留重复气泡且内容正确', async () => {
    await mountPage()
    await typeAndSend('SSE先到消息')

    // SSE 先到（替换 tmp）
    act(() => { SSEStubXHR.instances[0]!.tick(sseFrame('e-b-1', 9, 'SSE先到消息')) })
    await flushBatcher()
    expect(userBubbles()).toHaveLength(1)

    // POST 响应随后才到
    act(() => { postStream!.push(postFrame('e-b-1', 9, 'SSE先到消息')) })
    await flushBatcher()

    const bubbles = userBubbles()
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0]!.textContent).toContain('SSE先到消息')
    // tmp 全局名气泡不得残留
    expect(bubbleName(bubbles[0]!)).toBe('joy')
  })
})
