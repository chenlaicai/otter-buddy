// @vitest-environment jsdom
/**
 *  回归：合入卡确认 409 时前端不得用「发送失败」覆盖后端具体原因，且只提示一次。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { showToast } from '../../components/Toast'

vi.mock('../../components/Toast', () => ({ showToast: vi.fn() }))

type SendFn = (text: string, mentionOtterIds?: string[], attachments?: unknown[], mode?: 'steer' | 'followUp', confirmation?: { cardId: string; pr: number }) => Promise<void>

const captured: { onSend?: SendFn } = {}

vi.mock('./ChatView', () => ({
  ChatView: (props: { onSend: SendFn }) => {
    captured.onSend = props.onSend
    return <div data-testid="chat-view-stub" />
  },
}))

import ConversationPage from './index'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let confirmResponse: () => Response

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  vi.mocked(showToast).mockClear()
  confirmResponse = () => json({ code: 'card_merge_target_invalid', error: '卡内未找到固定格式的合入提交（原因锚点XYZ）' }, 409)
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/card-confirmations')) return confirmResponse()
    if (/\/entries/.test(url)) return json({ hasMore: false, entries: [] })
    if (/\/participants/.test(url)) return json([])
    if (/\/unread/.test(url)) return json({ lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null })
    if (/\/invokes/.test(url)) return json({ invokes: [] })
    if (/\/key-resources/.test(url)) return json({ resources: [] })
    if (/\/read$/.test(url)) return json({})
    if (/(scheduled-tasks|attachments)/.test(url)) return json([])
    if (url.startsWith('/api/conversations')) return json({ items: [{ id: 'conv-a', title: 'A', status: 'active' }], total: 1 })
    if (url.startsWith('/api/settings')) return json({ userName: '测试用户' })
    return json({})
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const elementProto = (window as unknown as { Element: { prototype: Record<string, unknown> } }).Element.prototype
  if (typeof elementProto.scrollTo !== 'function') elementProto.scrollTo = () => {}
  ;(globalThis as Record<string, unknown>).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
})

async function mountAndGetSend(): Promise<SendFn> {
  const router = createMemoryRouter([{ path: '/conversation/:id', element: <ConversationPage /> }], { initialEntries: ['/conversation/conv-a'] })
  await act(async () => { root.render(<RouterProvider router={router} />) })
  await act(async () => { await new Promise(r => setTimeout(r, 50)) })
  if (!captured.onSend) throw new Error('onSend not captured')
  return captured.onSend
}

describe('卡片确认失败提示（#2331）', () => {
  it('confirmMergeCard 返回 409 时展示后端具体 error，不被外层 catch 覆盖成「发送失败」', async () => {
    const onSend = await mountAndGetSend()
    await act(async () => {
      await expect(onSend('101合入', ['author-1'], undefined, undefined, { cardId: 'e1:0', pr: 101 })).rejects.toThrow()
    })
    const errorToasts = vi.mocked(showToast).mock.calls.filter(c => c[1] === 'error').map(c => String(c[0]))
    expect(errorToasts.some(t => t.includes('原因锚点XYZ'))).toBe(true)
    expect(errorToasts).not.toContain('发送失败')
    expect(errorToasts).toHaveLength(1)
  })
})
