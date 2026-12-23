/**
 * MattersPanel 只读透明窗口测试。
 *
 * 交互断言随按钮移除退役（批准/打回/否决/确认/登记/翻案——搭档实证零面板使用，
 * 主界面=对话区）；保留只读展示断言 + 独立等待时钟判别用例（从旧面板交互测试迁移，
 * 判别法：mock hook 零重渲染场景，旧实现实测 2 红）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MattersPanel } from './MattersPanel'
import type { MatterDTO } from '../../api/client'
import * as useMattersModule from './hooks/useMatters'
import { effectiveWaitingSince } from './hooks/useMatters'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }) as Response))
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const BASE = '2026-12-20T00:00:00.000Z'

function matter(overrides: Partial<MatterDTO> = {}): MatterDTO {
  return {
    id: 'cccc3333-0000-4000-8000-000000000003',
    conversationId: 'c1',
    title: '示例事项',
    originMessageId: null,
    ownerOtterId: 'otter-owner',
    level: 'L2',
    closureKind: null,
    carrierKind: 'partner_board',
    carrierRef: null,
    mergeTarget: null,
    state: 'WAITING_PARTNER',
    waitingOn: 'partner',
    waitingFor: '拍板是否合入',
    payload: null,
    resolution: null,
    resolvedBy: null,
    waitingSince: null,
    createdAt: BASE,
    updatedAt: BASE,
    closedAt: null,
    ...overrides,
  }
}

function renderPanel() {
  act(() => {
    root.render(<MattersPanel conversationId="c1" />)
  })
}

/** mock useMatters：固定返回值、无 30s 轮询、无任何状态更新——构造真正的无重渲染来源冻结场景 */
function stubHookZeroRender(matters: MatterDTO[]): void {
  vi.spyOn(useMattersModule, 'useMatters').mockReturnValue({ matters, loading: false, recentClosed: [] })
}

describe('MattersPanel 只读透明窗口', () => {
  it('同 PR 多决策点相邻分组：组首标注「共 N 个决策点」，无分组的不出现徽章', async () => {
    stubHookZeroRender([
      matter({ id: 'cccc3333-0000-4000-8000-0000000000aa', title: '架构决策点', mergeTarget: { host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 2279, sourceRef: 's-1' } }),
      matter({ id: 'cccc3333-0000-4000-8000-0000000000bb', title: '产品决策点', mergeTarget: { host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 2279, sourceRef: 's-2' } }),
      matter({ id: 'cccc3333-0000-4000-8000-0000000000cc', title: '独立事项', mergeTarget: null }),
    ])
    renderPanel()
    await act(async () => { await Promise.resolve() })
    const badges = container.querySelectorAll('[data-testid="pr-group-badge"]')
    expect(badges).toHaveLength(1) // 仅同 PR 组首一条徽章，独立事项无徽章
    expect(badges[0]!.textContent).toContain('2279')
    expect(badges[0]!.textContent).toContain('共 2 个决策点')
    // 两条决策点都在列（各自独立展示）
    expect(container.textContent).toContain('架构决策点')
    expect(container.textContent).toContain('产品决策点')
    expect(container.textContent).toContain('独立事项')
  })

  it('排序全序性：同 PR 组不被无 PR 项拆散，组徽章只出现一次（四轮检视复现形态）', async () => {
    // 复现数据：PR-b(WP) / 非PR(WP) / PR-b(DPC)——旧比较器非传递，PR-b 两条被无 PR 项拆开且双徽章
    stubHookZeroRender([
      matter({ id: 'cccc3333-0000-4000-8000-0000000000dd', title: 'PR组-等搭档', state: 'WAITING_PARTNER', mergeTarget: { host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 3300, sourceRef: 's-1' } }),
      matter({ id: 'cccc3333-0000-4000-8000-0000000000ee', title: '独立事项-WP', state: 'WAITING_PARTNER', mergeTarget: null }),
      matter({ id: 'cccc3333-0000-4000-8000-0000000000ff', title: 'PR组-等确认', state: 'DONE_PENDING_CONFIRM', mergeTarget: { host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 3300, sourceRef: 's-2' } }),
    ])
    renderPanel()
    await act(async () => { await Promise.resolve() })
    const badges = container.querySelectorAll('[data-testid="pr-group-badge"]')
    expect(badges).toHaveLength(1) // 只有一条组徽章（旧缺陷：两条各显「共 2 个决策点」）
    // 全序：同 PR 两条相邻（中间不被独立事项隔开）
    const text = container.textContent ?? ''
    const posA = text.indexOf('PR组-等搭档')
    const posC = text.indexOf('PR组-等确认')
    const posB = text.indexOf('独立事项-WP')
    expect(Math.abs(posC - posA)).toBeLessThan(Math.abs(posB - posA))
  })

  it('WAITING_PARTNER 条目渲染状态徽章与对话区处理引导（原按钮的替代）', async () => {
    stubHookZeroRender([matter()])
    renderPanel()
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain('示例事项')
    expect(container.textContent).toContain('等你决定')
    expect(container.textContent).toContain('等你：拍板是否合入 —— 到对话区说一句即可处理')
  })

  it('交互元素全部移除：无输入框/原回执合成导出（写入口只留对话区）', async () => {
    stubHookZeroRender([
      matter(),
      matter({ id: 'dddd4444-0000-4000-8000-000000000004', state: 'DONE_PENDING_CONFIRM', title: '待确认收尾' }),
    ])
    renderPanel()
    await act(async () => { await Promise.resolve() })
    // 原交互 testid 不存在
    expect(container.querySelector('[data-testid="matter-actions-wp"]')).toBeNull()
    expect(container.querySelector('[data-testid="matter-action-approve"]')).toBeNull()
    // 无文本输入类交互（原「+」登记表单）；button 仅允许「近期闭环」折叠开关（纯展示切换）
    expect(container.querySelectorAll('input, textarea, [contenteditable]').length).toBe(0)
    for (const btn of Array.from(container.querySelectorAll('button'))) {
      expect(btn.textContent).not.toMatch(/批准|打回|否决|确认闭环|登记/)
    }
    // 原回执构造函数不再从 hook 导出
    const hook = await import('./hooks/useMatters')
    expect((hook as Record<string, unknown>).buildMatterActionBody).toBeUndefined()
    expect((hook as Record<string, unknown>).buildMatterRegisterBody).toBeUndefined()
    expect((hook as Record<string, unknown>).act).toBeUndefined()
    expect((hook as Record<string, unknown>).register).toBeUndefined()
  })

  it('近期闭环只读展示（可追溯，无翻案按钮）', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = url.includes('includeClosed=1')
        ? [matter({ id: 'ffff6666-0000-4000-8000-000000000006', state: 'CLOSED', title: '已闭环事项', resolution: '代搭档执行：已合入' })]
        : []
      return { ok: true, status: 200, json: async () => body } as Response
    }))
    renderPanel()
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    act(() => { (container.querySelector('button') as HTMLButtonElement).click() })
    expect(container.textContent).toContain('已闭环事项')
    expect(container.textContent).toContain('代搭档执行：已合入')
    expect(container.querySelector('[data-testid="matter-closed-item"]')).not.toBeNull()
  })
})

describe('等待时长独立时钟（搭档 2026-12-22 反馈：挂置多日须顺延到今日）', () => {
  const zeroRenderHookResult = (matters: MatterDTO[]) => ({ matters, loading: false, recentClosed: [] })

  it('数据层零重渲染（轮询停摆冻结场景）时，等待时长仍随独立时钟顺延跨档（23 小时 → 1 天）', async () => {
    vi.useFakeTimers()
    try {
      const registeredAt = new Date('2026-12-20T00:00:00.000Z').getTime()
      vi.setSystemTime(registeredAt + 23.9 * 3600_000) // 登记 23.9h → 「已等 23 小时」
      // spy 掉 useMatters：固定返回值、无 30s 轮询 interval、无任何状态更新——构造真正的无重渲染来源冻结场景。
      // 判别力：旧实现（惰性 Date.now() 只靠重渲染刷新）在本用例下冻结不顺延=红；独立时钟实现顺延=绿。
      vi.spyOn(useMattersModule, 'useMatters').mockReturnValue(zeroRenderHookResult([
        matter({ id: 'dddd4444-0000-4000-8000-000000000004', title: '挂置事项', createdAt: new Date(registeredAt).toISOString(), waitingSince: new Date(registeredAt).toISOString() }),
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
      const registeredAt = new Date('2026-12-20T00:00:00.000Z').getTime()
      // 模拟后台标签页：interval 被冻结在登记后 1 小时，回到前台时真实时间已是 2 天后
      vi.setSystemTime(registeredAt + 3600_000)
      const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = url.includes('includeClosed=1')
          ? []
          : [matter({ id: 'eeee5555-0000-4000-8000-000000000005', title: '后台挂置', createdAt: new Date(registeredAt).toISOString(), waitingSince: new Date(registeredAt).toISOString() })]
        return { ok: true, status: 200, json: async () => body } as Response
      })
      vi.stubGlobal('fetch', fetchSpy)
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
      vi.restoreAllMocks()
    }
  })

  it('等待起点基准：waiting_since 有值用它，NULL 存量行回退 createdAt（M2a 回退口径）', () => {
    expect(effectiveWaitingSince(matter({ waitingSince: '2026-12-21T00:00:00.000Z' }))).toBe('2026-12-21T00:00:00.000Z')
    expect(effectiveWaitingSince(matter({ waitingSince: null, createdAt: BASE }))).toBe(BASE)
  })
})
