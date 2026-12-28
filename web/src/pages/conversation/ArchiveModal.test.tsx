// @vitest-environment jsdom
/**
 * ArchiveModal 归档残余 matter 清板提示测试（#2310 / F20261228archm）
 * - 有未闭环 matter：展示短锚、标题、状态、无载体与在等什么，确认按钮带留债计数，点击仍正常触发（不阻断）
 * - 无未闭环 matter / 终态混入：不显示留债警告，按钮为「确认归档」
 * - listMatters 失败：静默降级为原弹窗，确认归档仍可点击
 * - 切换 cid 后旧响应迟到：不串数据
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ConversationModals } from './Modals'
import { listMatters, type MatterDTO } from '../../api/client'

vi.mock('../../api/client', () => ({
  fetchOtterProfile: vi.fn().mockRejectedValue(new Error('test: profile 不加载')),
  getSettings: vi.fn().mockRejectedValue(new Error('test: settings 不加载')),
  listMatters: vi.fn(),
}))

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const mockListMatters = vi.mocked(listMatters)

let container: HTMLDivElement
let root: Root
let onConfirmArchive: Mock<(cid: string) => void>

function makeMatter(overrides: Partial<MatterDTO> = {}): MatterDTO {
  return {
    id: 'abcd1234-5678-90ab-cdef-1234567890ab',
    conversationId: 'conv-1',
    title: '跟进某 PR 合入',
    originMessageId: null,
    ownerOtterId: null,
    level: null,
    closureKind: null,
    carrierKind: null,
    carrierRef: null,
    mergeTarget: null,
    state: 'WAITING_PARTNER',
    waitingOn: 'partner',
    waitingFor: '搭档拍板合入',
    payload: null,
    resolution: null,
    resolvedBy: null,
    waitingSince: null,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    closedAt: null,
    ...overrides,
  }
}

function renderArchiveModal(cid = 'conv-1') {
  const noop = () => {}
  act(() => {
    root.render(
      <ConversationModals
        modal={{ type: 'archive', cid }}
        otters={[]}
        sessions={{}}
        onClose={noop}
        onConfirmNewConv={noop}
        onConfirmArchive={onConfirmArchive}
        onConfirmCreateOtter={noop}
        onConfirmDissolve={noop}
        onConfirmRestart={noop}
        onOpenRestart={noop}
        onOpenDissolve={noop}
      />
    )
  })
}

function clickButtonByText(text: string) {
  const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === text)
  expect(btn, `找不到按钮：${text}`).toBeDefined()
  act(() => {
    btn!.click()
  })
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
  })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  onConfirmArchive = vi.fn<(cid: string) => void>()
  mockListMatters.mockReset()
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  document.body.innerHTML = ''
})

describe('ArchiveModal 残余 matter 清板提示', () => {
  it('有未闭环 matter：展示短锚/标题/状态/载体/在等，确认仍触发 onConfirmArchive', async () => {
    mockListMatters.mockResolvedValue([
      makeMatter({ id: '11112222-0000-0000-0000-000000000000', title: '等事项 A 拍板', state: 'WAITING_PARTNER', waitingFor: '等搭档拍板', carrierKind: 'partner_board' }),
      makeMatter({ id: '33334444-0000-0000-0000-000000000000', title: '无载体任务 B', state: 'OPEN', carrierKind: null }),
    ])
    renderArchiveModal('conv-1')
    await flush()

    const box = document.querySelector('[data-testid="archive-residual-matters"]')
    expect(box).not.toBeNull()
    expect(box!.textContent).toContain('2 件未闭环事项')
    expect(box!.textContent).toContain('M-11112222')
    expect(box!.textContent).toContain('等事项 A 拍板')
    expect(box!.textContent).toContain('等你决定')
    expect(box!.textContent).toContain('在等：等搭档拍板')
    expect(box!.textContent).toContain('M-33334444')
    expect(box!.textContent).toContain('ABANDONED')
    // 仅第二条 carrierKind=null 显示「无载体」徽标
    expect(Array.from(box!.querySelectorAll('span')).filter(el => el.textContent === '无载体')).toHaveLength(1)

    clickButtonByText('确认归档（留债 2 件）')
    expect(onConfirmArchive).toHaveBeenCalledTimes(1)
    expect(onConfirmArchive).toHaveBeenCalledWith('conv-1')
  })

  it('仅展示前 8 件并提示溢出件数', async () => {
    mockListMatters.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => makeMatter({ id: `0000000${i}-0000-0000-0000-000000000000`, title: `事项 ${i}` }))
    )
    renderArchiveModal('conv-1')
    await flush()

    expect(document.querySelectorAll('[data-testid="archive-residual-list"] li')).toHaveLength(8)
    expect(document.querySelector('[data-testid="archive-residual-matters"]')!.textContent).toContain('另有 2 件未在此展开')
  })

  it('open 查询为空或混入终态：不显示留债块，按钮为确认归档', async () => {
    mockListMatters.mockResolvedValue([makeMatter({ state: 'CLOSED' }), makeMatter({ state: 'ABANDONED' })])
    renderArchiveModal('conv-1')
    await flush()

    expect(document.querySelector('[data-testid="archive-residual-matters"]')).toBeNull()
    clickButtonByText('确认归档')
    expect(onConfirmArchive).toHaveBeenCalledWith('conv-1')
  })

  it('listMatters reject：静默降级，确认归档仍可点击', async () => {
    mockListMatters.mockRejectedValue(new Error('network down'))
    renderArchiveModal('conv-1')
    await flush()

    expect(document.querySelector('[data-testid="archive-residual-matters"]')).toBeNull()
    clickButtonByText('确认归档')
    expect(onConfirmArchive).toHaveBeenCalledWith('conv-1')
  })

  it('切换 cid 后旧 cid 的迟到响应不串到新弹窗', async () => {
    let resolveFirst!: (items: MatterDTO[]) => void
    mockListMatters.mockImplementationOnce(() => new Promise(r => { resolveFirst = r }))
      .mockResolvedValueOnce([])

    renderArchiveModal('conv-old')
    renderArchiveModal('conv-new')
    await flush()

    await act(async () => {
      resolveFirst([makeMatter({ title: '旧对话的事项' })])
    })
    await flush()

    expect(document.querySelector('[data-testid="archive-residual-matters"]')).toBeNull()
    expect(document.body.textContent).not.toContain('旧对话的事项')
  })
})
