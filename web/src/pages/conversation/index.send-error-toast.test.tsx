// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'

const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }))
let capturedOnSend: ((text: string, mentionOtterIds?: string[], attachments?: unknown, mode?: string) => Promise<void>) | undefined

vi.mock('../../components/Toast', () => ({ showToast: showToastMock }))
vi.mock('./ChatView', () => ({
  ChatView: (props: { onSend?: typeof capturedOnSend }) => {
    capturedOnSend = props.onSend
    return <div data-testid="chat-view-stub" />
  },
}))

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
const { default: ConversationPage } = await import('./index')

let container: HTMLDivElement
let root: Root
let cardConfirmCalls = 0
let nextMessagesResponse: () => Response = () => new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } })

class XHRStub {
  open() {}
  setRequestHeader() {}
  send() {}
  abort() {}
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  showToastMock.mockClear()
  capturedOnSend = undefined
  cardConfirmCalls = 0
  nextMessagesResponse = () => json({ error: 'boom' }, 500)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.stubGlobal('XMLHttpRequest', XHRStub)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = (typeof input !== 'string' && (input as Request).method) || init?.method || 'GET'
    if (method === 'POST' && url.includes('/card-confirmations')) {
      cardConfirmCalls++
      return json({ error: 'gone' }, 404)
    }
    if (method === 'POST' && url.includes('/messages')) return nextMessagesResponse()
    if (url.includes('/entries')) return json({ hasMore: false, entries: [] })
    if (url.includes('/participants')) return json([])
    if (url.includes('/unread')) return json({ lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null })
    if (url.includes('/invokes')) return json({ invokes: [] })
    if (url.includes('/key-resources')) return json({ resources: [] })
    if (url.includes('/scheduled-tasks') || url.includes('/attachments') || url.includes('/matters') || url.includes('/signals')) return json([])
    if (url.startsWith('/api/conversations?') || url === '/api/conversations') return json({ items: [{ id: 'conv-1', title: 't', status: 'active' }], total: 1 })
    if (url.startsWith('/api/settings')) return json({ userName: '测试用户' })
    return json({})
  }))
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

async function mount() {
  const router = createMemoryRouter([{ path: '/conversation/:id', element: <ConversationPage /> }], { initialEntries: ['/conversation/conv-1'] })
  await act(async () => { root.render(<RouterProvider router={router} />) })
  await act(async () => { await new Promise(r => setTimeout(r, 100)) })
}

describe('普通消息发送失败提示（拆闸后统一走 /messages）', () => {
  it('发送 N合入 普通文字只请求 /messages，不请求 /card-confirmations', async () => {
    nextMessagesResponse = () => new Response('event: message\ndata: {}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    await mount()
    await act(async () => {
      try { await capturedOnSend!('2371合入') } catch { /* ignore */ }
    })
    expect(cardConfirmCalls).toBe(0)
    const fetchMock = vi.mocked(fetch)
    const msgCalls = fetchMock.mock.calls.filter(([input, init]) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      const method = (typeof input !== 'string' && (input as Request).method) || init?.method || 'GET'
      return method === 'POST' && url.includes('/messages')
    })
    expect(msgCalls).toHaveLength(1)
  })

  it('/messages 返回 409 时只弹一条带后端原因和状态码的 toast', async () => {
    nextMessagesResponse = () => json({ error: 'merge_pr 未找到搭档合入授权原话' }, 409)
    await mount()
    expect(capturedOnSend).toBeTruthy()
    await act(async () => {
      try { await capturedOnSend!('2371合入') } catch { /* 按契约 rethrow */ }
      await new Promise(r => setTimeout(r, 50))
    })
    expect(cardConfirmCalls).toBe(0)
    expect(showToastMock.mock.calls).toHaveLength(1)
    const [msg] = showToastMock.mock.calls[0]!
    expect(msg).toBe('发送失败（409）：merge_pr 未找到搭档合入授权原话')
    expect(showToastMock.mock.calls.some(c => c[0] === '发送失败')).toBe(false)
  })

  it('非 JSON 错误响应也只弹一条带状态码的提示', async () => {
    nextMessagesResponse = () => new Response('Bad Gateway', { status: 502 })
    await mount()
    await act(async () => {
      try { await capturedOnSend!('hello') } catch { /* ignore */ }
      await new Promise(r => setTimeout(r, 50))
    })
    expect(showToastMock.mock.calls).toHaveLength(1)
    expect(showToastMock.mock.calls[0]![0]).toBe('发送失败（502）')
  })
})
