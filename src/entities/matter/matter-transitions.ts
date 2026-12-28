/**
 * Matter 状态机迁移矩阵。
 *
 * 合法迁移矩阵的唯一真相源：未列入矩阵的迁移一律非法，
 * TransitionMatter usecase 单入口据此拒绝（验证节锁定「非法迁移拒绝」）。
 *
 * 触发者语义（守卫判定的输入，不由本表强制执行——执行在 usecase 层）：
 * - 'partner'：搭档（板上按钮 P2 / 对话直复通道 A 的獭代执行须声明代执行）
 * - 'owner'：负责獭（owner_otter_id === 调用獭）
 * - 'any_otter'：任意獭（通道 A 代执行路径——迁移守卫兜住权限）
 */

import type { MatterState } from '@entities/matter/matter';

/** 迁移矩阵条目 */
export interface MatterTransition {
  from: MatterState;
  to: MatterState;
  /** 合法触发者集合 */
  allowed: readonly string[];
  /** 守卫/说明（矩阵「守卫/说明」列） */
  note: string;
}

/**
 * 合法迁移矩阵（16 条 + 创建 2 条 = 18 条）。
 * 索引 key = `${from}->${to}`，查询 O(1)。
 */
const TRANSITIONS: ReadonlyMap<string, MatterTransition> = new Map([
  // （创建）→ WAITING_PARTNER：准入路径 1——L2 yield to user 自动登记，生而待裁决
  ['__CREATE__->WAITING_PARTNER', {
    from: '__CREATE__' as unknown as MatterState,
    to: 'WAITING_PARTNER',
    allowed: ['system'],
    note: 'L2 显式拍板项 yield 打标 expects_partner_decision 自动登记',
  }],
  // （创建）→ OPEN：准入路径 2/3——「回头再说」/跨日未收尾任务登记
  ['__CREATE__->OPEN', {
    from: '__CREATE__' as unknown as MatterState,
    to: 'OPEN',
    allowed: ['partner', 'any_otter', 'system'],
    note: '「回头再说」/跨日未收尾任务登记，先 OPEN',
  }],
  // OPEN → WAITING_OTTER：负责獭认领
  ['OPEN->WAITING_OTTER', {
    from: 'OPEN', to: 'WAITING_OTTER',
    allowed: ['any_otter'],
    note: '登记 waiting_on=otter:<id> + waiting_for',
  }],
  // OPEN → WAITING_PARTNER：獭呈搭档拍板
  ['OPEN->WAITING_PARTNER', {
    from: 'OPEN', to: 'WAITING_PARTNER',
    allowed: ['any_otter'],
    note: '需呈搭档拍板/确认时（附 payload 简报）',
  }],
  // WAITING_OTTER → WAITING_PARTNER：负责獭干完需搭档裁决
  ['WAITING_OTTER->WAITING_PARTNER', {
    from: 'WAITING_OTTER', to: 'WAITING_PARTNER',
    allowed: ['owner'],
    note: '獭干完需搭档裁决',
  }],
  // OPEN / WAITING_OTTER → CLOSED：獭直接办完或已交付的一步闭环。
  // 原矩阵缺这两条直达边，迫使所有非拍板交付先落 DONE_PENDING_CONFIRM 并被算作「等搭档事项」——
  // 是「仅告知/纯汇报却制造悬空确认项」的状态机根源。直接闭环附 resolution 即可，无需二次确认。
  ['OPEN->CLOSED', {
    from: 'OPEN', to: 'CLOSED',
    allowed: ['any_otter', 'partner'],
    note: '直接办结/核实无需跟进的一步闭环（resolution 必填交付证据），不制造确认挂账',
  }],
  ['WAITING_OTTER->CLOSED', {
    from: 'WAITING_OTTER', to: 'CLOSED',
    allowed: ['any_otter'],
    note: '负责獭已完成交付的一步闭环（resolution 必填交付证据），无需搭档二次确认',
  }],
  // WAITING_OTTER → DONE_PENDING_CONFIRM：负责獭宣称完成（仅保留给搭档已裁决后的收尾确认窄场景）
  ['WAITING_OTTER->DONE_PENDING_CONFIRM', {
    from: 'WAITING_OTTER', to: 'DONE_PENDING_CONFIRM',
    allowed: ['owner'],
    note: '獭宣称完成（L1/L2），等闭环确认',
  }],
  // WAITING_PARTNER → DONE_PENDING_CONFIRM：搭档裁决（批准路径）
  ['WAITING_PARTNER->DONE_PENDING_CONFIRM', {
    from: 'WAITING_PARTNER', to: 'DONE_PENDING_CONFIRM',
    allowed: ['partner'],
    note: '裁决写入 resolution，獭按裁决执行后转待确认',
  }],
  // WAITING_PARTNER → CLOSED：搭档裁决直关；L2 fact=owner 携机器证据一步闭环（与
  // DONE_PENDING_CONFIRM→CLOSED 同构分流，语义分流见 usecase 宣告权守卫）。
  // decision/null 闸不放宽（未补标口径）：owner 直关仍拒，须搭档确认两步。
  ['WAITING_PARTNER->CLOSED', {
    from: 'WAITING_PARTNER', to: 'CLOSED',
    allowed: ['owner', 'partner'],
    note: 'partner 裁决直关；L2 fact=owner 携机器证据一步闭环，未补标 decision/null 必须 partner 确认',
  }],
  // WAITING_PARTNER → WAITING_OTTER：搭档打回/再改
  ['WAITING_PARTNER->WAITING_OTTER', {
    from: 'WAITING_PARTNER', to: 'WAITING_OTTER',
    allowed: ['partner'],
    note: '裁决为「打回/再改」时',
  }],
  // DONE_PENDING_CONFIRM → CLOSED：见宣告权表——L1=獭自关；L2 分流：
  // decision/null=必须搭档确认；fact=owner 可携机器证据直关（守卫见 transition-matter）
  ['DONE_PENDING_CONFIRM->CLOSED', {
    from: 'DONE_PENDING_CONFIRM', to: 'CLOSED',
    allowed: ['owner', 'partner'],
    note: 'L1=獭自关留痕；L2 按闭环口径分流：decision/null=必须搭档确认，fact=owner 携机器证据直关（F20261019fckd）',
  }],
  // DONE_PENDING_CONFIRM → WAITING_OTTER：搭档打回（闭环确认不通过）
  ['DONE_PENDING_CONFIRM->WAITING_OTTER', {
    from: 'DONE_PENDING_CONFIRM', to: 'WAITING_OTTER',
    allowed: ['partner'],
    note: '「打回」：闭环确认不通过，退给负责獭续办',
  }],
  // CLOSED → OPEN：翻案（L1 獭自关后搭档不认可重开；L2 理论上无翻案入口但保留防误操作）
  ['CLOSED->OPEN', {
    from: 'CLOSED', to: 'OPEN',
    allowed: ['partner'],
    note: '翻案：搭档不认可闭环，重开',
  }],
  // OPEN/WAITING_* → SUPERSEDED：被新 matter 取代
  ['OPEN->SUPERSEDED', {
    from: 'OPEN', to: 'SUPERSEDED',
    allowed: ['any_otter'],
    note: '被新 matter 取代（登记 superseded_by）',
  }],
  ['WAITING_OTTER->SUPERSEDED', {
    from: 'WAITING_OTTER', to: 'SUPERSEDED',
    allowed: ['any_otter'],
    note: '被新 matter 取代（登记 superseded_by）',
  }],
  ['WAITING_PARTNER->SUPERSEDED', {
    from: 'WAITING_PARTNER', to: 'SUPERSEDED',
    allowed: ['any_otter'],
    note: '被新 matter 取代（登记 superseded_by）',
  }],
  ['DONE_PENDING_CONFIRM->SUPERSEDED', {
    from: 'DONE_PENDING_CONFIRM', to: 'SUPERSEDED',
    allowed: ['any_otter'],
    note: '被新 matter 取代（登记 superseded_by）',
  }],
  // OPEN/WAITING_* → ABANDONED：搭档明确不做
  ['OPEN->ABANDONED', {
    from: 'OPEN', to: 'ABANDONED',
    allowed: ['partner'],
    note: '搭档明确不做',
  }],
  ['WAITING_OTTER->ABANDONED', {
    from: 'WAITING_OTTER', to: 'ABANDONED',
    allowed: ['partner'],
    note: '搭档明确不做',
  }],
  ['WAITING_PARTNER->ABANDONED', {
    from: 'WAITING_PARTNER', to: 'ABANDONED',
    allowed: ['partner'],
    note: '搭档明确不做',
  }],
  ['DONE_PENDING_CONFIRM->ABANDONED', {
    from: 'DONE_PENDING_CONFIRM', to: 'ABANDONED',
    allowed: ['partner'],
    note: '搭档明确不做',
  }],
  // ABANDONED → OPEN：误杀恢复（严重2——否决/误判永久杀事项的死路收口）。
  // 与 CLOSED→OPEN 翻案对称：搭档可推翻「不做」决定重开。
  ['ABANDONED->OPEN', {
    from: 'ABANDONED', to: 'OPEN',
    allowed: ['partner'],
    note: '翻案：搭档推翻「不做」决定，重开（防误判/伪造否决永久杀事项）',
  }],
].map(([key, t]) => [key as string, t as MatterTransition]));

/** 查询一条迁移是否存在于合法矩阵 */
export function findMatterTransition(from: string, to: string): MatterTransition | undefined {
  return TRANSITIONS.get(`${from}->${to}`);
}
