// @vitest-environment jsdom
/**
 * 输入区底部固定分区（非悬浮）与悬浮待办台相对锚定结构契约测试。
 *
 * 锁定：
 * - 输入分区（分割条 + 卡片预览 + 输入框）是 <main> 文档流内普通子元素（非 absolute），
 *   shrink-0 防压没，DOM 顺序排在消息列表之后
 * - 不再向 MessageList 传 bottomSpacerPx
 * - 悬浮待办台 FAB / 面板 bottom 为相对包含块（输入分区）高度的 CSS 值，
 *   不依赖 JS 测量输入区高度的像素结果，也不需要 inputOverlayRef
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act } from '@testing-library/react'
import { createRoot, type Root } from 'react-dom/client'
import { createRef } from 'react'

vi.mock('./MessageList', () => ({
  MessageList: vi.fn(() => <div data-testid="message-list-stub" />),
}))
vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>()
  return { ...actual, uploadAttachments: vi.fn(), listMatters: vi.fn(async () => ({ matters: [], recentClosed: [] })) }
})
vi.mock('../../components/Toast', () => ({ showToast: vi.fn() }))
vi.mock('../../hooks/use-matters', () => ({
  useMatters: () => ({ matters: [], loading: false, recentClosed: [] }),
}))

import { ChatView } from './ChatView'
import { MessageList } from './MessageList'
import { FloatingMattersDock } from './FloatingMattersDock'
import type { LocalConversation, LocalMessage, LocalOtter } from '../../lib/mappers'

const messageListMock = vi.mocked(MessageList)

beforeEach(() => {
  messageListMock.mockClear()
  window.localStorage.clear()
})

function renderChatView(cardPreview: { cardId: string; authorId: string; summary: string; dataJson: string | null; data: unknown } | null = null) {
  const conversation = { id: 'conv-1', title: 't', status: 'active' } as unknown as LocalConversation
  const pinRef = createRef<boolean>() as React.MutableRefObject<boolean>
  pinRef.current = true
  return render(
    <ChatView
      conversation={conversation}
      messages={[] as LocalMessage[]}
      state="normal"
      onSend={vi.fn()}
      onStopStream={vi.fn()}
      onRetryMessage={vi.fn()}
      onRetry={vi.fn()}
      onGoToSettings={vi.fn()}
      onArchive={vi.fn()}
      otters={[] as LocalOtter[]}
      conversationId="conv-1"
      pinRef={pinRef}
      cardPreview={cardPreview}
      onConfirmCard={vi.fn()}
      onRejectCard={vi.fn()}
    />,
  )
}

describe('输入区底部固定分区（文档流内，不悬浮）', () => {
  it('输入分区带 data-chat-composer，非 absolute、shrink-0，且是 <main> 直接流内子节点并排在消息区之后', () => {
    const { container } = renderChatView()
    const main = container.querySelector('main')!
    expect(main, '<main> 应渲染').toBeTruthy()
    const composer = main.querySelector<HTMLElement>('[data-chat-composer]')
    expect(composer, '流内底部输入分区 [data-chat-composer] 应存在').toBeTruthy()
    const cls = composer!.className
    expect(cls.split(/\s+/), '不得再以 absolute 悬浮在消息区上方').not.toContain('absolute')
    expect(cls.split(/\s+/), 'flex 子项 shrink-0 防压缩').toContain('shrink-0')
    expect(composer!.parentElement, '输入分区必须是 <main> 直接子节点').toBe(main)
    const listStub = main.querySelector('[data-testid="message-list-stub"]')!
    const position = listStub.compareDocumentPosition(composer!)
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING, '输入分区在 DOM 顺序上位于消息区之后').toBeTruthy()
    const splitter = composer!.querySelector('[role="separator"]') as HTMLElement
    expect(splitter).toBeTruthy()
    expect(splitter.className.split(/\s+/)).not.toContain('-mt-2')
  })

  it('带卡片预览时输入分区仍为非悬浮流内节点，且不向 MessageList 传 bottomSpacerPx', () => {
    const { container } = renderChatView({
      cardId: 'c1', authorId: 'o1', summary: '核对摘要', dataJson: '{"a":1}', data: { a: 1 },
    })
    const composer = container.querySelector<HTMLElement>('[data-chat-composer]')
    expect(composer).toBeTruthy()
    expect(composer!.className.split(/\s+/)).not.toContain('absolute')
    expect(composer!.querySelector('[data-testid="card-preview"]')).toBeTruthy()
    const lastProps = messageListMock.mock.calls[messageListMock.mock.calls.length - 1]?.[0] as unknown as Record<string, unknown> | undefined
    expect(lastProps && 'bottomSpacerPx' in lastProps ? lastProps.bottomSpacerPx : undefined).toBeUndefined()
  })

  it('MessageList 收到的 props 不再包含 bottomSpacerPx 键', () => {
    renderChatView(null)
    const lastProps = messageListMock.mock.calls[messageListMock.mock.calls.length - 1]?.[0] as unknown as Record<string, unknown> | undefined
    expect(lastProps && 'bottomSpacerPx' in lastProps).toBe(false)
  })
})

describe('悬浮待办台 CSS 相对锚定（不依赖 JS 测输入区高度）', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => { root.unmount() })
    host.remove()
  })

  it('渲染时无需 inputOverlayRef，FAB / 面板 bottom 为相对包含块顶沿上方的 calc(100% + …)', () => {
    act(() => {
      root.render(
        <div className="relative" style={{ position: 'relative' }}>
          <FloatingMattersDock
            conversationId="c1"
            messages={[]}
            otters={[]}
            linkedResources={[]}
            onEnsureLoaded={vi.fn(async () => true)}
            openSignal={0}
          />
        </div>,
      )
    })
    const fab = host.querySelector<HTMLElement>('[data-testid="floating-matters-fab"]')!
    const panel = host.querySelector<HTMLElement>('[data-testid="floating-matters-panel"]')!
    expect(fab, 'FAB 应渲染').toBeTruthy()
    expect(panel, '面板应渲染').toBeTruthy()
    expect(fab.style.bottom).toBe('calc(100% + 10px)')
    expect(panel.style.bottom).toBe('calc(100% + 54px)')
  })

  it('ChatView 中悬浮台挂在流内底部输入分区内（FAB 的包含块即输入分区）', () => {
    const { container } = renderChatView()
    const composer = container.querySelector<HTMLElement>('[data-chat-composer]')
    expect(composer, '输入分区应存在（供悬浮台直接内挂）').toBeTruthy()
    const fab = composer?.querySelector<HTMLElement>('[data-testid="floating-matters-fab"]')
    expect(fab, 'FAB 必须是输入分区的后代，使其 position:absolute 相对输入分区定位').toBeTruthy()
    expect(fab!.style.bottom).toBe('calc(100% + 10px)')
  })
})
