import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshCw, ChevronDown, ChevronRight, AlertTriangle, Info } from 'lucide-react'
import * as api from '../../api/client'
import type { RsiGroup, RsiHistoryResponse, RsiLevel, RsiMetricId, RsiMetricResult, RsiOverviewResponse } from '../../api/client'
import { METRIC_GUIDES, RSI_GROUP_LABELS } from './metric-guide'
import { DetailsView } from './details-view'
import { Sparkline } from './sparkline'

const RSI_IDS: RsiMetricId[] = ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8', 'Q9', 'Q10', 'Q11', 'Q12']
const GROUPS: RsiGroup[] = ['A', 'B', 'C', 'D']

const LEVEL_META: Record<RsiLevel, { label: string; badge: string; dot: string; border: string; spark: string }> = {
  red: { label: '红灯', badge: 'bg-red-100 text-red-800 border-red-200', dot: 'bg-red-500', border: 'border-l-red-500', spark: '#ef4444' },
  orange: { label: '橙灯', badge: 'bg-orange-100 text-orange-800 border-orange-200', dot: 'bg-orange-500', border: 'border-l-orange-500', spark: '#f97316' },
  yellow: { label: '黄灯', badge: 'bg-yellow-100 text-yellow-800 border-yellow-200', dot: 'bg-yellow-500', border: 'border-l-yellow-500', spark: '#eab308' },
  blue: { label: '蓝标', badge: 'bg-sky-100 text-sky-800 border-sky-200', dot: 'bg-sky-500', border: 'border-l-sky-500', spark: '#0ea5e9' },
  green: { label: '绿灯', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500', border: 'border-l-emerald-400', spark: '#10b981' },
  unknown: { label: '灰标', badge: 'bg-stone-100 text-stone-700 border-stone-200', dot: 'bg-stone-400', border: 'border-l-stone-300', spark: '#78716c' },
}

const QUALITY_META: Record<Exclude<RsiMetricResult['quality'], 'ok'>, { label: string; cls: string }> = {
  partial: { label: '部分数据 partial', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  stale: { label: '已过期 stale', cls: 'bg-stone-200 text-stone-800 border-stone-300' },
  unavailable: { label: '未采集 unavailable', cls: 'bg-stone-200 text-stone-700 border-stone-300' },
  insufficient: { label: '样本不足 insufficient', cls: 'bg-stone-100 text-stone-600 border-stone-200' },
}

function shortSha(sha: string | undefined): string {
  if (!sha) return '未知'
  return sha.length > 10 ? sha.slice(0, 9) : sha
}

function formatTime(iso: string | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

/** 信号优先级：红>橙>黄>蓝>灰>绿；unavailable 排在绿之前但灰显 */
function signalRank(m: RsiMetricResult): number {
  if (m.quality === 'unavailable') return 1.5
  return { red: 6, orange: 5, yellow: 4, blue: 3, unknown: 2, green: 1 }[m.level]
}

function computeLastChangeText(points: Array<{ collectedAt: string }>, values: Array<number | undefined>, currentCollectedAt: string): string {
  const valid = values.map((v, i) => (v !== undefined ? { t: points[i].collectedAt, v } : null)).filter((x): x is { t: string; v: number } => x !== null)
  if (valid.length < 2) return `积累中 ${valid.length} 个点（无足够历史判断上次变化）`
  for (let i = valid.length - 1; i >= 1; i--) {
    if (valid[i].v !== valid[i - 1].v) return `距上次变化 ${formatTime(valid[i].t)}（当前 ${valid[i].v}）`
  }
  return `近 7 天 ${valid.length} 次快照未变化（窗口首值 ${valid[0].v}，采集于 ${formatTime(currentCollectedAt)}）`
}

interface CardProps {
  metric: RsiMetricResult
  history: RsiHistoryResponse | null
  expanded: boolean
  onToggleExpand: () => void
  onRescan: () => void
  rescanning: boolean
  compact: boolean
  onExpandFull: () => void
}

function MetricCard({ metric: m, history, expanded, onToggleExpand, onRescan, rescanning, compact, onExpandFull }: CardProps) {
  const guide = METRIC_GUIDES[m.id]
  const lm = LEVEL_META[m.level]
  const isUnavail = m.quality === 'unavailable'
  const isStale = m.quality === 'stale'
  const pts = useMemo(() => (history?.points ?? []).map(p => p.values[m.id]).filter((v): v is number => v !== undefined), [history, m.id])
  const historyTimes = useMemo(() => history?.points ?? [], [history])
  const sparkPoints = useMemo(() => {
    const out: Array<{ t: string; v: number }> = []
    for (const p of history?.points ?? []) {
      const v = p.values[m.id]
      if (typeof v === 'number') out.push({ t: p.collectedAt, v })
    }
    return out
  }, [history, m.id])

  // 精简绿灯行（signal 优先：绿灯质量 ok 折成一行减少视觉噪声）
  if (compact) {
    return (
      <div
        data-testid={`rsi-compact-${m.id}`}
        onClick={onExpandFull}
        className={`flex cursor-pointer flex-wrap items-center gap-2 rounded-xl border border-stone-200/80 border-l-4 ${lm.border} bg-white/85 px-3 py-2 text-xs shadow-sm hover:bg-stone-50`}
      >
        <span className="font-mono font-semibold text-stone-500">{m.id}</span>
        <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${lm.badge}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${lm.dot}`} />{lm.label}
        </span>
        <span className="font-semibold text-stone-800">{m.primaryValue}</span>
        <span className="min-w-0 flex-1 truncate text-stone-600" title={m.summary}>{m.summary}</span>
        <span className="text-[11px] text-stone-400">{m.id === 'Q3' ? '慢变量' : `${pts.length} 点`}</span>
        <ChevronRight className="h-4 w-4 text-stone-400" />
      </div>
    )
  }

  return (
    <section
      data-testid={`rsi-card-${m.id}`}
      data-level={m.level}
      data-quality={m.quality}
      className={`relative overflow-hidden rounded-2xl border border-stone-200/90 border-l-4 ${isUnavail ? 'border-l-stone-300 bg-stone-50/95' : `bg-white/95 ${lm.border}`} shadow-sm`}
    >
      {isStale && (
        <div className="flex items-center gap-1.5 bg-stone-700 px-3 py-1 text-[11px] font-medium text-white" data-testid={`stale-banner-${m.id}`}>
          <AlertTriangle className="h-3 w-3" /> 数据已过期（采集于 {formatTime(m.collectedAt)}），以下读数为旧值，新增提示待复验
        </div>
      )}

      <div className={`p-4 ${isStale ? 'saturate-[0.45]' : ''}`}>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded bg-stone-800 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white">{m.id}</span>
              <h3 className="text-sm font-semibold text-stone-900">{m.title}</h3>
            </div>
          </div>
          <div className="flex flex-shrink-0 flex-wrap justify-end gap-1">
            {isUnavail ? (
              <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${QUALITY_META.unavailable.cls}`} data-testid={`unavailable-badge-${m.id}`}>
                未采集 · 灰显
              </span>
            ) : (
              <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${lm.badge}`} data-testid={`level-badge-${m.id}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${lm.dot}`} />{lm.label}
              </span>
            )}
            {m.quality !== 'ok' && (
              <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] ${QUALITY_META[m.quality].cls}`} data-testid={`quality-badge-${m.id}`}>
                {QUALITY_META[m.quality].label}
              </span>
            )}
          </div>
        </div>

        {isUnavail ? (
          <div className="mt-3 rounded-xl bg-stone-100 p-3 text-xs text-stone-600">
            <p className="font-medium text-stone-800">本项本轮未采集成功，不展示业务灯色、不以 0 冒充正常</p>
            <p className="mt-1 break-words">{m.reason ?? m.summary}</p>
            <button
              type="button"
              onClick={onRescan}
              disabled={rescanning}
              className="mt-2 inline-flex items-center gap-1 rounded-lg bg-stone-800 px-2.5 py-1 text-xs text-white hover:bg-stone-700 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${rescanning ? 'animate-spin' : ''}`} /> 立即重算
            </button>
          </div>
        ) : (
          <>
            <p className="mt-2.5 text-xs leading-relaxed text-stone-700" data-testid={`summary-${m.id}`}>{m.summary}</p>

            <div className="mt-3 flex flex-wrap items-end justify-between gap-3 rounded-xl bg-stone-50/80 px-3 py-2.5">
              <div>
                <div className="text-2xl font-bold tracking-tight text-stone-900">{m.primaryValue}</div>
                <div className="text-[11px] text-stone-500">{m.unit} · 分母 {m.denominator} {m.denominatorUnit}</div>
              </div>
              <div className="min-w-[150px]" data-testid={`trend-${m.id}`}>
                {m.trendKind === 'none' ? (
                  <div className="text-[11px] leading-snug text-stone-500">
                    <div className="font-medium text-stone-600">慢变量 · 不画平线趋势</div>
                    <div>{computeLastChangeText(historyTimes, history?.points.map(p => p.values[m.id]) ?? [], m.collectedAt)}</div>
                  </div>
                ) : sparkPoints.length >= 2 ? (
                  <div>
                    <Sparkline points={sparkPoints} color={lm.spark} />
                    <div className="text-[10px] text-stone-400">7 天窗真实快照 {sparkPoints.length} 个点</div>
                  </div>
                ) : (
                  <div className="rounded-lg border border-dashed border-stone-300 px-2.5 py-2 text-[11px] text-stone-500" data-testid={`accumulating-${m.id}`}>
                    趋势积累中 {sparkPoints.length} 个点{sparkPoints.length < 2 ? '（不足 2 点不画线）' : ''}
                  </div>
                )}
              </div>
            </div>

            {m.reason && m.quality !== 'stale' && (
              <p className="mt-1.5 text-[11px] text-stone-500">数据质量说明：{m.reason}</p>
            )}

            {guide.fixedNote && (
              <div className="mt-2.5 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] leading-snug text-amber-900" data-testid={`fixed-note-${m.id}`}>
                {guide.fixedNote}
              </div>
            )}
          </>
        )}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-stone-100 pt-2 text-[11px] text-stone-500">
          <div className="font-mono">
            {m.refName}@{shortSha(m.codeRef)} · {formatTime(m.collectedAt)}
          </div>
          <button
            type="button"
            onClick={onToggleExpand}
            aria-expanded={expanded}
            data-testid={`expand-btn-${m.id}`}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-amber-800 hover:bg-amber-50"
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            {expanded ? '收起下钻与 SOP' : '下钻证据与 SOP'}
          </button>
        </div>

        {expanded && (
          <div className="mt-3 space-y-4 rounded-xl border border-stone-200 bg-stone-50/50 p-3" data-testid={`drawer-${m.id}`}>
            <div className="space-y-2 text-xs leading-relaxed text-stone-700">
              <div><span className="font-semibold text-stone-900">反映什么：</span>{guide.what}</div>
              <div><span className="font-semibold text-stone-900">精确计算：</span>{guide.calc}</div>
              <div className="text-[11px] text-stone-500">分母口径：{m.denominatorDetail}</div>
              <div>
                <div className="font-semibold text-stone-900">处理 SOP（人工推动，不自动派单/硬闸）：</div>
                <ol className="mt-1 list-decimal space-y-1 pl-5">
                  {guide.sop.map((s, i) => <li key={i}>{s}</li>)}
                </ol>
              </div>
              <div><span className="font-semibold text-stone-900">根治 / 退出：</span>{guide.exit}</div>
            </div>

            {m.highlights.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {m.highlights.map((h, i) => (
                  <span key={i} className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] text-amber-900"><Info className="h-3 w-3" />{h}</span>
                ))}
              </div>
            )}

            <div>
              <div className="mb-2 text-xs font-semibold text-stone-800">下钻证据明细</div>
              <DetailsView metric={m} />
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

export default function RsiPage() {
  const [overview, setOverview] = useState<RsiOverviewResponse | null>(null)
  const [history, setHistory] = useState<RsiHistoryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [rescanError, setRescanError] = useState<string | null>(null)
  const [rescanRequested, setRescanRequested] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Set<RsiMetricId>>(new Set())
  const [fullGreenIds, setFullGreenIds] = useState<Set<RsiMetricId>>(new Set())
  const [onlyNonGreen, setOnlyNonGreen] = useState(false)
  const [collapseGreen, setCollapseGreen] = useState(true)

  const loadAll = useCallback(async () => {
    try {
      const [ov, hi] = await Promise.all([api.fetchRsiOverview(), api.fetchRsiHistory(7)])
      setOverview(ov)
      setHistory(hi)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void loadAll()
    }, 30_000)
    return () => clearInterval(timer)
  }, [loadAll])

  // 手动重算或后台巡检进行中：2.5s 轻量轮询缓存直到完成
  const scanning = overview?.scanning ?? false
  useEffect(() => {
    if (!scanning && !rescanRequested) return
    if (!scanning && rescanRequested) setRescanRequested(false)
    const timer = setInterval(() => { void loadAll() }, 2_500)
    return () => clearInterval(timer)
  }, [scanning, rescanRequested, loadAll])

  async function handleRescan() {
    setRescanError(null)
    setRescanRequested(true)
    try {
      await api.triggerRsiScan(false)
      await loadAll()
    } catch (err) {
      setRescanRequested(false)
      setRescanError(err instanceof Error ? err.message : String(err))
    }
  }

  function toggleExpand(id: RsiMetricId) {
    setExpandedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleFullGreen(id: RsiMetricId) {
    setFullGreenIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const metrics = overview?.snapshot?.metrics ?? null
  const unavailableCount = metrics ? RSI_IDS.filter(id => metrics[id].quality === 'unavailable').length : 0
  const baseline = overview?.baseline ?? null
  const behind = baseline?.headBehindOriginMain ?? 0
  const ahead = baseline?.headAheadOriginMain ?? 0
  const rescanBusy = rescanRequested || scanning

  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 px-4 py-4 sm:px-6" data-testid="rsi-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-stone-900">RSI 指标观察面板</h1>
          <p className="mt-0.5 text-xs text-stone-500">借鉴 Clowder RSI 并结合海獭真实数据打磨的 12 项软指标（v4 定稿）；与现有「健康面板」完全独立。</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-900" data-testid="soft-gate-tag">
            观察期 v1 · 软指标不作硬闸（不拦 CI / BugFix / PR 合入）
          </span>
          <button
            type="button"
            onClick={() => void handleRescan()}
            disabled={rescanBusy}
            data-testid="rescan-btn"
            className="inline-flex items-center gap-1.5 rounded-xl bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${rescanBusy ? 'animate-spin' : ''}`} />
            {rescanBusy ? '重算进行中…' : '立即重算'}
          </button>
        </div>
      </div>

      {rescanError && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800" role="alert" data-testid="rescan-error">
          手动重算未触发成功：{rescanError}（手动扫描接口需 admin 档权限）
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800" role="alert" data-testid="rsi-error">
          读取 RSI 数据失败：{error}
          <button type="button" onClick={() => void loadAll()} className="ml-2 underline">重试</button>
        </div>
      )}

      {loading ? (
        <div className="rounded-2xl bg-white/90 p-8 text-center text-sm text-stone-500" data-testid="rsi-loading">正在读取 RSI 快照与历史趋势…</div>
      ) : overview && !metrics ? (
        <div className="rounded-2xl border border-stone-200 bg-white/95 p-6 text-sm text-stone-700" data-testid="rsi-first-collecting">
          <div className="flex items-center gap-2 font-semibold text-stone-900">
            <RefreshCw className="h-4 w-4 animate-spin text-amber-600" /> {overview.message ?? '首次采集进行中'}
          </div>
          <p className="mt-2 text-xs text-stone-500">首次采集在后台子进程执行，不会冻结页面；完成后本页每 2.5 秒自动刷新出新读数。</p>
          {baseline && (
            <p className="mt-3 font-mono text-xs text-stone-600">
              当前基准：HEAD {shortSha(baseline.worktreeHead)} · origin/main {shortSha(baseline.originMain)}（落后 {behind} 笔 / 领先 {ahead} 笔）
            </p>
          )}
        </div>
      ) : overview && metrics ? (
        <>
          {/* 横幅①：机械计数状态归因（明确非综合健康分） */}
          <div className="rounded-2xl border border-stone-200/90 bg-white/95 p-4 shadow-sm" data-testid="rsi-status-banner">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm font-semibold text-stone-900">
              <span className="text-emerald-700">{overview.levelCounts.green} 项正常</span>
              <span className="text-sky-700">{overview.levelCounts.blue + overview.levelCounts.yellow + overview.levelCounts.unknown} 项需留意</span>
              <span className="text-red-700">{overview.levelCounts.red + overview.levelCounts.orange} 项优先处理</span>
              {unavailableCount > 0 && <span className="text-stone-600">{unavailableCount} 项未采集</span>}
              <span className="ml-auto text-xs font-normal text-stone-500">quality=ok 指标 {overview.okCount}/12</span>
            </div>
            <p className="mt-1 text-[11px] text-stone-500">
              按卡片离散 level 机械计数（正常=green；需留意=blue+yellow+unknown；优先处理=red+orange；另列未采集），不是综合健康总分。质量状态（stale/insufficient/partial）与业务灯色正交显示在各卡右上角。
            </p>
          </div>

          {/* 横幅②：双基准与新鲜度 */}
          <div className="rounded-2xl border border-stone-200/90 bg-white/90 px-4 py-3 text-xs text-stone-600 shadow-sm" data-testid="rsi-baseline-banner">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span>采集时间：<strong className="text-stone-900">{formatTime(overview.snapshot?.collectedAt)}</strong></span>
              <span>耗时：<strong className="text-stone-900">{overview.snapshot ? `${(overview.snapshot.meta.durationMs / 1000).toFixed(1)}s` : '—'}</strong></span>
              {baseline && (
                <>
                  <span className="font-mono">本地 HEAD {shortSha(baseline.worktreeHead)}</span>
                  <span className="font-mono">origin/main {shortSha(baseline.originMain)}</span>
                  <span>HEAD 落后 {behind} 笔 / 领先 {ahead} 笔</span>
                </>
              )}
            </div>
            {(behind > 0 || ahead > 0) && (
              <p className="mt-1.5 rounded-lg bg-amber-50 px-2 py-1 text-[11px] text-amber-900" data-testid="head-drift-tip">
                本地工作树 HEAD 与 origin/main 不一致（落后 {behind} 笔 / 领先 {ahead} 笔）：静态扫描（Q1/Q2/Q3/Q8/Q11 静态）反映本地 HEAD，git 窗口指标（Q4–Q7）反映 origin/main，两基准已在各卡分别标注 codeRef。
              </p>
            )}
          </div>

          {/* 视图筛选 */}
          <div className="flex flex-wrap items-center gap-4 rounded-xl bg-white/80 px-3 py-2 text-xs text-stone-700">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input type="checkbox" checked={onlyNonGreen} onChange={e => setOnlyNonGreen(e.target.checked)} /> 只看非绿信号
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input type="checkbox" checked={collapseGreen} onChange={e => setCollapseGreen(e.target.checked)} /> 绿灯折叠为精简行
            </label>
            <span className="text-[11px] text-stone-400">页面每 30 秒自动读取缓存；扫描期间每 2.5 秒刷新直至完成</span>
          </div>

          {GROUPS.map(g => {
            const list = RSI_IDS
              .map(id => metrics[id])
              .filter((m): m is RsiMetricResult => Boolean(m))
              .filter(m => m.group === g)
              .filter(m => !onlyNonGreen || m.level !== 'green' || m.quality === 'unavailable')
              .sort((a, b) => signalRank(b) - signalRank(a))
            return (
              <section key={g} className="space-y-2.5" data-testid={`group-${g}`}>
                <h2 className="px-1 text-xs font-semibold tracking-wide text-stone-600">{RSI_GROUP_LABELS[g]}</h2>
                {list.length === 0 ? (
                  <p className="rounded-xl bg-white/70 px-3 py-2 text-xs text-stone-400">本组当前无非绿信号卡</p>
                ) : (
                  <div className="space-y-2.5">
                    {list.map(m => {
                      const isCompact = collapseGreen && m.level === 'green' && m.quality === 'ok' && !fullGreenIds.has(m.id) && !expandedIds.has(m.id)
                      return (
                        <MetricCard
                          key={m.id}
                          metric={m}
                          history={history}
                          expanded={expandedIds.has(m.id)}
                          onToggleExpand={() => toggleExpand(m.id)}
                          onRescan={() => void handleRescan()}
                          rescanning={rescanBusy}
                          compact={isCompact}
                          onExpandFull={() => toggleFullGreen(m.id)}
                        />
                      )
                    })}
                  </div>
                )}
              </section>
            )
          })}
        </>
      ) : null}
    </div>
  )
}
