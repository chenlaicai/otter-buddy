import { describe, it, expect } from 'vitest'
import { mapSessionDTO, mapOtterDTO, mapParticipantDTO, mapEntryDTO, mapConversationDTO } from './mappers'
import type { LocalMessage, LocalConversation } from './mappers'
import type { OtterSessionDTO, OtterDTO, ParticipantDTO, EntryDTO, ConversationListItemDTO } from '@contract/api'

function makeDTO(overrides: Partial<OtterSessionDTO> = {}): OtterSessionDTO {
  return {
    id: 's1',
    otterId: 'o1',
    status: 'active',
    previousSessionId: null,
    startedAt: '2026-08-05T00:00:00Z',
    archivedAt: null,
    archiveReason: null,
    isNegativeCase: false,
    summary: null,
    ...overrides,
  } as OtterSessionDTO
}

describe('mapConversationDTO kind 投影（#1224：本地类型从 DTO 契约派生）', () => {
  it('DTO kind=web-assistant 透传到本地视图（侧栏分组依据）', () => {
    const dto = {
      id: 'c1', title: 'web 助理', status: 'active', pinned: false,
      kind: 'web-assistant',
      createdAt: '2026-11-02T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z', completedAt: null, archivedAt: null,
    } as ConversationListItemDTO
    expect(mapConversationDTO(dto).kind).toBe('web-assistant')
  })

  it('DTO 无 kind（normal 缺省）时本地视图也不带 kind', () => {
    const dto = {
      id: 'c2', title: '普通对话', status: 'active', pinned: false,
      createdAt: '2026-11-02T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z', completedAt: null, archivedAt: null,
    } as ConversationListItemDTO
    expect(mapConversationDTO(dto).kind).toBeUndefined()
  })

  it('类型派生鏈验证：LocalConversation["kind"] 可赋值自 DTO kind（编译期单源，新增枚举零前端改动）', () => {
    // 纯类型存在性验证——运行时仅确认两个可选字段语义一致（都缺省 = normal）
    const dto = { kind: 'assistant' } as ConversationListItemDTO
    const local: NonNullable<LocalConversation['kind']> = dto.kind!
    expect(local).toBe('assistant')
  })
})

describe('mapEntryDTO senderOtterType（名册外历史发言身份）', () => {
  it('DTO 自带 big 类型优先进入本地消息，不依赖名册', () => {
    const dto = {
      id: 'e1', conversationId: 'c1', sequenceNum: 1, entryType: 'speak',
      senderType: 'otter', senderId: 'history-big', senderName: '大獭', senderColor: null,
      senderOtterType: 'big', body: '历史发言', invokeId: null, yieldTargets: null,
      status: 'completed', source: 'web', contextTokens: null, contextTokensMax: null,
      createdAt: '2026-10-21T00:00:00Z', completedAt: null,
    } as EntryDTO
    expect(mapEntryDTO(dto)).toMatchObject({ stype: 'big', si: 'history-big' })
  })
})

describe('mapSessionDTO (F20260805rsto)', () => {
  it('保留 previousSessionId（链式展示依赖）', () => {
    const s = mapSessionDTO(makeDTO({ previousSessionId: 'prev-1' }))
    expect(s.previousSessionId).toBe('prev-1')
  })

  it('restarted 状态原样透传，不退化为 archived', () => {
    const s = mapSessionDTO(makeDTO({ status: 'restarted' as OtterSessionDTO['status'] }))
    expect(s.status).toBe('restarted')
  })

  it('summary 透传（active 行前情标注依赖）', () => {
    const s = mapSessionDTO(makeDTO({ summary: '前情' }))
    expect(s.summary).toBe('前情')
  })
})

describe('mapOtterDTO modelAlias（web-model-display）', () => {
  function makeOtterDTO(overrides: Partial<OtterDTO> = {}): OtterDTO {
    return {
      id: 'o1', name: '小獭', type: 'small', status: 'active',
      role: null, parentOtterId: null,
      createdAt: '2026-08-25T00:00:00Z', dissolvedAt: null,
      ...overrides,
    } as OtterDTO
  }

  it('DTO 带 modelAlias 时映射到 LocalOtter', () => {
    const o = mapOtterDTO(makeOtterDTO({ modelAlias: 'kimi' }))
    expect(o.modelAlias).toBe('kimi')
  })

  it('DTO 无 modelAlias 时 LocalOtter 不携带该字段（前端不渲染占位）', () => {
    const o = mapOtterDTO(makeOtterDTO())
    expect('modelAlias' in o).toBe(false)
  })

  it('DTO 带 modelIsDefault 时映射到 LocalOtter（F20260908efmd）', () => {
    const o = mapOtterDTO(makeOtterDTO({ modelAlias: 'kimi', modelIsDefault: true }))
    expect(o.modelIsDefault).toBe(true)
  })

  it('旧 DTO（无 modelIsDefault 字段）兼容不炸，LocalOtter 不携带该字段', () => {
    const o = mapOtterDTO(makeOtterDTO({ modelAlias: 'kimi' }))
    expect(o.modelAlias).toBe('kimi')
    expect('modelIsDefault' in o).toBe(false)
  })
})

describe('mapParticipantDTO modelAlias（web-model-display）', () => {
  function makeParticipantDTO(overrides: Partial<ParticipantDTO> = {}): ParticipantDTO {
    return {
      id: 'p1', conversationId: 'c1', otterId: 'o1', otterName: '小獭',
      joinedAtTurnNumber: 1, leftAtTurnNumber: null,
      status: 'active', createdAt: '2026-08-25T00:00:00Z', leftAt: null,
      ...overrides,
    } as ParticipantDTO
  }

  it('DTO 带 modelAlias 时映射到 LocalOtter', () => {
    const o = mapParticipantDTO(makeParticipantDTO({ modelAlias: 'mimo' }))
    expect(o.modelAlias).toBe('mimo')
  })

  it('DTO 无 modelAlias 时 LocalOtter 不携带该字段', () => {
    const o = mapParticipantDTO(makeParticipantDTO())
    expect('modelAlias' in o).toBe(false)
  })

  it('旧 ParticipantDTO（无 modelIsDefault 字段）兼容不炸（F20260908efmd）', () => {
    const o = mapParticipantDTO(makeParticipantDTO({ modelAlias: 'mimo' }))
    expect(o.modelAlias).toBe('mimo')
    expect('modelIsDefault' in o).toBe(false)
  })
})
/** 时间线条目类型（deriveEntryType 历史回退 + 居中条目文案） */
import { deriveEntryType, isCenteredEntry, centeredEntryText, classifyYieldPartner } from './mappers'

describe('deriveEntryType', () => {
  it('旧消息按 st 回退推导（无 entryType 字段）', () => {
    expect(deriveEntryType({ id: 'a', st: 'user', si: 'u', content: 'x', ts: '', dur: null })).toBe('user')
    expect(deriveEntryType({ id: 'b', st: 'system', si: 'sys', content: 'x', ts: '', dur: null })).toBe('system')
    expect(deriveEntryType({ id: 'c', st: 'otter', si: 'o', content: 'x', ts: '', dur: null })).toBe('speak')
  })
  it('entryType 显式携带时优先', () => {
    expect(deriveEntryType({ id: 'd', st: 'otter', si: 'o', content: '', ts: '', dur: null, entryType: 'invoke_start' })).toBe('invoke_start')
  })
})

describe('isCenteredEntry / centeredEntryText', () => {
  const base: LocalMessage = { id: 'e', st: 'otter', si: 'o1', content: '', ts: '', dur: null }
  it('invoke 边界/yield/system 居中，speak/user 气泡', () => {
    expect(isCenteredEntry({ ...base, entryType: 'invoke_start' })).toBe(true)
    expect(isCenteredEntry({ ...base, entryType: 'invoke_end' })).toBe(true)
    expect(isCenteredEntry({ ...base, entryType: 'yield' })).toBe(true)
    expect(isCenteredEntry({ ...base, entryType: 'speak' })).toBe(false)
    expect(isCenteredEntry({ ...base, st: 'user', entryType: 'user' })).toBe(false)
    expect(isCenteredEntry(base)).toBe(false) // 旧数据 speak 回退
  })
  it('yield 文案带来源獭与目标名；yield 不回退 content（DB body 无来源，统一构造）', () => {
    expect(centeredEntryText({ ...base, sn: '大獭', entryType: 'yield', yieldTargets: ['user'] })).toBe('大獭 · 交棒给搭档')
    expect(centeredEntryText({ ...base, entryType: 'yield', yieldTargets: ['大獭', '小獭'] })).toBe('o1 → 交给 大獭、小獭')
    // content 落库是「→ 交给 user」（无来源）——强制走构造文案，不用旧 body
    expect(centeredEntryText({ ...base, sn: '大獭', entryType: 'yield', content: '→ 交给 user', yieldTargets: ['user'] })).toBe('大獭 · 交棒给搭档')
    expect(centeredEntryText({ ...base, entryType: 'invoke_start', sn: '小獭' })).toBe('🦦 小獭开始行动～')
  })
})

describe('交棒给搭档的文案与 metadata 映射', () => {
  const base = { id: 'y1', st: 'otter', si: 'o1', sn: '大獭', content: '', status: 'completed', ts: '2026-12-24T00:00:00Z', dur: null } as const
  it('请拍板交棒显示「请你拍板」，不显示「交给 user」', () => {
    const text = centeredEntryText({ ...base, entryType: 'yield', yieldTargets: ['user'], expectsPartnerDecision: true, handoffNote: '点按钮授权' })
    expect(text).toBe('大獭 请你拍板')
    expect(text).not.toContain('交给 user')
  })
  it('带说明的交接主文案为「交棒给搭档」，说明由条目单独展示', () => {
    expect(centeredEntryText({ ...base, entryType: 'yield', yieldTargets: ['user'], handoffNote: '无需你操作' })).toBe('大獭 · 交棒给搭档')
  })
  it('mapEntryDTO 从 metadata 映射 handoffNote 与 expectsPartnerDecision', () => {
    const m = mapEntryDTO({
      id: 'y2', conversationId: 'c1', sequenceNum: 5, entryType: 'yield', senderType: null, senderId: null,
      body: '→ 交给 user', invokeId: 'inv', yieldTargets: ['user'], status: 'completed', source: null,
      metadata: { handoffNote: '回我一句即可', expectsPartnerDecision: true }, senderName: '大獭',
      senderColor: null, contextTokens: null, contextTokensMax: null, createdAt: '2026-12-24T00:00:00Z', completedAt: null,
    } as never)
    expect(m.handoffNote).toBe('回我一句即可')
    expect(m.expectsPartnerDecision).toBe(true)
  })
})

describe('classifyYieldPartner：交棒给搭档首屏三态判定（纯函数，只读本条交棒字段）', () => {
  const base = { id: 'y1', st: 'otter', si: 'o1', sn: '大獭', content: '', status: 'completed', ts: '2026-12-24T00:00:00Z', dur: null } as const

  it('纯函数同输入恒同输出（不依赖任何外部状态）', () => {
    const m = { ...base, entryType: 'yield', yieldTargets: ['user'], handoffNote: '请过目' } as LocalMessage
    expect(classifyYieldPartner(m)).toEqual(classifyYieldPartner(m))
    expect(classifyYieldPartner({ ...m } as LocalMessage)).toEqual(classifyYieldPartner(m))
  })

  it('拍板 + handoffNote → decision，显示说明原文 + 拍板提示', () => {
    const v = classifyYieldPartner({ ...base, entryType: 'yield', yieldTargets: ['user'], expectsPartnerDecision: true, handoffNote: '点按钮授权' } as LocalMessage)
    expect(v.kind).toBe('decision')
    expect(v.title).toBe('大獭 请你拍板')
    expect(v.note).toBe('点按钮授权')
    expect(v.hint).toBe('到对话区回复你的决定即可')
  })

  it('拍板无说明 → 固定汇报指引（绝不显示会话里其他待办标题）', () => {
    const v = classifyYieldPartner({ ...base, entryType: 'yield', yieldTargets: ['user'], expectsPartnerDecision: true } as LocalMessage)
    expect(v.kind).toBe('decision')
    expect(v.note).toBe('请查看上方本轮汇报，确认要你拍板的具体事项')
    expect(v.hint).toBe('到对话区回复你的决定即可')
  })

  it('非拍板带说明 → note 形态，说明原文直达，不贴「仅交接」标签', () => {
    const v = classifyYieldPartner({ ...base, entryType: 'yield', yieldTargets: ['user'], handoffNote: '仅告知结果，无需你操作' } as LocalMessage)
    expect(v.kind).toBe('note')
    expect(v.title).toBe('大獭 · 交棒给搭档')
    expect(v.note).toBe('仅告知结果，无需你操作')
    expect(v.hint).toBe('如需处理或回复，直接在本对话回复即可')
  })

  it('未附说明（含历史条目）→ plain 中性提示，正文不含系统断言短语', () => {
    const v = classifyYieldPartner({ ...base, entryType: 'yield', yieldTargets: ['user'] } as LocalMessage)
    expect(v.kind).toBe('plain')
    expect(v.title).toBe('大獭 · 交棒给搭档')
    expect(v.note).toBe('本次交棒未附说明，请以上方汇报正文为准')
    expect(v.hint).toBe('若汇报正文请你处理或确认，直接在本对话回复；纯告知则无需操作')
    // plain 的 note（正文）本身绝不含「无需你操作」这类系统保证短语
    expect(v.note!.includes('无需你操作')).toBe(false)
    expect(v.note!.includes('仅交接')).toBe(false)
  })

  it('说明为纯空白字符串按未附说明处理', () => {
    const v = classifyYieldPartner({ ...base, entryType: 'yield', yieldTargets: ['user'], handoffNote: '   ' } as LocalMessage)
    expect(v.kind).toBe('plain')
  })

  it('混合目标（user + 獭）保留「另有獭目标」后缀', () => {
    const v = classifyYieldPartner({ ...base, entryType: 'yield', yieldTargets: ['user', '小獭'] } as LocalMessage)
    expect(v.title).toContain('另有獭目标：小獭')
  })
})
