// @vitest-environment jsdom
/**
 * 回归验证：SPA 路由切换对话时消息列表必须重新拉取。
 *
 * bug 现象（SPA 化引入）：左侧栏点进一个看过的对话，消息停留在旧缓存，
 * 海獭新发言不显示，需 F5 才恢复。
 * 根因：消息加载 useEffect 守门条件 `!allMessages[activeId]`——SPA 下组件不重挂载、
 * 缓存命中即跳过 fetch；SSE 只订阅当前对话且无历史回放，切走期间的事件永久丢失。
 *
 * 核心断言：同一组件实例下（模拟 /conversation/A → /conversation/B 的参数变化），
 * 切换 activeId 时 listEntries 必须再次调用（拉取最新数据），且以最新拉取结果渲染。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'

document.body.innerHTML = '<div id="root"></div>'
const { default: ConversationPage } = await import('./index')

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

/** 两个对话的 fixture：B 的第二轮发言（entryB2）模拟「切走期间海獭新发言」 */
const convA: Record<string, unknown> = { id: 'conv-a', title: '对话A', status: 'active', pinned: false, lastMessagePreview: 'A消息', updatedAt: '2026-09-21T01:00:00Z' }
const convB: Record<string, unknown> = { id: 'conv-b', title: '对话B', status: 'active', pinned: false, lastMessagePreview: 'B消息', updatedAt: '2026-09-21T02:00:00Z' }

/** entries DTO（与后端 EntryDTO 对齐的最小字段） */
function entry(id: string, seq: number, body: string) {
  return { id, entryType: 'speak', senderType: 'otter', senderId: 'otter-1', senderName: '小獭', body, status: 'completed', sequenceNum: seq, createdAt: '2026-09-21T01:00:01Z', invokeId: 'inv-1' }
}

/** 服务端数据：B 的第二条（entryB2）模拟「切走期间海獭的新发言」 */
const entriesByConv: Record<string, unknown[]> = {
  'conv-a': [entry('entryA1', 1, 'A的第一条')],
  'conv-b': [entry('entryB1', 1, 'B的第一条'), entry('entryB2', 2, '切走期间海獭的新发言')],
}

/** listEntries 拉取计数——断言核心 */
let listEntriesCalls: string[] = []
/** 列表/设置拉取计数——切换对话不应重拉（债务锚定） */
let listCalls = 0
let settingsCalls = 0
/** listInvokes 拉取计数——右栏状态恢复竞态/重试断言核心 */
let listInvokesCalls: string[] = []

function json(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 })
}

function mockApi() {
  listEntriesCalls = []
  listCalls = 0
  settingsCalls = 0
  listInvokesCalls = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    // entries 历史（before/after 游标分页不在本测试范围）
    const entriesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/entries/)
    if (entriesMatch) {
      listEntriesCalls.push(entriesMatch[1]!)
      return json({ hasMore: false, entries: entriesByConv[entriesMatch[1]] })
    }
    if (/^\/api\/conversations\/conv-[ab]\/participants/.test(url)) return json([])
    if (/^\/api\/conversations\/conv-[ab]\/unread/.test(url)) return json({ lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null })
    const invokesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/invokes/)
    if (invokesMatch) { listInvokesCalls.push(invokesMatch[1]!); return json({ invokes: [] }) }
    if (/^\/api\/conversations\/conv-[ab]\/key-resources/.test(url)) return json({ resources: [] })
    if (/^\/api\/conversations\/conv-[ab]\/read/.test(url)) return json({})
    // （检视1076）：scheduled-tasks 必须返回数组——catch-all 的 json({})
    // 会让 useScheduledTasks.ts:20 的 res.map() 拋 TypeError（CI check FAIL 实证）。
    // convId 不限 conv-[ab]：深链接用例里 conv-gone 同样会触发该 hook。
    // （时代靠宽匹配误拿列表数组蒙混，mock 收窄后暴露）
    if (/^\/api\/conversations\/[^/]+\/(scheduled-tasks|attachments)/.test(url)) return json([])
    // 列表请求：带 query 的 /api/conversations?limit=…（子路径请求已在上面分流，这里只接列表本体）
    // 返回结构 { items, total }——列表本体与 LeftPanel 分组分页拉取共用此 mock；
    // listCalls 只计父组件首屏（limit=500，无 status），分组分页（status/kind）不计入「重拉」断言
    if (/^\/api\/otters\/[^/]+\/sessions/.test(url)) return json([])
    if (url.startsWith('/api/conversations?') || url === '/api/conversations') {
      const isGroupFetch = url.includes('status=') || url.includes('kind=')
      if (!isGroupFetch) listCalls++
      return json({ items: [convA, convB], total: 2 })
    }
    if (url.startsWith('/api/settings')) { settingsCalls++; return json({ userName: '测试用户' }) }
    // （检视1076）：catch-all 返回 json({}) 是同类故障温床——未 mock 的
    // 端点拿到 {} 后 .map() 等数组操作直接 TypeError，且可能被 unhandled rejection 吞掉。
    // 改为显式警告 + 空对象：未知请求可见，漏 mock 时测试输出有明确线索。
    console.warn('[spa-nav-test] unmocked API call:', url)
    return json({})
  })
}

/** SSE 桩——在 A 会话上翻阅读时注入新发言，制造本地浮窗计数。 */
class BadgeXHR {
  static instances: BadgeXHR[] = []
  responseText = ''
  onprogress: (() => void) | null = null
  onerror: (() => void) | null = null
  onload: (() => void) | null = null
  constructor() { BadgeXHR.instances.push(this) }
  open() {}
  setRequestHeader() {}
  send() {}
  abort() {}
  tick(data: string) { this.responseText += data; this.onprogress?.() }
}

/** 数据路由：/conversation/:id 单一路由——参数变化不重挂载组件（SPA 行为，复刻 main.tsx） */
function createTestRouter(initialEntry: string) {
  return createMemoryRouter([
    { path: '/conversation/:id', element: <ConversationPage /> },
  ], { initialEntries: [initialEntry] })
}

/** 等 microtask 排空（loadInitialData / loadConversationDetail 均为异步链） */
async function flushAsync() {
  await act(async () => { await new Promise(r => setTimeout(r, 50)) })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  /** jsdom 的 Element.prototype.scrollTo 可能未实现——mount rAF 会调它，兜底 no-op（MessageList.test 同款） */
  const elementProto = (window as unknown as { Element: { prototype: Record<string, unknown> } }).Element.prototype
  if (typeof elementProto.scrollTo !== 'function') elementProto.scrollTo = () => {}
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
})

describe('SPA 路由切换对话：消息列表必须重新拉取（F20260921spcm）', () => {
  it('切回看过的对话时，listEntries 必须再次调用并渲染切走期间的新发言', async () => {
    mockApi()

    // 场景编排：A → B → 切回 A。A 已有缓存（bug 触发条件），服务端在用户切走期间给 A 加了新发言
    const router = createTestRouter('/conversation/conv-a')
    act(() => { root.render(<RouterProvider router={router} />) })
    await flushAsync()
    expect(listEntriesCalls).toEqual(['conv-a'])
    expect(container.textContent).toContain('A的第一条')

    // 切到 B（首次访问，正常拉取）
    await act(async () => { await router.navigate('/conversation/conv-b') })
    await flushAsync()
    expect(listEntriesCalls).toEqual(['conv-a', 'conv-b'])
    expect(container.textContent).toContain('B的第一条')

    // 模拟切走期间海獭在 A 发言：服务端给 A 追加新条目（前端无感知——SSE 只订 B）
    entriesByConv['conv-a'] = [entry('entryA1', 1, 'A的第一条'), entry('entryA2', 2, '切走期间海獭的新发言')]

    // 切回 A：bug 现场复现点——旧缓存命中，listEntries 被跳过，新发言不可见
    await act(async () => { await router.navigate('/conversation/conv-a') })
    await flushAsync()

    // 核心断言 1：切回 A 时再次调用了 listEntries（不是吃旧缓存）
    expect(listEntriesCalls).toEqual(['conv-a', 'conv-b', 'conv-a'])
    // 核心断言 2：切走期间的新发言渲染出来了
    expect(container.textContent).toContain('切走期间海獭的新发言')
  })
})

describe('F20261027nmbf：SPA 切会话清理上一会话的新消息浮窗计数', () => {
  it('A 会话上翻后收到新发言 → 切到 B 后 A 的徽标不泄漏', async () => {
    mockApi()
    const savedXHR = globalThis.XMLHttpRequest
    BadgeXHR.instances = []
    ;(globalThis as Record<string, unknown>).XMLHttpRequest = BadgeXHR as unknown
    try {
      const router = createTestRouter('/conversation/conv-a')
      act(() => { root.render(<RouterProvider router={router} />) })
      await flushAsync()
      const scroller = Array.from(container.querySelectorAll('.overflow-y-auto'))
        .find(el => el.querySelector('[data-message-id]')) as HTMLElement
      expect(scroller, '消息滚动容器应就位').toBeTruthy()
      // 用真实 wheel 意图事件进入 floating，避免 jsdom 的布局副作用让 pin 状态失真
      await act(async () => { scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })) })
      // 上翻=视觉离底，补几何模拟——jsdom 无布局（scroll 几何全 0），
      // 距底判定会把零几何当成「视觉贴底」误恢复跟随清计数（新语义按视觉位置判，几何必须
      // 忠实）。scroll 事件采样后距底 500px > 8px 阈值：新消息到达时保持 floating，计数 +1；
      // 新语义下 scroll 永不置 pin，几何桩不会污染 floating 状态（旧语义不敢桩的顾虑已消失）
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2000 })
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 660 })
      Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => 840, set: () => {} })
      await act(async () => { scroller.dispatchEvent(new Event('scroll')) })

      const badgeEntry = {
        entryId: 'badge-a1', otterId: 'otter-1', otterName: '小獭', otterType: 'small',
        body: 'A 上翻期间的新发言', sequenceNum: 2, createdAt: '2026-10-27T08:00:00Z',
      }
      await act(async () => { BadgeXHR.instances[0]!.tick(`event: entry.speak\ndata: ${JSON.stringify(badgeEntry)}\n\n`) })
      await flushAsync()
      expect(container.textContent, 'A floating 时应出现新消息浮窗').toContain('新消息 1 条')

      const processToggle = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '过程明细') as HTMLButtonElement
      expect(processToggle, '过程明细开关应就位').toBeTruthy()
      await act(async () => { processToggle.click() })
      await flushAsync()
      expect(container.textContent, '同会话加载函数随过程明细重建，不得误清未读徽标').toContain('新消息 1 条')

      await act(async () => { await router.navigate('/conversation/conv-b') })
      await flushAsync()
      expect(container.textContent, '路由参数切换不重挂页面，但计数属于 A，不得泄漏给 B').toContain('B的第一条')
      expect(container.textContent).not.toContain('新消息 1 条')
    } finally {
      ;(globalThis as Record<string, unknown>).XMLHttpRequest = savedXHR
    }
  })
})

describe('SPA 路由切换对话：初始加载不再重拉（F20260921inrl，#1074）', () => {
  it('切换对话不重拉对话列表与设置（mount 各一次）', async () => {
    mockApi()

    const router = createTestRouter('/conversation/conv-a')
    act(() => { root.render(<RouterProvider router={router} />) })
    await flushAsync()
    expect(listEntriesCalls).toEqual(['conv-a'])
    // mount 基线：列表与设置各拉一次
    expect(listCalls).toBe(1)
    expect(settingsCalls).toBe(1)

    // 切到 B：详情必须拉（语义），但列表/设置不得重拉
    await act(async () => { await router.navigate('/conversation/conv-b') })
    await flushAsync()
    expect(listEntriesCalls).toEqual(['conv-a', 'conv-b'])
    expect(listCalls).toBe(1)
    expect(settingsCalls).toBe(1)
    expect(container.textContent).toContain('B的第一条')
  })

  it('深链接指向不存在的对话：URL 替换为列表首个并正常渲染', async () => {
    mockApi()

    const router = createTestRouter('/conversation/conv-gone')
    act(() => { root.render(<RouterProvider router={router} />) })
    // 兑底 navigate 发生在 loadInitialData 完成后（异步链 + navigate 自身异步）——多等一轮
    await flushAsync()
    await flushAsync()

    // 列表返回不含 conv-gone → 兜底替换为列表首个 conv-a（URL 与内容一致，可刷新可分享）
    expect(router.state.location.pathname).toBe('/conversation/conv-a')
    expect(container.textContent).toContain('A的第一条')
    expect(listEntriesCalls).toEqual(['conv-a'])
  })
})

describe('右栏 invoke 状态恢复（F20260923sswd，issue #1134）', () => {
  it('listInvokes 与慢查询并行发出——不被 Promise.all 拖住（可控延迟断言调用顺序）', async () => {
    // 旧实现：listInvokes 排在 Promise.all 之后，慢 listEntries 会拖住它；
    // 新实现：并行发出——entries 挂起 200ms 期间，listInvokes 必须已经发出。
    vi.useFakeTimers()
    try {
      listInvokesCalls = []
      let entriesCalled = false
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        const invokesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/invokes/)
        if (invokesMatch) { listInvokesCalls.push(invokesMatch[1]!); return json({ invokes: [] }) }
        const entriesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/entries/)
        if (entriesMatch) {
          entriesCalled = true
          // 慢查询：挂起 200ms
          await new Promise(r => setTimeout(r, 200))
          return json({ hasMore: false, entries: entriesByConv[entriesMatch[1]!] })
        }
        if (/^\/api\/conversations\/conv-[ab]\/participants/.test(url)) return json([])
        if (/^\/api\/conversations\/conv-[ab]\/unread/.test(url)) return json({ lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null })
        if (/^\/api\/conversations\/conv-[ab]\/key-resources/.test(url)) return json({ resources: [] })
        if (/^\/api\/conversations\/conv-[ab]\/read/.test(url)) return json({})
        if (/^\/api\/conversations\/[^/]+\/(scheduled-tasks|attachments)/.test(url)) return json([])
        if (url.startsWith('/api/conversations?') || url === '/api/conversations') return json({ items: [convA, convB], total: 2 })
        if (url.startsWith('/api/settings')) return json({ userName: '测试用户' })
        return json({})
      })
      const router = createTestRouter('/conversation/conv-b')
      await act(async () => { root.render(<RouterProvider router={router} />) })
      // 推进 50ms：entries 仍在挂起（200ms），但 listInvokes 必须已发出（并行）
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(entriesCalled).toBe(true)
      expect(listInvokesCalls).toContain('conv-b')
      // 推进完 200ms：慢查询落地
      await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    } finally {
      vi.useRealTimers()
    }
  })

  it('listInvokes 失败 → 不静默吞，600ms 单次延迟重试（2500ms 已退役，阶段3）（fake timers）', async () => {
    vi.useFakeTimers()
    try {
      let failCount = 2 // 初始 + 600ms 重试全败（2500ms 二次重试已退役）
      listInvokesCalls = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        const invokesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/invokes/)
        if (invokesMatch) {
          listInvokesCalls.push(invokesMatch[1]!)
          if (failCount-- > 0) throw new Error('network down')
          return json({ invokes: [] })
        }
        const entriesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/entries/)
        if (entriesMatch) return json({ hasMore: false, entries: entriesByConv[entriesMatch[1]!] })
        if (/^\/api\/conversations\/conv-[ab]\/participants/.test(url)) return json([])
        if (/^\/api\/conversations\/conv-[ab]\/unread/.test(url)) return json({ lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null })
        if (/^\/api\/conversations\/conv-[ab]\/key-resources/.test(url)) return json({ resources: [] })
        if (/^\/api\/conversations\/conv-[ab]\/read/.test(url)) return json({})
        if (/^\/api\/conversations\/[^/]+\/(scheduled-tasks|attachments)/.test(url)) return json([])
        if (url.startsWith('/api/conversations?') || url === '/api/conversations') return json({ items: [convA, convB], total: 2 })
        if (url.startsWith('/api/settings')) return json({ userName: '测试用户' })
        return json({})
      })
      const router = createTestRouter('/conversation/conv-a')
      await act(async () => { root.render(<RouterProvider router={router} />) })
      await act(async () => { await vi.advanceTimersByTimeAsync(60) })
      const callsAfterInitial = listInvokesCalls.length
      expect(callsAfterInitial).toBeGreaterThanOrEqual(1)
      // 推进 600ms → 第一次重试
      await act(async () => { await vi.advanceTimersByTimeAsync(700) })
      const callsAfter600 = listInvokesCalls.length
      expect(callsAfter600).toBeGreaterThan(callsAfterInitial)
      // 推进 3000ms → 无第二次重试（2500ms 已退役，后续兑底归周期对账/读点）
      await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
      expect(listInvokesCalls.length).toBe(callsAfter600)
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * 回归用例（回归）：
 * 初始拉取成功后，SSE 断连重连的补偿拉取必须仍然发生——
 * 的防双拉门控（invokeStatesLoadedRef）错误覆盖了重连补偿路径，
 * 导致初始成功后任何断连窗口丢失的 invoke.end 无愈合路径（右栏永久卡「运行中」）。
 * 本用例在旧实现下必失败（listInvokes 恒 1 次），修复后通过。
 */
describe('SSE 断连重连补偿（F20260924ircc，issue #1160）', () => {
  /** 手工 XHR 桩：捕获实例，可控触发 onprogress / onerror 生命周期 */
  class FakeXHR {
    static instances: FakeXHR[] = []
    responseText = ''
    onprogress: (() => void) | null = null
    onerror: (() => void) | null = null
    onload: (() => void) | null = null
    constructor() { FakeXHR.instances.push(this) }
    open() {}
    // SSE 订阅现在会设身份头（生产 XHR 标配方法，fake 补齐）
    setRequestHeader() {}
    send() {}
    abort() {}
    /** 模拟服务端推流（数据增长触发 onprogress） */
    tick(data: string) {
      this.responseText += data
      this.onprogress?.()
    }
    fail() { this.onerror?.() }
  }

  it('初始拉取成功后，断连重连的补偿拉取仍发生（不被防双拉门控短路）', async () => {
    vi.useFakeTimers()
    const savedXHR = globalThis.XMLHttpRequest
    FakeXHR.instances = []
    ;(globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR as unknown
    try {
      mockApi()
      const router = createTestRouter('/conversation/conv-b')
      await act(async () => { root.render(<RouterProvider router={router} />) })
      await act(async () => { await vi.advanceTimersByTimeAsync(80) })
      // 初始内联拉取已发生（后无门控，但首连补偿仍不触发——needsSyncAfterReconnect 初值 false 语义不变）
      expect(listInvokesCalls.length).toBe(1)
      expect(FakeXHR.instances.length).toBeGreaterThanOrEqual(1)
      const first = FakeXHR.instances[0]!
      // 首连 onprogress：不应触发补偿拉取（初始恢复归内联拉取负责；needsSyncAfterReconnect 初值 false）
      await act(async () => { first.tick(': keep-alive\n\n') })
      expect(listInvokesCalls.length).toBe(1)
      // 断连（onerror → scheduleReconnect 1s）→ 重连 → 首帧数据 → 补偿拉取必须发生
      await act(async () => { first.fail() })
      await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
      expect(FakeXHR.instances.length).toBeGreaterThanOrEqual(2)
      const second = FakeXHR.instances[1]!
      await act(async () => { second.tick(': keep-alive\n\n') })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(listInvokesCalls.length).toBe(2)
      expect(listInvokesCalls[1]).toBe('conv-b')
    } finally {
      ;(globalThis as Record<string, unknown>).XMLHttpRequest = savedXHR
      vi.useRealTimers()
    }
  })
})

/**
 * 缓存模型合并语义——右栏 invoke 状态对账可覆盖本地旧状态。
 * 根因主场景（四轮未愈）：SPA 切对话组件不卸载、invokeStates 不清空；切走期间
 * invoke 终态事件（GET 通道断开/丢件）未投递，切回后 listInvokes 200 拿到正确数据，
 * 但旧「本地已有即 continue」弱合并把结果丢弃——右栏永久卡「运行中」直到手动刷新。
 * 核心断言：切回对话后，服务端返回的更新 invoke 状态必须写进右栏（服务端胜）。
 */
describe('右栏 invoke 状态对账：缓存模型合并（F20260928icmm）', () => {
  /** 服务端 invokes 数据（可变——模拟切走期间状态变化） */
  let invokesByConv: Record<string, unknown[]>

  /** 默认静默的 SSE 桩：按需向右栏注入服务端事件；替换真实 jsdom XHR 免其网络噪声
   * 干扰 fake-timer 对账计数（移除了订阅身份头后，jsdom XHR 会真去取订阅
   *  响应并触发 onprogress/onload 重连链，污染 listInvokes 计数）。 */
  let emitSubscribed: SilentXHR['emit']
  class SilentXHR {
    responseText = ''
    onprogress: (() => void) | null = null
    onerror: (() => void) | null = null
    onload: (() => void) | null = null
    open(_method: string, url: string) {
      if (url === '/api/conversations/conv-a/subscribe') emitSubscribed = this.emit.bind(this)
    }
    emit(event: string, data: Record<string, unknown>) {
      this.responseText += `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
      this.onprogress?.()
    }
    setRequestHeader() {}
    send() {}
    abort() {}
  }
  let savedXHR: unknown

  beforeEach(() => {
    savedXHR = globalThis.XMLHttpRequest
    ;(globalThis as Record<string, unknown>).XMLHttpRequest = SilentXHR as unknown
  })

  afterEach(() => {
    ;(globalThis as Record<string, unknown>).XMLHttpRequest = savedXHR
  })

  function mockApiWithInvokes() {
    listInvokesCalls = []
    invokesByConv = {
      'conv-a': [{ id: 'inv-old', otterId: 'otter-1', status: 'running', startedAt: '2026-09-28T01:00:00.000Z', endedAt: null, toolCallCount: 0, tokenUsageInput: null, tokenUsageOutput: null, ctxWindowUsed: null }],
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      const invokesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/invokes/)
      if (invokesMatch) { listInvokesCalls.push(invokesMatch[1]!); return json({ invokes: invokesByConv[invokesMatch[1]!] ?? [] }) }
      const entriesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/entries/)
      if (entriesMatch) return json({ hasMore: false, entries: entriesByConv[entriesMatch[1]!] })
      if (/^\/api\/conversations\/conv-[ab]\/participants/.test(url)) return json([{ otterId: 'otter-1', otterName: '小獭', otterType: 'small', roleName: '千活' }])
      if (/^\/api\/conversations\/conv-[ab]\/unread/.test(url)) return json({ lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null })
      if (/^\/api\/conversations\/conv-[ab]\/key-resources/.test(url)) return json({ resources: [] })
      if (/^\/api\/conversations\/conv-[ab]\/read/.test(url)) return json({})
      if (/^\/api\/conversations\/[^/]+\/(scheduled-tasks|attachments)/.test(url)) return json([])
      if (/^\/api\/otters\/[^/]+\/sessions/.test(url)) return json([])
      if (url.startsWith('/api/conversations?') || url === '/api/conversations') return json({ items: [convA, convB], total: 2 })
      if (url.startsWith('/api/settings')) return json({ userName: '测试用户' })
      return json({})
    })
  }

  it('普通交棒后仍显示行动中，收到真实结束事件才显示休息中', async () => {
    mockApiWithInvokes()
    const router = createTestRouter('/conversation/conv-a')
    act(() => { root.render(<RouterProvider router={router} />) })
    await flushAsync()
    const owner = { invokeId: 'inv-old', otterId: 'otter-1', otterName: '小獭' }
    act(() => emitSubscribed('entry.yield', { ...owner, entryId: 'y1', yieldTargets: ['user'] }))
    await flushAsync()
    expect(container.textContent).toContain('行动中')
    expect(container.textContent).not.toContain('先休息一下')
    act(() => emitSubscribed('invoke.end', { ...owner, invokeEndEntryId: 'e1', status: 'completed', endBody: '🦦 小獭先休息一下～' }))
    await flushAsync()
    expect(container.textContent).not.toContain('行动中')
    expect(container.textContent).toContain('休息中')
  })

  it('切走丢 invoke.end → 切回对话，右栏状态被服务端权威数据纠正（弱合并退役）', async () => {
    mockApiWithInvokes()

    // 第一步：进入 conv-a，右栏看到 otter-1 running（inv-old）
    const router = createTestRouter('/conversation/conv-a')
    act(() => { root.render(<RouterProvider router={router} />) })
    await flushAsync()
    expect(listInvokesCalls).toEqual(['conv-a'])
    expect(container.textContent).toContain('行动中')

    // 第二步：切到 conv-b（GET 订阅 dispose；模拟切走期间 invoke 已结束）
    await act(async () => { await router.navigate('/conversation/conv-b') })
    await flushAsync()
    // 服务端状态已变：inv-old 终结（completed）——用户在 B 期间，A 的海獭干完活了
    invokesByConv['conv-a'] = [{ id: 'inv-old', otterId: 'otter-1', status: 'completed', startedAt: '2026-09-28T01:00:00.000Z', endedAt: '2026-09-28T01:05:00.000Z', toolCallCount: 2, tokenUsageInput: 100, tokenUsageOutput: 50, ctxWindowUsed: null }]

    // 第三步：切回 conv-a——旧实现（continue 弱合并）丢弃服务端数据，右栏仍卡「运行中」；
    // 新实现（mergeInvokesFromServer 缓存语义）用服务端终态覆盖本地旧 running
    await act(async () => { await router.navigate('/conversation/conv-a') })
    await flushAsync()
    expect(listInvokesCalls[listInvokesCalls.length - 1]).toBe('conv-a')
    expect(listInvokesCalls.filter(c => c === 'conv-a').length).toBeGreaterThanOrEqual(2)
    // 核心断言：右栏不再显示「行动中」——服务端权威数据胜出（旧实现必败）
    expect(container.textContent).not.toContain('行动中')
  })

  it('窗口重新聚焦时对账右栏（focus 读点）——丢终态后切回浏览器窗口即恢复', async () => {
    mockApiWithInvokes()

    const router = createTestRouter('/conversation/conv-a')
    act(() => { root.render(<RouterProvider router={router} />) })
    await flushAsync()
    expect(container.textContent).toContain('行动中')

    // 模拟窗口失焦期间 invoke 终结（无 SSE 投递）
    invokesByConv['conv-a'] = [{ id: 'inv-old', otterId: 'otter-1', status: 'completed', startedAt: '2026-09-28T01:00:00.000Z', endedAt: '2026-09-28T01:05:00.000Z', toolCallCount: 2, tokenUsageInput: 100, tokenUsageOutput: 50, ctxWindowUsed: null }]

    // 触发 window focus + visible：focus 钩子应发起对账拉取
    // （jsdom 中 document.hasFocus() 默认 false——mock 为 true 才能通过钩子的聚焦门禁）
    const savedHasFocus = document.hasFocus.bind(document)
    document.hasFocus = () => true
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      // focus 钩子有 300ms 防抖——推进时钟过防抖窗口
      await new Promise(r => setTimeout(r, 400))
    })
    await flushAsync()
    document.hasFocus = savedHasFocus
    expect(listInvokesCalls.length).toBeGreaterThanOrEqual(2)
    expect(listInvokesCalls[1]).toBe('conv-a')
    expect(container.textContent).not.toContain('行动中')
  })

  it('阶段2：running 存在期间 60s 周期静默对账，无 running 时不拉（零开销）', async () => {
    vi.useFakeTimers()
    try {
      mockApiWithInvokes()
      // 服务端持续返回 running（对账拉了也不会清状态）——测拉取行为本身
      const router = createTestRouter('/conversation/conv-a')
      await act(async () => { root.render(<RouterProvider router={router} />); await vi.advanceTimersByTimeAsync(100) })
      const baseline = listInvokesCalls.length
      expect(container.textContent).toContain('行动中')

      // 推进 60s：running 存在 → 触发一次周期对账
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(listInvokesCalls.length).toBeGreaterThan(baseline)

      // 再推进 60s：仍 running → 再拉一次
      const mid = listInvokesCalls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(listInvokesCalls.length).toBeGreaterThan(mid)

      // 服务端变终态 → 下一个周期对账后右栏收敛，且无 running 后不再拉
      invokesByConv['conv-a'] = [{ id: 'inv-old', otterId: 'otter-1', status: 'completed', startedAt: '2026-09-28T01:00:00.000Z', endedAt: '2026-09-28T01:05:00.000Z', toolCallCount: 2, tokenUsageInput: 100, tokenUsageOutput: 50, ctxWindowUsed: null }]
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(container.textContent).not.toContain('行动中')
      const settledCount = listInvokesCalls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(listInvokesCalls.length).toBe(settledCount)
    } finally {
      vi.useRealTimers()
    }
  })

  it('阶段3（PR #1190 建议1）：状态空（初始拉取全败）时 60s 周期对账仍拉——hasRunning 门不可达的残余窗口已堵', async () => {
    vi.useFakeTimers()
    try {
      // 全败 mock：invokes 永远抛错（初始 + 600ms 重试 + 周期全败）——状态保持空
      listInvokesCalls = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        const invokesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/invokes/)
        if (invokesMatch) { listInvokesCalls.push(invokesMatch[1]!); throw new Error('network down') }
        const entriesMatch = url.match(/^\/api\/conversations\/(conv-[ab])\/entries/)
        if (entriesMatch) return json({ hasMore: false, entries: entriesByConv[entriesMatch[1]!] })
        if (/^\/api\/conversations\/conv-[ab]\/participants/.test(url)) return json([{ otterId: 'otter-1', otterName: '小獭', otterType: 'small', roleName: '干活' }])
        if (/^\/api\/conversations\/conv-[ab]\/unread/.test(url)) return json({ lastReadSeq: 0, unreadCount: 0, firstUnreadMessageId: null, firstUnreadSeq: null })
        if (/^\/api\/conversations\/conv-[ab]\/key-resources/.test(url)) return json({ resources: [] })
        if (/^\/api\/conversations\/conv-[ab]\/read/.test(url)) return json({})
        if (/^\/api\/conversations\/[^/]+\/(scheduled-tasks|attachments)/.test(url)) return json([])
        if (/^\/api\/otters\/[^/]+\/sessions/.test(url)) return json([])
        if (url.startsWith('/api/conversations?') || url === '/api/conversations') return json({ items: [convA, convB], total: 2 })
        if (url.startsWith('/api/settings')) return json({ userName: '测试用户' })
        return json({})
      })
      const router = createTestRouter('/conversation/conv-a')
      await act(async () => { root.render(<RouterProvider router={router} />); await vi.advanceTimersByTimeAsync(100) })
      const initialCalls = listInvokesCalls.length
      expect(initialCalls).toBeGreaterThanOrEqual(1) // 初始内联拉取（失败）

      // 推进 700ms：600ms 重试（失败）；再推进到 60s：空态周期拉取必须发生（旧实现 hasRunning 门下不可达）
      await act(async () => { await vi.advanceTimersByTimeAsync(700) })
      expect(listInvokesCalls.length).toBe(initialCalls + 1)
      const beforeCycle = listInvokesCalls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      // 核心断言：状态为空（无 running 可种）时周期对账仍拉——isEmpty 分支生效（旧实现必败：无拉取）
      expect(listInvokesCalls.length).toBeGreaterThan(beforeCycle)
    } finally {
      vi.useRealTimers()
    }
  })
})
