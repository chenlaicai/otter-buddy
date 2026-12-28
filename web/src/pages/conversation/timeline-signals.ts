import type { FoldedStepDTO } from '@contract/api'
import type { LocalLinkedResource, LocalMessage, LocalOtter, YieldPartnerPresentation } from '../../lib/mappers'
import { classifyYieldPartner, deriveEntryType } from '../../lib/mappers'

/** 上下缘轻量信号注记（无胶囊、无气泡，直接挂在发言上下文旁） */
export interface SignalNoteData {
  key: string
  /** 触发该注记的原始边界条目 id（供定位回查） */
  sourceEntryId?: string
  direction: 'up' | 'down'
  lead: string
  actor?: string
  actorTone?: 'amber' | 'normal'
  tail?: string
  /** 引号摘要（不带「」括号，由渲染层包裹） */
  quote?: string
  /** 显示「在右下角悬浮台处理 →」入口 */
  openDock?: boolean
  /** 交给搭档的交棒：保留完整说明与中性指引（不替人断言「无需操作」） */
  partnerView?: YieldPartnerPresentation
}

export interface TimelineRowView {
  key: string
  kind: 'message' | 'orphan-yield' | 'orphan-signal'
  message: LocalMessage
  /** 宿主消息 id + 挂到本条下的边界条目 id，写入 data-linked-entry-ids 供定位兜底 */
  linkedEntryIds: string[]
  upNotes: SignalNoteData[]
  downNotes: SignalNoteData[]
  toolSteps: FoldedStepDTO[]
  artifacts: LocalLinkedResource[]
}

interface MutableRow extends TimelineRowView {
  srcIndex: number
}

const INLINE_ARTIFACT_TYPES = new Set(['pr', 'file', 'fact', 'game'])

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean
}

function tsMs(ts: string | undefined): number {
  if (!ts) return 0
  const n = Date.parse(ts)
  return Number.isFinite(n) ? n : 0
}

/**
 * 把 invoke 边界 / yield 胶囊和散落居中产物卡投影为「挂接在发言旁的上下缘注记、工具折叠与轻量产物条」。
 * 纯函数、同输入同输出；不修改原消息对象，不依赖后端新增字段。
 */
export function buildTimelineProjection(
  messages: LocalMessage[],
  otters: LocalOtter[],
  userName?: string,
  linkedResources?: LocalLinkedResource[],
): TimelineRowView[] {
  const partnerName = userName?.trim() || '搭档'
  const kindOf = (m: LocalMessage) => deriveEntryType(m)
  const entryKindById = new Map<string, ReturnType<typeof deriveEntryType>>()
  for (const m of messages) entryKindById.set(m.id, kindOf(m))

  // 可见性用「黑名单抑制边界」而非类型白名单：历史数据或调用方可能带 entryType='message'
  // 等非边界值（deriveEntryType 原样透传），按 st 与边界类型判定，避免误隐藏正文。
  const isVisible = (m: LocalMessage) => {
    const t = kindOf(m)
    return t !== 'invoke_start' && t !== 'invoke_end' && t !== 'yield'
  }
  // 参与上下文配对的「发言」必须是可见的非 system 消息（被隐藏的边界条目不抢占前置/后继位置）
  const isSpeech = (m: LocalMessage) => isVisible(m) && m.st !== 'system'

  const resolveTargetName = (t: string) => {
    if (t === 'user') return partnerName
    return otters.find(o => o.id === t)?.name ?? t
  }
  const senderNameOf = (m: LocalMessage): string => {
    if (m.st === 'user') {
      return (m.sn || '').trim() || (m.src === 'feishu' ? '飞书成员' : '') || userName?.trim() || '我'
    }
    return m.sn || otters.find(o => o.id === m.si)?.name || m.si || '獭'
  }

  const rowsByIndex = new Map<number, MutableRow>()
  for (let i = 0; i < messages.length; i++) {
    if (isVisible(messages[i])) {
      rowsByIndex.set(i, {
        key: messages[i].id,
        kind: 'message',
        message: messages[i],
        srcIndex: i,
        linkedEntryIds: [messages[i].id],
        upNotes: [],
        downNotes: [],
        toolSteps: [],
        artifacts: [],
      })
    }
  }

  const linkEntry = (row: MutableRow, entryId: string) => {
    if (!row.linkedEntryIds.includes(entryId)) row.linkedEntryIds.push(entryId)
  }

  const findPrevRow = (beforeIdx: number, pred: (m: LocalMessage) => boolean = isSpeech): MutableRow | undefined => {
    for (let i = beforeIdx - 1; i >= 0; i--) {
      const r = rowsByIndex.get(i)
      if (r && pred(r.message)) return r
    }
    return undefined
  }
  const findPrevSpeechIndex = (beforeIdx: number, pred: (m: LocalMessage) => boolean = isSpeech): number => {
    for (let i = beforeIdx - 1; i >= 0; i--) {
      if (isSpeech(messages[i]) && pred(messages[i])) return i
    }
    return -1
  }
  const findNextSpeechIndex = (afterIdx: number, pred: (m: LocalMessage) => boolean): number => {
    for (let j = afterIdx + 1; j < messages.length; j++) {
      const t = kindOf(messages[j])
      if (t === 'yield') return -1
      if (isSpeech(messages[j]) && pred(messages[j])) return j
    }
    return -1
  }

  const orphanRows = new Map<number, MutableRow>()

  // 1. yield 条目：转成宿主发言下方的 down 注记 + 被交棒方下一条发言上方的 up 注记
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (kindOf(m) !== 'yield') continue
    const targets = m.yieldTargets ?? []
    const hasUser = targets.includes('user')
    const otterTargets = targets.filter(t => t !== 'user')
    const mappedOtterTargets = otterTargets.map(resolveTargetName)
    const fromName = m.sn || otters.find(o => o.id === m.si)?.name || m.si || '獭'

    // 宿主：优先本条 yield 发送者自己的上一句发言，其次上一句任意发言，都没有则降级为独立轻注记行
    let host = findPrevRow(i, p => p.st === 'otter' && (!!m.si && p.si === m.si))
    if (!host && m.sn) host = findPrevRow(i, p => p.st === 'otter' && senderNameOf(p) === m.sn)
    if (!host) host = findPrevRow(i)

    let note: SignalNoteData
    if (hasUser) {
      note = {
        key: m.id,
        sourceEntryId: m.id,
        direction: 'down',
        lead: m.expectsPartnerDecision ? '→ 交给 ' : '→ 交棒给',
        actor: partnerName,
        tail: m.expectsPartnerDecision ? ' · 请你拍板' : '',
        actorTone: m.expectsPartnerDecision ? 'amber' : 'normal',
        openDock: true,
        partnerView: classifyYieldPartner(m),
      }
    } else {
      note = {
        key: m.id,
        sourceEntryId: m.id,
        direction: 'down',
        lead: '→ 交棒给 ',
        actor: mappedOtterTargets.length ? mappedOtterTargets.join('、') : '…',
        quote: m.handoffNote?.trim() ? truncate(m.handoffNote, 36) : undefined,
      }
    }

    if (host) {
      host.downNotes.push(note)
      linkEntry(host, m.id)
    } else {
      orphanRows.set(i, {
        key: m.id,
        kind: 'orphan-yield',
        message: m,
        srcIndex: i,
        linkedEntryIds: [m.id],
        upNotes: [],
        downNotes: [note],
        toolSteps: [],
        artifacts: [],
      })
    }

    // 獭间交棒的承接注记：交给下一个匹配目标獭的发言（遇到下一条 yield 则停止寻找）
    if (otterTargets.length > 0) {
      const nextIdx = findNextSpeechIndex(i, p =>
        otterTargets.includes(p.si) ||
        (!!p.sn && mappedOtterTargets.includes(p.sn)) ||
        mappedOtterTargets.includes(senderNameOf(p)))
      if (nextIdx >= 0) {
        const upHost = rowsByIndex.get(nextIdx)
        if (upHost && !upHost.upNotes.some(n => n.actor === fromName && n.tail === ' 的交棒信号')) {
          upHost.upNotes.push({
            key: `up-${m.id}`,
            sourceEntryId: m.id,
            direction: 'up',
            lead: '↳ 承接自 ',
            actor: fromName,
            tail: ' 的交棒信号',
            quote: m.handoffNote?.trim() ? truncate(m.handoffNote, 24) : undefined,
          })
        }
      }
    }
  }

  // 2. user 消息自身的信号目标（发言石目标）+ 后续獭发言的「承接自消息信号」
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.st !== 'user') continue
    const row = rowsByIndex.get(i)
    if (row && m.yieldTargets && m.yieldTargets.length > 0) {
      row.downNotes.push({
        key: `user-target-${m.id}`,
        sourceEntryId: m.id,
        direction: 'down',
        lead: '→ 信号发给 ',
        actor: m.yieldTargets.map(resolveTargetName).join(' / '),
      })
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.st !== 'otter' || !isVisible(m)) continue
    const row = rowsByIndex.get(i)
    if (!row || row.upNotes.length > 0) continue
    const prevSpeechIdx = findPrevSpeechIndex(i)
    if (prevSpeechIdx < 0) continue
    const prevMsg = messages[prevSpeechIdx]
    if (prevMsg.st !== 'user') continue
    const rawText = (prevMsg.content || '').trim().replace(/\s+/g, ' ')
    row.upNotes.push({
      key: `from-user-${prevMsg.id}`,
      sourceEntryId: prevMsg.id,
      direction: 'up',
      lead: '↳ 承接自 ',
      actor: senderNameOf(prevMsg),
      tail: ' 的消息信号',
      quote: rawText && rawText.length <= 24 ? rawText : undefined,
    })
  }

  // 3. invoke_end 休息注记：未伴随交棒 yield 的收尾 → 「○ 转入休息 · 等待下一次信号」
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (kindOf(m) !== 'invoke_end') continue
    const speakerName = m.sn || ''
    const statusTail = m.invokeStatus === 'failed' ? ' · 行动失败' : m.invokeStatus === 'aborted' ? ' · 被中断' : ' · 等待下一次信号'
    const restNote: SignalNoteData = {
      key: `rest-${m.id}`,
      sourceEntryId: m.id,
      direction: 'down',
      lead: '○ 转入休息',
      tail: statusTail,
    }
    const prevSpeechIdx = findPrevSpeechIndex(i, p => !speakerName || senderNameOf(p) === speakerName)
    const host = prevSpeechIdx >= 0 ? rowsByIndex.get(prevSpeechIdx) : undefined
    if (!host) {
      // 窗口内没有可挂靠的前置发言（如窗口刚切入/纯失败终态）：保留为独立轻注记行，不静默丢终态
      orphanRows.set(i, {
        key: m.id,
        kind: 'orphan-signal',
        message: m,
        srcIndex: i,
        linkedEntryIds: [m.id],
        upNotes: [],
        downNotes: [restNote],
        toolSteps: [],
        artifacts: [],
      })
      continue
    }
    // 同一发言下已经挂有交棒或休息注记则不重复叠加
    if (host.downNotes.some(n => n.key.startsWith('rest-') || (n.sourceEntryId && entryKindById.get(n.sourceEntryId) === 'yield'))) continue
    host.downNotes.push(restNote)
    linkEntry(host, m.id)
  }

  // 4. 工具调用折叠步：按 invokeId 归并去重（includeEvents 会把同一 invoke 的 events 投到多个条目），挂到该 invoke 最后一句发言底部
  const stepsByInvoke = new Map<string, { steps: FoldedStepDTO[]; anchorIdx: number; invokeId?: string; firstSpeakIdx: number }>()
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!m.foldedEvents || m.foldedEvents.length === 0) continue
    const key = m.invokeId || `msg-${m.id}`
    const existing = stepsByInvoke.get(key)
    if (existing) continue // 同 invokeId 的投影内容相同，取首次携带者即可
    stepsByInvoke.set(key, {
      steps: m.foldedEvents,
      anchorIdx: i,
      invokeId: m.invokeId,
      firstSpeakIdx: m.st === 'otter' && isVisible(m) ? i : -1,
    })
  }
  for (const [, group] of stepsByInvoke) {
    let targetIdx = group.firstSpeakIdx
    if (group.invokeId) {
      for (let j = 0; j < messages.length; j++) {
        if (isSpeech(messages[j]) && messages[j].st === 'otter' && messages[j].invokeId === group.invokeId) targetIdx = j
      }
    }
    let host = targetIdx >= 0 ? rowsByIndex.get(targetIdx) : undefined
    if (!host) host = findPrevRow(group.anchorIdx + 1)
    if (host) host.toolSteps.push(...group.steps)
  }

  // 5. 产物轻量内联条：挂到提及该产物的发言下（URL 或标题匹配），无提及则挂到诞生时刻最近的上一句发言
  const windowFloor = messages.length ? messages[0].ts : ''
  const artifacts = (linkedResources ?? [])
    .filter(r => INLINE_ARTIFACT_TYPES.has(r.type) && r.status === 'active')
    .filter(r => (r.createdAt ?? '') >= windowFloor)
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id))

  for (const r of artifacts) {
    let bestHost: MutableRow | undefined
    let bestScore = Number.POSITIVE_INFINITY
    const rMs = tsMs(r.createdAt)
    const urlNeedle = r.url && r.url.trim().length > 0 ? r.url.trim() : null
    const titleNeedle = r.title && r.title.trim().length >= 6 ? r.title.trim() : null
    for (const row of rowsByIndex.values()) {
      if (row.message.st === 'system') continue
      const body = row.message.content || ''
      const matched = (urlNeedle && body.includes(urlNeedle)) || (titleNeedle && body.includes(titleNeedle))
      if (!matched) continue
      const score = Math.abs(tsMs(row.message.ts) - rMs) + (row.message.ts > (r.createdAt ?? '') ? 1 : 0)
      if (score < bestScore) { bestScore = score; bestHost = row }
    }
    if (!bestHost) {
      for (const row of rowsByIndex.values()) {
        if (row.message.st === 'system') continue
        if ((row.message.ts || '') <= (r.createdAt ?? '')) bestHost = row
      }
      if (!bestHost) {
        for (const row of rowsByIndex.values()) {
          if (row.message.st !== 'system') { bestHost = row; break }
        }
      }
    }
    if (bestHost && !bestHost.artifacts.some(a => a.id === r.id)) bestHost.artifacts.push(r)
  }

  const ordered: TimelineRowView[] = []
  for (let i = 0; i < messages.length; i++) {
    const r = rowsByIndex.get(i)
    if (r) ordered.push(r)
    const orphan = orphanRows.get(i)
    if (orphan) ordered.push(orphan)
  }
  return ordered
}
