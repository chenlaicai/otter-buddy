// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import type { RsiLevel, RsiMetricId, RsiMetricResult, RsiOverviewResponse } from '../../api/client'

const mockApi = vi.hoisted(() => ({
  fetchRsiOverview: vi.fn(),
  fetchRsiHistory: vi.fn(),
  triggerRsiScan: vi.fn(),
}))

vi.mock('../../api/client', () => mockApi)

import RsiPage from './index'

function mkMetric(id: RsiMetricId, patch: Partial<RsiMetricResult> = {}): RsiMetricResult {
  return {
    id,
    group: id === 'Q3' || id === 'Q1' ? 'A' : id === 'Q4' ? 'B' : 'C',
    title: `${id} 标题`,
    summary: `${id} 一句人话归因`,
    primaryValue: id === 'Q4' ? '1 橙 / 0 黄' : '12',
    primaryNumber: 12,
    trendKind: 'line',
    unit: '项',
    level: 'green',
    quality: 'ok',
    denominator: 100,
    denominatorUnit: '文件数',
    denominatorDetail: '测试分母口径',
    collectedAt: '2026-12-28T12:00:00.000Z',
    codeRef: 'abcdef123456789',
    refName: id === 'Q4' ? 'origin/main' : 'HEAD',
    highlights: ['高亮提示'],
    details: {},
    ...patch,
  }
}

function buildFixture() {
  const overrides: Partial<Record<RsiMetricId, Partial<RsiMetricResult>>> = {
    Q1: { level: 'green', quality: 'ok' },
    Q3: { level: 'blue', quality: 'ok', trendKind: 'none', primaryValue: '0 新增环 / 1 总环' },
    Q4: {
      level: 'orange', quality: 'ok', title: '反复返工文件与根因治理闭环',
      details: { topFiles: [{ file: 'src/frameworks/tool-factory.ts', reworkCount: 9, touchCount: 11, fixCount: 7, reworkEvents: [{ sha: 'abc123', shortSha: 'abc123', verifyCmd: 'git show abc123' }] }] },
    },
    Q8: { level: 'unknown', quality: 'unavailable', reason: 'AST 解析器临时异常', primaryValue: '未采集' },
    Q9: { level: 'unknown', quality: 'insufficient', reason: 'base4w 样本不足' },
    Q10: { level: 'green', quality: 'stale', reason: 'metrics 最新快照超 15 分钟' },
  }
  const metrics = {} as Record<RsiMetricId, RsiMetricResult>
  for (const id of ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8', 'Q9', 'Q10', 'Q11', 'Q12'] as RsiMetricId[]) {
    metrics[id] = mkMetric(id, overrides[id] ?? {})
  }
  const levelCounts: Record<RsiLevel, number> = { red: 0, orange: 1, yellow: 0, blue: 1, green: 8, unknown: 1 }
  const ov: RsiOverviewResponse = {
    status: 'ready', scanning: false,
    baseline: {
      worktreeHead: '1111222233334444', originMain: '9999888877776666',
      headBehindOriginMain: 5, headAheadOriginMain: 0, checkedAt: '2026-12-28T12:00:05.000Z',
    },
    snapshot: {
      version: 1, collectedAt: '2026-12-28T12:00:00.000Z',
      codeRefWorktree: '1111222233334444', codeRefOriginMain: '9999888877776666',
      meta: {
        collectedAt: '2026-12-28T12:00:00.000Z', codeRefWorktree: '1111222233334444', codeRefOriginMain: '9999888877776666',
        headBehindOriginMain: 5, headAheadOriginMain: 0, durationMs: 15200,
      },
      metrics,
    },
    levelCounts, okCount: 9,
  }
  return {
    ov,
    hi: {
      days: 7, pointCount: 3,
      points: [
        { collectedAt: '2026-12-28T08:00:00.000Z', values: { Q4: 0, Q3: 0, Q1: 12 } },
        { collectedAt: '2026-12-28T09:00:00.000Z', values: { Q4: 1, Q3: 0 } },
        { collectedAt: '2026-12-28T12:00:00.000Z', values: { Q4: 1, Q3: 0 } },
      ],
    },
  }
}

describe('RSI 观察面板页面', () => {
  beforeEach(() => {
    const { ov, hi } = buildFixture()
    mockApi.fetchRsiOverview.mockReset().mockResolvedValue(ov)
    mockApi.fetchRsiHistory.mockReset().mockResolvedValue(hi)
    mockApi.triggerRsiScan.mockReset().mockResolvedValue({ ok: true, started: true, scanning: true })
  })

  afterEach(() => {
    cleanup()
  })

  it('首屏横幅：机械计数非总分、软闸标识、双基准落后提示、正交质量与 unavailable 灰显', async () => {
    render(<RsiPage />)
    await screen.findByTestId('rsi-card-Q4')

    const statusBanner = screen.getByTestId('rsi-status-banner').textContent ?? ''
    expect(statusBanner).toContain('8 项正常')
    expect(statusBanner).toContain('1 项未采集')
    expect(screen.getByTestId('soft-gate-tag').textContent).toContain('不作硬闸')

    expect(screen.getByTestId('head-drift-tip').textContent).toContain('落后 5 笔')
    expect(screen.getByTestId('rsi-baseline-banner').textContent).toContain('111122223')
    expect(screen.getByTestId('rsi-baseline-banner').textContent).toContain('999988887')

    const q4Note = screen.getByTestId('fixed-note-Q4').textContent ?? ''
    expect(q4Note).toContain('会诊与 14 天观察由大獭人工推动')
    expect(q4Note).toContain('滑出窗口转绿 ≠ 根因已根治')

    expect(screen.queryByTestId('level-badge-Q8')).toBeNull()
    expect(screen.getByTestId('unavailable-badge-Q8')).toBeTruthy()
    expect(screen.getByTestId('rsi-card-Q8').textContent).toContain('AST 解析器临时异常')

    expect(screen.getByTestId('stale-banner-Q10')).toBeTruthy()
    expect(screen.getByTestId('rsi-card-Q10').getAttribute('data-level')).toBe('green')
    expect(screen.getByTestId('quality-badge-Q10').textContent).toContain('stale')
    expect(screen.getByTestId('quality-badge-Q9').textContent).toContain('insufficient')
  })

  it('趋势口径：≥2 点画 SVG sparkline，1 点显示积累中不画线，Q3 慢变量不画平线且给距上次变化说明', async () => {
    render(<RsiPage />)
    await screen.findByTestId('rsi-card-Q4')

    expect(screen.getByTestId('trend-Q4').querySelector('svg')).toBeTruthy()
    expect(screen.getByTestId('trend-Q4').textContent).toContain('3 个点')

    expect(screen.getByTestId('trend-Q3').querySelector('svg')).toBeNull()
    expect(screen.getByTestId('trend-Q3').textContent).toContain('不画平线趋势')
    expect(screen.getByTestId('trend-Q3').textContent).toContain('未变化')

    fireEvent.click(screen.getByTestId('rsi-compact-Q1'))
    expect(screen.getByTestId('trend-Q1').querySelector('svg')).toBeNull()
    expect(screen.getByTestId('trend-Q1').textContent).toContain('积累中 1 个点')
  })

  it('下钻展开渲染 SOP 与 details 表格、返工 git show 证据；立即重算调用 scan 接口并重新拉取缓存', async () => {
    render(<RsiPage />)
    await screen.findByTestId('rsi-card-Q4')

    fireEvent.click(screen.getByTestId('expand-btn-Q4'))
    const drawer = screen.getByTestId('drawer-Q4')
    expect(drawer.textContent).toContain('处理 SOP')
    expect(drawer.textContent).toContain('tool-factory.ts')

    const rows = screen.getAllByTestId('details-row-topFiles')
    fireEvent.click(rows[0])
    await waitFor(() => expect(screen.getAllByTestId('row-detail').length).toBeGreaterThan(0))

    fireEvent.click(screen.getByTestId('rescan-btn'))
    await waitFor(() => expect(mockApi.triggerRsiScan).toHaveBeenCalledWith(false))
    await waitFor(() => expect(mockApi.fetchRsiOverview.mock.calls.length).toBeGreaterThanOrEqual(2))
  })

  it('首次无快照且后台采集中：显示 collecting 提示而非报错或空白', async () => {
    mockApi.fetchRsiOverview.mockResolvedValueOnce({
      status: 'collecting', message: '首次采集进行中：预计 15–30 秒', scanning: true, snapshot: null,
      baseline: { worktreeHead: 'aaaabbbbcccc', originMain: 'ddddeeeeffff', headBehindOriginMain: 0, headAheadOriginMain: 0, checkedAt: '2026-12-28T12:00:00Z' },
      levelCounts: { red: 0, orange: 0, yellow: 0, blue: 0, green: 0, unknown: 0 }, okCount: 0,
    })
    render(<RsiPage />)
    const el = await screen.findByTestId('rsi-first-collecting')
    expect(el.textContent).toContain('首次采集进行中')
    expect(screen.getByTestId('rescan-btn').textContent).toContain('重算进行中')
  })
})
