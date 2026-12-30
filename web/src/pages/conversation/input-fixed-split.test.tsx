// @vitest-environment jsdom
/**
 * 输入框固定边界（分割条 + 双框独立滚动 + 动态衬垫）单测。
 *
 * 搭档拍板（微信式）：消息框/输入框隔离边界固定、两框各自滚动、输入内容绝不改变
 * 边界、用户可手动拖动分割条改变上下两框大小。
 *
 * 测试面：
 * - 分割条拖动 → 玻璃框固定高度变化（clamp 上下限）→ 松手持久化 localStorage
 * - mount 恢复持久化高度（异常值回退默认）
 * - 输入区为 <main> 底部流内固定分区（非 absolute），不再向 MessageList 传 bottomSpacerPx
 * - 输入内容不改变边界（textarea 多行 → 玻璃框高度不变）
 *
 * jsdom 无布局引擎：overlay 实高经 ResizeObserver stub fire 模拟；
 * 拖动经真实 pointer 事件序列（pointerdown → window pointermove → pointerup）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act } from '@testing-library/react'
import { createRef } from 'react'

vi.mock('./MessageList', () => ({
  MessageList: vi.fn(() => <div data-testid="message-list-stub" />),
}))
vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>()
  return { ...actual, uploadAttachments: vi.fn() }
})
vi.mock('../../components/Toast', () => ({ showToast: vi.fn() }))

import { ChatView } from './ChatView'
import { MessageList } from './MessageList'
import { MessageInput } from './MessageInput'
import type { LocalConversation, LocalOtter, LocalMessage } from '../../lib/mappers'

const messageListMock = vi.mocked(MessageList)

beforeEach(() => {
  messageListMock.mockClear()
  window.localStorage.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
})

function renderChatView() {
  const conversation = { id: 'conv-1', title: 't', status: 'active' } as unknown as LocalConversation
  const pinRef = createRef<boolean>() as React.MutableRefObject<boolean>
  pinRef.current = true
  const utils = render(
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
    />,
  )
  return utils
}

/** 玻璃框容器（MessageInput 内 style={{height: inputHeight}} 的 flex flex-col div） */
function glassBox(container: HTMLElement): HTMLElement {
  const box = container.querySelector('.glass-input')?.parentElement as HTMLElement | null
  expect(box, '玻璃框外层固定高容器应存在').toBeTruthy()
  return box!
}

describe('F20261016inbs 分割条拖动 + 持久化', () => {
  it('拖动分割条 → 玻璃框固定高度变化（上拖变大）→ 松手持久化 localStorage', () => {
    const { container } = renderChatView()
    expect(glassBox(container).style.height).toBe('120px') // 默认 120
    const splitter = container.querySelector('[role="separator"]') as HTMLElement
    expect(splitter, '分割条热区应渲染').toBeTruthy()

    act(() => {
      splitter.dispatchEvent(new PointerEvent('pointerdown', { clientY: 500, bubbles: true }))
    })
    // 上拖 80px（clientY 减小 → 输入框变高）
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientY: 420 }))
    })
    expect(glassBox(container).style.height, '上拖 80px → 200px').toBe('200px')
    // 松手 → 持久化
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup'))
    })
    expect(window.localStorage.getItem('otter.chat.inputHeight')).toBe('200')
  })

  it('拖动中同帧松手（F20261016inbs R2 修复回归锚）：最后一次 move 与 up 在同一 React batch 内——持久化必须存最后写入值，不得读 useEffect 镜像 ref 的陈旧值', () => {
    // 竞态复现：pointermove 后 setState 尚未 commit，pointerup 即刻到达（拖动最后一帧
    // 与松手同帧——真实拖动在快速松手/CI 慢帧下可现）。旧实现 onUp 读 inputHeightRef，
    // 该 ref 由 useEffect([inputHeight]) 同步——同一 act/批次内 useEffect 未跑，读到拖动前旧值，
    // 持久化陈旧高度（检视獭 CI flake 的 152 = 拖动倒数第二步值的同源现象）。
    // 修法：onUp 读闭包内局部 latest 变量（move 同步写入，无 React 时序依赖）。
    const { container } = renderChatView()
    const splitter = container.querySelector('[role="separator"]') as HTMLElement
    // 单一 act 内一口气 down → move(±80) → up：useEffect 在 act 结束才 flush
    act(() => {
      splitter.dispatchEvent(new PointerEvent('pointerdown', { clientY: 500, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { clientY: 420 }))
      window.dispatchEvent(new PointerEvent('pointerup'))
    })
    expect(window.localStorage.getItem('otter.chat.inputHeight'), '同帧松手持久化最后写入值 200，不是拖动前旧值 120').toBe('200')
  })

  it('clamp 下限 64px：下拖过头不缩没', () => {
    const { container } = renderChatView()
    const splitter = container.querySelector('[role="separator"]') as HTMLElement
    act(() => {
      splitter.dispatchEvent(new PointerEvent('pointerdown', { clientY: 500, bubbles: true }))
    })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientY: 900 })) // 下拖 400px
    })
    expect(glassBox(container).style.height).toBe('64px')
    act(() => { window.dispatchEvent(new PointerEvent('pointerup')) })
    expect(window.localStorage.getItem('otter.chat.inputHeight')).toBe('64')
  })

  it('clamp 上限（容器高 55%）：上拖过大不无限长高', () => {
    const { container } = renderChatView()
    // jsdom clientHeight=0 → stub main（overlay 的父容器）高 600 → max = 330。
    // 层级：main > composer(流内固定分区) > splitter
    const splitter = container.querySelector('[role="separator"]') as HTMLElement
    const main = splitter.parentElement!.parentElement as HTMLElement
    Object.defineProperty(main, 'clientHeight', { configurable: true, get: () => 600 })
    act(() => {
      splitter.dispatchEvent(new PointerEvent('pointerdown', { clientY: 500, bubbles: true }))
    })
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientY: 0 })) // 上拖 500px → 620
    })
    expect(glassBox(container).style.height, '120+500=620 → clamp 到容器 55%=330').toBe('330px')
  })

  it('mount 恢复持久化高度；异常值（NaN/越界）回退默认 120', () => {
    window.localStorage.setItem('otter.chat.inputHeight', '180')
    const { container } = renderChatView()
    expect(glassBox(container).style.height, '恢复 180').toBe('180px')

    window.localStorage.setItem('otter.chat.inputHeight', 'abc')
    const utils2 = renderChatView()
    expect(glassBox(utils2.container).style.height, 'NaN 回退默认').toBe('120px')
    utils2.unmount()
  })
})

describe('底部流内固定分区（替代原覆盖层 + 动态衬垫）', () => {
  it('输入区容器在 <main> 文档流内（非 absolute）且为 shrink-0，MessageList 不再接收 bottomSpacerPx', () => {
    const { container } = renderChatView()
    const splitter = container.querySelector('[role="separator"]') as HTMLElement
    const composer = splitter.parentElement as HTMLElement
    expect(composer.parentElement?.tagName).toBe('MAIN')
    expect(composer.className.split(/\s+/)).not.toContain('absolute')
    expect(composer.className.split(/\s+/)).toContain('shrink-0')
    const lastCall = messageListMock.mock.calls[messageListMock.mock.calls.length - 1]
    const props = lastCall?.[0] as unknown as Record<string, unknown> | undefined
    expect(props && 'bottomSpacerPx' in props).toBe(false)
  })
})

describe('F20261016inbs 输入内容不改变边界（固定边界拍板）', () => {
  it('textarea 输入多行长文本 → 玻璃框高度不变（无任何内容驱动撑高路径）', () => {
    const { container } = renderChatView()
    const box = glassBox(container)
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea, 'textarea 应存在').toBeTruthy()
    // 多行长文本（field-sizing 时代会撑高到 max-h 120——固定边界时代高度纹丝不动）
    act(() => {
      textarea.value = Array.from({ length: 20 }, (_, i) => `第${i + 1}行长文本内容`).join('\n')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(box.style.height, '输入内容不改变边界（微信式固定边界）').toBe('120px')
  })
})

describe('F20261016inbs MessageInput 独立滚动（固定高度内部滚动）', () => {
  it('textarea 无 field-sizing/min-h/max-h 撑高类（高度由容器固定高 + h-full 决定）', () => {
    const utils = render(
      <MessageInput
        onSend={vi.fn()}
        disabled={false}
        otters={[] as LocalOtter[]}
        conversationId="conv-x"
        inputHeight={150}
        staged={[]}
        onRemoveAttachment={vi.fn()}
        onPickFiles={vi.fn()}
      />,
    )
    const textarea = utils.container.querySelector('textarea') as HTMLTextAreaElement
    const cls = textarea.className
    expect(cls, '内部滚动').toContain('overflow-y-auto')
    expect(cls, '无 field-sizing（内容驱动高度已删）').not.toContain('field-sizing')
    expect(cls, '无 max-h 撑高类').not.toContain('max-h-')
    expect(cls, '占满玻璃框').toContain('h-full')
    // 玻璃框固定高来自 inputHeight
    expect(glassBox(utils.container).style.height).toBe('150px')
    utils.unmount()
  })
})
