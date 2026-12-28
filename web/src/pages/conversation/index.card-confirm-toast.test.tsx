// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'

const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }))
let capturedOnSend: ((text: string, mentionOtterIds?: string[], attachments?: unknown, mode?: string, confirmation?: { cardId: string; pr: number }) => Promise<void>) | undefined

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
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.stubGlobal('XMLHttpRequest', XHRStub)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = (typeof input !== 'string' && (input as Request).method) || init?.method || 'GET'
    if (method === 'POST' && url.includes('/card-confirmations')) {
      return json({ error: 'Card target changed or cannot be verified; request a new card' }, 409)
    }
    if (method === 'POST' && url.includes('/messages')) return json({ error: 'boom' }, 500)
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

describe('#2369 确认卡失败提示不再被「发送失败」覆盖/双弹', () => {
  it('card-confirmations 返回 409：只弹一次含后端原因的提示，不出现「发送失败」toast', async () => {
    await mount()
    expect(capturedOnSend).toBeTruthy()
    await act(async () => {
      try {
        await capturedOnSend!('7217合入', undefined, undefined, undefined, { cardId: 'abc:0', pr: 7217 })
      } catch { /* handleSend 按契约 rethrow */ }
      await new Promise(r => setTimeout(r, 50))
    })
    expect(showToastMock.mock.calls).toHaveLength(1)
    const [msg] = showToastMock.mock.calls[0]!
    expect(msg).toContain('卡片确认未受理')
    expect(msg).toContain('Card target changed')
    expect(showToastMock.mock.calls.some(c => c[0] === '发送失败')).toBe(false)
  })
})
