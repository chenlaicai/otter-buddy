/**
 * 会话待办面板（只读透明窗口）。
 *
 * 定位重排（搭档 2026-12-22 真实使用反馈）：面板 = 獭工作台账的透明窗口，
 * 搭档主界面 = 对话区（对话直复 → 獭代执行，SYSTEM.md 待办裁决纪律）。
 * 交互按钮（批准/打回/否决/确认闭环/翻案/「+」登记）全部移除；
 * html-matter-action 回执合成链随 useMatters 简化退役。
 *
 * 保留只读：状态徽章 / owner / 载体 / 合入目标 / 等待起点 / 近期闭环（可追溯）。
 * 「等你决定」条目附对话区处理引导；等待时长独立时钟（挂置多日顺延到今日，
 * 搭档 2026-12-22 反馈）+ waiting_since 基准（存量 NULL 回退 createdAt）。
 */
import { useEffect, useState } from 'react'
import { ClipboardList, ChevronDown, ChevronRight } from 'lucide-react'
import type { MatterDTO } from '../../api/client'
import { OTTER_GRADIENT } from '../../lib/otter-colors'
import { useMatters, effectiveWaitingSince } from './hooks/useMatters'

/** 状态徽章（WAITING_PARTNER 置顶等已由排序承担，徽章管一眼识态） */
const STATE_BADGE: Record<string, { label: string; className: string }> = {
  OPEN: { label: '待认领', className: 'bg-stone-200 text-stone-700' },
  WAITING_OTTER: { label: '獭办理中', className: 'bg-sky-100 text-sky-700' },
  WAITING_PARTNER: { label: '等你决定', className: 'bg-amber-100 text-amber-800 font-semibold' },
  DONE_PENDING_CONFIRM: { label: '待你确认收尾', className: 'bg-purple-100 text-purple-700' },
  CLOSED: { label: '已闭环', className: 'bg-emerald-100 text-emerald-700' },
  SUPERSEDED: { label: '已被取代', className: 'bg-stone-100 text-stone-500' },
  ABANDONED: { label: '不做', className: 'bg-stone-100 text-stone-500' },
}

function fmtWaited(since: string, now: number): string {
  const ms = now - new Date(since).getTime()
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '刚更新'
  if (minutes < 60) return `已等 ${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `已等 ${hours} 小时`
  return `已等 ${Math.floor(hours / 24)} 天`
}

function formatCarrierLabel(kind: string, ref: string | null): string {
  if (kind === 'scheduled_task') return `定时任务${ref ? ` ${ref.slice(0, 8)}` : ''}`
  if (kind === 'issue') return `issue ${ref ?? ''}`
  return '搭档看板'
}

export function MattersPanel({ conversationId }: { conversationId: string | null }) {
  const { matters, loading, recentClosed } = useMatters(conversationId)
  const [showClosed, setShowClosed] = useState(false)
  /** 独立等待时钟：每分钟走一格 + 回前台/聚焦立即刷新（搭档 2026-12-22 反馈：挂置多日的「已等 X 天」要顺延到今日）。
   *  不能靠数据轮询的重渲染刷新——挂置多日数据不变的 matter，在请求静默失败或标签页后台节流时不重渲染，
   *  惰性 Date.now() 会把等待时长冻结在旧值。每分钟一跳 + 可见性切换立即校正，成本远低于走秒时钟。 */
  const [tickNow, setTickNow] = useState(() => Date.now())
  useEffect(() => {
    const bump = () => setTickNow(Date.now())
    const timer = setInterval(bump, 60_000)
    window.addEventListener('visibilitychange', bump)
    window.addEventListener('focus', bump)
    return () => {
      clearInterval(timer)
      window.removeEventListener('visibilitychange', bump)
      window.removeEventListener('focus', bump)
    }
  }, [])

  // 同 PR 多决策点相邻分组（软闸并存合法，搭档 2026-12-23）——重复观感在展示层合并。
  // 全序比较器（四轮检视严重 2：先比「有/无 PR」再比键再比状态，避免「有 PR 对无 PR 退化为
  // 状态比较」造成的非传递——同 PR 组会被无 PR 项拆散且组徽章重复出现）：
  const sorted = [...matters].sort((a, b) => {
    const rank = (s: string) => (s === 'WAITING_PARTNER' ? 0 : s === 'DONE_PENDING_CONFIRM' ? 1 : 2)
    const prKey = (m: typeof a) => (m.mergeTarget ? `${m.mergeTarget.host}/${m.mergeTarget.repository}#${m.mergeTarget.number}` : '')
    const aHas = prKey(a) !== ''
    const bHas = prKey(b) !== ''
    if (aHas !== bHas) return aHas ? -1 : 1 // 有 PR 分组整体在前
    if (aHas && bHas && prKey(a) !== prKey(b)) return prKey(a) < prKey(b) ? -1 : 1
    return rank(a.state) - rank(b.state)
  })

  // 组首标注：同 PR 连续出现 ≥2 条时，在第一条上方插「共 N 个决策点」提示
  const grouped = sorted.map((m, i) => {
    const prKey = (x: typeof m) => (x.mergeTarget ? `${x.mergeTarget.host}/${x.mergeTarget.repository}#${x.mergeTarget.number}` : '')
    const key = prKey(m)
    const sameAsPrev = i > 0 && key !== '' && key === prKey(sorted[i - 1])
    const groupSize = key === '' ? 1 : sorted.filter(x => prKey(x) === key).length
    return { matter: m, showGroupBadge: key !== '' && !sameAsPrev && groupSize >= 2, groupSize }
  })

  return (
    <div className="p-3 space-y-2" data-testid="matters-panel">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-stone-600 text-[13px] font-semibold">
          <ClipboardList size={15} /> 待办（只读）
        </div>
        {loading && <span className="text-[10px] text-stone-400">刷新中…</span>}
      </div>

      {sorted.length === 0 && <div className="text-[12px] text-stone-400 py-2">板上无未闭环事项</div>}

      {grouped.map(({ matter: m, showGroupBadge, groupSize }) => (
        <div key={m.id}>
          {showGroupBadge && (
            <div className="text-[11px] text-amber-700 bg-amber-50 rounded px-2 py-1 mt-1" data-testid="pr-group-badge">
              {m.mergeTarget ? `${m.mergeTarget.repository}#${m.mergeTarget.number}` : ''} 共 {groupSize} 个决策点（多角色各自等待，逐条裁决互不影响）
            </div>
          )}
          <MatterItem matter={m} tickNow={tickNow} />
        </div>
      ))}

      {recentClosed.length > 0 && (
        <div>
          <button
            className="flex items-center gap-1 text-[11px] text-stone-500 mt-2"
            onClick={() => setShowClosed(s => !s)}
          >
            {showClosed ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            近期闭环（{recentClosed.length}）
          </button>
          {showClosed && (
            <div className="mt-1 space-y-1">
              {recentClosed.map(m => (
                <ClosedItem key={m.id} matter={m} tickNow={tickNow} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** 只读条目（透明窗口——打开能看懂獭在等什么） */
function MatterItem({ matter, tickNow }: { matter: MatterDTO; tickNow: number }) {
  const badge = STATE_BADGE[matter.state] ?? { label: matter.state, className: 'bg-stone-100 text-stone-600' }
  const isPartnerPending = matter.state === 'WAITING_PARTNER' || matter.state === 'DONE_PENDING_CONFIRM'
  return (
    <div
      className={`rounded-lg border p-2 ${isPartnerPending ? 'border-amber-300 bg-amber-50/50' : 'border-stone-200'}`}
      data-testid="matter-item"
      data-state={matter.state}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-[12.5px] font-medium text-stone-800 leading-snug">{matter.title}</span>
        <span className={`text-[9px] px-1.5 py-0.5 rounded-full whitespace-nowrap ${badge.className}`}>{badge.label}</span>
      </div>
      <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
        {matter.level && <span className="text-[9px] text-stone-400">{matter.level}</span>}
        {matter.carrierKind && (
          <span className="text-[9px] text-stone-400">{formatCarrierLabel(matter.carrierKind, matter.carrierRef)}</span>
        )}
        {matter.ownerOtterId && <span className="text-[9px] text-stone-400">owner {matter.ownerOtterId.slice(0, 8)}</span>}
        <span className="text-[9px] text-stone-400" data-testid="matter-waited">
          {fmtWaited(effectiveWaitingSince(matter), tickNow)}
        </span>
      </div>
      {isPartnerPending && (
        <div className="text-[10px] text-stone-500 mt-1.5 leading-relaxed">
          {matter.waitingFor
            ? `等你：${matter.waitingFor} —— 到对话区说一句即可处理`
            : '等你决定 —— 到对话区说一句即可处理'}
        </div>
      )}
      {matter.resolution && (
        <div className="text-[10px] text-stone-500 mt-1">结果：{matter.resolution}</div>
      )}
    </div>
  )
}

/** 近期闭环只读条目（可追溯；原翻案入口已移除——推翻结论走对话区） */
function ClosedItem({ matter, tickNow }: { matter: MatterDTO; tickNow: number }) {
  const badge = STATE_BADGE[matter.state] ?? { label: matter.state, className: 'bg-stone-100 text-stone-500' }
  return (
    <div className="rounded border border-stone-100 bg-stone-50 p-1.5" data-testid="matter-closed-item">
      <div className="flex items-start justify-between gap-2">
        <span className="text-[11px] text-stone-600">{matter.title}</span>
        <span className={`text-[9px] px-1 rounded-full whitespace-nowrap ${badge.className}`}>{badge.label}</span>
      </div>
      {matter.resolution && <div className="text-[9.5px] text-stone-400 mt-0.5">{matter.resolution}</div>}
      <div className="text-[9px] text-stone-300 mt-0.5">{fmtWaited(effectiveWaitingSince(matter), tickNow)}</div>
    </div>
  )
}

// OTTER_GRADIENT 保留给未来需要渐变强调的只读元素；当前只读版未用（显式引用防 lint 报未用）
void OTTER_GRADIENT
