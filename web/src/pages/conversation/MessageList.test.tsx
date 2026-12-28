// @vitest-environment jsdom
/**
 * MessageList 渲染测试。
 * （切换清扫：流式过程面板 StreamingProcess 已退役——流式只在 Session 弹窗展示，
 *  原「流式过程面板事件渲染」describe 块随组件一并移除）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MessageList } from './MessageList'
import type { LocalMessage } from '../../lib/mappers'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
})

function msg(overrides: Partial<LocalMessage> = {}): LocalMessage {
  return {
    id: 'm1', st: 'otter', si: 'otter-1', sn: '大獭', content: '最终正文',
    status: 'completed', ts: '2026-08-14T00:00:00Z', dur: null, ...overrides,
  }
}

describe('F20260907sgpt 高度贴底补偿 + F20261010vwst 视口稳定优先（单 observer 化）', () => {
  /**
   * 背景：信号轨迹 chip / 徽标 / 流式面板折叠等不改 messages.length 的高度变化曾无任何补偿，
   * 用户在底部时视口周期性上跳（搭档 09-07 第五次报告同类现象）。
   *
   * 结构性变更：原双 observer（content + viewport）中的 viewportObserver
   * 被整体删除——它把「输入框 autoResize / loadingMore 指示条 / 窗口缩小」等一切视口高度
   * 变化源都当成「需要贴底拉回」，导致贴底用户每输入一个换行就被程序性顶起一行（搭档
   * 10-10 报告）。视口高度变化时浏览器对 scrollTop 的 clamp 语义天然保证内容稳定，无需
   * 程序补偿；内容高度变化（该跟随的场景）由 contentObserver 独扛。
   * 视口稳定的行为级验证在 e2e（scroll-pin-frame-guard.spec.ts 场景 C，真实浏览器），
   * jsdom 无布局引擎，此处断言响应路径的结构性不存在：无任何 observer 观测滚动容器。
   *
   * contentObserver 测试按实例的 observe(target) 分辨 observer 身份后 fire。
   * jsdom 无布局引擎（scrollHeight 恒 0）：实例级 defineProperty 伪造型 scrollHeight
   * 并计数 scrollTop 写入，断言「发生了写入且写的是 scrollHeight」。
   * 另有结构断言（observe target 检查）锁定观测对象正确性——这是的回归锚。
   */
  let roInstances: ROStub[] = []
  class ROStub {
    cb: ResizeObserverCallback
    el: Element | null = null
    constructor(cb: ResizeObserverCallback) { this.cb = cb; roInstances.push(this) }
    observe(target: Element) { this.el = target }
    disconnect() {}
    unobserve() {}
  }
  /** jsdom 的 Element.prototype.scrollTo 可能未实现——mount rAF 会调它，兜底 no-op */
  const elementProto = Element.prototype as unknown as Record<string, unknown>
  const hadScrollTo = Object.prototype.hasOwnProperty.call(elementProto, 'scrollTo')

  beforeEach(() => {
    roInstances = []
    if (!hadScrollTo) elementProto.scrollTo = () => {}
    ;(globalThis as Record<string, unknown>).ResizeObserver = ROStub
  })
  afterEach(() => {
    if (!hadScrollTo) delete elementProto.scrollTo
    delete (globalThis as Record<string, unknown>).ResizeObserver
  })

  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  async function untilTrue(cond: () => boolean, ms = 500) {
    const t0 = Date.now()
    while (!cond() && Date.now() - t0 < ms) await sleep(20)
    return cond()
  }

  function renderAtBottom(ref: { current: boolean }) {
    act(() => {
      root.render(
        <MessageList messages={[msg()]} state="normal" onStopStream={() => {}}
          onRetryMessage={() => {}} onRetry={() => {}} onGoToSettings={() => {}}
          otters={[]} conversationId="conv-1" pinRef={ref} />,
      )
    })
  }

  function contentRO(): ROStub {
    // 内容包裹 div 无语义 class——结构上：scrollRef 容器（overflow-y-auto）的首个子 div。
    // viewportObserver 已删，不再有 observer 观测滚动容器——改从 DOM 直取
    // （scroller.firstElementChild），再在 roInstances 里找观测它的实例
    const scroller = document.querySelector('.overflow-y-auto')
    const content = scroller?.firstElementChild
    const ro = roInstances.find(r => r.el === content)
    expect(ro, '应有观测内容包裹 div 的 observer').toBeTruthy()
    return ro!
  }

  function fire(ro: ROStub, h: number) {
    act(() => {
      ro.cb([{ target: ro.el!, contentRect: { width: 800, height: h } } as unknown as ResizeObserverEntry], ro as unknown as ResizeObserver)
    })
  }

  /** 实例级伪造型：scrollHeight=2000，计数 scrollTop 写入并捕获写入值 */
  function instrument(el: Element) {
    const state = { writes: 0, lastVal: -1 }
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 2000 })
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => 0,
      set: (v: number) => { state.writes++; state.lastVal = v },
    })
    return state
  }

  /** 找滚动容器元素（overflow-y-auto）并伪造型 */
  function instrumentScroller() {
    const el = document.querySelector('.overflow-y-auto')!
    expect(el, '应存在滚动容器').toBeTruthy()
    return instrument(el)
  }

  it('结构（F20261010vwst）：仅 contentObserver 存在，无任何 observer 观测滚动容器（视口高度变化无程序响应路径）', () => {
    renderAtBottom({ current: true })
    // 单 observer：内容包裹 div 的观测者，别无分号
    expect(roInstances.length, '应只存在 contentObserver 一个 observer').toBe(1)
    // content observer 观测的是滚动容器的第一个子元素（内容包裹 div），而非滚动容器自身
    const content = contentRO().el!
    expect(content.tagName).toBe('DIV')
    expect(content.classList.contains('overflow-y-auto')).toBe(false)
    expect(content.parentElement?.classList.contains('overflow-y-auto')).toBe(true)
    // 无任何 observer 观测滚动容器——视口高度变化（输入框撑高/指示条/窗口 resize）
    // 不再存在程序性贴底响应路径（行为级验证在 e2e 场景 C：真实浏览器逐帧断言 scrollTop 稳定）
    const scrollerObserved = roInstances.some(r => r.el?.classList.contains('overflow-y-auto'))
    expect(scrollerObserved, '滚动容器不应被任何 observer 观测').toBe(false)
  })

  it('内容高度增大且在底部 → scrollTop 被写为 scrollHeight（贴底补偿，信号 chip 弹出场景）', async () => {
    renderAtBottom({ current: true })
    fire(contentRO(), 1036) // 基线采样（0→1036 记为增大，其补偿写入不计数——先 instrument 再重新 fire 见下）
    await sleep(40) // 等基线 rAF 落完
    const st = instrumentScroller()
    fire(contentRO(), 1200) // 信号 chip 弹出：+164px
    expect(await untilTrue(() => st.writes > 0), '应在 rAF 后贴底写入').toBe(true)
    expect(st.lastVal).toBe(2000) // 写入值 = scrollHeight（贴底语义）
  })

  it('内容高度增大但用户不在底部（上翻阅读中）→ 不打扰', async () => {
    const ref = { current: true }
    renderAtBottom(ref)
    fire(contentRO(), 1036)
    await sleep(40)
    ref.current = false // mount 后用户上翻（conversationId effect 重置 true，真实由 handleScroll 翻 false）
    const st = instrumentScroller()
    fire(contentRO(), 1200)
    await sleep(60)
    expect(st.writes).toBe(0)
  })

  it('内容高度减小（流式面板折叠）→ 不写 scrollTop', async () => {
    renderAtBottom({ current: true })
    fire(contentRO(), 1200) // 基线
    await sleep(40)
    const st = instrumentScroller()
    fire(contentRO(), 1000) // 减小
    await sleep(60)
    expect(st.writes).toBe(0)
  })

  // 删除的两个旧锚（视口高度减小→贴底拉回 / 视口增大→不写）——其锚定的
  // viewportObserver 补偿分支被整体删除，删除理由与行为取舍见特性文档

  it('切会话：observer 重挂（旧实例 disconnect，新实例观测新容器），采样基线重置', async () => {
    const ref = { current: true }
    // 先渲染 conv-1
    act(() => {
      root.render(
        <MessageList messages={[msg()]} state="normal" onStopStream={() => {}}
          onRetryMessage={() => {}} onRetry={() => {}} onGoToSettings={() => {}}
          otters={[]} conversationId="conv-1" pinRef={ref} />,
      )
    })
    fire(contentRO(), 1036)
    await sleep(40)
    const firstBatch = [...roInstances]
    // 切换到 conv-2：容器带 key 重建
    act(() => {
      root.render(
        <MessageList messages={[msg(), msg({ id: 'm2' })]} state="normal" onStopStream={() => {}}
          onRetryMessage={() => {}} onRetry={() => {}} onGoToSettings={() => {}}
          otters={[]} conversationId="conv-2" pinRef={ref} />,
      )
    })
    await sleep(40)
    // 新 observer 挂到新容器（旧实例的 cleanup 已把实例从 active 语义中移除——
    // stub 的 disconnect 是 no-op，验证点在于新实例确实观测了新 DOM）
    const scroller = document.querySelector('.overflow-y-auto') as HTMLElement
    const newContent = scroller.firstElementChild
    const newRO = roInstances.find(r => r.el === newContent && !firstBatch.includes(r))
    expect(newRO, '切会话后应有新 observer 观测新内容包裹').toBeTruthy()
    // 基线重置：新会话首次 fire 从 0 起步，高度增大正常补偿
    const st = instrument(scroller)
    fire(newRO!, 1200)
    expect(await untilTrue(() => st.writes > 0), '新会话首次高度增大应补偿').toBe(true)
  })
})

describe('F20260826fpbd user 消息发送者名回退（Web/飞书同步）', () => {
  /**
   * 场景：飞书群聊多人 + Web 端同步查看（快照链路的降级分支）。
   * 后端对 user 消息无快照时 sn 缺失（不冒充），冒充风险在前端回退逻辑：
   * 远程消息（src='feishu'）无快照必须显示中性标签，不得回退全局名——
   * 否则 joy 在权限未开/快照失败时会被 Web 端标成「chen」。
   */

  /** user 消息发送者名 span 选择器（text-stone-600 仅 user 消息使用） */
  const userNameSpan = () => container.querySelector('span.text-stone-600')

  function renderWithUser(msg: LocalMessage, name: string) {
    act(() => {
      root.render(
        <MessageList
          messages={[msg]}
          state="normal"
          onStopStream={() => {}}
          onRetryMessage={() => {}}
          onRetry={() => {}}
          onGoToSettings={() => {}}
          otters={[]}
          conversationId="conv-1"
          pinRef={{ current: true }}
          userName={name}
        />,
      )
    })
  }

  it('飞书 user 消息有快照名 → 显示快照名（joy）', () => {
    renderWithUser(msg({ st: 'user', si: 'ou_joy', sn: 'joy', src: 'feishu' }), 'chen')
    expect(userNameSpan()?.textContent).toBe('joy')
  })

  it('飞书 user 消息无快照（src=feishu）→ 显示中性标签「飞书成员」，不冒充全局名', () => {
    renderWithUser(msg({ st: 'user', si: 'ou_joy', sn: undefined, src: 'feishu' }), 'chen')
    expect(userNameSpan()?.textContent).toBe('飞书成员')
  })

  it('未知渠道（src 非 web/feishu）无快照 → 回退全局名（test17：仅飞书算外部，防御性「外部成员」已收窄）', () => {
    // test17：web 来源不再算「外部」（「外部成员」误标自己人）；
    // 仅 feishu 显式显示中性标签，其他未知渠道也回退全局名
    const future: LocalMessage = msg({ st: 'user', si: 'ding_user', sn: undefined, src: 'feishu' })
    ;(future as { src?: string }).src = 'dingtalk'
    renderWithUser(future, 'chen')
    expect(userNameSpan()?.textContent).toBe('chen')
  })

  it('Web 本地 user 消息（无 src）无快照 → 回退全局名（chen，单聊不变）', () => {
    renderWithUser(msg({ st: 'user', si: 'user', sn: undefined }), 'chen')
    expect(userNameSpan()?.textContent).toBe('chen')
  })

  it('Web 本地 user 消息且未设全局名 → 回退「我」（原行为保留）', () => {
    renderWithUser(msg({ st: 'user', si: 'user', sn: undefined }), '')
    expect(userNameSpan()?.textContent).toBe('我')
  })
})

describe('F20261008scpg scroll-pin 状态机（意图驱动贴底 + 程序写入自证账本）', () => {
  /**
   * 背景：旧 isAtBottomRef 是几何快照判定——流式增长期程序贴底写入追不上内容长高，
   * scroll 事件时距离瞬超 100px 阈值 → 翻 false → 补偿永久停摆；视口上方内容高度突变
   * 时无保护（自动上跳根因）。新机制：脱锚只认用户意图事件（wheel/touch/键盘/位移归因），
   * 程序写入经账本自证（pinWritesRef），归因程序的 scroll 不改状态。
   *
   * 测试策略：独立于旧块的 container/root——每个用例自建自清理，避免旧块
   * beforeEach 里全局 container 与本块互扰。伪造型 scrollTop 可读写（归因测试需要）。
   */
  let roInstances: ROStub2[] = []
  class ROStub2 {
    cb: ResizeObserverCallback
    el: Element | null = null
    constructor(cb: ResizeObserverCallback) { this.cb = cb; roInstances.push(this) }
    observe(target: Element) { this.el = target }
    disconnect() {}
    unobserve() {}
  }
  const elementProto = Element.prototype as unknown as Record<string, unknown>
  const hadScrollTo = Object.prototype.hasOwnProperty.call(elementProto, 'scrollTo')
  let rafPending: number[] = []
  /** IntersectionObserver stub——jsdom 无 IO。记录实例供用例手动 fire
   *  （isIntersecting 翻转 = 哨兵进入/离开视口的模拟） */
  let ioInstances: IOStub[] = []
  class IOStub {
    cb: IntersectionObserverCallback
    els: Element[] = []
    constructor(cb: IntersectionObserverCallback) { this.cb = cb; ioInstances.push(this) }
    observe(t: Element) { this.els.push(t) }
    unobserve(t: Element) { this.els = this.els.filter(e => e !== t) }
    disconnect() { this.els = [] }
    takeRecords(): IntersectionObserverEntry[] { return [] }
    get root() { return null } get rootMargin() { return '' } get thresholds() { return [0] }
  }
  /** fire 哨兵 intersecting 状态（取最新一个 IO 实例——哨兵 effect 是组件内唯一 IO 用户） */
  function fireSentinel(intersecting: boolean) {
    const io = ioInstances[ioInstances.length - 1]
    if (!io || io.els.length === 0) return
    act(() => {
      io.cb([{ isIntersecting: intersecting, target: io.els[0] } as unknown as IntersectionObserverEntry], io as unknown as IntersectionObserver)
    })
  }
  beforeEach(() => {
    roInstances = []
    ioInstances = []
    if (!hadScrollTo) elementProto.scrollTo = function (this: Element) {}
    ;(globalThis as Record<string, unknown>).ResizeObserver = ROStub2
    ;(globalThis as Record<string, unknown>).IntersectionObserver = IOStub
    // rAF 捕获：程序写入经 rAF 合帧，测试需要即时执行
    const origRaf = globalThis.requestAnimationFrame
    ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = origRaf(cb)
      rafPending.push(id)
      return id
    }
  })
  afterEach(() => {
    if (!hadScrollTo) delete elementProto.scrollTo
    delete (globalThis as Record<string, unknown>).ResizeObserver
    delete (globalThis as Record<string, unknown>).IntersectionObserver
    rafPending = []
  })
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  /** 等待条件为真（rAF 回调真执行后） */
  async function untilTrue(cond: () => boolean, ms = 600) {
    const t0 = Date.now()
    while (!cond()) {
      if (Date.now() - t0 > ms) return false
      await sleep(15)
    }
    return true
  }
  function msg(overrides: Partial<LocalMessage> = {}): LocalMessage {
    return {
      id: 'm1', st: 'otter', si: 'otter-1', sn: '大獭', content: '最终正文',
      status: 'completed', ts: '2026-08-14T00:00:00Z', dur: null, ...overrides,
    }
  }
  /** 可读写伪造型：scrollTop 可读写，scrollHeight 固定，写入计数 */
  function instrumentRW(el: Element, scrollHeight = 2000, initialTop = 0) {
    const state = { writes: 0, lastVal: -1, top: initialTop }
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 660 }) // stillNearTop 守卫需要
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => state.top,
      set: (v: number) => { state.writes++; state.lastVal = v; state.top = v },
    })
    return state
  }
  interface RenderOpts {
    pinRef: { current: boolean }
    messages?: LocalMessage[]
    newMessagesCount?: number
    onJumpToBottom?: () => void
    /** 回锚清零回调 */
    onPinnedToBottom?: () => void
    /** 底部衬垫高度（输入覆盖层实高） */
    bottomSpacerPx?: number
    onLoadMore?: () => void
    hasMoreBefore?: boolean
    loadingMore?: boolean
    loadMoreError?: boolean
    conversationId?: string
  }
  function listElement(opts: RenderOpts) {
    return (
      <MessageList
        messages={opts.messages ?? [msg()]}
        state="normal"
        onStopStream={() => {}}
        onRetryMessage={() => {}}
        onRetry={() => {}}
        onGoToSettings={() => {}}
        otters={[]}
        conversationId={opts.conversationId ?? "conv-1"}
        pinRef={opts.pinRef}
        newMessagesCount={opts.newMessagesCount}
        onJumpToBottom={opts.onJumpToBottom}
        onPinnedToBottom={opts.onPinnedToBottom}
        bottomSpacerPx={opts.bottomSpacerPx}
        onLoadMore={opts.onLoadMore}
        hasMoreBefore={opts.hasMoreBefore}
        loadingMore={opts.loadingMore}
        loadMoreError={opts.loadMoreError}
      />
    )
  }
  function renderList(opts: RenderOpts): { root: Root; div: HTMLDivElement; rerender: (next: RenderOpts) => void } {
    const div = document.createElement('div')
    document.body.appendChild(div)
    const root = createRoot(div)
    act(() => {
      root.render(listElement(opts))
    })
    return { root, div, rerender: (next: RenderOpts) => { act(() => { root.render(listElement(next)) }) } }
  }
  function scrollerOf(): Element {
    const el = document.querySelector('.overflow-y-auto')
    if (!el) throw new Error('滚动容器不存在（state 非 normal 或渲染未完成）')
    return el
  }
  function contentRO(): ROStub2 {
    // viewportObserver 已删，无 observer 观测滚动容器——从 DOM 直取 scroller
    const scroller = document.querySelector('.overflow-y-auto')
    const content = scroller?.firstElementChild
    const ro = [...roInstances].reverse().find(r => r.el === content)
    if (!ro) throw new Error('无观测内容包裹 div 的 observer')
    return ro
  }
  function fireRO(ro: ROStub2, h: number) {
    act(() => {
      ro.cb([{ target: ro.el!, contentRect: { width: 800, height: h } } as unknown as ResizeObserverEntry], ro as unknown as ResizeObserver)
    })
  }
  /** 触发一次真实 scroll 事件（handleScroll 归因路径） */
  function fireScroll() {
    act(() => { scrollerOf().dispatchEvent(new Event('scroll')) })
  }

  it('W6 死按钮修复：floating 下点跳底按钮 → 置 pinned + 写入 scrollHeight（smooth）+ 回调', async () => {
    const pinRef = { current: false }
    let jumped = false
    const { root, div } = renderList({ pinRef, newMessagesCount: 2, onJumpToBottom: () => { jumped = true } })
    try {
      const btn = Array.from(div.querySelectorAll('button')).find(b => b.textContent?.includes('新消息'))
      expect(btn, '应渲染跳底按钮').toBeTruthy()
      const st = instrumentRW(scrollerOf(), 2000, 500)
      act(() => { btn!.click() })
      expect(pinRef.current, '点击后应置 pinned').toBe(true)
      expect(jumped, '业务回调应触发').toBe(true)
      // smooth 经 scrollTo({behavior}) —— jsdom stub no-op，但写入意图已表达；
      // 断言 pinned + 回调 + 后续 observer 补偿路径可用
      void st
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  /** 浮窗几何修复——按钮 bottom 必须抬到输入覆盖层（bottomSpacerPx）之上，
   * 否则被覆盖层（absolute bottom-0 z-10）遮挡点不到（同族）。修复前 bottom 固定 16px */
  it('F20261027nmbf 几何：浮窗 bottom = 衬垫高+16，抬升到输入覆盖层上方（修复前 bottom 僵 16px 被覆盖）', async () => {
    const pinRef = { current: false }
    const { root, div } = renderList({ pinRef, newMessagesCount: 1, bottomSpacerPx: 96, onJumpToBottom: () => {} })
    try {
      const btn = Array.from(div.querySelectorAll('button')).find(b => b.textContent?.includes('新消息'))
      expect(btn, '应渲染跳底按钮').toBeTruthy()
      // 修复后：bottom = 96 + 16 = 112px，高于输入覆盖层实高（96px），不再被遮挡；
      // z-20 高于覆盖层 z-10，命中测试不再被透明覆盖层吞掉
      expect((btn as HTMLElement).style.bottom, 'bottom 应读取原生 clamp 变量').toBe('var(--badge-bottom)')
      expect((btn as HTMLElement).style.getPropertyValue('--badge-bottom'), '常规空间 bottom=衬垫+16，同时钳住上沿').toBe('clamp(8px, 112px, calc(100% - 44px))')
      expect((btn as HTMLElement).className, 'z 应高于覆盖层 z-10').toContain('z-20')
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  /** 「到底即回锚」机制整体移除（搭档 10/29 裁决「不要有这个机制」）——
   *  scroll 事件永不置 pin。旧语义（本用例改造前的断言）：floating 滚回 nearBottom 带即
   * 回锚置 pin + 清零回调（缺陷行为被固化成规格）。红绿锚：旧实现（含 8px 收紧）
   *  在本用例必红——到底滚回断言 pin 保持 false */
  it('F20261029repin 到底不回锚：floating 拖到底部（距底 0）→ 保持 floating，scroll 不置 pin', async () => {
    const pinRef = { current: false }
    let cleared = 0
    const { root, div } = renderList({ pinRef, newMessagesCount: 3, onJumpToBottom: () => {}, onPinnedToBottom: () => { cleared++ } })
    try {
      await sleep(40) // 等 mount rAF 落完（其写入在未打桩 DOM 上，不污染用例计数）
      const st = instrumentRW(scrollerOf(), 2000, 1340) // 距底 0：正好贴底（2000-1340-660）
      pinRef.current = false // mount 重置 effect 已置 true——模拟用户上翻后拖回底部
      fireScroll()
      expect(pinRef.current, '到底即回锚已移除：scroll 事件不得置 pin').toBe(false)
      expect(cleared, '无 floating→pinned 转换，不得触发清零').toBe(0)
      // 到底停留期的回弹/微调位移同样不改状态（旧机制在此被非用户位移误触发）
      st.top = 1345
      fireScroll()
      st.top = 1338
      fireScroll()
      expect(pinRef.current, '底部停留期任何 scroll 都不改 pin 状态').toBe(false)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  /** 新消息恢复跟随（回底跟随唯一自动触发）：floating 视觉贴底（追加前距底
   *  ≤阈值）+ 尾部 append → 回锚 + 贴底写入 + 清零。红绿锚：旧实现（无 re-pin 通路）在本
   *  用例必红——append 后不置 pin、不清零。距底判定用追加前几何（distToBottomRef 快照）：
   *  若误用追加后实时几何（阈值+消息高）则必漏回锚。
   *  阈值边界迁移：8px 原阈值小于最后气泡 mb-4 底外边距（16px），
   *  导致气泡仍露在输入框上方的位置被判离底；校准为 32px 后边界迁移为 32px（≤32 判贴底） */
  it('F20261029repin 新消息回锚：floating 视觉贴底（距底 32px 边界）+ 尾部 append → 回锚+贴底+清零', async () => {
    const pinRef = { current: false }
    let cleared = 0
    const opts = { pinRef, messages: [msg()], newMessagesCount: 3, onJumpToBottom: () => {}, onPinnedToBottom: () => { cleared++ } }
    const { root, div, rerender } = renderList(opts)
    try {
      await sleep(40)
      const st = instrumentRW(scrollerOf(), 2000, 1308) // 追加前距底 32px（边界：≤32 判贴底）
      pinRef.current = false // mount 重置已置 true——模拟上翻后滑回底部停住
      fireScroll() // 采样 distToBottomRef = 32
      // 红锚（触发归属）：回锚只能由新消息触发——scroll 时刻必须仍是 floating、零清零。
      // 旧实现在此就地完成「到底即回锚+清零」，这两个断言必红（终态相同但触发源不同）
      expect(pinRef.current, 'scroll 不置 pin（到底即回锚已移除）').toBe(false)
      expect(cleared, 'scroll 时刻不得清零（回锚只能由新消息触发）').toBe(0)
      const writesBefore = st.writes
      rerender({ ...opts, messages: [msg(), msg({ id: 'm2', content: '新消息' })] }) // 尾部 append
      expect(pinRef.current, '追加前视觉贴底 → 恢复跟随').toBe(true)
      expect(cleared, 'floating→pinned 转换应触发清零回调').toBe(1)
      expect(st.writes, '回锚应同步贴底写入（同一 commit 内对齐）').toBe(writesBefore + 1)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  /** 清零幂等（语义迁移保留）：清零回调不依赖计数 props 快照，
   *  父层 set(0) 本就幂等——上一版同名用例断言的是「滚回底部回锚清零」，语义已随机制移除改写 */
  it('F20261029repin 新消息回锚清零幂等：计数 prop 为陈旧快照（0）时也发清零回调', async () => {
    const pinRef = { current: false }
    let cleared = 0
    const opts = { pinRef, messages: [msg()], newMessagesCount: 0, onJumpToBottom: () => {}, onPinnedToBottom: () => { cleared++ } }
    const { root, div, rerender } = renderList(opts)
    try {
      await sleep(40)
      instrumentRW(scrollerOf(), 2000, 1340) // 距底 0
      pinRef.current = false // 模拟用户上翻后滑回底部的真实 floating 起点
      fireScroll()
      expect(cleared, 'scroll 时刻不得清零（回锚只能由新消息触发）').toBe(0) // 红锚：旧实现此刻已清零
      rerender({ ...opts, messages: [msg(), msg({ id: 'm2', content: '新消息' })] })
      expect(pinRef.current, '应完成 floating→pinned 恢复跟随').toBe(true)
      expect(cleared, '清零不依赖计数 props 快照').toBe(1)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  /** 不抢滚动条：floating 离底（追加前距底 >阈值）+ append → 保持 floating、
   *  零 scrollTop 写入（浮窗计数由父层 +1 保留，见 index.tsx 消息处理）。
   *  边界随视觉贴底阈值校准迁移为 33px（>32 最小值） */
  it('F20261029repin 新消息不抢滚动条：floating 离底 33px + append → 保持 floating、零写入、无清零', async () => {
    const pinRef = { current: false }
    let cleared = 0
    const opts = { pinRef, messages: [msg()], newMessagesCount: 2, onJumpToBottom: () => {}, onPinnedToBottom: () => { cleared++ } }
    const { root, div, rerender } = renderList(opts)
    try {
      await sleep(40)
      const st = instrumentRW(scrollerOf(), 2000, 1307) // 追加前距底 33px（阈值外最小值）
      pinRef.current = false
      fireScroll() // 采样 distToBottomRef = 33
      const writesBefore = st.writes
      rerender({ ...opts, messages: [msg(), msg({ id: 'm2', content: '新消息' })] })
      expect(pinRef.current, '追加前不在底部 → 不得抢滚动条回锚').toBe(false)
      expect(cleared, '无转换不得清零（浮窗计数由父层 +1）').toBe(0)
      expect(st.writes, '不得写 scrollTop（floating 不打扰）').toBe(writesBefore)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  /** 红锚①（衬垫死区实测复现）：bottomSpacerPx=148 时，距滚动容器最底 12px 的
   *  位置最后气泡底边仍在输入覆盖层顶边上方 4px（mb-4 底外边距 16px 缓冲）——视觉上贴底，
   *  旧 8px 阈值却判「离底」不恢复跟随，导致随后 append 的新消息沉进输入框背后。
   *  本用例在旧代码必红；且断言 scroll 时刻仍 floating（scroll 永不置 pin 红线不动）。 */
  it('视觉贴底死区回归：bottomSpacerPx=148 时距底 12px（气泡底边在输入框上方）+ 尾部 append → 回锚贴底', async () => {
    const pinRef = { current: false }
    let cleared = 0
    const opts = { pinRef, bottomSpacerPx: 148, messages: [msg()], newMessagesCount: 1, onJumpToBottom: () => {}, onPinnedToBottom: () => { cleared++ } }
    const { root, div, rerender } = renderList(opts)
    try {
      await sleep(40)
      // scrollHeight 2000、clientHeight 660 → max scrollTop = 1340；停留 12px 距滚动底 = top 1328
      const st = instrumentRW(scrollerOf(), 2000, 1328)
      pinRef.current = false // 模拟触控板微滚 12px 触发 wheel 脱锚后的状态
      fireScroll() // 采样 distToBottomRef = 12
      expect(pinRef.current, 'scroll 事件永不置 pin（F20261029repin 红线保留）').toBe(false)
      expect(cleared, 'scroll 时刻不得清零计数').toBe(0)
      rerender({ ...opts, messages: [msg(), msg({ id: 'm2', content: '新消息' })] })
      expect(pinRef.current, '最后气泡仍露在输入框上方（距底12px）→ 新消息到达应恢复跟随').toBe(true)
      expect(cleared, '回锚转换应清零浮窗计数').toBe(1)
      expect(st.top, '回锚应同步贴到底部（scrollTop = scrollHeight）').toBe(2000)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  /** 红锚②（新视觉贴底阈值 32px 双侧边界）：≤32px（16px 气泡底外边距 + 16px 覆盖层
   *  顶部分割条/呼吸带）append 回锚；33px（>32px）保持 floating、零写入、不清零。
   *  上界 32px 用例在旧 8px 实现必红；下界 33px 用例在旧新实现均绿（防阈值向 100px 旧宽带漂移）。 */
  it('视觉贴底 32px/33px 双侧边界：32px append 回锚，33px 不抢滚动条', async () => {
    // 上界：距底 32px → 回锚
    {
      const pinRef = { current: false }
      let cleared = 0
      const opts = { pinRef, bottomSpacerPx: 148, messages: [msg()], onPinnedToBottom: () => { cleared++ } }
      const { root, div, rerender } = renderList(opts)
      try {
        await sleep(40)
        instrumentRW(scrollerOf(), 2000, 1308) // 距底 32px
        pinRef.current = false
        fireScroll()
        expect(pinRef.current).toBe(false)
        rerender({ ...opts, messages: [msg(), msg({ id: 'm2', content: '新消息' })] })
        expect(pinRef.current, '距底 32px 仍在视觉贴底带内 → 新消息恢复跟随').toBe(true)
        expect(cleared).toBe(1)
      } finally {
        act(() => { root.unmount() })
        div.remove()
      }
    }
    // 下界：距底 33px → 保持 floating 不打扰
    {
      const pinRef = { current: false }
      let cleared = 0
      const opts = { pinRef, bottomSpacerPx: 148, messages: [msg()], onPinnedToBottom: () => { cleared++ } }
      const { root, div, rerender } = renderList(opts)
      try {
        await sleep(40)
        const st = instrumentRW(scrollerOf(), 2000, 1307) // 距底 33px
        pinRef.current = false
        fireScroll()
        const writesBefore = st.writes
        rerender({ ...opts, messages: [msg(), msg({ id: 'm2', content: '新消息' })] })
        expect(pinRef.current, '距底 33px 在视觉贴底带外 → 保持 floating').toBe(false)
        expect(cleared).toBe(0)
        expect(st.writes, '不抢滚动条：零 scrollTop 写入').toBe(writesBefore)
      } finally {
        act(() => { root.unmount() })
        div.remove()
      }
    }
  })

  it('账本归因核心回归锚：程序贴底写入引发的 scroll 不脱锚（旧机制在此翻 false 停摆）', async () => {
    const pinRef = { current: true }
    const { root, div } = renderList({ pinRef })
    try {
      fireRO(contentRO(), 1036) // 基线采样
      await sleep(40) // 等基线 rAF 落完（mount init 写入也在此完成）
      const st = instrumentRW(scrollerOf(), 2000, 1900)
      fireRO(contentRO(), 1200) // 内容增高 → rAF 程序写入 2000
      expect(await untilTrue(() => st.writes > 0), '程序应贴底写入').toBe(true)
      // 程序写入后浏览器触发 scroll：scrollTop=2000（写入值），距底 0，且账本认领
      st.top = 2000
      fireScroll()
      expect(pinRef.current, '归因程序的 scroll 不应脱锚').toBe(true)
      // 持续增高（写入过期）也不脱锚：pin 类下界匹配（scrollTop >= expected-ε）
      fireRO(contentRO(), 1400)
      await sleep(40)
      st.top = 2000 // scrollHeight 已 2100（instrumentRW 固定），距底 100px——旧机制必翻 false
      fireScroll()
      expect(pinRef.current, '流式写入过期时仍归因程序，不脱锚（停摆竞态核心）').toBe(true)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('滚动条上拖签名（V5 上半）：未登记的向上位移 → floating', async () => {
    const pinRef = { current: true }
    const { root, div } = renderList({ pinRef })
    try {
      fireRO(contentRO(), 1036)
      await sleep(40)
      const st = instrumentRW(scrollerOf(), 2000, 1800)
      st.top = 1800
      fireScroll() // 建立基线 lastScrollTop=1800（距底 200，不在底部，位移 0）
      expect(pinRef.current, '首次事件不脱锚（无向上位移）').toBe(true)
      st.top = 1000
      fireScroll() // 位移向上 800px，未登记 → 用户滚动条上拖
      expect(pinRef.current, '向上位移应脱锚').toBe(false)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  /** 会话归属守卫回归锁（检视 ）：切会话换消息集（tailId 突变）不是
   *  「新消息出现」——即使 floating 且几何贴底也不得触发恢复跟随。构造无守卫必误触发的
   *  最坏几何（采样后距底 0），判别锚=清零回调不发（容器随 key 重建，旧容器写入计数
   *  测不到新容器，不作过度声明）；同时兑现特性文档负向验收③ */
  it('F20261029repin 切会话不触发回锚：floating + 换会话（tail 突变）→ 零清零', async () => {
    const pinRef = { current: false }
    let cleared = 0
    const opts = { pinRef, messages: [msg()], newMessagesCount: 2, conversationId: 'conv-a', onJumpToBottom: () => {}, onPinnedToBottom: () => { cleared++ } }
    const { root, div, rerender } = renderList(opts)
    try {
      await sleep(40)
      const st = instrumentRW(scrollerOf(), 2000, 1340) // 贴底几何（守卫若失效必误触发）
      pinRef.current = false
      fireScroll() // 采样 distToBottomRef = 0（最坏几何）
      rerender({ ...opts, conversationId: 'conv-b', messages: [msg({ id: 'b1' })] }) // 切会话 + tail 突变
      expect(cleared, '水合/切会话不得清计数（守卫拦截，无守卫时 tail 突变+贴底几何必触发）').toBe(0)
      void st
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('wheel 向上 → 立即脱锚；floating 下高度增长不打扰（T2）', async () => {
    const pinRef = { current: true }
    const { root, div } = renderList({ pinRef })
    try {
      fireRO(contentRO(), 1036)
      await sleep(40)
      act(() => {
        scrollerOf().dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
      })
      expect(pinRef.current, 'wheel 向上应立即脱锚').toBe(false)
      const st = instrumentRW(scrollerOf(), 2000, 500)
      fireRO(contentRO(), 1400) // 高度增长
      await sleep(80)
      expect(st.writes, 'floating 状态高度增长不应写入（T2 不打扰）').toBe(0)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('F20261020wcsr 兜底：绝对顶部 prepend → 增量写入保持位置（规范 §2.1 边界）', async () => {
    // 场景：floating 用户停留在绝对顶部（scrollTop=0），哨兵加载 prepend 50 条历史——
    // 规范 锚点不选「未离开原点」的容器，浏览器锚定不工作，由手写兜底补偿：
    // 增量式写入 scrollTop = max(scrollTop + delta, 0)，方向构造性封闭
    const pinRef = { current: true }
    const { root, div } = renderList({ pinRef, onLoadMore: () => {} })
    try {
      // 脱锚进入 floating（顶部用户语义）+ 采样基线 top=0, sh=2000
      instrumentRW(scrollerOf(), 2000, 0)
      act(() => { scrollerOf().dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })) })
      fireScroll()
      expect(pinRef.current, 'wheel 上滚应脱锚').toBe(false)
      // 一次无关 commit（尾部追加）推进采样基线：首轮 mount 时 jsdom scrollHeight=0，
      // instrument 在 mount 后生效——必须再 commit 一次让 prevSh 采到 2000
      const base = msg()
      act(() => {
        root.render(
          <MessageList
            messages={[base, msg({ id: 'tail-x', ts: '2026-08-14T00:01:00Z' })]}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-1"
            pinRef={pinRef}
            onLoadMore={() => {}}
          />,
        )
      })
      expect(pinRef.current, '尾部追加不脱锚（采样推进后仍 floating）').toBe(false)
      // prepend：scrollHeight 2000→3000，头部 id 变化（50 条历史）
      const older = Array.from({ length: 50 }, (_, i) => msg({ id: `old-${i}`, ts: `2026-08-13T00:${String(i % 60).padStart(2, '0')}:00Z` }))
      Object.defineProperty(scrollerOf(), 'scrollHeight', { configurable: true, get: () => 3000 })
      act(() => {
        root.render(
          <MessageList
            messages={[...older, base, msg({ id: 'tail-x', ts: '2026-08-14T00:01:00Z' })]}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-1"
            pinRef={pinRef}
            onLoadMore={() => {}}
          />,
        )
      })
      // 兜底应增量写入：0 + (3000-2000) = 1000（原顶部消息回到视口顶）
      expect(pinRef.current, 'prepend 不改变用户意图（保持 floating）').toBe(false)
      const st = scrollerOf() as unknown as { scrollTop: number }
      expect(st.scrollTop, '兜底增量写入：scrollTop 应被推到新增高度差位置').toBe(1000)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('F20261020wcsr 哨兵触发：intersecting → 加载；连拉限幅 3 批后冷却；向下位移解除', async () => {
    // 死锁回归锚（lmld 语义平移）：「到顶静止零位移无 scroll 事件」对 IO 不构成问题——
    // 哨兵 intersecting 状态变化由浏览器布局驱动，不依赖滚动事件
    const pinRef = { current: true }
    let loadCount = 0
    const rerenderIdle = () => act(() => {
      root.render(
        <MessageList
          messages={[msg()]}
          state="normal"
          onStopStream={() => {}}
          onRetryMessage={() => {}}
          onRetry={() => {}}
          onGoToSettings={() => {}}
          otters={[]}
          conversationId="conv-1"
          pinRef={pinRef}
          onLoadMore={() => { loadCount++ }}
          hasMoreBefore={true}
          loadingMore={false}
        />,
      )
    })
    const { root, div } = renderList({ pinRef, onLoadMore: () => { loadCount++ }, hasMoreBefore: true })
    try {
      expect(div.querySelector('[data-testid="load-sentinel"]'), 'hasMoreBefore=true 时应渲染哨兵').toBeTruthy()
      fireSentinel(true); expect(loadCount, '第 1 批').toBe(1)
      rerenderIdle(); fireSentinel(true); expect(loadCount, '第 2 批').toBe(2)
      rerenderIdle(); fireSentinel(true); expect(loadCount, '第 3 批（上限）').toBe(3)
      rerenderIdle(); fireSentinel(true); expect(loadCount, '冷却中自动通道静默').toBe(3)
      // 向下位移解除冷却（scrollTop 0→100）
      const st = instrumentRW(scrollerOf(), 2000, 0)
      fireScroll() // 基线采样 top=0
      st.top = 100
      fireScroll() // 0→100 向下位移
      fireSentinel(true); expect(loadCount, '冷却解除后恢复自动加载').toBe(4)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('F20261020wcsr 哨兵门：loadingMore 不触发；手动按钮不受冷却限；hasMoreBefore=false 哨兵卸载', async () => {
    const pinRef = { current: true }
    let loadCount = 0
    const { root, div } = renderList({ pinRef, onLoadMore: () => { loadCount++ }, hasMoreBefore: true, loadingMore: true })
    try {
      fireSentinel(true)
      expect(loadCount, 'loadingMore 期间不触发').toBe(0)
      // loadingMore 翻 false 后打满 3 批冷却
      const rerenderIdle = () => act(() => {
        root.render(
          <MessageList
            messages={[msg()]}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-1"
            pinRef={pinRef}
            onLoadMore={() => { loadCount++ }}
            hasMoreBefore={true}
            loadingMore={false}
          />,
        )
      })
      rerenderIdle(); fireSentinel(true)
      rerenderIdle(); fireSentinel(true)
      rerenderIdle(); fireSentinel(true)
      expect(loadCount, '3 批打满').toBe(3)
      // 手动按钮不受冷却限（冷却非全局闸）
      const btn = [...div.querySelectorAll('button')].find(b => b.textContent?.includes('加载更早'))
      expect(btn, 'hasMoreBefore=true 时应渲染可见按钮').toBeTruthy()
      act(() => { btn!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
      expect(loadCount, '手动按钮不受冷却限').toBe(4)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
    // hasMoreBefore=false：哨兵不渲染（生命周期闭合/防假入口——按钮防假入口由 lmld 既有用例覆盖）
    const v2 = renderList({ pinRef: { current: true }, hasMoreBefore: false, onLoadMore: () => { loadCount++ } })
    try {
      expect(v2.div.querySelector('[data-testid="load-sentinel"]'), 'hasMoreBefore=false 时哨兵不渲染').toBeNull()
    } finally {
      act(() => { v2.root.unmount() })
      v2.div.remove()
    }
  })

  it('F20261021lmfe 失败态反馈：loadMoreError → 按钮错误态可重试；哨兵自动通道阻断（防失败重试风暴）', async () => {
    const pinRef = { current: true }
    let loadCount = 0
    const { root, div } = renderList({ pinRef, onLoadMore: () => { loadCount++ }, hasMoreBefore: true, loadMoreError: true })
    try {
      // 失败态按钮：用户可见的错误反馈 + 可点击重试（不是 disabled 死按钮）
      const btn = [...div.querySelectorAll('button')].find(b => b.textContent?.includes('加载'))
      expect(btn, 'hasMoreBefore=true 时应渲染可见按钮').toBeTruthy()
      expect(btn!.textContent, '失败态按钮文案必须自明（加载失败+重试指引）').toContain('加载失败')
      expect(btn!.textContent, '重试入口指引').toContain('重试')
      expect((btn as HTMLButtonElement).disabled, '失败态按钮必须可点击（重试入口）').toBe(false)
      // 哨兵自动通道阻断：error 态下 IO 触发不得自动重试（否则失败→重挂→再拉循环风暴）
      fireSentinel(true)
      expect(loadCount, 'error 态自动通道必须静默').toBe(0)
      // 手动点击仍放行（重试入口可用）
      act(() => { btn!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
      expect(loadCount, '手动按钮不受 error 阻断').toBe(1)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
    // error 清除后按钮恢复常态文案、自动通道恢复
    const v2 = renderList({ pinRef: { current: true }, onLoadMore: () => { loadCount++ }, hasMoreBefore: true, loadMoreError: false })
    try {
      const btn2 = [...v2.div.querySelectorAll('button')].find(b => b.textContent?.includes('加载'))
      expect(btn2!.textContent, 'error 清除后按钮恢复常态').toContain('加载更早消息')
      fireSentinel(true)
      expect(loadCount, 'error 清除后自动通道恢复').toBe(2)
    } finally {
      act(() => { v2.root.unmount() })
      v2.div.remove()
    }
  })

  it('F20261020wcsr 结构：scroll 容器无 overflow-anchor:none（浏览器锚定启用）', async () => {
    const { root, div } = renderList({ pinRef: { current: true } })
    try {
      const sc = div.querySelector('.overflow-y-auto') as HTMLElement
      expect(sc, '应存在滚动容器').toBeTruthy()
      expect(sc.style.overflowAnchor, '不应显式关闭浏览器锚定（F20261020wcsr 启用）').not.toBe('none')
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('切会话 R0：conversationId 变化 → pin 重置 pinned + 账本清空（隔会话残留写入不误伤）', async () => {
    const pinRef = { current: false }
    const { root, div } = renderList({ pinRef })
    try {
      act(() => {
        root.render(
          <MessageList
            messages={[msg({ id: 'x1' })]}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-2"
            pinRef={pinRef}
          />,
        )
      })
      expect(pinRef.current, '切会话应重置 pinned').toBe(true)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('键盘脱锚（V9）：页面级 PageUp → floating；输入框内 PageUp 不劫持', async () => {
    const pinRef = { current: true }
    const { root, div } = renderList({ pinRef })
    try {
      fireRO(contentRO(), 1036)
      await sleep(40)
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp' }))
      })
      expect(pinRef.current, '页面级 PageUp 应脱锚').toBe(false)
      // 显式回锚后测输入框保护（「到底即回锚」已移除，scroll 永不置 pin——
      // 回锚只能走显式动作（跳底/发言），此处直接置 pin 模拟；下方顺带回归 scroll 不改 pin）
      pinRef.current = true
      const st = instrumentRW(scrollerOf(), 2000, 1950)
      st.top = 1950
      fireScroll()
      expect(pinRef.current, 'scroll 不改 pin（到底即回锚已移除）').toBe(true)
      const input = document.createElement('input')
      document.body.appendChild(input)
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))
      })
      expect(pinRef.current, '输入框内 PageUp 不应脱锚').toBe(true)
      input.remove()
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('审视建议补测①：向下滚（wheel deltaY>0）不接管——跟随态不被向底手势破坏', async () => {
    const pinRef = { current: true }
    const { root, div } = renderList({ pinRef })
    try {
      fireRO(contentRO(), 1036)
      await sleep(40)
      act(() => {
        scrollerOf().dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
      })
      expect(pinRef.current, '向底 wheel 不应脱锚').toBe(true)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('近底小幅上滚脱锚（F20261016inbs 弹回 bug 根因回归锚）：pinned 用户滚到距底 40px 处 wheel 上滚 30px → 必须脱锚，不得被「未归因且近底→回锚」吞掉', async () => {
    // 复现派工描述的 bug：wheel 脱锚（takeUserControl 置 floating）后，紧随的 scroll 事件
    // 中位移不足 100px 仍在底部附近（isNearBottom 阈值 100）→ 旧实现的 else 分支
    // 「未归因且近底 → pinRef.current = true」重新贴底，覆盖 wheel 意图；下一次 React 提交
    // （流式期间几乎每 token 一次）执行贴底写入 → 弹回最下方。单次位移超 100px 才能逃掉。
    const pinRef = { current: true }
    const { root, div } = renderList({ pinRef })
    try {
      fireRO(contentRO(), 1036)
      await sleep(40)
      // 滚到距底 40px：scrollTop = 2000 - 660 - 40 = 1300（仍在 100px 阈值内 = 近底）。
      // 先 fireScroll 建立基线（真实浏览器中贴底用户历经多次 scroll 事件，采样基线存在；
      // jsdom 程序写入不触发事件，需显式建立）
      const st = instrumentRW(scrollerOf(), 2000, 1300)
      st.top = 1300
      fireScroll() // 基线：lastScrollTop=1300（位移 0，维持 pinned）
      expect(pinRef.current).toBe(true)
      // 用户 wheel 向上脱锚（真实事件通道）
      act(() => { scrollerOf().dispatchEvent(new WheelEvent('wheel', { deltaY: -30 })) })
      expect(pinRef.current, 'wheel 向上应立即脱锚').toBe(false)
      // 紧随的 scroll 事件：位移向上 30px（不足 100px，距底 70px 仍近底）——旧实现在此回锚
      st.top = 1270
      fireScroll()
      expect(pinRef.current, '近底小幅上滚的 scroll 必须保持脱锚（这是弹回 bug 的核心断言）').toBe(false)
      // 下一次内容增长（流式 token）：floating 不打扰，无贴底写入（弹回消失）
      fireRO(contentRO(), 1400)
      await sleep(80)
      expect(st.writes, '脱锚后内容增长不得写入 scrollTop（弹回路径）').toBe(0)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('内容收缩 clamp 保护（F20261016inbs）：scrollHeight 缩小引发的向下 clamp 位移不脱锚不回锚，pinned 保持 pinned', async () => {
    // 场景：pinned 用户 + 内容收缩（如流式面板折叠）→ scrollHeight 缩小 → 浏览器 clamp
    // 把 scrollTop 压低（位移向上）→ 若只按「向上位移一律脱锚」会误伤 pinned 用户。
    // 修法规格：scrollHeight 未缩小才脱锚；收缩期间 pinned 保持 pinned。
    // jsdom 伪造型：scrollHeight 从 2000 缩到 1300（缩 700），scrollTop 1300 → clamp 到 640
    const pinRef = { current: true }
    const { root, div } = renderList({ pinRef })
    try {
      fireRO(contentRO(), 1036)
      await sleep(40)
      const st = instrumentRW(scrollerOf(), 2000, 1300)
      st.top = 1300
      fireScroll() // 建立基线 lastScrollTop=1300, scrollHeight=2000
      expect(pinRef.current).toBe(true)
      // 内容收缩：scrollHeight 缩小 + clamp 向下压 scrollTop
      Object.defineProperty(scrollerOf(), 'scrollHeight', { configurable: true, get: () => 1300 })
      st.top = 640 // clamp 后位置（向上位移 660px）
      fireScroll()
      expect(pinRef.current, '内容收缩 clamp 期间 pinned 用户保持 pinned（不得误脱锚）').toBe(true)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

  it('F20261020wcsr 兜底守卫：切会话/非顶部/头部未变 三种场景兜底不触发', async () => {
    // 镜澜严重发现 2 回归锚：key remount 下「scrollTop=0」语义从「用户在顶部」漂移为
    // 「新容器刚 mount」，跨容器采样=垃圾写入——conversationId 守卫必须拦截
    const pinRef = { current: false }
    const { root, div } = renderList({ pinRef, conversationId: 'conv-a' })
    try {
      instrumentRW(scrollerOf(), 2000, 0)
      act(() => { scrollerOf().dispatchEvent(new Event('scroll')) }) // 采样基线 top=0, sh=2000
      // 场景 A：切会话（conversationId 变）+ 头部 id 变 + 上轮采样 0 → 守卫拦截，不增量写入
      const convB = [msg({ id: 'b-1', ts: '2026-08-15T00:00:00Z' }), msg({ id: 'b-2', ts: '2026-08-15T00:01:00Z' })]
      act(() => {
        root.render(
          <MessageList
            messages={convB}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-b"
            pinRef={pinRef}
          />,
        )
      })
      // key remount 后容器是新的——新容器 scrollTop 初始 0，不应被写垃圾值
      const scB = div.querySelector('.overflow-y-auto') as HTMLElement
      instrumentRW(scB, 3000, 0)
      expect(scB.scrollTop, '切会话后兜底不触发（conversationId 守卫）').toBe(0)

      // 场景 B：同会话、用户不在顶部（上轮采样 >0）→ 不触发（该场景由浏览器锚定接管）
      // 上翻阅读用户语义 = floating：先 wheel 脱锚（mount/切会话重置 pin=true）
      instrumentRW(scB, 3000, 500)
      act(() => { scB.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })) })
      act(() => { scB.dispatchEvent(new Event('scroll')) }) // 位移归因基线
      expect(pinRef.current, '场景 B 前提：floating').toBe(false)
      // 一次无关 commit（尾部追加）推进兜底采样基线（首轮 mount 采样为 jsdom 原生值 0）
      const convB2 = [...convB, msg({ id: 'b-x', ts: '2026-08-15T00:01:30Z' })]
      act(() => {
        root.render(
          <MessageList
            messages={convB2}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-b"
            pinRef={pinRef}
          />,
        )
      })
      const prepended = [msg({ id: 'b-0', ts: '2026-08-14T23:59:00Z' }), ...convB2]
      Object.defineProperty(scB, 'scrollHeight', { configurable: true, get: () => 3500 })
      act(() => {
        root.render(
          <MessageList
            messages={prepended}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-b"
            pinRef={pinRef}
          />,
        )
      })
      expect(scB.scrollTop, '非顶部 prepend 兜底不触发（锚定场景）').toBe(500)

      // 场景 C：同会话、在顶部、但尾部追加（头部 id 未变）→ 不触发
      instrumentRW(scB, 3500, 0)
      act(() => { scB.dispatchEvent(new Event('scroll')) })
      // 无关 commit 推进采样（同场景 B 理由）；内容用纯重渲即可（采样只读 DOM 值）
      act(() => {
        root.render(
          <MessageList
            messages={prepended}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-b"
            pinRef={pinRef}
          />,
        )
      })
      const tailAppended = [...prepended, msg({ id: 'b-3', ts: '2026-08-15T00:02:00Z' })]
      Object.defineProperty(scB, 'scrollHeight', { configurable: true, get: () => 3600 })
      act(() => {
        root.render(
          <MessageList
            messages={tailAppended}
            state="normal"
            onStopStream={() => {}}
            onRetryMessage={() => {}}
            onRetry={() => {}}
            onGoToSettings={() => {}}
            otters={[]}
            conversationId="conv-b"
            pinRef={pinRef}
          />,
        )
      })
      expect(scB.scrollTop, '尾部追加兜底不触发（头部 id 未变）').toBe(0)
    } finally {
      act(() => { root.unmount() })
      div.remove()
    }
  })

})

describe('F20261020wabt Web 消息链接全角尾巴修剪（渲染链集成）', () => {
  /**
   * 锁两件事：① REMARK_PLUGINS 顺序（remarkAutolinkTrim 须在 remarkBareLink 之前——
   * 顺序反了本测试红）② 全链路渲染行为（mdast 插件 → UnfurlAwareLink → <a href>）。
   * 单元层覆盖在 src/lib/remark-autolink-trim.test.ts，此处是集成的唯一锚。
   */
  function renderOtterBody(content: string) {
    act(() => {
      root.render(
        <MessageList
          messages={[msg({ content })]}
          state="normal"
          onStopStream={() => {}}
          onRetryMessage={() => {}}
          onRetry={() => {}}
          onGoToSettings={() => {}}
          otters={[]}
          conversationId="conv-1"
          pinRef={{ current: true }}
        />,
      )
    })
  }

  it('行内裸链带全角尾巴 → href 干净可点，尾巴留在链接外文本流', () => {
    renderOtterBody('任务已完成，服务仍在运行（http://127.0.0.1:5000）。')
    const a = container.querySelector('a[href^="http://127.0.0.1"]')
    expect(a, '链接应渲染').toBeTruthy()
    expect(a!.getAttribute('href'), 'href 不含全角尾巴').toBe('http://127.0.0.1:5000')
    expect(a!.textContent, '链接文本同步修剪').toBe('http://127.0.0.1:5000')
    // 尾巴回到链接外（阅读连续不丢字）
    expect(container.textContent).toContain('http://127.0.0.1:5000）。')
  })
})

describe('F20261104ssfde：scheduler 来源系统消息折叠（中间栏长任务指令默认收起）', () => {
  /** 背景：定时任务触发时 scheduler 把完整任务指令（最大 10KB+）作为 system entry 插入
   *  对话（LLM 重启补扫依赖全文，后端不能截断），前端此前全文渲染——中间栏被任务
   *  指令铺满（搭档 11-04 报告）。修复：senderName=scheduler:<任务名> 且超阈值 →
   *  默认折叠成一行「⏰ 定时任务「名」已触发」，点开看全文；旧数据无 senderName 不折叠。 */
  function renderSysMsg(m: Partial<LocalMessage>) {
    act(() => {
      root.render(
        <MessageList messages={[msg({ st: 'system', si: 'system', ...m })]} state="normal" onStopStream={() => {}}
          onRetryMessage={() => {}} onRetry={() => {}} onGoToSettings={() => {}}
          otters={[]} conversationId="conv-1" pinRef={{ current: true }} />,
      )
    })
  }
  const longBody = '回顾昨日全部对话，按问题拆 GitHub issue。' + '维度检查。'.repeat(300)

  it('scheduler 长消息 → 折叠态：标题行含任务名，全文不渲染', () => {
    renderSysMsg({ id: 's1', sn: 'scheduler:每日对话健康检查', content: longBody, entryType: 'system' })
    const fold = container.querySelector('[data-testid="scheduler-sysmsg-fold"]')
    expect(fold, '应渲染折叠容器').toBeTruthy()
    expect(fold!.textContent).toContain('每日对话健康检查')
    expect(fold!.textContent).not.toContain('维度检查')
  })

  it('点击展开 → 全文渲染；再点收起', () => {
    renderSysMsg({ id: 's1', sn: 'scheduler:每日对话健康检查', content: longBody, entryType: 'system' })
    const btn = container.querySelector('[data-testid="scheduler-sysmsg-fold"] button')
    expect(btn).toBeTruthy()
    act(() => { btn!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(container.querySelector('[data-testid="scheduler-sysmsg-fold"]')!.textContent).toContain('维度检查')
    act(() => { btn!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(container.querySelector('[data-testid="scheduler-sysmsg-fold"]')!.textContent).not.toContain('维度检查')
  })

  it('短 scheduler 消息（≤800 字符）→ 不折叠，全文直出', () => {
    renderSysMsg({ id: 's2', sn: 'scheduler:短任务', content: '简短提示', entryType: 'system' })
    expect(container.querySelector('[data-testid="scheduler-sysmsg-fold"]')).toBeNull()
    expect(container.textContent).toContain('简短提示')
  })

  it('无 scheduler 前缀的 system 消息（旧数据/运行时提示）→ 不折叠', () => {
    const long = '运行时输出。'.repeat(200)
    renderSysMsg({ id: 's3', sn: undefined, content: long, entryType: 'system' })
    expect(container.querySelector('[data-testid="scheduler-sysmsg-fold"]')).toBeNull()
    expect(container.textContent).toContain('运行时输出')
  })
})

describe('F20261104ssfde 补充：折叠阈值 800 精确边界', () => {
  /** 验收声称 >800 折叠，但原用例只测了 4 字符/1919 字符两端，
   *  没有落在阈值上。补 800（不折叠）与 801（折叠）两断言，验收口径可执行。 */
  it('恰好 800 字符 → 不折叠（阈值语义：> 800 才折）', () => {
    const body = 'a'.repeat(800)
    act(() => {
      root.render(
        <MessageList messages={[msg({ id: 'b800', st: 'system', si: 'system', sn: 'scheduler:边界任务', content: body, entryType: 'system' })]} state="normal" onStopStream={() => {}}
          onRetryMessage={() => {}} onRetry={() => {}} onGoToSettings={() => {}}
          otters={[]} conversationId="conv-1" pinRef={{ current: true }} />,
      )
    })
    expect(container.querySelector('[data-testid="scheduler-sysmsg-fold"]')).toBeNull()
  })

  it('恰好 801 字符 → 折叠', () => {
    const body = 'a'.repeat(801)
    act(() => {
      root.render(
        <MessageList messages={[msg({ id: 'b801', st: 'system', si: 'system', sn: 'scheduler:边界任务', content: body, entryType: 'system' })]} state="normal" onStopStream={() => {}}
          onRetryMessage={() => {}} onRetry={() => {}} onGoToSettings={() => {}}
          otters={[]} conversationId="conv-1" pinRef={{ current: true }} />,
      )
    })
    expect(container.querySelector('[data-testid="scheduler-sysmsg-fold"]')).toBeTruthy()
  })
})

describe('交棒给搭档条目：首屏一眼看懂是否需要操作', () => {
  function renderMsgs(msgs: LocalMessage[]) {
    const ref = { current: true }
    act(() => {
      root.render(
        <MessageList messages={msgs} state="normal" onStopStream={() => {}}
          onRetryMessage={() => {}} onRetry={() => {}} onGoToSettings={() => {}}
          otters={[]} conversationId="conv-1" pinRef={ref} />,
      )
    })
  }

  it('仅告知带 handoffNote：完整展示说明文字，不出现「交给 user」', () => {
    renderMsgs([msg({
      id: 'y-info', entryType: 'yield', yieldTargets: ['user'],
      handoffNote: '本地验证已完成，无需你操作，可以直接继续安排下一件事',
    })])
    expect(container.textContent).toContain('本地验证已完成，无需你操作，可以直接继续安排下一件事')
    expect(container.textContent).toContain('交棒给搭档')
    expect(container.textContent).not.toContain('交给 user')
    expect(container.querySelector('[data-testid="yield-handoff-note"]')).toBeTruthy()
  })

  it('显式拍板：显示「请你拍板」', () => {
    renderMsgs([msg({
      id: 'y-dec', entryType: 'yield', yieldTargets: ['user'],
      expectsPartnerDecision: true, handoffNote: '请授权合入',
    })])
    expect(container.textContent).toContain('请你拍板')
    expect(container.textContent).toContain('请授权合入')
    expect(container.textContent).not.toContain('交给 user')
  })

  it('獭间交棒：以轻量 down 注记呈现目标獭，不渲染居中玻璃胶囊', () => {
    renderMsgs([msg({ id: 'y-otter', entryType: 'yield', sn: '大獭', yieldTargets: ['小獭'] })])
    expect(container.textContent).toContain('交棒给 小獭')
    expect(container.querySelector('.ux-signal-note.down')).not.toBeNull()
    expect(container.querySelector('.glass-card')).toBeNull()
  })

  it('旧历史条目（无说明无 L2）→ 永远中性提示看汇报正文，不受后来新事项影响', () => {
    renderMsgs([msg({ id: 'y-only', entryType: 'yield', sn: '大獭', yieldTargets: ['user'] })])
    expect(container.textContent).toContain('本次交棒未附说明，请以上方汇报正文为准')
    expect(container.textContent).not.toContain('仅交接 · 无需你操作')
    expect(container.textContent).not.toContain('无需拍板')
  })

  it('未附说明（含历史条目）→ 中性灰箭头「交棒给搭档」+ 中性提示，绝无绿勾/琥珀/系统断言', () => {
    renderMsgs([msg({ id: 'y-plain', entryType: 'yield', sn: '大獭', yieldTargets: ['user'] })])
    expect(container.textContent).toContain('本次交棒未附说明，请以上方汇报正文为准')
    expect(container.textContent).toContain('若汇报正文请你处理或确认，直接在本对话回复；纯告知则无需操作')
    // 系统不做「无需你操作」类断言（旧版绿勾「仅交接 · 无需你操作」已退役）
    expect(container.textContent).not.toContain('仅交接 · 无需你操作')
    expect(container.textContent).not.toContain('请你拍板')
    // 图标：中性灰箭头而非绿勾（绿勾只会出现在复制按钮上）
    expect(container.querySelector('.text-emerald-500')).toBeNull()
    expect(container.querySelector('.glass-card')).toBeNull()
  })

  it('带说明的非拍板交棒 → 蓝色信息图标 + 说明原文 + 处理提示，不由系统替它保证「无需操作」', () => {
    renderMsgs([msg({
      id: 'y-note', entryType: 'yield', sn: '大獭', yieldTargets: ['user'],
      handoffNote: '仅告知结果，无需你操作',
    })])
    expect(container.textContent).toContain('交棒给搭档')
    expect(container.querySelector('[data-testid="yield-handoff-note"]')!.textContent).toBe('仅告知结果，无需你操作')
    expect(container.textContent).toContain('如需处理或回复，直接在本对话回复即可')
    // 说明原文里用户自己写的「无需你操作」可见，但标题不是绿勾保证
    expect(container.querySelector('.text-emerald-500')).toBeNull()
    expect(container.querySelector('.glass-card')).toBeNull()
  })

  it('L2 拍板无说明 → 兜底文案不空白干标题，带操作入口提示', () => {
    renderMsgs([msg({ id: 'y-dec-empty', entryType: 'yield', sn: '大獭', yieldTargets: ['user'], expectsPartnerDecision: true })])
    expect(container.textContent).toContain('请你拍板')
    expect(container.querySelector('[data-testid="yield-handoff-note"]')!.textContent).toContain('请查看上方本轮汇报，确认要你拍板的具体事项')
  })

  it('带说明的非拍板交棒附操作提示，不由系统替它保证「无需操作」', () => {
    renderMsgs([msg({
      id: 'y-note', entryType: 'yield', sn: '大獭', yieldTargets: ['user'],
      handoffNote: '明细已整理，请过目',
    })])
    expect(container.textContent).toContain('交棒给搭档')
    expect(container.textContent).toContain('如需处理或回复，直接在本对话回复即可')
    expect(container.textContent).not.toContain('仅交接 · 无需你操作')
  })
})
