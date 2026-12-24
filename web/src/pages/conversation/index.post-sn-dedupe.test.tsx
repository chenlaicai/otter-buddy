// @vitest-environment jsdom
/**
 * F20261224wsnmq：POST 发送流 handler 接线组件级测试（#2328 审视跟进 3/4）。
 *
 * 覆盖两条链路到 upsertUserEntryMessage 的接线时序，锁定用户气泡不重复残留：
 *   时序 A：tmp 乐观气泡 → 常驻 SSE entry.user 替换 → POST 流 entry.user 随后到达
 *   时序 B：常驻 SSE entry.user 已替换 tmp → POST 流 entry.user 才到（去重幂等）
 *   sn 映射：POST 侧 realMsg 直接替换 tmp 时必须快照 senderName 进 sn
 *   （修复前 realMsg 缺 sn，IM 用户气泡回退全局名「我」——红证据）。
 *
 * 后端证据：POST SSE 流复用 broadcaster，entry.user 载荷含 senderName
 * （message-controller.ts broadcastEvent 条件展开 userEntry.senderName），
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

/** 页面上全部 user 气泡（bubble-content 容器） */
function userBubbles(): HTMLElement[] {
  return [...container.querySelectorAll('.bubble-user')] as HTMLElement[]
}

/** user 气泡所在消息行的显示名（header 的 font-semibold span） */
function bubbleName(bubble: HTMLElement): string {
  const header = bubble.parentElement!.querySelector('div > span.font-semibold')
  return header?.textContent ?? ''
}

async function flushBatcher() {
  await act(async () => { await new Promise(r => setTimeout(r, 120)) })
}

describe('F20261224wsnmq：POST 发送流 realMsg 接线（sn 映射 + 去重不残留）', () => {
  it('sn 映射：POST 流 entry.user 直接替换 tmp 时快照 senderName（修复前红：显示回退全局名）', async () => {
    await mountPage()
    await typeAndSend('你好 sn 映射')
    // tmp 乐观气泡：默认显示全局名
    expect(userBubbles()).toHaveLength(1)
    expect(bubbleName(userBubbles()[0]!)).toBe('测试用户')

    // POST 流 entry.user（后端 broadcastEvent 携带 senderName——IM 身份链）
    act(() => {
      postStream!.push(entryUserFrame({
        entryId: 'e-sn-1', sequenceNum: 7, senderId: 'ou_joy', body: '你好 sn 映射',
        createdAt: '2026-12-24T00:30:00.000Z', yieldTargets: [], senderName: 'joy',
      }))
    })
    await flushBatcher()

    // 修复断言：realMsg 替换 tmp 后只有一条气泡，显示快照名（修复前 sn 缺失 → 回退「测试用户」）
    expect(userBubbles()).toHaveLength(1)
    expect(userBubbles()[0]!.textContent).toContain('你好 sn 映射')
    expect(bubbleName(userBubbles()[0]!)).toBe('joy')
  })

  it('时序 A：tmp → 常驻 SSE entry.user 替换 → POST 流同 entryId 随后到达 → 仅一条气泡', async () => {
    await mountPage()
    await typeAndSend('时序 A 消息')
    expect(userBubbles()).toHaveLength(1)

    // 常驻通道先到：替换 tmp（真实 entryId + seq 接管）
    act(() => {
      SSEStubXHR.instances[0]!.tick(entryUserFrame({
        entryId: 'e-a-1', sequenceNum: 8, senderId: 'ou_joy', body: '时序 A 消息',
        createdAt: '2026-12-24T00:31:00.000Z', yieldTargets: [], senderName: 'joy',
      }))
    })
    await flushBatcher()
    expect(userBubbles()).toHaveLength(1)
    expect(bubbleName(userBubbles()[0]!)).toBe('joy')

    // POST 流同 entryId 随后到达：upsertUserEntryMessage 幂等，不重复
    act(() => {
      postStream!.push(entryUserFrame({
        entryId: 'e-a-1', sequenceNum: 8, senderId: 'ou_joy', body: '时序 A 消息',
        createdAt: '2026-12-24T00:31:00.000Z', yieldTargets: [], senderName: 'joy',
      }))
    })
    await flushBatcher()

    expect(userBubbles()).toHaveLength(1)
    expect(userBubbles()[0]!.textContent).toContain('时序 A 消息')
    expect(bubbleName(userBubbles()[0]!)).toBe('joy')
    expect(container.textContent).not.toContain('tmp-')
  })

  it('时序 B：常驻 SSE 已替换 tmp → POST 流才到 → 不残留重复气泡且内容正确', async () => {
    await mountPage()
    await typeAndSend('时序 B 消息')

    // SSE 先到（替换 tmp）
    act(() => {
      SSEStubXHR.instances[0]!.tick(entryUserFrame({
        entryId: 'e-b-1', sequenceNum: 9, senderId: 'ou_joy', body: '时序 B 消息',
        createdAt: '2026-12-24T00:32:00.000Z', yieldTargets: [], senderName: 'joy',
      }))
    })
    await flushBatcher()
    expect(userBubbles()).toHaveLength(1)

    // POST 响应随后才到
    act(() => {
      postStream!.push(entryUserFrame({
        entryId: 'e-b-1', sequenceNum: 9, senderId: 'ou_joy', body: '时序 B 消息',
        createdAt: '2026-12-24T00:32:00.000Z', yieldTargets: [], senderName: 'joy',
      }))
    })
    await flushBatcher()

    const bubbles = userBubbles()
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0]!.textContent).toContain('时序 B 消息')
    // tmp 全局名气泡不得残留
    expect(bubbleName(bubbles[0]!)).toBe('joy')
  })
})
