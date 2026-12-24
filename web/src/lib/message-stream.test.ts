import { describe, it, expect } from 'vitest'
import type { LocalMessage } from './mappers'
import { isInFlight, isTerminal, upsertMessage, upsertUserEntryMessage, insertBySeq, mergeMessages, findStaleInFlight, upsertTerminalMessage, insertCenteredByTs, settleInvokeToTerminal, rollbackOptimisticAbort } from './message-stream'

function msg(overrides: Partial<LocalMessage> = {}): LocalMessage {
  return {
    id: 'm1', st: 'otter', si: 'otter-1', content: 'hello',
    status: 'completed', ts: '2026-07-24T00:00:00Z', dur: null,
    ...overrides,
  }
}

describe('isInFlight / isTerminal', () => {
  it('streaming/speaking 的 otter 消息为进行中', () => {
    expect(isInFlight(msg({ status: 'streaming' }))).toBe(true)
    expect(isInFlight(msg({ status: 'speaking' }))).toBe(true)
    expect(isInFlight(msg({ status: 'completed' }))).toBe(false)
    expect(isInFlight(msg({ status: 'failed' }))).toBe(false)
    expect(isInFlight(msg({ status: 'aborted' }))).toBe(false)
  })

  it('user/system 消息即使 status 异常也不算进行中', () => {
    expect(isInFlight(msg({ st: 'user', si: 'user', status: 'streaming' }))).toBe(false)
  })

  it('status 缺失（SSE 构造）视同终态', () => {
    expect(isInFlight(msg({ status: undefined }))).toBe(false)
    expect(isTerminal(msg({ status: undefined }))).toBe(true)
  })
})

describe('upsertMessage', () => {
  it('同 id 原位替换，保持位置', () => {
    const list = [msg({ id: 'a' }), msg({ id: 'b', status: 'streaming' }), msg({ id: 'c' })]
    const next = upsertMessage(list, msg({ id: 'b', status: 'completed', content: 'done' }))
    expect(next.map(m => m.id)).toEqual(['a', 'b', 'c'])
    expect(next[1].content).toBe('done')
  })

  it('不存在则追加到末尾', () => {
    const next = upsertMessage([msg({ id: 'a' })], msg({ id: 'b' }))
    expect(next.map(m => m.id)).toEqual(['a', 'b'])
  })
})

describe('insertBySeq（M5：按服务端 sequence 插入）', () => {
  it('插到第一个 seq 更大的消息之前', () => {
    const list = [msg({ id: 'a', seq: 1 }), msg({ id: 'c', seq: 5 })]
    const next = insertBySeq(list, msg({ id: 'b', seq: 3, status: 'streaming' }))
    expect(next.map(m => m.id)).toEqual(['a', 'b', 'c'])
  })

  it('并发 otter start 乱序到达时按 seq 归位', () => {
    let list = [msg({ id: 'u', st: 'user', si: 'user', seq: 1 })]
    /** seq=3 的 otter B 先到，seq=2 的 otter A 后到 */
    list = insertBySeq(list, msg({ id: 'b', seq: 3, status: 'streaming' }))
    list = insertBySeq(list, msg({ id: 'a', seq: 2, status: 'streaming' }))
    expect(list.map(m => m.id)).toEqual(['u', 'a', 'b'])
  })

  it('无 seq 的 tmp 消息不参与比较，新消息插到其前（若有更大 seq 的真实消息）', () => {
    const list = [msg({ id: 'a', seq: 1 }), msg({ id: 'tmp-1', st: 'user', si: 'user' })]
    const next = insertBySeq(list, msg({ id: 'b', seq: 2, status: 'streaming' }))
    expect(next.map(m => m.id)).toEqual(['a', 'tmp-1', 'b'])
  })

  it('同 id 原位替换（轮询快照已带入的占位消息）', () => {
    const list = [msg({ id: 'a', seq: 1 }), msg({ id: 'b', seq: 2, status: 'streaming' })]
    const next = insertBySeq(list, msg({ id: 'b', seq: 2, status: 'streaming', content: 'x' }))
    expect(next.map(m => m.id)).toEqual(['a', 'b'])
    expect(next).toHaveLength(2)
  })

  it('msg 无 seq 时追加到末尾', () => {
    const next = insertBySeq([msg({ id: 'a', seq: 1 })], msg({ id: 'b' }))
    expect(next.map(m => m.id)).toEqual(['a', 'b'])
  })
})

describe('mergeMessages', () => {
  it('does not erase an immutable realtime reply edge with a stale snapshot of the same entry', () => {
    const live = msg({ id: 'a', status: 'completed', replyOrigin: {entryId: 'source', kind: 'declared_reply'} })
    const stale = msg({ id: 'a', status: 'completed' })
    expect(mergeMessages([live], [stale])[0].replyOrigin).toEqual(live.replyOrigin)
    expect(mergeMessages([live], [{ ...stale, id: 'different' }])[0].replyOrigin).toBeUndefined()
  })
  it('过期快照不回退本地已终态的消息（M1）', () => {
    const current = [msg({ id: 'a', status: 'completed', content: '本地已完成' })]
    const snapshot = [msg({ id: 'a', status: 'streaming', content: '' })]
    const next = mergeMessages(current, snapshot)
    expect(next[0].status).toBe('completed')
    expect(next[0].content).toBe('本地已完成')
  })

  it('本地进行中 + 快照终态 → 采用快照', () => {
    const current = [msg({ id: 'a', status: 'streaming', content: '' })]
    const snapshot = [msg({ id: 'a', status: 'completed', content: '服务端完成' })]
    const next = mergeMessages(current, snapshot)
    expect(next[0].status).toBe('completed')
    expect(next[0].content).toBe('服务端完成')
  })

  it('双方进行中时保留 events 更长的一方（M7）', () => {
    const evts = (n: number) => Array.from({ length: n }, (_, i) => ({ ts: '2026-07-24T00:00:00Z', eventType: 'assistant_text', payload: { i } }))
    const current = [msg({ id: 'a', status: 'streaming', events: evts(5) })]
    const snapshot = [msg({ id: 'a', status: 'streaming', events: evts(3) })]
    expect(mergeMessages(current, snapshot)[0].events).toHaveLength(5)
    expect(mergeMessages(snapshot, current)[0].events).toHaveLength(5)
  })

  it('保留快照窗口外的进行中消息（F2a），丢弃窗口外的终态消息', () => {
    const current = [
      msg({ id: 'old-inflight', status: 'streaming', content: '' }),
      msg({ id: 'old-done', status: 'completed' }),
    ]
    const snapshot = [msg({ id: 'new', seq: 200 })]
    const next = mergeMessages(current, snapshot)
    expect(next.map(m => m.id)).toEqual(['new', 'old-inflight'])
  })

  it('tmp 消息在快照有等价内容时被丢弃（N1），多重集匹配不误判重复内容（F6）', () => {
    const tmp1 = msg({ id: 'tmp-1', st: 'user', si: 'user', content: '继续' })
    const tmp2 = msg({ id: 'tmp-2', st: 'user', si: 'user', content: '继续' })
    /** 快照只有一条"继续"（第一条已上服务器），第二条 tmp 必须保留 */
    const snapshot = [msg({ id: 'real-1', st: 'user', si: 'user', content: '继续', seq: 10 })]
    const next = mergeMessages([tmp1, tmp2], snapshot)
    expect(next.map(m => m.id)).toEqual(['real-1', 'tmp-2'])
  })

  it('err- 前缀的本地错误消息被保留（N7）', () => {
    const current = [msg({ id: 'err-abc', status: 'failed', content: '[错误] x' })]
    const snapshot = [msg({ id: 'a', seq: 1 })]
    expect(mergeMessages(current, snapshot).map(m => m.id)).toEqual(['a', 'err-abc'])
  })
})

describe('findStaleInFlight（F20260805abpp：/after 增量不含游标消息自身的状态迁移）', () => {
  it('in-flight 恰好是最新消息（增量恒为空）时必须被挑出定点拉取', () => {
    const list = [msg({ id: 'a', seq: 1 }), msg({ id: 'b', seq: 2, status: 'streaming' })]
    const stale = findStaleInFlight(list, new Set())
    expect(stale.map(m => m.id)).toEqual(['b'])
  })

  it('终态消息、tmp/err 本地消息、已在增量中的消息都被排除', () => {
    const list = [
      msg({ id: 'done', status: 'completed' }),
      msg({ id: 'aborted', status: 'aborted' }),
      /** tmp/err 前缀即使状态像 in-flight 也必须排除（本地乐观消息无服务器对应物） */
      msg({ id: 'tmp-x', status: 'streaming', content: '' }),
      msg({ id: 'err-x', status: 'streaming', content: '' }),
      msg({ id: 'fresh', status: 'streaming' }),
    ]
    const stale = findStaleInFlight(list, new Set(['fresh']))
    expect(stale).toEqual([])
  })

  it('speaking 状态同样视为 in-flight 需定点拉取', () => {
    const list = [msg({ id: 's', status: 'speaking' })]
    expect(findStaleInFlight(list, new Set()).map(m => m.id)).toEqual(['s'])
  })

  it('user 消息不视为 in-flight，即使 status 异常', () => {
    const list = [msg({ id: 'u', st: 'user', si: 'user', status: 'streaming' })]
    expect(findStaleInFlight(list, new Set())).toEqual([])
  })
})

describe('upsertTerminalMessage（F20260805abpp 第四轮检视 S4-1：终态事件不得降级已有投影）', () => {
  const evts = (n: number) => Array.from({ length: n }, (_, i) => ({ ts: '2026-08-05T00:00:00Z', eventType: 'assistant_toolcall', payload: { i } }))

  it('incoming 缺 events/seq/ts 时保留已有投影字段（MPA 新页面 live 状态为空）', () => {
    const existing = msg({ id: 'a', status: 'streaming', seq: 7, ts: '2026-08-05T01:00:00Z', events: evts(3), ctx: 100 })
    const incoming = msg({ id: 'a', status: 'aborted', ts: '', seq: undefined, events: undefined, ctx: undefined, ctxMax: undefined })
    const next = upsertTerminalMessage([existing], incoming)
    expect(next[0].status).toBe('aborted')
    expect(next[0].events).toHaveLength(3)
    expect(next[0].seq).toBe(7)
    expect(next[0].ts).toBe('2026-08-05T01:00:00Z')
    expect(next[0].ctx).toBe(100)
  })

  it('incoming 携带的字段优先（complete 事件的 ctx 不被旧占位覆盖）', () => {
    const existing = msg({ id: 'a', status: 'streaming', seq: 7, ts: '2026-08-05T01:00:00Z', events: evts(1) })
    const incoming = msg({ id: 'a', status: 'completed', ts: '', events: evts(5), ctx: 999, ctxMax: 1000 })
    const next = upsertTerminalMessage([existing], incoming)
    expect(next[0].events).toHaveLength(5)
    expect(next[0].ctx).toBe(999)
    expect(next[0].seq).toBe(7)
    expect(next[0].ts).toBe('2026-08-05T01:00:00Z')
  })

  it('消息不存在时直接插入并补 ts', () => {
    const next = upsertTerminalMessage([], msg({ id: 'x', status: 'completed', ts: '' }))
    expect(next).toHaveLength(1)
    expect(next[0].ts).not.toBe('')
  })
})

/** invoke 边界/yield 居中条目插入（无 seq，按 ts 时序） */
describe('insertCenteredByTs', () => {
  const base = [
    msg({ id: 'm1', ts: '2026-09-10T06:00:00Z', seq: 1 }),
    msg({ id: 'm2', ts: '2026-09-10T06:00:10Z', seq: 2 }),
  ]
  it('插到最后一条真实条目之后（ts 为空的 tmp 越过，与历史行为兼容）', () => {
    const withTmp = [...base, msg({ id: 'tmp-1', ts: '', seq: undefined })]
    const next = insertCenteredByTs(withTmp, msg({ id: 'b1', ts: '2026-09-10T06:00:20Z', entryType: 'invoke_start' }))
    expect(next.map(m => m.id)).toEqual(['m1', 'm2', 'b1', 'tmp-1'])
  })
  it('F20260913ctlv 实测修复：有 ts 的乐观 tmp 参与比较——后到的 invoke_start 排在用户发言之后', () => {
    const withTmp = [...base, msg({ id: 'tmp-1', ts: '2026-09-10T06:00:15Z', seq: undefined })]
    const next = insertCenteredByTs(withTmp, msg({ id: 'b1', ts: '2026-09-10T06:00:20Z', entryType: 'invoke_start' }))
    expect(next.map(m => m.id)).toEqual(['m1', 'm2', 'tmp-1', 'b1'])
  })
  it('同 id 幂等替换', () => {
    const once = insertCenteredByTs(base, msg({ id: 'b1', ts: '2026-09-10T06:00:20Z' }))
    const twice = insertCenteredByTs(once, msg({ id: 'b1', ts: '2026-09-10T06:00:20Z', content: 'v2' }))
    expect(twice.filter(m => m.id === 'b1')).toHaveLength(1)
    expect(twice.find(m => m.id === 'b1')?.content).toBe('v2')
  })
  it('D4 反证（reviewer 探针）：同毫秒延迟插入按持久化 seq 定序——11 在先，延迟到的 10 插其前', () => {
    const T = '2026-09-10T06:00:00.000Z'
    let l = insertCenteredByTs([], msg({ id: 'm11', ts: T, seq: 11, entryType: 'yield' }))
    l = insertCenteredByTs(l, msg({ id: 'm10', ts: T, seq: 10, entryType: 'yield' }))
    expect(l.map(m => m.id)).toEqual(['m10', 'm11'])
    l = insertCenteredByTs(l, msg({ id: 'm12', ts: T, seq: 12, entryType: 'yield' }))
    expect(l.map(m => m.id)).toEqual(['m10', 'm11', 'm12'])
  })

  it('混合有/无序号不短路：迟到的较小序号消息穿过无序号条目排到正确位置', () => {
    const T = '2026-09-10T06:00:00.000Z'
    let l = insertCenteredByTs([], msg({ id: 'm11', ts: T, seq: 11, entryType: 'yield' }))
    // 无 seq 的 invoke 边界条目夹在中间
    l = insertCenteredByTs(l, msg({ id: 'inv1', ts: T, entryType: 'invoke_start' }))
    l = insertCenteredByTs(l, msg({ id: 'm10', ts: T, seq: 10, entryType: 'yield' }))
    // 关键断言：较早序号的消息排在较晚序号之前（中间的无 seq 条目不截断比较）
    expect(l.findIndex(m => m.id === 'm10')).toBeLessThan(l.findIndex(m => m.id === 'm11'))
    // 再来的更大序号排在 m11 之后
    l = insertCenteredByTs(l, msg({ id: 'm12', ts: T, seq: 12, entryType: 'yield' }))
    expect(l.findIndex(m => m.id === 'm11')).toBeLessThan(l.findIndex(m => m.id === 'm12'))
  })

  it('精确探针：尾部无序号乐观发言时间戳更晚时，迟到的序号交棒不越过它追加——随后投影确认序列与刷新一致', () => {
    const t10 = '2026-09-10T06:00:10.000Z'
    const t20 = '2026-09-10T06:00:20.000Z'
    const t30 = '2026-09-10T06:00:30.000Z'
    let l = insertCenteredByTs([], msg({ id: 'report', ts: t10, seq: 9, entryType: 'speak' }))
    l = insertCenteredByTs(l, msg({ id: 'tmp-user', ts: t30, entryType: 'user' }))
    l = insertCenteredByTs(l, msg({ id: 'yield10', ts: t20, seq: 10, entryType: 'yield' }))
    // 交棒插在乐观发言之前，而不是被追加到末尾
    expect(l.map(m => m.id)).toEqual(['report', 'yield10', 'tmp-user'])
    // 乐观发言随后原位确认为带序号条目：序列与刷新按序号排序一致
    l = insertCenteredByTs(l, msg({ id: 'tmp-user', ts: t30, seq: 11, entryType: 'user' }))
    expect(l.map(m => m.seq)).toEqual([9, 10, 11])
  })

  it('变体：尾部无序号 invoke 边界时间戳更晚时，迟到的序号交棒排在它之前', () => {
    const t10 = '2026-09-10T06:00:10.000Z'
    const t20 = '2026-09-10T06:00:20.000Z'
    const t30 = '2026-09-10T06:00:30.000Z'
    let l = insertCenteredByTs([], msg({ id: 'report', ts: t10, seq: 9, entryType: 'speak' }))
    l = insertCenteredByTs(l, msg({ id: 'inv', ts: t30, entryType: 'invoke_start' }))
    l = insertCenteredByTs(l, msg({ id: 'yield10', ts: t20, seq: 10, entryType: 'yield' }))
    expect(l.map(m => m.id)).toEqual(['report', 'yield10', 'inv'])
  })

  it('完整时序链：无序号 invoke 边界夹在两个已确认序号之间，迟到的中间序号交棒严格按序号落位', () => {
    const t10 = '2026-12-24T08:00:10.000Z'
    const t105 = '2026-12-24T08:00:10.500Z'
    const t20 = '2026-12-24T08:00:20.000Z'
    const t30 = '2026-12-24T08:00:30.000Z'
    const t40 = '2026-12-24T08:00:40.000Z'
    let l = insertBySeq([], msg({ id: 'r8', ts: t10, seq: 8, entryType: 'speak' }))
    l = insertCenteredByTs(l, msg({ id: 'inv-1', ts: t30, entryType: 'invoke_start' }))
    l = insertBySeq(l, msg({ id: 'r9', ts: t105, seq: 9, entryType: 'speak' }))
    l = insertBySeq(l, msg({ id: 'r11', ts: t40, seq: 11, entryType: 'speak' }))
    l = insertCenteredByTs(l, msg({ id: 'yield10', ts: t20, seq: 10, entryType: 'yield' }))
    // 所有带序号元素严格升序，交棒落在它指向的报告之后、更大序号之前
    expect(l.filter(m => typeof m.seq === 'number').map(m => m.seq)).toEqual([8, 9, 10, 11])
    expect(l.findIndex(m => m.id === 'yield10')).toBeGreaterThan(l.findIndex(m => m.id === 'r9'))
    expect(l.findIndex(m => m.id === 'yield10')).toBeLessThan(l.findIndex(m => m.id === 'r11'))
  })

  it('交叉变体：列表中部夹无序号项时插入中间序号，已知序号相对顺序恒不变', () => {
    const T = '2026-12-24T08:00:00.000Z'
    const tLater = '2026-12-24T08:00:50.000Z'
    // 先构造 [8, 无seq项(更晚), 9, 11]
    let l = insertBySeq([], msg({ id: 'r8', ts: T, seq: 8, entryType: 'speak' }))
    l = insertBySeq(l, msg({ id: 'r9', ts: T, seq: 9, entryType: 'speak' }))
    l = insertBySeq(l, msg({ id: 'r11', ts: T, seq: 11, entryType: 'speak' }))
    l = insertCenteredByTs(l, msg({ id: 'inv-1', ts: tLater, entryType: 'invoke_start' }))
    l = insertCenteredByTs(l, msg({ id: 'yield10', ts: tLater, seq: 10, entryType: 'yield' }))
    expect(l.filter(m => typeof m.seq === 'number').map(m => m.seq)).toEqual([8, 9, 10, 11])
    // 另一种构造顺序（invoke 边界在 8 与 9 之间进入）结果一致
    let l2 = insertBySeq([], msg({ id: 'r8b', ts: T, seq: 8, entryType: 'speak' }))
    l2 = insertCenteredByTs(l2, msg({ id: 'inv-2', ts: tLater, entryType: 'invoke_start' }))
    l2 = insertBySeq(l2, msg({ id: 'r9b', ts: T, seq: 9, entryType: 'speak' }))
    l2 = insertBySeq(l2, msg({ id: 'r11b', ts: T, seq: 11, entryType: 'speak' }))
    l2 = insertCenteredByTs(l2, msg({ id: 'yield10b', ts: tLater, seq: 10, entryType: 'yield' }))
    expect(l2.filter(m => typeof m.seq === 'number').map(m => m.seq)).toEqual([8, 9, 10, 11])
  })

  it('混合变体：前后都有无 seq 条目，迟到的较小序号仍排到带序号条目之前', () => {
    const T = '2026-09-10T06:00:00.000Z'
    let l = insertCenteredByTs([], msg({ id: 'inv0', ts: T, entryType: 'invoke_start' }))
    l = insertCenteredByTs(l, msg({ id: 'm11', ts: T, seq: 11, entryType: 'yield' }))
    l = insertCenteredByTs(l, msg({ id: 'inv2', ts: T, entryType: 'invoke_start' }))
    l = insertCenteredByTs(l, msg({ id: 'm10', ts: T, seq: 10, entryType: 'yield' }))
    expect(l.findIndex(m => m.id === 'm10')).toBeLessThan(l.findIndex(m => m.id === 'm11'))
  })

  it('带序号新消息且无更大序号条目时追加到末尾', () => {
    const T = '2026-09-10T06:00:00.000Z'
    let l = insertCenteredByTs([], msg({ id: 'm10', ts: T, seq: 10, entryType: 'yield' }))
    l = insertCenteredByTs(l, msg({ id: 'm11', ts: T, seq: 11, entryType: 'yield' }))
    expect(l.map(m => m.id)).toEqual(['m10', 'm11'])
  })

  it('无 seq 的 tmp- 乐观消息仍按 ts 排在前面（回退路径不回归）', () => {
    const T = '2026-09-10T06:00:00.000Z'
    let l = insertCenteredByTs([], msg({ id: 'tmp-1', ts: '2026-09-10T05:59:59.000Z', seq: undefined }))
    l = insertCenteredByTs(l, msg({ id: 'm11', ts: T, seq: 11, entryType: 'invoke_start' }))
    l = insertCenteredByTs(l, msg({ id: 'm10', ts: T, seq: 10, entryType: 'invoke_start' }))
    // tmp 无 seq：按 ts 比较，两条居中条目都在 tmp 之后，且 seq 10 的条目在 11 之前
    expect(l.map(m => m.id)).toEqual(['tmp-1', 'm10', 'm11'])
  })

  it('S4：同 id 替换保留 prev 未携带字段（seq/handoffNote），空 ts 不回退', () => {
    const prev = msg({ id: 'b1', ts: '2026-09-10T06:00:20Z', seq: 42, handoffNote: '请回复确认', entryType: 'yield' })
    const once = insertCenteredByTs([msg({ id: 'm0' })], prev)
    // SSE 增补对象不带 seq/handoffNote、ts 为空（live handler 只补一部分字段的形态）
    const twice = insertCenteredByTs(once, msg({ id: 'b1', ts: '', content: 'v2', entryType: 'yield' }))
    const kept = twice.find(m => m.id === 'b1')!
    expect(kept.content).toBe('v2')
    expect(kept.seq).toBe(42)
    expect(kept.handoffNote).toBe('请回复确认')
    expect(kept.ts).toBe('2026-09-10T06:00:20Z')
  })
  it('早于全部条目时插头部', () => {
    const next = insertCenteredByTs(base, msg({ id: 'b0', ts: '2026-09-10T05:59:00Z' }))
    expect(next[0].id).toBe('b0')
  })
})

describe('settleInvokeToTerminal（F20260930s1x0 delta2：abort 409 按服务端真实终态收敛，快照并集匹配）', () => {
  it('【复核发现回归锁定】乐观置位后的气泡（请求前 in-flight，409 回来时已是 aborted）能被服务端终态收敛', () => {
    // 初版死链复现：入口在发请求前乐观置 'aborted'，初版 settle 只匹配 isInFlight(current) 恒零匹配
    const pre = [msg({ id: 'a', invokeId: 'inv-1', status: 'streaming', content: '已流出的前半句' })]
    const optimistic = [msg({ id: 'a', invokeId: 'inv-1', status: 'aborted', content: '已流出的前半句' })]
    // completed：乐观 '[中断]' 占位被清除，不被掩盖成「已中断」
    const c = settleInvokeToTerminal([msg({ ...optimistic[0], content: '[中断]' })], 'inv-1', 'completed', pre)
    expect(c[0].status).toBe('completed')
    expect(c[0].content).toBe('')
    // failed：文案换 '[未完成]'，失败信息不被掩盖成 '[中断]'
    const f = settleInvokeToTerminal([msg({ ...optimistic[0], content: '[中断]' })], 'inv-1', 'failed', pre)
    expect(f[0].status).toBe('failed')
    expect(f[0].content).toBe('[未完成]')
    // aborted：保持 '[中断]'
    const a = settleInvokeToTerminal(optimistic, 'inv-1', 'aborted', pre)
    expect(a[0].status).toBe('aborted')
    expect(a[0].content).toBe('已流出的前半句')
  })
  it('当前仍 in-flight 的气泡（请求期间新到达，无未来 end 收敛）直接收敛', () => {
    const pre = [msg({ id: 'a', invokeId: 'inv-1', status: 'streaming', content: 'x' })]
    const current = [
      msg({ id: 'a', invokeId: 'inv-1', status: 'aborted', content: 'x' }),
      msg({ id: 'late', invokeId: 'inv-1', status: 'streaming', content: '迟到气泡' }),
    ]
    const next = settleInvokeToTerminal(current, 'inv-1', 'failed', pre)
    expect(next[1].status).toBe('failed')
    expect(next[1].content).toBe('迟到气泡')
  })
  it('已终态且不在快照中的气泡不动（历史真实终态幂等）', () => {
    const current = [msg({ id: 'hist', invokeId: 'inv-1', status: 'completed', content: '旧终态' })]
    const next = settleInvokeToTerminal(current, 'inv-1', 'failed', [])
    expect(next[0].status).toBe('completed')
    expect(next[0].content).toBe('旧终态')
  })
  it('其他 invokeId 不受影响', () => {
    const pre = [msg({ id: 'a', invokeId: 'inv-2', status: 'streaming', content: 'x' })]
    const next = settleInvokeToTerminal(pre, 'inv-1', 'completed', pre)
    expect(next[0].status).toBe('streaming')
  })
})

describe('abort 失败分流端到端语义（F20260930s1x0 delta2：锁定「乐观置位→catch」接缝时序，复核建议）', () => {
  /** 复现入口协议：入口先乐观置位（仅 in-flight），再同步读 ref 取快照（ref 在 effect
   *  同步 = 乐观置位前的状态），catch 后按错误类型分流。此处把接缝序列固化成测试，
   *  纯函数层缺陷（如初版死链）无法通过本测试。 */
  it('409 流：乐观置位 → 409 catch → 按服务端终态收敛（不被乐观 aborted 掩盖）', () => {
    const serverList = [msg({ id: 'a', invokeId: 'inv-1', status: 'streaming', content: '部分输出' })]
    // step1 乐观置位（入口实现：list.map isInFlight → aborted）
    const optimistic = serverList.map(m => isInFlight(m) ? { ...m, status: 'aborted' as const, content: m.content || '[中断]' } : m)
    // step2 同步快照（ref 未同步，= 置位前状态）
    const before = serverList.filter(m => m.invokeId === 'inv-1' && isInFlight(m))
    // step3 409 invoke_status=failed
    const settled = settleInvokeToTerminal(optimistic, 'inv-1', 'failed', before)
    expect(settled[0].status).toBe('failed')
    expect(settled[0].content).toBe('部分输出')
  })
  it('非 409 流：乐观置位 → catch → 快照回滚（恢复 streaming/speaking 原态）', () => {
    const serverList = [
      msg({ id: 'a', invokeId: 'inv-1', status: 'streaming', content: '部分1' }),
      msg({ id: 'b', invokeId: 'inv-1', status: 'speaking', content: '' }),
    ]
    const optimistic = serverList.map(m => isInFlight(m) ? { ...m, status: 'aborted' as const, content: m.content || '[中断]' } : m)
    const before = serverList.filter(m => m.invokeId === 'inv-1' && isInFlight(m))
    const rolledBack = rollbackOptimisticAbort(optimistic, 'inv-1', before)
    expect(rolledBack[0].status).toBe('streaming')
    expect(rolledBack[1].status).toBe('speaking')
    expect(rolledBack[1].content).toBe('')
  })
})

describe('rollbackOptimisticAbort（F20260930s1x0 delta：非 409 失败按快照精确回滚）', () => {
  it('乐观置 aborted 的气泡回滚为 streaming，保留已流出内容（不清空）', () => {
    const before = [msg({ id: 'a', invokeId: 'inv-1', status: 'streaming', content: '已流出的前半句' })]
    const current = [msg({ id: 'a', invokeId: 'inv-1', status: 'aborted', content: '已流出的前半句' })]
    const next = rollbackOptimisticAbort(current, 'inv-1', before)
    expect(next[0].status).toBe('streaming')
    expect(next[0].content).toBe('已流出的前半句')
  })
  it('乐观置时 content 被兑底为 [中断] 的气泡，回滚恢复快照原内容', () => {
    // 乐观置为 m.content || '[中断]'：原内容空时被置为 '[中断]'，回滚应还原快照的空内容而非保留占位符
    const before = [msg({ id: 'a', invokeId: 'inv-1', status: 'streaming', content: '' })]
    const current = [msg({ id: 'a', invokeId: 'inv-1', status: 'aborted', content: '[中断]' })]
    const next = rollbackOptimisticAbort(current, 'inv-1', before)
    expect(next[0].status).toBe('streaming')
    expect(next[0].content).toBe('')
  })
  it('同 invokeId 历史真实 aborted 气泡不被误回滚（旧实现 bug：status 匹配误伤）', () => {
    const before = [msg({ id: 'hist', invokeId: 'inv-1', status: 'aborted', content: '历史真实终态' })]
    const current = [msg({ id: 'hist', invokeId: 'inv-1', status: 'aborted', content: '历史真实终态' })]
    const next = rollbackOptimisticAbort(current, 'inv-1', before)
    expect(next[0].status).toBe('aborted')
    expect(next[0].content).toBe('历史真实终态')
  })
  it('快照外新增的气泡（请求期间新到达）不受影响', () => {
    const before = [msg({ id: 'a', invokeId: 'inv-1', status: 'streaming' })]
    const current = [
      msg({ id: 'a', invokeId: 'inv-1', status: 'aborted' }),
      msg({ id: 'new', invokeId: 'inv-1', status: 'aborted', content: '流内新到达' }),
    ]
    const next = rollbackOptimisticAbort(current, 'inv-1', before)
    expect(next[0].status).toBe('streaming')
    expect(next[1].status).toBe('aborted')
  })
})
describe('#2323 确认卡双消息修复', () => {
  const cardBody = '2316合入\n\n```html-card-reply card="m1:0"\n{"pr":2316}\n```'

  it('tmp si=user 而快照真 entry si=owner 时，轮询合并正确抵消 tmp 不残留双气泡', () => {
    const tmp = msg({ id: 'tmp-1', st: 'user', si: 'user', content: cardBody })
    const real = msg({ id: 'card-confirm-abc', st: 'user', si: 'owner', content: cardBody, seq: 50 })
    const next = mergeMessages([tmp], [real])
    expect(next.map(m => m.id)).toEqual(['card-confirm-abc'])
  })

  it('upsertUserEntryMessage：真 entry 已由快照/另一通道先插入时，后续 entry.user 到达仍清掉同内容残留 tmp', () => {
    const real = msg({ id: 'card-confirm-abc', st: 'user', si: 'owner', content: cardBody, seq: 50 })
    const tmp = msg({ id: 'tmp-1', st: 'user', si: 'user', content: cardBody })
    const next = upsertUserEntryMessage([real, tmp], real)
    expect(next.map(m => m.id)).toEqual(['card-confirm-abc'])
  })

  it('upsertUserEntryMessage：常规 tmp 原位替换为真 entry（无则 append）', () => {
    const tmp = msg({ id: 'tmp-1', st: 'user', si: 'user', content: cardBody })
    const real = msg({ id: 'card-confirm-abc', st: 'user', si: 'owner', content: cardBody, seq: 50 })
    expect(upsertUserEntryMessage([tmp], real).map(m => m.id)).toEqual(['card-confirm-abc'])
    expect(upsertUserEntryMessage([], real).map(m => m.id)).toEqual(['card-confirm-abc'])
  })

  it('upsertUserEntryMessage：多重集语义——两条同内容 tmp 只消被替换的一条', () => {
    const t1 = msg({ id: 'tmp-1', st: 'user', si: 'user', content: cardBody })
    const t2 = msg({ id: 'tmp-2', st: 'user', si: 'user', content: cardBody })
    const real = msg({ id: 'card-confirm-abc', st: 'user', si: 'owner', content: cardBody, seq: 50 })
    expect(upsertUserEntryMessage([t1, t2], real).map(m => m.id)).toEqual(['tmp-1', 'card-confirm-abc'])
  })
})
