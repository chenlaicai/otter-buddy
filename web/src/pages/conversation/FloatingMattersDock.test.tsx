// @vitest-environment jsdom
/**
 * FloatingMattersDock（v6 悬浮待办台）行为契约测试。
 *
 * 锁定真实数据纪律与 v6 交互承诺：
 * - 计数只算 WAITING_PARTNER（DPC 交付知会不冒充拍板）；排序按等待起点最久在前；
 * - 不做假裁决：按钮不发写请求、不改 matter 状态、无编造口令；
 * - 「再看看」仅本地单行折叠；「对照上下文 / 去对话拍板」收起浮层 + 定位 + 5s 回来胶囊；
 * - 浮层/FAB 动态吸附输入覆盖层上方；点外部 / Esc / × 关闭；
 * - 产物索引只展示 active 混排类型、状态只认 unfurl、窗口外不渲染假「定位」。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, type RefObject } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { FloatingMattersDock, findDecisionTargetId } from './FloatingMattersDock'
import { useMatters } from './hooks/useMatters'
import type { MatterDTO } from '../../api/client'
import type { LocalLinkedResource, LocalMessage, LocalOtter } from '../../lib/mappers'

vi.mock('./hooks/useMatters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hooks/useMatters')>()
  return { ...actual, useMatters: vi.fn() }
})

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const BASE = '2026-12-28T01:00:00.000Z'

let host: HTMLElement
let main: HTMLElement
let mountPoint: HTMLDivElement
let overlay: HTMLDivElement
let root: Root
let overlayHeightMock: number
let roCallback: (() => void) | null
let ensureLoaded: ReturnType<typeof vi.fn<(id: string, max?: number) => Promise<boolean>>>

function matter(overrides: Partial<MatterDTO> = {}): MatterDTO {
  return {
    id: 'm-1',
    conversationId: 'c1',
    title: '示例拍板事项',
    originMessageId: 'yield-1',
    ownerOtterId: 'otter-1',
    level: 'L2',
    closureKind: 'decision',
    carrierKind: 'partner_board',
    carrierRef: null,
    mergeTarget: null,
    state: 'WAITING_PARTNER',
    waitingOn: 'partner',
    waitingFor: '请拍板采用方案二',
    payload: JSON.stringify({ brief: '建议方案二（保留折射 + 深色漫射）' }),
    resolution: null,
    resolvedBy: null,
    waitingSince: BASE,
    createdAt: BASE,
    updatedAt: BASE,
    closedAt: null,
    ...overrides,
  }
}

function msg(id: string, content = '普通讨论', ts = BASE): LocalMessage {
  return { id, content, ts } as LocalMessage
}

function art(overrides: Partial<LocalLinkedResource> = {}): LocalLinkedResource {
  return {
    id: 'r-1',
    type: 'pr',
    url: 'https://github.com/chenlaicai/otter-buddy/pull/9001',
    title: 'PR #9001 示例产物',
    content: null,
    category: null,
    flagged: false,
    auto: false,
    status: 'active',
    createdAt: '2026-12-28T01:30:00.000Z',
    ...overrides,
  }
}

function renderDock(opts: {
  matters?: MatterDTO[]
  recentClosed?: MatterDTO[]
  messages?: LocalMessage[]
  linkedResources?: LocalLinkedResource[]
  openSignal?: number
}) {
  vi.mocked(useMatters).mockReturnValue({
    matters: opts.matters ?? [],
    loading: false,
    recentClosed: opts.recentClosed ?? [],
  })
  const ref: RefObject<HTMLDivElement | null> = { current: overlay }
  act(() => {
    root.render(
      <FloatingMattersDock
        conversationId="c1"
        messages={opts.messages ?? [
          msg('msg-card', '```html-card\ncard\n```'),
          msg('yield-1', '交棒'),
          msg('msg-latest'),
        ]}
        otters={[{ id: 'otter-1', name: '大獭' } as LocalOtter]}
        linkedResources={opts.linkedResources ?? []}
        onEnsureLoaded={ensureLoaded}
        inputOverlayRef={ref}
        openSignal={opts.openSignal}
      />,
    )
  })
}

function $(testid: string): HTMLElement | null {
  return main.querySelector(`[data-testid="${testid}"]`)
}

function click(el: Element | null) {
  expect(el, 'click target exists').toBeTruthy()
  act(() => { (el as HTMLButtonElement).click() })
}

beforeEach(() => {
  vi.useRealTimers()
  vi.setSystemTime(Date.parse('2026-12-28T02:00:00.000Z'))
  overlayHeightMock = 128
  roCallback = null
  vi.stubGlobal('ResizeObserver', class {
    cb: () => void
    constructor(cb: () => void) { this.cb = cb; roCallback = cb }
    observe() { /* mount measure() already reads rects */ }
    unobserve() {}
    disconnect() {}
  })
  ensureLoaded = vi.fn(async () => true)

  host = document.createElement('div')
  document.body.appendChild(host)
  main = document.createElement('main')
  main.className = 'relative'
  main.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 800, width: 800, height: 800, toJSON: () => ({}),
  })

  const sc = document.createElement('div')
  sc.setAttribute('data-reply-reader-scroll', '')
  for (const [id, label] of [
    ['msg-card', '简报卡消息'],
    ['yield-1', 'yield 交棒'],
    ['msg-latest', '最新讨论'],
  ]) {
    const d = document.createElement('div')
    d.setAttribute('data-message-id', id)
    d.textContent = label
    sc.appendChild(d)
  }
  const a = document.createElement('div')
  a.setAttribute('data-artifact-id', 'r-1')
  a.textContent = '产物卡 r-1'
  sc.appendChild(a)
  main.appendChild(sc)

  overlay = document.createElement('div')
  overlay.setAttribute('data-chat-input-overlay', '')
  overlay.getBoundingClientRect = () => ({
    x: 0, y: 500, top: 500, left: 0, right: 400, bottom: 500 + overlayHeightMock,
    width: 400, height: overlayHeightMock, toJSON: () => ({}),
  })
  main.appendChild(overlay)

  mountPoint = document.createElement('div')
  main.appendChild(mountPoint)
  host.appendChild(main)
  Element.prototype.scrollIntoView = vi.fn()
  root = createRoot(mountPoint)
})

afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('FloatingMattersDock 计数与数据真实性', () => {
  it('FAB 琥珀计数只算 WAITING_PARTNER，DPC/WAITING_OTTER/OPEN 不进拍板数', () => {
    renderDock({
      matters: [
        matter({ id: 'wp-1' }),
        matter({ id: 'wp-2', title: '第二件拍板' }),
        matter({ id: 'dpc-1', state: 'DONE_PENDING_CONFIRM', resolution: '测试全绿' }),
        matter({ id: 'wo-1', state: 'WAITING_OTTER', title: '獭办理事项' }),
        matter({ id: 'op-1', state: 'OPEN', title: '待认领事项' }),
      ],
    })
    expect($('floating-matters-count')!.textContent).toBe('2')
    expect(($('floating-matters-fab') as HTMLButtonElement).getAttribute('aria-expanded')).toBe('false')
    click($('floating-matters-fab'))
    expect(($('floating-matters-fab') as HTMLButtonElement).getAttribute('aria-expanded')).toBe('true')
    expect($('floating-matters-panel')!.className).toContain('glass-overlay')
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(true)

    const cards = main.querySelectorAll('[data-testid="dock-matter-card"]')
    expect(cards).toHaveLength(2)
    const follow = main.querySelectorAll('[data-testid="dock-follow-item"]')
    expect(follow).toHaveLength(3)
    const dpc = main.querySelector('[data-testid="dock-follow-item"][data-state="DONE_PENDING_CONFIRM"]')!
    expect(dpc.textContent).toContain('已交付收尾：测试全绿')
    expect(dpc.textContent).toContain('已交付·待确认')
  })

  it('面板无假裁决按钮、不发送写请求；「再看看」仅本地单行折叠并可展开', () => {
    const fetchSpy = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => ({ ok: true, json: async () => [] }) as Response)
    vi.stubGlobal('fetch', fetchSpy)
    try {
      renderDock({ matters: [matter()] })
      click($('floating-matters-fab'))
      const card = $('dock-matter-card')!
      expect(card.textContent).toContain('示例拍板事项')
      expect(card.textContent).toContain('建议方案二（保留折射 + 深色漫射）')
      const labels = Array.from(card.querySelectorAll('button')).map(b => b.textContent)
      expect(labels).toEqual(['去对话拍板', '再看看', '对照上下文'])

      click($('dock-hold'))
      expect($('dock-matter-card')).toBeNull()
      const held = $('dock-matter-held')!
      expect(held.textContent).toContain('示例拍板事项')
      click($('dock-unhold'))
      expect($('dock-matter-card')).not.toBeNull()
      for (const call of fetchSpy.mock.calls) {
        expect(call[1]?.method ?? 'GET').toBe('GET')
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('近期闭环默认折叠且如实区分已闭环/已被取代/不做', () => {
    renderDock({
      matters: [],
      recentClosed: [
        matter({ id: 'c1', state: 'CLOSED', title: '已闭环甲', resolution: '代搭档执行：已合入' }),
        matter({ id: 's1', state: 'SUPERSEDED', title: '被取代乙' }),
      ],
    })
    click($('floating-matters-fab'))
    const details = main.querySelector('details.ux-closed-sec') as HTMLDetailsElement
    expect(details.open).toBe(false)
    const items = main.querySelectorAll('[data-testid="dock-closed-item"]')
    expect(items[0].textContent).toContain('已闭环')
    expect(items[1].textContent).toContain('已被取代')
    expect(main.textContent).not.toContain('本次已拍板')
  })

  it('等待时钟独立推进：数据层零重渲染时等待时长仍跨档顺延', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.parse('2026-12-20T00:00:00.000Z') + 23.9 * 3600_000)
      renderDock({
        matters: [matter({ createdAt: '2026-12-20T00:00:00.000Z', waitingSince: '2026-12-20T00:00:00.000Z' })],
      })
      click($('floating-matters-fab'))
      expect(main.textContent).toContain('已等 23 小时')
      await act(async () => { await vi.advanceTimersByTimeAsync(90 * 60_000) })
      expect(main.textContent).toContain('已等 1 天')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('FloatingMattersDock 定位与回来胶囊', () => {
  it('「去对话拍板」收起浮层、定位前序简报卡并浮出回来胶囊；点击胶囊重开浮层', () => {
    renderDock({ matters: [matter(), matter({ id: 'wp-2', title: '另一件' })] })
    click($('floating-matters-fab'))
    click($('dock-decide-primary'))

    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(false)
    const cardEl = main.querySelector('[data-message-id="msg-card"]') as HTMLElement
    expect(cardEl.classList.contains('ux-dock-flash')).toBe(true)
    expect(cardEl.scrollIntoView).toHaveBeenCalled()

    const toast = $('floating-matters-return-toast')!
    expect(toast.textContent).toContain('回来继续拍（2）')
    click(toast)
    expect($('floating-matters-return-toast')).toBeNull()
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(true)
  })

  it('「对照上下文」定位 originMessageId，回来胶囊 5s 自动消失', async () => {
    vi.useFakeTimers()
    try {
      renderDock({ matters: [matter()] })
      click($('floating-matters-fab'))
      click($('dock-context'))
      expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(false)
      expect((main.querySelector('[data-message-id="yield-1"]') as HTMLElement).classList.contains('ux-dock-flash')).toBe(true)
      expect($('floating-matters-return-toast')).not.toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
      expect($('floating-matters-return-toast')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('目标消息不在当前分页 DOM 时先经 onEnsureLoaded 补历史再定位', async () => {
    ensureLoaded.mockImplementationOnce(async (id: string) => {
      const d = document.createElement('div')
      d.setAttribute('data-message-id', id)
      main.querySelector('[data-reply-reader-scroll]')!.appendChild(d)
      return true
    })
    renderDock({ matters: [matter({ originMessageId: 'yield-older', payload: null, waitingFor: '' })] })
    click($('floating-matters-fab'))
    click($('dock-context'))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(ensureLoaded).toHaveBeenCalledWith('yield-older', 8)
    expect((main.querySelector('[data-message-id="yield-older"]') as HTMLElement).classList.contains('ux-dock-flash')).toBe(true)
  })

  it('点外部、Esc、× 三种方式均可关闭浮层', () => {
    renderDock({ matters: [matter()] })
    click($('floating-matters-fab'))
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(true)
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(false)

    click($('floating-matters-fab'))
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(false)

    click($('floating-matters-fab'))
    click($('floating-matters-close'))
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(false)
  })

  it('FAB 与浮层 bottom 吸附输入覆盖层高度上方（10px / 54px），覆盖层变高经 ResizeObserver 同步上移', () => {
    renderDock({ matters: [] })
    const fab = $('floating-matters-fab')!
    const panel = $('floating-matters-panel')!
    expect(fab.style.bottom).toBe('138px')
    expect(panel.style.bottom).toBe('182px')
    act(() => {
      overlayHeightMock = 200
      roCallback?.()
    })
    expect(fab.style.bottom).toBe('210px')
    expect(panel.style.bottom).toBe('254px')
  })
})

describe('FloatingMattersDock 产物索引与目标解析', () => {
  it('产物索引只列 active 混排类型，PR 状态只认 unfurl，外链与定位槽位诚实可用', () => {
    renderDock({
      linkedResources: [
        art(),
        art({ id: 'r-draft', title: 'PR 草稿', unfurl: { source: 'github-api', title: null, description: null, error: null, state: 'OPEN', isDraft: true, additions: null, deletions: null } }),
        art({ id: 'r-arch', title: '已退役产物', status: 'archived' }),
        art({ id: 'r-wt', type: 'worktree', title: 'worktree 不混排' }),
        art({ id: 'r-fact', type: 'fact', title: '事实结论', url: null, createdAt: '2026-12-20T00:00:00.000Z' }),
      ],
    })
    click($('floating-matters-fab'))
    click($('dock-tab-artifacts'))
    const rows = main.querySelectorAll('[data-testid="dock-artifact-row"]')
    expect(rows).toHaveLength(3)
    expect(main.textContent).not.toContain('已退役产物')
    expect(main.textContent).not.toContain('worktree 不混排')
    expect($('dock-artifact-row')!.textContent).not.toContain('已合并')
    expect(main.textContent).toContain('草稿')
    expect($('dock-art-open-r-1')).not.toBeNull()
    expect($('dock-art-open-r-fact')).toBeNull()
    expect($('dock-art-locate-r-fact')).toBeNull()
    click($('dock-art-locate-r-1'))
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(false)
    expect((main.querySelector('[data-artifact-id="r-1"]') as HTMLElement).classList.contains('ux-dock-flash')).toBe(true)
    expect($('floating-matters-return-toast')).toBeNull()
  })

  it('PR 状态与 PrStateBadge 同口径：非 github-api source 的 unfurl 即使带 state 也不显示', () => {
    renderDock({
      linkedResources: [
        art({ id: 'r-og', title: 'OG 兜底 PR', unfurl: { source: 'og', title: null, description: null, error: null, state: 'OPEN', isDraft: false, additions: null, deletions: null } }),
      ],
    })
    click($('floating-matters-fab'))
    click($('dock-tab-artifacts'))
    expect(main.textContent).toContain('OG 兜底 PR')
    expect(main.textContent).not.toContain('开放中')
  })

  it('PR unfurl=MERGED 显示已合并；findDecisionTargetId 优先 sourceRef、回退简报卡与 originMessageId', () => {
    renderDock({
      linkedResources: [art({ unfurl: { source: 'github-api', title: null, description: null, error: null, state: 'MERGED', additions: 10, deletions: 2 } })],
    })
    click($('floating-matters-fab'))
    click($('dock-tab-artifacts'))
    expect(main.textContent).toContain('已合并')

    const msgs = [msg('m1', '讨论'), msg('m2', '```html-card\n...'), msg('y1', '交棒')]
    expect(findDecisionTargetId(matter({ originMessageId: 'y1' }), msgs)).toBe('m2')
    expect(findDecisionTargetId(matter({
      originMessageId: 'y1',
      mergeTarget: { host: 'github.com', repository: 'a/b', number: 1, sourceRef: 'm1' },
    }), msgs)).toBe('m1')
    expect(findDecisionTargetId(matter({ originMessageId: 'missing-y' }), msgs)).toBe('missing-y')
    expect(findDecisionTargetId(matter({ originMessageId: null }), msgs)).toBeNull()
  })
})

describe('悬浮台外部联动（上下缘注记唤起 + 挂接条目定位兜底）', () => {
  it('openSignal 递增时从外部打开待办浮层', () => {
    renderDock({ matters: [matter()], openSignal: 0 })
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(false)
    renderDock({ matters: [matter()], openSignal: 1 })
    expect($('floating-matters-panel')!.classList.contains('is-open')).toBe(true)
  })

  it('originMessageId 为已挂接 yield 且无同名 data-message-id 时，回退 data-linked-entry-ids 定位高亮', () => {
    const sc = main.querySelector('[data-reply-reader-scroll]') as HTMLElement
    const y = sc.querySelector('[data-message-id="yield-1"]') as HTMLElement
    y.remove()
    const hostMsg = sc.querySelector('[data-message-id="msg-card"]') as HTMLElement
    hostMsg.setAttribute('data-linked-entry-ids', 'msg-card yield-1')
    renderDock({ matters: [matter()] })
    click($('floating-matters-fab'))
    click($('dock-context'))
    expect(hostMsg.classList.contains('ux-dock-flash')).toBe(true)
  })
})
