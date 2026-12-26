// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { RefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReplyReaderEntryDTO } from '@contract/api/entry'
import type { LocalMessage } from '../../lib/mappers'

vi.mock('../../api/client', async importOriginal => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  readReplies: vi.fn(),
}))

import { ReplyReader, JumpToMyLastButton } from './ReplyReader'
import { readReplies } from '../../api/client'

const readMock = vi.mocked(readReplies)

function mineItem(id: string): ReplyReaderEntryDTO {
  return { id, text: `内容-${id}`, mine: true, author: '我', createdAt: '2026-12-24T00:00:00Z' } as ReplyReaderEntryDTO
}

function localMsg(id: string, st: 'user' | 'otter', extra?: { si?: string; src?: 'web' | 'feishu' }): LocalMessage {
  return { id, st, content: `内容-${id}`, si: 'user', src: 'web', ...extra } as unknown as LocalMessage
}

/**
 * 模拟真实 DOM 几何：
 * - 滚动视口 list 顶 100、底 500、高 400（clientHeight=400）
 * - 底部输入覆盖层 overlay 顶 410、底 500（高 90，悬浮遮挡列表底部 90px）
 * - 安全可视区 = y ∈ [116, 410]
 * 节点按内容坐标 contentTops[id] + 视口顶 100 - scrollTop 实时换算屏幕位置。
 */
const LIST_TOP = 100
const OVERLAY_TOP = 410

function renderReady(props: { messages: LocalMessage[]; pinInitial?: boolean; contentTops?: Record<string, number>; ensureLoaded?: (id: string, maxBatches?: number) => Promise<boolean> }) {
  const pinRef: RefObject<boolean> = { current: props.pinInitial ?? true }
  const chatRootRef: RefObject<HTMLDivElement | null> = { current: null }
  function Root() {
    return <div ref={el => { chatRootRef.current = el }} style={{ position: 'relative' }}>
      <ReplyReader conversationId="c1" messages={props.messages} chatRoot={chatRootRef} pinRef={pinRef} ensureLoaded={props.ensureLoaded}>
        <div data-reply-reader-scroll style={{ overflowY: 'auto' }}>
          {Object.entries(props.contentTops ?? {}).map(([id, top]) => (
            <div key={id} data-message-id={id} data-content-top={top}>条目 {id}</div>
          ))}
        </div>
        <div data-chat-input-overlay style={{ position: 'absolute', bottom: 0 }} />
        <div data-testid="composer-tools"><JumpToMyLastButton /></div>
      </ReplyReader>
    </div>
  }
  const utils = render(<Root />)
  const list = utils.container.querySelector<HTMLElement>('[data-reply-reader-scroll]')!
  Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true })
  list.getBoundingClientRect = () => ({ top: LIST_TOP, bottom: LIST_TOP + 400, height: 400 } as DOMRect)
  const overlay = chatRootRef.current!.querySelector<HTMLElement>('[data-chat-input-overlay]')!
  overlay.getBoundingClientRect = () => ({ top: OVERLAY_TOP, bottom: LIST_TOP + 400, height: 90 } as DOMRect)
  const apply = () => {
    for (const el of list.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const contentTop = Number(el.dataset.contentTop ?? 0)
      const top = LIST_TOP + contentTop - list.scrollTop
      el.getBoundingClientRect = () => ({ top, bottom: top + 40, height: 40 } as DOMRect)
    }
  }
  apply()
  // scrollTop 直接赋值时重算各节点屏幕坐标
  let currentTop = list.scrollTop
  Object.defineProperty(list, 'scrollTop', {
    configurable: true,
    get() { return currentTop },
    set(v: number) { currentTop = Math.max(0, v); apply() },
  })
  return { ...utils, list, pinRef }
}

describe('JumpToMyLastButton', () => {
  beforeEach(() => {
    readMock.mockReset()
    vi.stubGlobal('CSS', { escape: (value: string) => value })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1 })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('纯图标按钮：无可见长文本，有 tooltip/aria-label，不悬浮挂字条', () => {
    const { getByTestId } = renderReady({ messages: [localMsg('u1', 'user')], contentTops: { u1: 100 } })
    const btn = getByTestId('jump-my-last') as HTMLButtonElement
    expect(btn.textContent?.trim()).toBe('')
    expect(btn.getAttribute('aria-label')).toBe('跳到我最近的发言')
    expect(btn.title).toBe('跳到我最近的发言')
    expect(btn.className).toContain('w-8')
    expect(btn.className).not.toContain('bottom-full')
    expect(btn.closest('[data-testid="composer-tools"]')).not.toBeNull()
  })

  it('最近发言已在安全可视区内：只高亮不滚动、不解开底部跟随、不弹「回到刚才」、不发网络请求，并自动消隐高亮', () => {
    vi.useFakeTimers()
    const { container, list, getByTestId, queryByText, pinRef } = renderReady({
      messages: [localMsg('msg-old', 'user'), localMsg('msg-last', 'user'), localMsg('reply-1', 'otter')],
      contentTops: { 'msg-old': 60, 'msg-last': 180, 'reply-1': 240 },
      pinInitial: true,
    })
    fireEvent.click(getByTestId('jump-my-last'))
    const last = container.querySelector('[data-message-id="msg-last"]')!
    expect(last.classList.contains('highlight-message')).toBe(true)
    expect(container.querySelector('[data-message-id="msg-old"]')!.classList.contains('highlight-message')).toBe(false)
    expect(list.scrollTop).toBe(0)
    expect(pinRef.current).toBe(true)
    expect(queryByText('回到刚才')).toBeNull()
    expect(container.querySelector('dialog')).toBeNull()
    expect(readMock).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(3500) })
    expect(last.classList.contains('highlight-message')).toBe(false)
  })

  it('回归复现：最近发言被输入框遮挡时，定位后完整落在输入框上方安全区；「回到刚才」同时恢复位置与底部跟随锚点', () => {
    // msg-last 内容顶 380 → 初始屏幕位置 y=480（底 520），被 overlay（顶 410）遮挡
    const { container, list, getByTestId, getByText, pinRef } = renderReady({
      messages: [localMsg('msg-last', 'user'), localMsg('reply-new', 'otter')],
      contentTops: { 'msg-last': 380, 'reply-new': 440 },
      pinInitial: true,
    })
    expect(pinRef.current).toBe(true)
    fireEvent.click(getByTestId('jump-my-last'))
    const rect = container.querySelector('[data-message-id="msg-last"]')!.getBoundingClientRect()
    expect(rect.top).toBeGreaterThanOrEqual(LIST_TOP)
    expect(rect.bottom).toBeLessThanOrEqual(OVERLAY_TOP)
    expect(container.querySelector('[data-message-id="msg-last"]')!.classList.contains('highlight-message')).toBe(true)
    expect(container.querySelector('dialog')).toBeNull()

    fireEvent.click(getByText('回到刚才'))
    expect(list.scrollTop).toBe(0)
    expect(pinRef.current).toBe(true)
  })

  it('用户上翻在历史深处时，一键回到最近一次本人发言（用本地时间线，不被服务端更旧的 mode=mine 结果带偏）', () => {
    const { container, list, getByTestId, pinRef } = renderReady({
      messages: [localMsg('msg-last', 'user'), localMsg('reply-new', 'otter')],
      contentTops: { 'msg-last': 380, 'reply-new': 440 },
      pinInitial: false,
    })
    list.scrollTop = 900
    readMock.mockResolvedValue({ items: [mineItem('old-server-item')] })
    fireEvent.click(getByTestId('jump-my-last'))
    const rect = container.querySelector('[data-message-id="msg-last"]')!.getBoundingClientRect()
    expect(rect.top).toBeGreaterThanOrEqual(LIST_TOP)
    expect(rect.bottom).toBeLessThanOrEqual(OVERLAY_TOP)
    expect(container.querySelector('[data-message-id="msg-last"]')!.classList.contains('highlight-message')).toBe(true)
    expect(readMock).not.toHaveBeenCalled()
    expect(pinRef.current).toBe(false)
  })

  it('本地窗口无本人发言时回退服务端 mode=mine，补历史加载后定位到安全区', async () => {
    const ensureLoaded = vi.fn(async (id: string) => {
      const list = document.querySelector<HTMLElement>('[data-reply-reader-scroll]')!
      const el = document.createElement('div')
      el.dataset.messageId = id
      el.dataset.contentTop = '380'
      el.textContent = '补进来的最近发言'
      list.appendChild(el)
      const top = LIST_TOP + 380 - list.scrollTop
      el.getBoundingClientRect = () => ({ top, bottom: top + 40, height: 40 } as DOMRect)
      return true
    })
    readMock.mockResolvedValue({ items: [mineItem('unloaded-last')] })
    const { container, getByTestId } = renderReady({
      messages: [localMsg('otter-only', 'otter')],
      contentTops: { 'otter-only': 0 },
      ensureLoaded,
    })
    fireEvent.click(getByTestId('jump-my-last'))
    await waitFor(() => expect(container.querySelector('[data-message-id="unloaded-last"]')?.classList.contains('highlight-message')).toBe(true))
    expect(readMock).toHaveBeenCalledWith('c1', { mode: 'mine' }, expect.any(AbortSignal))
    expect(ensureLoaded).toHaveBeenCalledWith('unloaded-last', 5)
    const rect = container.querySelector('[data-message-id="unloaded-last"]')!.getBoundingClientRect()
    expect(rect.bottom).toBeLessThanOrEqual(OVERLAY_TOP)
    expect(container.querySelector('dialog')).toBeNull()
  })

  it('本地时间线混有飞书/微信/colink 等其他 sender_id 的 user 条目时跳过它们，只定位搭档本人的 web 发言', () => {
    const { container, getByTestId } = renderReady({
      messages: [
        localMsg('my-web', 'user'),
        localMsg('wechat-other', 'user', { si: 'o9cq8003@im.wechat' }),
        localMsg('feishu-other', 'user', { si: 'ou_feishu_openid', src: 'feishu' }),
        localMsg('colink-other', 'user', { si: 'colink:11111111-2222' }),
      ],
      contentTops: { 'my-web': 380, 'wechat-other': 420, 'feishu-other': 460, 'colink-other': 500 },
      pinInitial: true,
    })
    fireEvent.click(getByTestId('jump-my-last'))
    expect(container.querySelector('[data-message-id="my-web"]')!.classList.contains('highlight-message')).toBe(true)
    for (const id of ['wechat-other', 'feishu-other', 'colink-other']) {
      expect(container.querySelector(`[data-message-id="${id}"]`)!.classList.contains('highlight-message')).toBe(false)
    }
    expect(readMock).not.toHaveBeenCalled()
  })

  it('本地窗口只有非本人/外部渠道的 user 条目时不把它们当本人，回退服务端 mode=mine 鉴权结果', async () => {
    readMock.mockResolvedValue({ items: [mineItem('server-verified-self')] })
    const { container, getByTestId } = renderReady({
      messages: [localMsg('feishu-other', 'user', { si: 'ou_feishu_openid', src: 'feishu' })],
      contentTops: { 'feishu-other': 0 },
      ensureLoaded: async (id: string) => {
        const list = document.querySelector<HTMLElement>('[data-reply-reader-scroll]')!
        const el = document.createElement('div')
        el.dataset.messageId = id
        el.dataset.contentTop = '200'
        list.appendChild(el)
        const top = LIST_TOP + 200 - list.scrollTop
        el.getBoundingClientRect = () => ({ top, bottom: top + 40, height: 40 } as DOMRect)
        return true
      },
    })
    fireEvent.click(getByTestId('jump-my-last'))
    await waitFor(() => expect(container.querySelector('[data-message-id="server-verified-self"]')?.classList.contains('highlight-message')).toBe(true))
    expect(readMock).toHaveBeenCalledWith('c1', { mode: 'mine' }, expect.any(AbortSignal))
  })

  it('本地消息已在 messages 窗口但 DOM 尚未挂载：只等渲染帧重试挂载定位，绝不调向上前插历史的 ensureLoaded', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { setTimeout(() => cb(0), 15); return 1 })
    const ensureLoaded = vi.fn(async () => false)
    const { container, list, getByTestId } = renderReady({
      messages: [localMsg('pending-local', 'user')],
      contentTops: {},
      ensureLoaded,
    })
    // 模拟 3ms 后 React 才完成目标节点挂载
    setTimeout(() => {
      const el = document.createElement('div')
      el.dataset.messageId = 'pending-local'
      el.dataset.contentTop = '380'
      list.appendChild(el)
      const top = LIST_TOP + 380 - list.scrollTop
      el.getBoundingClientRect = () => ({ top, bottom: top + 40, height: 40 } as DOMRect)
    }, 3)
    fireEvent.click(getByTestId('jump-my-last'))
    await waitFor(() => expect(container.querySelector('[data-message-id="pending-local"]')?.classList.contains('highlight-message')).toBe(true))
    expect(ensureLoaded).not.toHaveBeenCalled()
    expect(readMock).not.toHaveBeenCalled()
  })

  it('本地消息在窗口内但始终未挂载出 DOM 时给稍候重试提示，不误调 ensureLoaded 或错误提示为未加载', async () => {
    const ensureLoaded = vi.fn(async () => false)
    const { list, getByTestId, findByTestId } = renderReady({
      messages: [localMsg('missing-dom-local', 'user')],
      contentTops: {},
      ensureLoaded,
    })
    fireEvent.click(getByTestId('jump-my-last'))
    const notice = await findByTestId('jump-my-last-notice')
    expect(notice.textContent).toContain('该发言正在加载到当前时间线，请稍候重试')
    expect(ensureLoaded).not.toHaveBeenCalled()
    expect(readMock).not.toHaveBeenCalled()
    expect(list.scrollTop).toBe(0)
  })

  it('本地与服务端都无本人发言时给轻提示，不滚动、不解锚', async () => {
    readMock.mockResolvedValue({ items: [] })
    const { container, list, getByTestId, findByTestId, pinRef } = renderReady({ messages: [localMsg('otter-only', 'otter')] })
    fireEvent.click(getByTestId('jump-my-last'))
    const notice = await findByTestId('jump-my-last-notice')
    expect(notice.textContent).toContain('暂无可定位的我的发言')
    expect(list.scrollTop).toBe(0)
    expect(pinRef.current).toBe(true)
    expect(container.querySelector('.highlight-message')).toBeNull()
  })

  it('回退查询未完成期间按钮禁用防连点，失败时给重试提示并恢复可点', async () => {
    let rejectFirst!: (err: unknown) => void
    readMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject }))
    const { getByTestId, findByTestId } = renderReady({ messages: [] })
    const button = getByTestId('jump-my-last') as HTMLButtonElement
    fireEvent.click(button)
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(readMock).toHaveBeenCalledTimes(1)
    rejectFirst(new Error('network'))
    const notice = await findByTestId('jump-my-last-notice')
    expect(notice.textContent).toContain('定位我的最近发言失败')
    expect(button.disabled).toBe(false)
  })
})
