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
  DONE_PENDING_CONFIRM: { label: '已交付·待确认', className: 'bg-stone-100 text-stone-600' },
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

  // 排序：状态优先级 + 等待起点稳定序（最久在前）——与 PR 关联无关（搭档 2026-12-23 裁定：
  // 待办不做 PR 关联机制）。全序：rank → 时间戳 → id 兜底（排序必须可稳定复现）。
  const sorted = [...matters].sort((a, b) => {
    const rank = (s: string) => (s === 'WAITING_PARTNER' ? 0 : 1)
    if (rank(a.state) !== rank(b.state)) return rank(a.state) - rank(b.state)
    const sinceA = a.waitingSince ?? a.createdAt
    const sinceB = b.waitingSince ?? b.createdAt
    if (sinceA !== sinceB) return sinceA < sinceB ? -1 : 1
    return a.id < b.id ? -1 : 1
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

      {sorted.map(m => (
        <MatterItem key={m.id} matter={m} tickNow={tickNow} />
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

/** DPC 交付结果标签：resolution 首行 > waitingFor > null（旧方案选择标题绝不作标签，
 *  只出现在下方「关联事项」小字行；全空时主标题用固定兜底不虚构） */
export function dpcResultLabel(matter: MatterDTO): string | null {
  const raw = matter.resolution?.split('\n')[0]?.trim() || matter.waitingFor?.trim() || ''
  return raw ? raw.slice(0, 50) : null
}

/** DPC 主标题 */
export function dpcHeadline(matter: MatterDTO): string {
  return `已交付收尾：${dpcResultLabel(matter) ?? '待补充交付结果说明'}`
}

/** 只读条目（透明窗口——打开能看懂獭在等什么） */
function MatterItem({ matter, tickNow }: { matter: MatterDTO; tickNow: number }) {
  const badge = STATE_BADGE[matter.state] ?? { label: matter.state, className: 'bg-stone-100 text-stone-600' }
  // 只有 WAITING_PARTNER 是真正「等搭档拍板」；DONE_PENDING_CONFIRM 是交付收尾知会，不画警示框、不暗示需拍板
  const isPartnerPending = matter.state === 'WAITING_PARTNER'
  return (
    <div
      className={`rounded-lg border p-2 ${isPartnerPending ? 'border-amber-300 bg-amber-50/50' : 'border-stone-200'}`}
      data-testid="matter-item"
      data-state={matter.state}
    >
      <div className="flex items-start justify-between gap-2">
        {matter.state === 'DONE_PENDING_CONFIRM' ? (
          <div className="leading-snug">
            <span className="text-[12.5px] font-medium text-stone-800" data-testid="matter-dpc-headline">{dpcHeadline(matter)}</span>
            {/* 旧方案标题与交付结果标签不同时才补一行关联，避免重复 */}
            {matter.title.trim() !== (dpcResultLabel(matter) || '')
              && <div className="text-[10px] text-stone-400 mt-0.5">关联事项：{matter.title}</div>}
          </div>
        ) : (
          <span className="text-[12.5px] font-medium text-stone-800 leading-snug">{matter.title}</span>
        )}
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
      {matter.state === 'DONE_PENDING_CONFIRM' && (
        <div className="text-[10px] text-stone-400 mt-1.5 leading-relaxed" data-testid="matter-dpc-note">
          {/* waitingFor 已被主标题采用时省略该行防重复 */}
          {matter.waitingFor?.trim() !== (dpcResultLabel(matter) || '') && matter.waitingFor
            && <div>待确认：{matter.waitingFor}</div>}
          <div>仅确认已交付收尾（非批准新方案，确认后也不会开始下一步）。确认请到对话区回复；有异议请直接说明。</div>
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
