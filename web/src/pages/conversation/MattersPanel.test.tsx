// @vitest-environment jsdom
/**
 * 只读 + 交互层渲染/行为测试。
 *
 * 用例（板上按钮裁决 = 回执代执行通道 B，「按钮挂点架构定案」）：
 * - WAITING_PARTNER 条目渲染 批准/打回/否决 按钮组
 * - DONE_PENDING_CONFIRM 条目渲染 确认闭环/打回 按钮组
 * - 点「批准」→ 合成 html-matter-action 回执、经 onRouteToOtter 路由 owner（ownerOtterId）
 * - owner 为 null 的条目 → 路由 undefined mention（默认派发兜底）
 * - 「+」登记表单 → 提交合成登记回执（initialState=OPEN，准入路径 2）
 * - 近期闭环区（includeClosed 数据源）渲染 CLOSED 条目 + 翻案按钮
 *
 * jsdom 无后端：fetch mock 注入 matters 数据；onRouteToOtter spy 断言回执路由。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MattersPanel, type MatterRouteFn } from './MattersPanel'
import { MessageList } from './MessageList'
import type { MatterDTO } from '../../api/client'
import * as useMattersModule from './hooks/useMatters'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

function matter(partial: Partial<MatterDTO> & { id: string }): MatterDTO {
  return {
    conversationId: 'c1',
    title: '事项',
    originMessageId: null,
    ownerOtterId: null,
    level: 'L2',
    closureKind: null,
    carrierKind: null,
    carrierRef: null,
    state: 'OPEN',
    waitingOn: null,
    waitingFor: null,
    payload: null,
    resolution: null,
    resolvedBy: null,
    createdAt: '2026-10-06T00:00:00Z',
    updatedAt: '2026-10-06T00:00:00Z',
    closedAt: null,
    ...partial,
  }
}

/** mock fetch：listMatters 返回 open / 含 closed 两路数据；返回 spy 供调用计数断言 */
function mockFetchAll(open: MatterDTO[], all: MatterDTO[]) {
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = url.includes('includeClosed=1') ? all : open
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as Response
  })
  vi.stubGlobal('fetch', fetchSpy)
  return fetchSpy
}

function renderPanel(onRoute?: MatterRouteFn) {
  act(() => {
    root.render(<MattersPanel conversationId="c1" onRouteToOtter={onRoute} />)
  })
}

/** 等一轮 effect（fetch resolve + setState） */
async function flush() {
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

function click(el: Element) {
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

describe('MattersPanel 等待时长独立时钟（搭档 2026-12-22 反馈：挂置多日须顺延到今日）', () => {
  const zeroRenderHookResult = (matters: MatterDTO[]) => ({
    matters,
    loading: false,
    loadError: false,
    recentClosed: [],
    pending: {},
    act: async () => {},
    register: async () => {},
  })

  it('数据层零重渲染（轮询停摆冻结场景）时，等待时长仍随独立时钟顺延跨档（23 小时 → 1 天）', async () => {
    vi.useFakeTimers()
    try {
      const registeredAt = new Date('2026-12-20T00:00:00Z').getTime()
      vi.setSystemTime(registeredAt + 23.9 * 3600_000) // 登记 23.9h → 「已等 23 小时」
      // spy 掉 useMatters：固定返回值、无 30s 轮询 interval、无任何状态更新——构造真正的无重渲染来源冻结场景。
      // 判别力：旧实现（惰性 Date.now() 只靠重渲染刷新）在本用例下冻结不顺延=红；独立时钟实现顺延=绿。
      vi.spyOn(useMattersModule, 'useMatters').mockReturnValue(zeroRenderHookResult([
        matter({ id: 'dddd4444-0000-4000-8000-000000000004', title: '挂置事项', createdAt: new Date(registeredAt).toISOString() }),
      ]) as unknown as ReturnType<typeof useMattersModule.useMatters>)
      renderPanel()
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(container.textContent).toContain('已等 23 小时')
      // 推进 90 分钟：期间零重渲染来源，独立时钟仍每分钟走一格 → 跨 24h 边界顺延
      await act(async () => { await vi.advanceTimersByTimeAsync(90 * 60_000) })
      expect(container.textContent).toContain('已等 1 天')
      expect(container.textContent).not.toContain('已等 23 小时')
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it('标签页后台节流后回前台（visibilitychange）立即校正等待时长', async () => {
    vi.useFakeTimers()
    try {
      const registeredAt = new Date('2026-12-20T00:00:00Z').getTime()
      // 模拟后台标签页：interval 被冻结在登记后 1 小时，回到前台时真实时间已是 2 天后
      vi.setSystemTime(registeredAt + 3600_000)
      const fetchSpy = mockFetchAll(
        [matter({ id: 'eeee5555-0000-4000-8000-000000000005', title: '后台挂置', createdAt: new Date(registeredAt).toISOString() })],
        [],
      )
      renderPanel()
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(container.textContent).toContain('已等 1 小时')
      const callsAfterMount = fetchSpy.mock.calls.length
      vi.setSystemTime(registeredAt + 2 * 24 * 3600_000 + 3600_000)
      await act(async () => { window.dispatchEvent(new Event('visibilitychange')) })
      expect(container.textContent).toContain('已等 2 天')
      expect(fetchSpy.mock.calls.length).toBe(callsAfterMount)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('MattersPanel 板上裁决（回执代执行）', () => {
  it('WAITING_PARTNER 条目渲染 批准/打回/否决 按钮组', async () => {
    mockFetchAll(
      [matter({ id: 'aaaa1111-0000-4000-8000-000000000001', title: '配色拍板', state: 'WAITING_PARTNER', ownerOtterId: 'owner-1' })],
      [],
    )
    renderPanel()
    await flush()
    const actions = container.querySelector('[data-testid="matter-actions-wp"]')
    expect(actions).not.toBeNull()
    expect(actions!.textContent).toContain('批准')
    expect(actions!.textContent).toContain('打回')
    expect(actions!.textContent).toContain('否决')
  })

  it('DONE_PENDING_CONFIRM 条目渲染 确认闭环/打回 按钮组', async () => {
    mockFetchAll(
      [matter({ id: 'bbbb2222-0000-4000-8000-000000000002', title: '补丁收尾', state: 'DONE_PENDING_CONFIRM', ownerOtterId: 'owner-2' })],
      [],
    )
    renderPanel()
    await flush()
    const actions = container.querySelector('[data-testid="matter-actions-dpc"]')
    expect(actions).not.toBeNull()
    expect(actions!.textContent).toContain('确认闭环')
    expect(actions!.textContent).toContain('打回')
  })

  it('点「批准」→ 合成 html-matter-action 回执、路由 owner 獭', async () => {
    const m = matter({ id: 'cccc3333-0000-4000-8000-000000000003', title: '选型拍板', state: 'WAITING_PARTNER', ownerOtterId: 'owner-9' })
    mockFetchAll([m], [])
    const onRoute = vi.fn()
    renderPanel(onRoute)
    await flush()
    const approveBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '批准')!
    click(approveBtn)
    expect(onRoute).toHaveBeenCalledTimes(1)
    const [body, ownerId] = onRoute.mock.calls[0]
    expect(ownerId).toBe('owner-9')
    expect(body).toContain('html-matter-action')
    expect(body).toContain('M-cccc3333')
    expect(body).toContain('to="DONE_PENDING_CONFIRM"')
    expect(body).toContain("on_behalf_of=\"partner\"")
  })

  it('点「否决」→ 回执目标态 ABANDONED（partner 专属「明确不做」）', async () => {
    const m = matter({ id: 'dddd4444-0000-4000-8000-000000000004', title: '废弃事项', state: 'WAITING_PARTNER', ownerOtterId: 'owner-9' })
    mockFetchAll([m], [])
    const onRoute = vi.fn()
    renderPanel(onRoute)
    await flush()
    const rejectBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '否决')!
    click(rejectBtn)
    const [body] = onRoute.mock.calls[0]
    expect(body).toContain('to="ABANDONED"')
  })

  it('owner 为 null 的条目 → 路由 null（默认派发兜底，owner 已解散仍可操作）', async () => {
    const m = matter({ id: 'eeee5555-0000-4000-8000-000000000005', title: '无 owner 事项', state: 'WAITING_PARTNER', ownerOtterId: null })
    mockFetchAll([m], [])
    const onRoute = vi.fn()
    renderPanel(onRoute)
    await flush()
    const approveBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '批准')!
    click(approveBtn)
    expect(onRoute).toHaveBeenCalledWith(expect.any(String), null)
  })

  it('「+」登记 → 提交合成登记回执（initialState=OPEN，准入路径 2，默认派发）', async () => {
    mockFetchAll([], [])
    const onRoute = vi.fn()
    renderPanel(onRoute)
    await flush()
    click(container.querySelector('[data-testid="matter-register-open"]')!)
    const input = container.querySelector('[data-testid="matter-register-input"]') as HTMLInputElement
    // React 受控组件：用 native setter + input 事件触发 onChange
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      nativeSetter.call(input, '回头再看的重构项')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const registerBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '登记')!
    click(registerBtn)
    expect(onRoute).toHaveBeenCalledWith(expect.stringContaining('回头再看的重构项'), null)
    const [body] = onRoute.mock.calls[0]
    expect(body).toContain('initial_state="OPEN"')
    expect(body).toContain('html-matter-action')
    // 搭档手动登记的事由搭档注意力承载——回执自带 partner_board 载体（獭调 register_matter 照传）
    expect(body).toContain('"carrier_kind":"partner_board"')
  })

  it('载体行显示——「这件事靠谁/什么触发」一眼可见（深潜成本落点）', async () => {
    const m1 = matter({ id: 'aaaa7777-0000-4000-8000-000000000001', title: '任务载体件', state: 'OPEN', carrierKind: 'scheduled_task', carrierRef: 'a15eb464-a3c9' })
    const m2 = matter({ id: 'bbbb8888-0000-4000-8000-000000000002', title: 'issue 载体件', state: 'OPEN', carrierKind: 'issue', carrierRef: '#2157' })
    const m3 = matter({ id: 'cccc9999-0000-4000-8000-000000000003', title: '无载体祖父件', state: 'OPEN' })
    mockFetchAll([m1, m2, m3], [m1, m2, m3])
    const onRoute = vi.fn()
    renderPanel(onRoute)
    await flush()
    const carriers = Array.from(container.querySelectorAll('[data-testid="matter-carrier"]')).map(el => el.textContent)
    expect(carriers).toContain('载体：定时任务 a15eb464')
    expect(carriers).toContain('载体：issue #2157')
    // 无载体件不渲染载体行（板上透出「无载体」即点名——sweep 每日盯）
    expect(carriers).toHaveLength(2)
  })

  it('近期闭环区渲染 CLOSED 条目 + 翻案按钮（includeClosed 数据源）', async () => {
    const closed = matter({ id: 'ffff6666-0000-4000-8000-000000000006', title: '已闭环事项', state: 'CLOSED', closedAt: '2026-10-06T01:00:00Z', resolution: '已处置' })
    mockFetchAll([], [closed])
    const onRoute = vi.fn()
    renderPanel(onRoute)
    await flush()
    click(container.querySelector('[data-testid="matter-closed-toggle"]')!)
    const closedItem = container.querySelector('[data-testid="matter-closed-item"]')
    expect(closedItem).not.toBeNull()
    expect(closedItem!.textContent).toContain('已闭环事项')
    const reopenBtn = Array.from(closedItem!.querySelectorAll('button')).find(b => b.textContent === '翻案')!
    click(reopenBtn)
    expect(onRoute).toHaveBeenCalledWith(expect.stringContaining('to="OPEN"'), null)
  })

  it('WAITING_PARTNER 条目渲染 payload 简报（F20261008mlp3 P3 严重2修复——板上简报呈现）', async () => {
    const m = matter({
      id: 'gggg7777-0000-4000-8000-000000000007',
      title: '方案拍板',
      state: 'WAITING_PARTNER',
      ownerOtterId: 'owner-1',
      payload: JSON.stringify({ brief: '方案 A：性能优先；方案 B：体验优先。推荐 A。' }),
    })
    mockFetchAll([m], [])
    renderPanel()
    await flush()
    const brief = container.querySelector('[data-testid="matter-brief"]')
    expect(brief).not.toBeNull()
    expect(brief!.textContent).toContain('方案 A：性能优先')
  })

  it('payload 为 null 的 WAITING_PARTNER 条目不渲染简报区', async () => {
    const m = matter({ id: 'hhhh8888-0000-4000-8000-000000000008', title: '无简报事项', state: 'WAITING_PARTNER', ownerOtterId: 'owner-1', payload: null })
    mockFetchAll([m], [])
    renderPanel()
    await flush()
    expect(container.querySelector('[data-testid="matter-brief"]')).toBeNull()
  })

  it('payload 非法 JSON 降级原文展示（不阻断面板渲染）', async () => {
    const m = matter({ id: 'iiii9999-0000-4000-8000-000000000009', title: '坏 payload', state: 'WAITING_PARTNER', ownerOtterId: 'owner-1', payload: 'not-json' })
    mockFetchAll([m], [])
    renderPanel()
    await flush()
    const brief = container.querySelector('[data-testid="matter-brief"]')
    expect(brief).not.toBeNull()
    expect(brief!.textContent).toContain('not-json')
  })

  it('OPEN 条目不渲染简报区（仅 WAITING_PARTNER 态呈现简报——§6 吸收语义）', async () => {
    const m = matter({ id: 'jjjj0000-0000-4000-8000-000000000010', title: 'OPEN 事项', state: 'OPEN', payload: JSON.stringify({ brief: '不该显示' }) })
    mockFetchAll([m], [])
    renderPanel()
    await flush()
    expect(container.querySelector('[data-testid="matter-brief"]')).toBeNull()
  })
})

describe('交棒记录与搭档动作,各自依事实显示', () => {
  it('已读取空板时，多条普通交棒不显示成要求回复', async () => {
    mockFetchAll([], [])
    renderYieldAndPanel()
    await flush()
    expect(container.textContent).toContain('大獭 · 交棒记录：搭档')
    expect(container.textContent).toContain('小獭 · 交棒记录：搭档')
    expect(container.textContent).toContain('交棒记录不代表需要回复')
    expect(container.querySelector('[data-testid="matter-badge"]')).toBeNull()
  })

  it('普通交棒不能盖掉真实裁决或确认；确认只向 owner 发 CLOSED 意图', async () => {
    const confirm = matter({ id: 'done0001-0000', ownerOtterId: 'owner-1', title: '请选择先做哪条路线',
      state: 'DONE_PENDING_CONFIRM', waitingFor: '请重新选择旧路线', resolution: '只做的一次本地验证已交付' })
    const decision = matter({ id: 'todo0001-0000', title: '是否批准下一条独立任务', state: 'WAITING_PARTNER', waitingFor: '核对拟投入范围' })
    mockFetchAll([confirm, decision], [confirm, decision])
    const route = vi.fn(async () => {})
    renderYieldAndPanel(route)
    await flush()
    expect(container.querySelector('[data-testid="matter-badge"]')?.textContent).toBe('2')
    const [dec, close] = container.querySelectorAll('[data-testid="matter-item"]')
    expect(dec.textContent).toContain('核对拟投入范围')
    expect(dec.textContent).toContain('在待办板裁决')
    expect(close.textContent).toContain('原事项：请选择先做哪条路线')
    expect(close.textContent).not.toContain('请重新选择旧路线')
    expect(close.textContent).toContain('交付结果：只做的一次本地验证已交付')
    expect(close.textContent).toContain('只收尾，不批准继续执行')
    const [btn] = close.querySelectorAll('[data-testid="matter-actions-dpc"] button')
    click(btn)
    await flush()
    const [body, recipient] = route.mock.calls[0] as unknown as [string, string]
    expect(recipient).toBe('owner-1')
    expect(body).toContain('matter="M-done0001" to="CLOSED" on_behalf_of="partner"')
    expect(body).not.toContain('to="WAITING_OTTER"')
    expect(body).toContain('不授权续做、另派任务')
    expect(container.querySelector('[data-testid="matter-badge"]')?.textContent).toBe('2') // 等真状态，不乐观闭环
  })

  it('读取中不把空数组判成无需操作；读取失败也不声称为空', async () => {
    let fail!: (reason: Error) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((_resolve, reject) => { fail = reject })))
    renderYieldAndPanel()
    expect(container.querySelector('[aria-label="正在读取待办"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="matter-empty"]')).toBeNull()
    fail(new Error('synthetic offline'))
    await flush()
    expect(container.textContent).toContain('没能核实最新待办')
    expect(container.querySelector('[data-testid="matter-empty"]')).toBeNull()
  })

  it('快切会话隔离旧快照，旧请求迟到不可盖掉新会话', async () => {
    const open = new Map<string, Array<(response: Response) => void>>()
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const key = String(input).includes('/c2/') ? 'c2' : 'c1'
      return new Promise<Response>(resolve => open.set(key, [...(open.get(key) ?? []), resolve]))
    }))
    const finish = async (key: string, title: string) => {
      const pending = open.get(key) ?? []
      expect(pending).toHaveLength(2)
      open.delete(key)
      for (const resolve of pending) resolve({ ok: true, json: async () => [matter({ id: `${key}000000-0000`, conversationId: key, title, state: 'WAITING_PARTNER' })] } as Response)
      await flush()
    }
    renderPanel()
    act(() => root.render(<MattersPanel conversationId="c2" />))
    expect(container.querySelector('[data-testid="matter-empty"]')).toBeNull()
    expect(container.querySelector('[data-testid="matter-item"]')).toBeNull()
    await finish('c2', '第二会话待办')
    await finish('c1', '迟到的第一会话待办')
    expect(container.textContent).toContain('第二会话待办')
    expect(container.textContent).not.toContain('迟到的第一会话待办')
  })

  it('已展示的旧会话待办在切会话后立即隐藏，新会话未读时不判空', async () => {
    const old = matter({ id: 'old-item', title: '原会话已读待办', state: 'WAITING_PARTNER' })
    mockFetchAll([old], [old])
    renderPanel()
    await flush()
    expect(container.textContent).toContain(old.title)

    const fetchNew = vi.fn(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetchNew)
    act(() => root.render(<MattersPanel conversationId="c2" />))
    expect(fetchNew).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain(old.title)
    expect(container.querySelector('[data-testid="matter-badge"]')).toBeNull()
    expect(container.querySelector('[data-testid="matter-empty"]')).toBeNull()
    expect(container.querySelector('[aria-label="正在读取待办"]')).not.toBeNull()
  })

  it('同会话轮询失败保留旧快照，仍可向原负责人送出正确的确认回执', async () => {
    vi.useFakeTimers()
    try {
      const cached = matter({ id: 'cached01-0000', title: '原事项', state: 'DONE_PENDING_CONFIRM', ownerOtterId: 'cached-owner', resolution: '本地验证已交付' })
      mockFetchAll([cached], [cached])
      const route = vi.fn()
      await act(async () => renderPanel(route))
      expect(container.textContent).toContain(cached.resolution)

      const failed = vi.fn().mockRejectedValue(new Error('synthetic refresh failure'))
      vi.stubGlobal('fetch', failed)
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(failed).toHaveBeenCalledTimes(2)
      expect(container.textContent).toContain('没能核实最新待办')
      expect(container.textContent).toContain(cached.resolution)
      expect(container.querySelector('[data-testid="matter-badge"]')?.textContent).toBe('1')
      const confirm = container.querySelector('[data-testid="matter-actions-dpc"] button') as HTMLButtonElement
      expect(confirm.disabled).toBe(false)
      await act(async () => click(confirm))
      expect(route).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('matter="M-cached01" to="CLOSED"'), 'cached-owner')
      expect(container.querySelector('[data-testid="matter-badge"]')?.textContent).toBe('1')
    } finally {
      vi.useRealTimers()
    }
  })
})

function renderYieldAndPanel(onRoute?: MatterRouteFn) {
  const messages = ['大獭', '小獭'].map((sn, i) => ({
    id: `yield-${i}`, st: 'otter' as const, sn, si: `otter-${i}`, content: '→ 交给 user',
    ts: '2026-12-15T00:00:00Z', status: 'completed' as const, dur: null, entryType: 'yield' as const, yieldTargets: ['user'],
  }))
  act(() => root.render(<>
    <MessageList messages={messages} state="normal" onStopStream={() => {}} onRetryMessage={() => {}}
      onRetry={() => {}} onGoToSettings={() => {}} otters={[]} conversationId="c1" pinRef={{ current: true }} />
    <MattersPanel conversationId="c1" onRouteToOtter={onRoute} />
  </>))
}
