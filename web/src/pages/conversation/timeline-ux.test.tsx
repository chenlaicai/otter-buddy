// @vitest-environment jsdom
/**
 * 全局无气泡时间线 + 上下缘信号注记 + 发言底部工具折叠 + 内联产物条的契约测试。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MessageList } from './MessageList'
import { buildTimelineProjection } from './timeline-signals'
import type { LocalMessage, LocalLinkedResource, LocalOtter } from '../../lib/mappers'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

const otters = [
  { id: 'o-big', name: '大獭' },
  { id: 'o-rev', name: '检视獭·墨' },
] as unknown as LocalOtter[]

function msg(overrides: Partial<LocalMessage>): LocalMessage {
  return {
    id: 'm1', st: 'otter', si: 'o-big', sn: '大獭', content: '正文',
    status: 'completed', ts: '2026-12-28T10:00:00Z', dur: null, ...overrides,
  }
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
})

function renderList(messages: LocalMessage[], extra: Partial<Parameters<typeof MessageList>[0]> = {}) {
  act(() => {
    root.render(
      <MessageList
        messages={messages}
        state="normal"
        onStopStream={() => {}}
        onRetryMessage={() => {}}
        onRetry={() => {}}
        onGoToSettings={() => {}}
        otters={otters}
        conversationId="conv-ux"
        pinRef={{ current: true }}
        {...extra}
      />,
    )
  })
}

describe('buildTimelineProjection 信号投影', () => {
  it('invoke/yield 不产生独立居中消息行，改为相邻发言的上下缘注记', () => {
    const messages: LocalMessage[] = [
      msg({ id: 'u1', st: 'user', si: 'user', sn: 'chen', content: '帮我改一下 UI', yieldTargets: ['o-big'], entryType: 'user', ts: '2026-12-28T10:00:00Z' }),
      msg({ id: 'is1', st: 'system', si: '', sn: '大獭', content: '🦦 大獭开始行动～', entryType: 'invoke_start', invokeId: 'inv-1', ts: '2026-12-28T10:00:01Z' }),
      msg({ id: 's1', st: 'otter', si: 'o-big', sn: '大獭', content: '先看下代码', entryType: 'speak', invokeId: 'inv-1', ts: '2026-12-28T10:00:10Z' }),
      msg({ id: 'y1', st: 'system', si: 'o-big', sn: '大獭', content: '', entryType: 'yield', yieldTargets: ['o-rev'], handoffNote: '帮我做一轮对抗审视', ts: '2026-12-28T10:00:20Z' }),
      msg({ id: 's2', st: 'otter', si: 'o-rev', sn: '检视獭·墨', content: '我来审', entryType: 'speak', ts: '2026-12-28T10:00:30Z' }),
      msg({ id: 'y2', st: 'system', si: 'o-rev', sn: '检视獭·墨', content: '', entryType: 'yield', yieldTargets: ['user'], expectsPartnerDecision: true, handoffNote: '请授权合入', ts: '2026-12-28T10:00:40Z' }),
    ]
    const rows = buildTimelineProjection(messages, otters, 'chen')
    expect(rows.every(r => r.kind === 'message' || r.kind === 'orphan-yield')).toBe(true)
    expect(rows.map(r => r.message.id)).toEqual(['u1', 's1', 's2'])

    const u1 = rows.find(r => r.message.id === 'u1')!
    expect(u1.downNotes.some(n => `${n.lead}${n.actor ?? ''}` === '→ 信号发给 大獭')).toBe(true)

    const s1 = rows.find(r => r.message.id === 's1')!
    expect(s1.upNotes.map(n => n.direction)).toContain('up')
    expect(s1.upNotes[0].actor).toBe('chen')
    expect(s1.downNotes.some(n => `${n.lead}${n.actor ?? ''}`.includes('交棒给') && n.actor === '检视獭·墨')).toBe(true)
    expect(s1.linkedEntryIds).toContain('y1')

    const s2 = rows.find(r => r.message.id === 's2')!
    expect(s2.upNotes.some(n => n.actor === '大獭' && n.tail?.includes('交棒信号'))).toBe(true)
    const decision = s2.downNotes.find(n => n.partnerView?.kind === 'decision')!
    expect(decision).toBeTruthy()
    expect(decision.openDock).toBe(true)
    expect(decision.partnerView?.note).toBe('请授权合入')
    expect(s2.linkedEntryIds).toContain('y2')
  })

  it('无交棒的收尾 invoke_end 产出「转入休息」注记，失败态如实标注', () => {
    const rows = buildTimelineProjection([
      msg({ id: 's1', entryType: 'speak', invokeId: 'inv-a', ts: '2026-12-28T10:00:00Z' }),
      msg({ id: 'ie1', entryType: 'invoke_end', sn: '大獭', invokeId: 'inv-a', ts: '2026-12-28T10:00:05Z' }),
      msg({ id: 's2', entryType: 'speak', invokeId: 'inv-b', ts: '2026-12-28T11:00:00Z' }),
      msg({ id: 'ie2', entryType: 'invoke_end', sn: '大獭', invokeId: 'inv-b', invokeStatus: 'failed', ts: '2026-12-28T11:00:05Z' }),
    ], otters)
    expect(rows).toHaveLength(2)
    expect(rows[0].downNotes.some(n => n.lead.includes('转入休息'))).toBe(true)
    expect(rows[1].downNotes.some(n => n.tail?.includes('行动失败'))).toBe(true)
  })

  it('同一 invokeId 的 foldedEvents 投在多个条目上只归并一次，挂到该 invoke 最后一句发言', () => {
    const steps = [
      { kind: 'call' as const, name: 'bash', ts: '2026-12-28T10:00:01Z', isError: false, pending: false, interrupted: false },
      { kind: 'call' as const, name: 'read', ts: '2026-12-28T10:00:02Z', isError: false, pending: false, interrupted: false },
    ]
    const rows = buildTimelineProjection([
      msg({ id: 'is1', entryType: 'invoke_start', invokeId: 'inv-1', foldedEvents: steps, ts: '2026-12-28T10:00:00Z' }),
      msg({ id: 's1', entryType: 'speak', invokeId: 'inv-1', foldedEvents: steps, content: '先查一下', ts: '2026-12-28T10:00:03Z' }),
      msg({ id: 's2', entryType: 'speak', invokeId: 'inv-1', content: '查完了，结论如下', ts: '2026-12-28T10:00:06Z' }),
      msg({ id: 'ie1', entryType: 'invoke_end', invokeId: 'inv-1', foldedEvents: steps, ts: '2026-12-28T10:00:07Z' }),
    ], otters)
    const totalSteps = rows.reduce((acc, r) => acc + r.toolSteps.length, 0)
    expect(totalSteps).toBe(2)
    expect(rows.find(r => r.message.id === 's2')!.toolSteps).toHaveLength(2)
  })

  it('窗口顶部孤立 yield 不丢弃：降级为 orphan-yield 行保留自身 id 与拍板入口', () => {
    const rows = buildTimelineProjection([
      msg({ id: 'y-only', entryType: 'yield', si: 'o-big', sn: '大獭', yieldTargets: ['user'], expectsPartnerDecision: true }),
    ], otters)
    expect(rows).toHaveLength(1)
    expect(rows[0].kind).toBe('orphan-yield')
    expect(rows[0].message.id).toBe('y-only')
    expect(rows[0].downNotes[0].openDock).toBe(true)
  })
})

describe('MessageList 全局无气泡与新时间线渲染', () => {
  it('历史或非标准 entryType（如 entryType=message）按 st 正常渲染，不被白名单误隐藏', () => {
    renderList([
      msg({ id: 'leg-u', st: 'user', si: 'user', sn: 'chen', content: '旧用户消息', entryType: 'message' as never, yieldTargets: ['o-big'], ts: '2026-12-28T10:00:00Z' }),
      msg({ id: 'leg-o', st: 'otter', si: 'o-big', content: '旧獭消息', entryType: 'message' as never, ts: '2026-12-28T10:00:01Z' }),
    ])
    expect(container.querySelectorAll('[data-message-id]').length).toBe(2)
    expect(container.querySelector('[data-message-id="leg-u"]')).not.toBeNull()
    expect(container.querySelector('[data-message-id="leg-o"]')).not.toBeNull()
    expect(container.querySelector('[data-message-id="leg-u"]')?.textContent).toContain('信号发给')
  })

  it('用户与海獭消息均不渲染气泡类，头像同侧左排，无居中 invoke/yield 胶囊', () => {
    renderList([
      msg({ id: 'u1', st: 'user', si: 'user', sn: 'chen', content: '开工', entryType: 'user', ts: '2026-12-28T10:00:00Z' }),
      msg({ id: 'is1', entryType: 'invoke_start', content: '🦦 大獭开始行动～', ts: '2026-12-28T10:00:01Z' }),
      msg({ id: 's1', content: '收到，开工', entryType: 'speak', ts: '2026-12-28T10:00:02Z' }),
    ])
    expect(container.querySelector('.bubble-otter')).toBeNull()
    expect(container.querySelector('.bubble-user')).toBeNull()
    expect(container.querySelectorAll('.glass-card.rounded-full').length).toBe(0)
    expect(container.textContent).not.toContain('开始行动')
    expect(container.querySelector('[data-message-id="s1"] [data-testid="signal-note-up"]')?.textContent).toContain('承接自')
  })

  it('发言底部工具日志默认收起一行小字，点击展开', () => {
    renderList([
      msg({
        id: 's1', entryType: 'speak', content: '做完了',
        foldedEvents: [
          { kind: 'call', name: 'bash', ts: '2026-12-28T10:00:01Z' },
          { kind: 'call', name: 'edit', ts: '2026-12-28T10:00:02Z' },
        ] as never,
      }),
    ])
    const btn = container.querySelector('[data-testid="speech-tool-fold-toggle"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.textContent).toContain('本轮工具调用日志（2 步）')
    expect(container.querySelector('[data-testid="speech-tool-fold-panel"]')).toBeNull()
    act(() => { btn.click() })
    expect(container.querySelector('[data-testid="speech-tool-fold-panel"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="speech-tool-fold-panel"]')?.textContent).toContain('bash')
  })

  it('内联产物条带 data-artifact-id 与 data-artifact-inline 挂在发言下，状态随 unfurl 同步更新，定位键关联 yield', () => {
    const resource: LocalLinkedResource = {
      id: 'pr-res-1', type: 'pr', url: 'https://github.com/a/b/pull/1', title: '示例 PR',
      content: null, category: null, flagged: false, auto: true, status: 'active',
      createdAt: '2026-12-28T10:00:05Z',
      unfurl: { source: 'github-api', title: null, description: null, error: null, state: 'OPEN', isDraft: false, additions: 10, deletions: 2 },
    }
    renderList([
      msg({ id: 'm1', content: `提好了 https://github.com/a/b/pull/1`, ts: '2026-12-28T10:00:04Z' }),
      msg({ id: 'y1', entryType: 'yield', yieldTargets: ['user'], ts: '2026-12-28T10:00:06Z' }),
    ], { linkedResources: [resource], highlightMessageId: 'y1' })

    const bar = container.querySelector('[data-artifact-id="pr-res-1"][data-artifact-inline="pr-res-1"]')!
    expect(bar).not.toBeNull()
    expect(bar.closest('[data-message-id]')?.getAttribute('data-message-id')).toBe('m1')
    expect(bar.textContent).toContain('开放中')
    const host = container.querySelector('[data-message-id="m1"]') as HTMLElement
    expect(host.getAttribute('data-linked-entry-ids')).toContain('y1')
    expect(host.querySelector('.msg-content')?.classList.contains('highlight-message')).toBe(true)

    renderList([
      msg({ id: 'm1', content: `提好了 https://github.com/a/b/pull/1`, ts: '2026-12-28T10:00:04Z' }),
    ], { linkedResources: [{ ...resource, unfurl: { ...resource.unfurl!, state: 'MERGED' } }] })
    expect(container.querySelector('[data-artifact-inline="pr-res-1"]')?.textContent).toContain('已合并')
  })

  it('发言下方拍板注记的「在右下角悬浮台处理 →」点击触发回调', () => {
    const onOpenMattersDock = vi.fn()
    renderList([
      msg({ id: 's1', content: '请拍板', ts: '2026-12-28T10:00:00Z' }),
      msg({ id: 'y1', entryType: 'yield', yieldTargets: ['user'], expectsPartnerDecision: true, ts: '2026-12-28T10:00:01Z' }),
    ], { onOpenMattersDock })
    const btn = container.querySelector('[data-testid="signal-open-dock"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.textContent).toContain('在右下角悬浮台处理')
    act(() => { btn.click() })
    expect(onOpenMattersDock).toHaveBeenCalledTimes(1)
  })

  it('多图附件保持原始宽高比，不裁切方图', () => {
    renderList([
      msg({
        id: 's1',
        atts: [
          { id: 'a1', kind: 'image', originalName: '1.png', mimeType: 'image/png', sizeBytes: 100 },
          { id: 'a2', kind: 'image', originalName: '2.png', mimeType: 'image/png', sizeBytes: 100 },
        ] as never,
      }),
    ])
    const imgs = container.querySelectorAll('button[aria-label^="放大查看"] img')
    expect(imgs.length).toBe(2)
    for (const img of imgs) {
      expect(img.className).not.toContain('aspect-square')
      expect(img.className).not.toContain('object-cover')
    }
  })
  it('unreadSeparatorSeq 指向隐藏的 yield 或 invoke_start 时，未读分隔线不丢失', () => {
    // 场景 A：首个未读是挂在 s1 下的 yield（seq=3），分隔线落在 s1 行内且不重复
    renderList([
      msg({ id: 's1', content: '前一条已读发言', entryType: 'speak', seq: 1, ts: '2026-12-28T10:00:01Z' }),
      msg({ id: 'is1', entryType: 'invoke_start', seq: 2, ts: '2026-12-28T10:00:02Z' }),
      msg({ id: 'y1', entryType: 'yield', yieldTargets: ['user'], seq: 3, ts: '2026-12-28T10:00:03Z' }),
      msg({ id: 's2', content: '后一条', entryType: 'speak', seq: 4, ts: '2026-12-28T10:00:04Z' }),
    ], { unreadSeparatorSeq: 3 })
    expect(container.querySelectorAll('[data-testid="unread-separator"]').length).toBe(1)
    expect(container.querySelector('[data-message-id="s1"] [data-testid="unread-separator"]')).not.toBeNull()

    // 场景 B：首个未读是 invoke_start（seq=2，无挂接 yield 在 s1 上），分隔线落在下一可见行 s2 上方
    renderList([
      msg({ id: 's1', content: '前一条已读发言', entryType: 'speak', seq: 1, ts: '2026-12-28T10:00:01Z' }),
      msg({ id: 'is1', entryType: 'invoke_start', seq: 2, ts: '2026-12-28T10:00:02Z' }),
      msg({ id: 's2', content: '后一条', entryType: 'speak', seq: 4, ts: '2026-12-28T10:00:04Z' }),
    ], { unreadSeparatorSeq: 2 })
    expect(container.querySelectorAll('[data-testid="unread-separator"]').length).toBe(1)
    expect(container.querySelector('[data-message-id="s2"] [data-testid="unread-separator"]')).not.toBeNull()
    expect(container.querySelector('[data-message-id="s1"] [data-testid="unread-separator"]')).toBeNull()
  })
})
