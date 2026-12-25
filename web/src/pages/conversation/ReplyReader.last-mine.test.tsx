// @vitest-environment jsdom
import { render, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReplyReaderEntryDTO } from '@contract/api/entry'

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

function Harness({ ensureLoaded }: { ensureLoaded?: (id: string, maxBatches?: number) => Promise<boolean> }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const pinRef = useRef(false)
  return <div ref={rootRef}>
    <ReplyReader conversationId="c1" messages={[]} chatRoot={rootRef} pinRef={pinRef} ensureLoaded={ensureLoaded}>
      <div data-reply-reader-scroll style={{ overflowY: 'auto' }}>
        <div data-message-id="msg-old">较早发言</div>
        <div data-message-id="msg-last">最近一次发言</div>
      </div>
      <JumpToMyLastButton />
    </ReplyReader>
  </div>
}

function geometry(list: HTMLElement, offsetFor: (id: string) => number) {
  Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true })
  list.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400 } as DOMRect)
  for (const el of list.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const top = offsetFor(el.dataset.messageId!)
    el.getBoundingClientRect = () => ({ top, bottom: top + 40, height: 40 } as DOMRect)
  }
}

describe('JumpToMyLastButton', () => {
  beforeEach(() => {
    readMock.mockReset()
    vi.stubGlobal('CSS', { escape: (value: string) => value })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1 })
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('一键定位到服务端返回的最近一次本人发言（高亮且不弹回看面板），并可「回到刚才」', async () => {
    readMock.mockResolvedValue({ items: [mineItem('msg-last'), mineItem('msg-old')] })
    const { container, getByTestId, getByText } = render(<Harness />)
    const list = container.querySelector<HTMLElement>('[data-reply-reader-scroll]')!
    geometry(list, id => (id === 'msg-last' ? 360 : 200))

    fireEvent.click(getByTestId('jump-my-last'))
    await waitFor(() => expect(container.querySelector('[data-message-id="msg-last"]')?.classList.contains('highlight-message')).toBe(true))

    expect(readMock).toHaveBeenCalledWith('c1', { mode: 'mine' }, expect.any(AbortSignal))
    expect(container.querySelector('[data-message-id="msg-old"]')?.classList.contains('highlight-message')).toBe(false)
    // 定位到列表 1/4 高度处：scrollTop 增量 = 节点相对列表顶偏移 - clientHeight/4 = 260 - 100 = 160
    expect(list.scrollTop).toBe(160)
    expect(container.querySelector('dialog')).toBeNull()

    fireEvent.click(getByText('回到刚才'))
    expect(list.scrollTop).toBe(0)
  })

  it('最近发言尚未加载进时间线时调用 ensureLoaded 补历史后定位，不弹回看面板', async () => {
    readMock.mockResolvedValue({ items: [mineItem('unloaded-last')] })
    const ensureLoaded = vi.fn(async (id: string) => {
      const el = document.createElement('div')
      el.dataset.messageId = id
      el.textContent = '补进来的最近发言'
      const list = document.querySelector<HTMLElement>('[data-reply-reader-scroll]')!
      list.appendChild(el)
      geometry(list, () => 320)
      return true
    })
    const { container, getByTestId } = render(<Harness ensureLoaded={ensureLoaded} />)
    const list = container.querySelector<HTMLElement>('[data-reply-reader-scroll]')!

    fireEvent.click(getByTestId('jump-my-last'))
    await waitFor(() => expect(container.querySelector('[data-message-id="unloaded-last"]')?.classList.contains('highlight-message')).toBe(true))
    expect(ensureLoaded).toHaveBeenCalledWith('unloaded-last', 5)
    expect(container.querySelector('dialog')).toBeNull()
    expect(list.scrollTop).not.toBe(0)
  })

  it('没有本人发言时给出轻提示，不定位也不打开回看面板', async () => {
    readMock.mockResolvedValue({ items: [] })
    const { container, getByTestId, findByTestId } = render(<Harness />)
    fireEvent.click(getByTestId('jump-my-last'))
    const notice = await findByTestId('jump-my-last-notice')
    expect(notice.textContent).toContain('暂无可定位的我的发言')
    expect(container.querySelector('dialog')).toBeNull()
    expect(container.querySelector('.highlight-message')).toBeNull()
  })

  it('查询未完成期间按钮禁用防连点，失败时给重试提示', async () => {
    let rejectFirst!: (err: unknown) => void
    readMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject }))
    const { getByTestId, findByTestId } = render(<Harness />)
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
