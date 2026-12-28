import { Fragment, useState } from 'react'
import type { RsiMetricResult } from '../../api/client'

/** 纯内部去重键/坐标数组不逐行铺表，只显示数量徽标 */
const INTERNAL_ARRAY_KEYS = new Set([
  'components', 'unconditionalPositions', 'suppressionPositions', 'linePositions',
])

function isPrimitive(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

function formatCell(v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000)
  if (typeof v === 'boolean') return v ? '是' : '否'
  if (typeof v === 'string') return v.length > 90 ? `${v.slice(0, 90)}…` : v
  return JSON.stringify(v)
}

function RowDetail({ row }: { row: Record<string, unknown> }) {
  const [copied, setCopied] = useState<string | null>(null)
  const reworkEvents = Array.isArray(row.reworkEvents) ? (row.reworkEvents as Array<Record<string, unknown>>) : null

  async function copyCmd(cmd: string) {
    try {
      await navigator.clipboard?.writeText(cmd)
      setCopied(cmd)
      setTimeout(() => setCopied(null), 1500)
    } catch { /* 剪贴板不可用时仍展示原文供手选 */ }
  }

  return (
    <div className="mt-2 space-y-2 rounded-lg bg-stone-50 p-3 text-xs text-stone-700" data-testid="row-detail">
      {reworkEvents && reworkEvents.length > 0 && (
        <div className="space-y-1.5">
          <div className="font-medium text-stone-800">返工事件（可复验 commit）：</div>
          {reworkEvents.slice(-12).reverse().map((ev, i) => {
            const cmd = typeof ev.verifyCmd === 'string' ? ev.verifyCmd : ''
            return (
              <div key={`${String(ev.sha)}-${i}`} className="flex flex-wrap items-center gap-2 border-b border-stone-200/70 pb-1.5 last:border-0">
                <code className="rounded bg-white px-1.5 py-0.5 text-[11px]">{String(ev.shortSha ?? ev.sha ?? '')}</code>
                <span className="text-stone-500">{typeof ev.date === 'string' ? ev.date.slice(0, 16).replace('T', ' ') : ''}</span>
                <span className="min-w-0 flex-1 truncate">{String(ev.subject ?? '')}</span>
                {cmd && (
                  <button type="button" onClick={() => void copyCmd(cmd)} className="rounded bg-amber-100 px-2 py-0.5 text-[11px] text-amber-900 hover:bg-amber-200">
                    {copied === cmd ? '已复制' : '复制 git show'}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-[11px] leading-relaxed text-stone-600">{JSON.stringify(row, null, 2)}</pre>
    </div>
  )
}

function ArrayTable({ field, items }: { field: string; items: unknown[] }) {
  const [showAll, setShowAll] = useState(false)
  const [openIdx, setOpenIdx] = useState<number | null>(null)
  const objects = items.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x))

  if (items.length === 0) {
    return <div className="text-xs text-stone-500" data-testid={`details-empty-${field}`}>{field}：空清单（无触发项）</div>
  }

  // 原始值数组（如短 sha 列表）用紧凑标签流
  if (objects.length === 0) {
    return (
      <div>
        <div className="mb-1 text-xs font-medium text-stone-700">{field}（{items.length} 项）</div>
        <div className="flex flex-wrap gap-1">
          {(showAll ? items : items.slice(0, 20)).map((v, i) => (
            <span key={i} className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[11px] text-stone-700" title={String(v)}>{formatCell(v)}</span>
          ))}
        </div>
        {items.length > 20 && (
          <button type="button" onClick={() => setShowAll(s => !s)} className="mt-1 text-xs text-amber-700 hover:underline">
            {showAll ? '收起' : `展开全部 ${items.length} 项`}
          </button>
        )}
      </div>
    )
  }

  const cols: string[] = []
  for (const row of objects.slice(0, 8)) {
    for (const [k, v] of Object.entries(row)) {
      if (isPrimitive(v) && !cols.includes(k) && k !== 'sha') cols.push(k)
      if (cols.length >= 7) break
    }
    if (cols.length >= 7) break
  }
  const visible = (showAll ? objects : objects.slice(0, 15))

  return (
    <div>
      <div className="mb-1 text-xs font-medium text-stone-700">
        {field}（{objects.length} 项{objects.length !== items.length ? ` / 共 ${items.length}` : ''}，点行看完整证据）
      </div>
      <div className="overflow-x-auto rounded-lg border border-stone-200/80">
        <table className="w-full text-left text-xs">
          <thead className="bg-stone-50 text-stone-600">
            <tr>{cols.map(c => <th key={c} className="px-2 py-1.5 font-medium">{c}</th>)}</tr>
          </thead>
          <tbody>
            {visible.map((row, i) => (
              <Fragment key={`${i}-${String(row.file ?? row.prNumber ?? row.key ?? '')}`}>
                <tr
                  onClick={() => setOpenIdx(openIdx === i ? null : i)}
                  className="cursor-pointer border-t border-stone-100 hover:bg-amber-50/40"
                  data-testid={`details-row-${field}`}
                >
                  {cols.map(c => <td key={c} className="max-w-[260px] truncate px-2 py-1.5 text-stone-800" title={formatCell(row[c])}>{formatCell(row[c])}</td>)}
                </tr>
                {openIdx === i && (
                  <tr className="border-t border-stone-100">
                    <td colSpan={Math.max(1, cols.length)} className="px-2 py-1"><RowDetail row={row} /></td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      {objects.length > 15 && (
        <button type="button" onClick={() => setShowAll(s => !s)} className="mt-1 text-xs text-amber-700 hover:underline">
          {showAll ? '收起前 15 条' : `展开全部 ${objects.length} 条`}
        </button>
      )}
    </div>
  )
}

export function DetailsView({ metric }: { metric: RsiMetricResult }) {
  const entries = Object.entries(metric.details ?? {})
  const scalars = entries.filter(([, v]) => isPrimitive(v))
  const arrays = entries.filter(([k, v]) => Array.isArray(v) && !INTERNAL_ARRAY_KEYS.has(k))
  const internalCounts = entries.filter(([k, v]) => Array.isArray(v) && INTERNAL_ARRAY_KEYS.has(k))
  const objects = entries.filter(([, v]) => typeof v === 'object' && v !== null && !Array.isArray(v))

  return (
    <div className="space-y-3" data-testid={`details-view-${metric.id}`}>
      {scalars.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {scalars.map(([k, v]) => (
            <span key={k} className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] text-stone-700">
              <span className="text-stone-500">{k}:</span> {formatCell(v)}
            </span>
          ))}
          {internalCounts.map(([k, v]) => (
            <span key={k} className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] text-stone-500">
              {k}: {(v as unknown[]).length} 条位置键（见后端明细）
            </span>
          ))}
        </div>
      )}

      {objects.map(([k, v]) => (
        <div key={k} className="rounded-lg bg-stone-50/80 p-2 text-xs">
          <span className="font-medium text-stone-600">{k}：</span>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all text-[11px] text-stone-700">{JSON.stringify(v, null, 2)}</pre>
        </div>
      ))}

      {arrays.map(([k, v]) => <ArrayTable key={k} field={k} items={v as unknown[]} />)}
    </div>
  )
}
