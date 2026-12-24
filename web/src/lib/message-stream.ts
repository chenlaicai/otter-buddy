import type { LocalMessage } from './mappers'
import { nowTs } from './utils'

/**
 * 消息流纯函数（统一渲染通道 + 轮询续看）。
 * 从 pages/conversation/index.tsx 提取，便于独立测试。
 */

/** 消息是否仍在生成中（刷新后用于轮询续看） */
export function isInFlight(m: LocalMessage): boolean {
  return m.st === 'otter' && (m.status === 'streaming' || m.status === 'speaking')
}

/** 消息是否处于终态（completed/failed/aborted 或 SSE 构造的终态消息） */
export function isTerminal(m: LocalMessage): boolean {
  return !isInFlight(m)
}

/** 按 id 更新或追加（轮询快照与 SSE 事件可能携带同一条消息，避免重复） */
export function upsertMessage(list: LocalMessage[], msg: LocalMessage): LocalMessage[] {
  const idx = list.findIndex(m => m.id === msg.id)
  if (idx === -1) return [...list, msg]
  const next = [...list]
  next[idx] = msg
  return next
}

/**
 * 计算带持久化序号新消息的插入下标（insertBySeq 与 insertCenteredByTs 共用定位规则）。
 * 区间 [start, end) 由两个边界决定：最后一个「序号不大于本条」的已持久化条目之后为 start，
 * 第一个「序号大于本条」的已持久化条目之前为 end——保证区间内只含无数字序号的投影项，
 * 已知持久化条目之间的相对顺序绝不被改变（实时列表与刷新后 REST 一致的不变量）。
 * 区间内再用时间戳决定相对无序号投影的位置：遇到时间戳严格更晚的投影就插在它前面
 * （同时间戳不触发），否则插在区间末尾（即下一个更大序号条目之前或列表尾部）。
 * 防御性钳位：调用方传入已损坏列表时 end 不小于 start。 */
function findSeqInsertIndex(list: LocalMessage[], msg: LocalMessage): number {
  let start = 0
  let end = list.length
  let lastLe = -1
  let firstGt = -1
  for (let i = 0; i < list.length; i++) {
    const m = list[i]!
    if (!m.id.startsWith('tmp-') && typeof m.seq === 'number') {
      if (m.seq <= msg.seq!) lastLe = i
      else if (firstGt === -1) firstGt = i
    }
  }
  if (lastLe >= 0) start = lastLe + 1
  if (firstGt >= 0) end = firstGt
  if (end < start) end = start
  for (let j = start; j < end; j++) {
    const m = list[j]!
    if (m.id.startsWith('err-') || !m.ts) continue
    if ((m.ts || '') > (msg.ts || '')) return j
  }
  return end
}

/**
 * 按 seq 有序插入进行中消息（append 位置必须等于服务端 sequence 时序）。
 * 规则：同 id 原位替换；带持久化序号的消息用共用定位规则——彼此严格按序号升序，
 * 无序号投影（tmp 乐观消息）只影响区间内位置；无序号新消息保持追加末尾。
 */
export function insertBySeq(list: LocalMessage[], msg: LocalMessage): LocalMessage[] {
  const idx = list.findIndex(m => m.id === msg.id)
  if (idx !== -1) {
    const next = [...list]
    next[idx] = msg
    return next
  }
  if (msg.seq == null) return [...list, msg]
  const pos = findSeqInsertIndex(list, msg)
  return [...list.slice(0, pos), msg, ...list.slice(pos)]
}

/** （delta 复核发现：初版修复死链）：abort 409（假行动中）按服务端
 *  真实终态收敛。匹配集 = 快照 ∪ 当前 in-flight：
 *  - 快照命中（请求前 in-flight）——覆盖已被乐观置为 'aborted' 的气泡。初版只匹配
 *    isInFlight(current)，而入口在发请求前已乐观置终态，409 回来时恒零匹配，
 *    服务端真实终态被静默丢弃（completed 显示成「已中断」、failed 掩盖成 '[中断]'）。
 *  - 当前仍 in-flight——请求期间迟到的同 invoke 气泡（409 = invoke 已终态，不会再有
 *    invoke.end 收敛它）。
 *  content：保留已流出内容；乐观置位写入的 '[中断]' 占位在终态非 aborted 时按真实
 *  终态换文案（与 invoke.end 处理器同款：completed→''、aborted→'[中断]'、failed→'[未完成]'） */
export function settleInvokeToTerminal(
  list: LocalMessage[],
  invokeId: string,
  terminal: 'completed' | 'failed' | 'aborted',
  before: LocalMessage[],
): LocalMessage[] {
  const beforeById = new Map(before.map(m => [m.id, m]))
  const fallback = terminal === 'completed' ? '' : terminal === 'aborted' ? '[中断]' : '[未完成]'
  return list.map(m => {
    if (m.invokeId !== invokeId) return m
    const prev = beforeById.get(m.id)
    const wasInFlight = prev != null && isInFlight(prev)
    if (!isInFlight(m) && !wasInFlight) return m
    const content = m.content === '[中断]' && terminal !== 'aborted' ? fallback : m.content || fallback
    return { ...m, status: terminal, content }
  })
}

/** delta（）：abort 失败（非 409）回滚乐观 aborted——
 *  仅回滚本次乐观置位的气泡：旧实现 status==='aborted' 误伤同 invokeId 的历史真实
 *  aborted 气泡，快照精确匹配本次乐观产物；回滚保留 content（乐观置时 m.content || '[中断]' 保留原内容，
 * 清空会丢弃已流出内容——不对称）。（复核建议 3）：状态恢复快照原值
 *  （streaming/speaking 都还原，不再硬编码 streaming——丢 speaking 快照态）。 */
export function rollbackOptimisticAbort(
  list: LocalMessage[],
  invokeId: string,
  before: LocalMessage[],
): LocalMessage[] {
  const beforeById = new Map(before.map(m => [m.id, m]))
  return list.map(m => {
    const prev = beforeById.get(m.id)
    if (!prev || m.invokeId !== invokeId || !isInFlight(prev) || m.status !== 'aborted') return m
    return { ...m, status: prev.status, content: m.content === '[中断]' ? prev.content : m.content }
  })
}

/** invoke 边界/yield/system 居中条目插入：
 *  - 新消息有持久化序号：从头扫描找插入点——
 *    a) 遇已持久化带序号条目（非乐观投影）：其序号更大则插到它前面（穿过中间任意
 *       无序号条目不截断比较，同毫秒/倒序到达的较小序号必排正确位置，与刷新后
 *       REST 顺序一致）；
 *    b) 遇无序号投影（乐观用户发言或无序号 invoke 边界）：其时间戳比本条更晚，
 *       则本条插到它前面——绝不越过尾部更晚的无序号投影追加到末尾，否则该投影
 *       随后原位确认成带序号条目时会插在本条之前，序列与刷新不一致；
 *    循环结束仍未命中才追加到末尾。
 *  - 新消息无序号：保留原 ts 回退插入（跳过无时间戳/err- 投影，乐观用户发言参与
 *    ts 比较——它刚发在列表尾，后续居中条目应插在其后）。
 *  幂等：同 id 原位替换（保留 prev 未被携带字段）。 */
export function insertCenteredByTs(list: LocalMessage[], msg: LocalMessage): LocalMessage[] {
  const idx = list.findIndex(m => m.id === msg.id)
  if (idx !== -1) {
    const next = [...list]
    // 同 id 原位替换保留 prev 未被新对象携带的字段（seq/handoffNote 等）——
    // live handler 逐字段增补时不整条覆盖既有投影
    const prev = list[idx]!
    next[idx] = { ...prev, ...msg, ts: msg.ts || prev.ts }
    return next
  }
  if (typeof msg.seq === 'number') {
    // 与 insertBySeq 共用定位：已知持久化条目相对顺序不变量在此统一保证
    const at = findSeqInsertIndex(list, msg)
    return [...list.slice(0, at), msg, ...list.slice(at)]
  }
  const ts = msg.ts || ''
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    // err- 投影条目越过；ts 为空的条目无时序语义，越过
    if (!m.ts || m.id.startsWith('err-')) continue
    if ((m.ts || '') <= ts) {
      return [...list.slice(0, i + 1), msg, ...list.slice(i + 1)]
    }
  }
  return [msg, ...list]
}

/**
 * 终态消息 upsert（第四轮检视 -1）：与已有投影合并保留字段。
 * MPA 新页面的 live 状态为空，终态事件（complete/failed/aborted）构造的消息缺
 * events/seq/ts 等字段，整体替换会抹掉 DTO 快照已加载的投影（工具调用链、消息时间、
 * 时序锚点）。调用方把能确定的字段放进 msg（ts 传空串表示未知），已有投影回退补齐。
 */
export function upsertTerminalMessage(list: LocalMessage[], msg: LocalMessage): LocalMessage[] {
  const existing = list.find(m => m.id === msg.id)
  if (!existing) return upsertMessage(list, { ...msg, ts: msg.ts || nowTs() })
  const merged: LocalMessage = {
    ...msg,
    si: msg.si || existing.si,
    sn: msg.sn ?? existing.sn,
    ts: msg.ts || existing.ts,
    seq: msg.seq ?? existing.seq,
    events: msg.events ?? existing.events,
    ctx: msg.ctx ?? existing.ctx,
    ctxMax: msg.ctxMax ?? existing.ctxMax,
    src: msg.src ?? existing.src,
  }
  return upsertMessage(list, merged)
}

/**
 * 需要向服务器定点拉取终态的进行中消息。
 * /after 增量游标是本地最后一条消息，结果严格在其之后——
 * 游标消息自身的 streaming→aborted/completed 状态迁移永远不在增量里，
 * 尤其 in-flight 恰好是最新消息时增量恒为空，定点拉取是唯一收敛路径。
 */
export function findStaleInFlight(list: LocalMessage[], newerIds: Set<string>): LocalMessage[] {
  return list.filter(m =>
    isInFlight(m) && !newerIds.has(m.id) && !m.id.startsWith('tmp-') && !m.id.startsWith('err-'))
}

/**
 * user entry 事件落列表（常驻 SSE 与 POST SSE 共用）：
 * - 真 entry 已存在时清理同内容残留 tmp（原实现在 id 命中时直接 return，导致先由快照/另一通道插入真 entry 后 tmp 永留成双气泡）
 * - 否则优先替换末尾同 content 的 tmp 乐观气泡，找不到再 append
 */
export function upsertUserEntryMessage(list: LocalMessage[], realMsg: LocalMessage): LocalMessage[] {
  if (list.some(m => m.id === realMsg.id)) {
    const next = list.filter(m => !(m.id.startsWith('tmp-') && m.st === 'user' && m.content === realMsg.content))
    return next.length === list.length ? list : next
  }
  const tmpIdx = [...list].reverse().findIndex(m =>
    m.id.startsWith('tmp-') && m.st === 'user' && m.content === realMsg.content)
  if (tmpIdx !== -1) {
    const idx = list.length - 1 - tmpIdx
    const tmpMsg = list[idx]!
    const realWithAtts = realMsg.atts ? realMsg : { ...realMsg, atts: tmpMsg.atts }
    const next = [...list]
    next[idx] = realWithAtts
    return next
  }
  return [...list, realMsg]
}

/**
 * 轮询快照与本地列表合并：
 * - 过期快照不回退本地已终态的消息（响应在 message.complete 之前发出、之后到达）
 * - 双方均进行中时，保留 events 更长的一方（appendEvent 持久化滞后于 SSE，快照 events 可能瞬态更少）
 * - 保留未上服务器或不在快照窗口内的本地消息：tmp-/err- 前缀消息、进行中消息
 *   （limit=100 窗口外的进行中消息若被丢弃会导致轮询停止、状态永不更新）
 * - tmp 乐观消息按 st/si/content 多重集匹配去重（F6：连发两条相同内容不误判）
 * - 窗口外的终态消息允许被丢弃（与整页重载的窗口语义一致）
 */
export function mergeMessages(current: LocalMessage[], snapshot: LocalMessage[]): LocalMessage[] {
  const currentById = new Map(current.map(m => [m.id, m]))
  const snapshotIds = new Set(snapshot.map(m => m.id))
  const merged = snapshot.map(sm => {
    const local = currentById.get(sm.id)
    if (local && isTerminal(local) && isInFlight(sm)) return local
    if (local && isInFlight(local) && isInFlight(sm) && (local.events?.length ?? 0) > (sm.events?.length ?? 0)) {
      return { ...sm, events: local.events }
    }
    // The server writes a reply edge once, atomically with this entry. A stale
    // snapshot missing the field cannot undo the same entry’s realtime edge.
    return !sm.replyOrigin && local?.replyOrigin ? { ...sm, replyOrigin: local.replyOrigin } : sm
  })
  /** 多重集匹配：快照中每有一条等价消息只抵消一条 tmp */
  // user 消息的 si 匹配键忽略发送者 ID：乐观 tmp 硬编码 si='user'，而确认卡（card-confirmations）
  // 等后端链路写入的真实 senderId 是登录 userId（如 'owner'）——按 si 匹配会让 tmp 永不被抵消。
  // 多重集计数仍防「连发两条同内容」误消。
  const dedupeKey = (m: LocalMessage) => `${m.st}|${m.st === 'user' ? '' : m.si}|${m.content}`
  const snapshotCounts = new Map<string, number>()
  for (const sm of snapshot) {
    const key = dedupeKey(sm)
    snapshotCounts.set(key, (snapshotCounts.get(key) ?? 0) + 1)
  }
  const persisted = (tmp: LocalMessage): boolean => {
    const key = dedupeKey(tmp)
    const count = snapshotCounts.get(key) ?? 0
    if (count === 0) return false
    snapshotCounts.set(key, count - 1)
    return true
  }
  const isLocalOnly = (m: LocalMessage) =>
    (m.id.startsWith('tmp-') && !persisted(m)) || m.id.startsWith('err-') || isInFlight(m)
  return [...merged, ...current.filter(m => !snapshotIds.has(m.id) && isLocalOnly(m))]
}
