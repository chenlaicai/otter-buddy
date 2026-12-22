/**
 * RegisterMatter——准入白名单三条的登记 usecase（生死线）。
 *
 * matter 只能由白名单动作产生：
 * 1. L2 显式拍板项的 yield to user（yield 工具 expects_partner_decision 打标 →
 *    yield 工具内调本 usecase，state=WAITING_PARTNER，owner=调用獭）
 * 2. 搭档说「回头再说」（板上入口；仅工具/系统路径可达）
 * 3. 跨日未收尾任务（三省吾身扫描）
 *
 * 獭随手不能开 matter（调用方权限不在本层——本 usecase 是登记物理入口，
 * 防泛滥靠「白名单硬编码在产生路径」：只有 yield 工具与扫描器调这里）。
 * L0 不产生 matter（准入白名单三条均产生不了 L0，不造 L0 登记路径）。
 */

import { DomainError } from '@entities/errors';
import type { Matter, MatterCarrierKind, MatterClosureKind, MatterLevel, MatterMergeTarget, MatterState } from '@entities/matter/matter';
import type { MatterRepository } from './matter-repository';
import { assertMergeTargetEvidence } from './merge-target';

/** 登记输入 */
export interface RegisterMatterInput {
  conversationId: string;
  title: string;
  /** 准入路径 1 = yield entry ID（也是路径 3 的去重键） */
  originMessageId?: string | null;
  /** 负责獭：路径 1=发起 yield 的獭 */
  ownerOtterId?: string | null;
  level?: MatterLevel | null;
  /** 闭环口径——fact=机器可验证事实（owner 可携证据直关 L2）；decision=判断型（保留 partner 确认闸）；缺省 null 保守视同 decision */
  closureKind?: MatterClosureKind | null;
  /** 登记即态：路径 1=WAITING_PARTNER；路径 2/3=OPEN */
  initialState: Extract<MatterState, 'WAITING_PARTNER' | 'OPEN'>;
  waitingOn?: string | null;
  waitingFor?: string | null;
  /** 决策请求挂点（L2 = 简报卡三层结构 JSON） */
  payload?: string | null;
  /** 载体声明：OPEN 初始态必填（三选一：scheduled_task/issue/partner_board）；
   * WAITING_PARTNER 初始态未传时自动 stamp 'partner_board'（载体=搭档看板） */
  carrierKind?: MatterCarrierKind | null;
  /** 载体引用：scheduled_task=任务 UUID/短锚；issue=#号；partner_board 必须为 null */
  carrierRef?: string | null;
  /** 仅服务端在唯一合入授权目标及原始证据均明确时传入；不从工具自由参数推断。 */
  mergeTarget?: MatterMergeTarget | null;
  /** 登记来源：'partner-manual' 仅搭档手动登记回执（板上「+」）——partner_board 载体的合法前提；
   * 獭主动登记（不传）时 partner_board 被拒（强制真载体——标记存在可区分，偷懒通道收窄） */
  origin?: string | null;
}

/** matter 人可读短锚（M-xxx + UUID 拼接——跨 session 稳定引用，比消息 ID 轻、比 F 文档 ID 短） */
export function matterShortAnchor(id: string): string {
  return `M-${id.slice(0, 8)}`;
}

/** 登记载体字段归一化（拆出控 execute 复杂度）：WAITING_PARTNER 未传自动 stamp partner_board，OPEN 必传（闸已校验） */
function resolveRegisterCarrier(input: RegisterMatterInput): { carrierKind: Matter['carrierKind']; carrierRef: string | null } {
  const carrierKind = input.carrierKind ?? (input.initialState === 'WAITING_PARTNER' ? 'partner_board' : null);
  return { carrierKind, carrierRef: input.carrierRef?.trim() || null };
}

/** carrierRef 形态校验（机械部分：形态合法即可，真实性不可库内校验——半机械+异体审，板上透出戳破） */
function isValidCarrierRef(kind: MatterCarrierKind, ref: string): boolean {
  if (kind === 'scheduled_task') {
    // 全 UUID 或 8 位短锚（定时任务 ID 即 UUID 形态）
    return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref) || /^[0-9a-f]{8}$/i.test(ref);
  }
  if (kind === 'issue') {
    return /^#?\d{1,7}$/.test(ref);
  }
  return false; // partner_board 不允许带 ref
}

/**
 * 载体校验（登记/迁移补救共用——机械闸）。规则：
 * - carrierKind ∈ {scheduled_task, issue}：carrierRef 必填且形态合法
 * - carrierKind = 'partner_board'：carrierRef 必须为空（搭档看板无引用）
 * - requireCarrier=true（OPEN 初始登记）：carrierKind 必填——拒绝文案列三选一（登记即无载体=永久挂板病灶）
 */
export function assertCarrier(
  carrierKind: MatterCarrierKind | null | undefined,
  carrierRef: string | null | undefined,
  requireCarrier: boolean,
): void {
  if (!carrierKind) {
    if (requireCarrier) {
      throw new DomainError(
        'matter 登记失败：OPEN 态必须声明载体，三选一——'
        + '①定时任务（carrier_kind=scheduled_task, carrier_ref=任务ID）；'
        + '②issue（carrier_kind=issue, carrier_ref=#号）；'
        + '③不值得做→别登记（或登记后 transition 到 ABANDONED 写明理由）。'
        + '搭档手动登记（板上「+」）由回执自带 partner_board 载体，不在此闸内',
        'validation',
      );
    }
    return;
  }
  if (carrierKind === 'partner_board') {
    if (carrierRef) {
      throw new DomainError('载体校验失败：partner_board（搭档看板）无引用对象，carrier_ref 必须为空', 'validation');
    }
    return;
  }
  if (!carrierRef?.trim()) {
    throw new DomainError(`载体校验失败：carrier_kind=${carrierKind} 必须携 carrier_ref（${carrierKind === 'scheduled_task' ? '任务 ID' : 'issue #号'}）`, 'validation');
  }
  if (!isValidCarrierRef(carrierKind, carrierRef.trim())) {
    throw new DomainError(
      `载体校验失败：carrier_ref「${carrierRef}」形态非法——scheduled_task=任务 UUID 或 8 位短锚，issue=#号（如 #2157）`,
      'validation',
    );
  }
}

/** 登记准入校验（拆出控 execute 复杂度）：title 必填 + initialState 白名单 + 载体闸 */
function assertRegisterInput(input: RegisterMatterInput): void {
  if (!input.title?.trim()) {
    throw new DomainError('matter 登记失败：title 必填（一句话事情名）', 'validation');
  }
  if (input.initialState !== 'WAITING_PARTNER' && input.initialState !== 'OPEN') {
    throw new DomainError(
      `matter 登记失败：initialState 只能是 WAITING_PARTNER（准入路径 1）或 OPEN（路径 2/3），收到 ${input.initialState}`,
      'validation',
    );
  }
  // 载体闸：OPEN 初始态必填显式载体（病灶在入口——登记时就无载体，sweep 提醒挡不住）；
  // WAITING_PARTNER 不强制（未传时 execute 自动 stamp partner_board，载体=搭档看板固有承载）
  assertCarrier(input.carrierKind, input.carrierRef, input.initialState === 'OPEN');
  // partner_board 归属收窄：仅搭档手动登记回执（origin=partner-manual）可落——獭主动登记填
  // partner_board = 把触发责任推给搭档注意力的偷懒通道，强制 scheduled_task/issue（半机械+异体审：
  // origin 标记可被獭伪造，板上透出搭档可戳破——收窄至「有意识伪造才可达」）
  if (input.initialState === 'OPEN' && input.carrierKind === 'partner_board' && input.origin !== 'partner-manual') {
    throw new DomainError(
      '载体校验失败：partner_board（搭档看板）仅限搭档手动登记回执（origin=partner-manual）——'
      + '獭主动登记须用真载体：scheduled_task（携任务 ID）或 issue（携 #号）',
      'validation',
    );
  }
}

/** 同 PR 单等待不变量硬闸：登记 fail-closed，语义判断归獭显式处置。
 *  首版自动取代被四轮审视否决：SUPERSEDED 无出边不可恢复，同 PR ≠ 同一决定。
 *  查重走 merge_target 精确索引（全量无截断）——列表查询默认 LIMIT 50，
 *  旧冲突事项落在截断区外时会被漏放，绕开不变量。 */
export async function findSingleWaitingConflict(
  repo: MatterRepository,
  conversationId: string,
  mergeTarget: MatterMergeTarget,
): Promise<Matter | null> {
  const candidates = await repo.findByMergeTarget(mergeTarget);
  return candidates.find(m =>
    m.conversationId === conversationId
    && m.mergeTarget?.repository === mergeTarget.repository
    && m.mergeTarget?.number === mergeTarget.number
    && m.state !== 'CLOSED' && m.state !== 'SUPERSEDED' && m.state !== 'ABANDONED',
  ) ?? null;
}

async function assertSingleWaitingPerTarget(
  repo: MatterRepository,
  conversationId: string,
  mergeTarget: MatterMergeTarget,
): Promise<void> {
  const conflict = await findSingleWaitingConflict(repo, conversationId, mergeTarget);
  if (!conflict) return;
  throw new DomainError(
    `登记拒绝（同 PR 单等待不变量）：该 PR 已有等待中的事项 ${matterShortAnchor(conflict.id)}`
    + `（state=${conflict.state}，登记于 ${conflict.createdAt}）。同一 PR 同时只能有一条未终态事项——`
    + `①同一决定的更新呈报：先 transition 旧件 → SUPERSEDED（reason 写明「被新呈报取代」）再重新登记；`
    + `②不同决定/旧件已有结论：按实际结论显式终态化旧件后登记新件。`
    + `旧件 originMessageId=${conflict.originMessageId ?? '无'}、payload 摘要前 120 字=${(conflict.payload ?? '').slice(0, 120) || '无'} 供核对。`,
    'validation',
  );
}

/** 登记记录构造（拆出控 execute 复杂度）：字段投影 + 等待起点 stamp */
function buildMatterRecord(input: RegisterMatterInput, mergeTarget: Matter['mergeTarget'], now: string): Matter {
  return {
    id: crypto.randomUUID(),
    conversationId: input.conversationId,
    title: input.title.trim(),
    originMessageId: input.originMessageId ?? null,
    ownerOtterId: input.ownerOtterId ?? null,
    level: input.level ?? null,
    closureKind: input.closureKind ?? null,
    ...resolveRegisterCarrier(input),
    mergeTarget,
    state: input.initialState,
    waitingOn: input.waitingOn ?? (input.initialState === 'WAITING_PARTNER' ? 'partner' : null),
    waitingFor: input.waitingFor ?? null,
    payload: input.payload ?? null,
    resolution: null,
    resolvedBy: null,
    // 进 WAITING_PARTNER 即本轮等待起点；OPEN（等认领）无等待起点，NULL 回退 createdAt
    waitingSince: input.initialState === 'WAITING_PARTNER' ? now : null,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
  };
}

/** 写入 + 库级唯一索引兑底（拆出控 execute 复杂度）：查重与写入之间的并发窗口由
 *  部分唯一索引捉住，转成同款拒绝语义（fail-closed，不漏放） */
async function createWithInvariantFallback(repo: MatterRepository, matter: Matter): Promise<void> {
  try {
    await repo.create(matter);
  } catch (err) {
    if (err instanceof Error && err.message.includes('idx_matters_single_waiting_per_target')) {
      throw new DomainError(
        `登记拒绝（同 PR 单等待不变量）：并发窗口内另一请求已登记同一 PR 的等待事项。`
        + `请先 list_matters 核对该 PR 现有事项，按显式处置路径处理后再登记。`,
        'validation',
      );
    }
    throw err;
  }
}

export class RegisterMatter {
  constructor(private readonly repo: MatterRepository) {}

  async execute(input: RegisterMatterInput): Promise<Matter> {
    assertRegisterInput(input);
    const mergeTarget = input.mergeTarget == null
      ? null
      : await assertMergeTargetEvidence(this.repo, input.conversationId, input.mergeTarget);

    // 同 PR 单等待不变量硬闸
    if (mergeTarget) {
      await assertSingleWaitingPerTarget(this.repo, input.conversationId, mergeTarget);
    }

    const matter = buildMatterRecord(input, mergeTarget, new Date().toISOString());
    await createWithInvariantFallback(this.repo, matter);
    return matter;
  }
}
