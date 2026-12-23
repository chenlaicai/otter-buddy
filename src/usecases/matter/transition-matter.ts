/**
 * TransitionMatter——状态迁移单入口（+ 代执行）。
 *
 * 单一真相源纪律的物理落点：所有状态迁移（獭侧 transition_matter 工具、
 * 板上按钮 扫描器兜底重派）必须走本 usecase，非法迁移在此拒绝。
 *
 * 代执行（通道 A）：被唤醒獭非 owner 时同样可代执行迁移——声明
 * `onBehalfOf` 后按被代理者身份过守卫，留痕（resolvedBy 记实际执行獭 + actor
 * 字段记被代理者；非终态迁移只记 actor）。裁决类迁移（partner 专属行）由獭
 * 代搭档执行是空窗期主路（对话直复 → 獭落账 → 复述确认），不声明 = 獭自己身份。
 *
 * 守卫分层（各守卫独立方法，execute 只做编排）：
 * 1. 矩阵守卫：from×to 必须在 合法迁移矩阵内（未列入 = 一律非法）
 * 2. 触发者守卫：矩阵条目的 allowed 集合（owner/partner/any_otter/system），
 *    触发者身份 = onBehalfOf ?? actor
 * 3. 宣告权守卫（L2 闭环分权）：DONE_PENDING_CONFIRM/WAITING_PARTNER → CLOSED 时
 *    level=L2 必须搭档确认（触发者身份须为 partner，可代执行声明）；
 * L1 獭可自关留痕（搭档可翻案重开）；分流：
 *    closureKind='fact' 且 resolution 携机器证据时 owner 可直关；decision/null 闸不变
 *    （WAITING_PARTNER 直关一步闭环走同一分流——decision 型拒绝文案附两步路径）
 * 4. 幂等：已是目标态短路返回；repo.transition 条件更新（WHERE state = ?）——
 *    并发迁移只有一方成功，另一方读到 changes=0 走幂等/冲突语义
 */

import { DomainError } from '@entities/errors';
import type { Matter, MatterCarrierKind, MatterClosureKind, MatterState } from '@entities/matter/matter';
import { findMatterTransition, type MatterTransition } from '@entities/matter/matter-transitions';
import type { MatterRepository } from './matter-repository';
import { assertCarrier } from './register-matter';
import { assertMergeTargetEvidence } from './merge-target';

export interface TransitionMatterInput {
  /** matter ID（短锚 M-xxx 由工具层解析成完整 ID 后传入） */
  matterId: string;
  /** 服务端可信会话上下文；禁止由工具自由参数或目标记录反填。 */
  conversationId: string;
  to: MatterState;
  /** 实际执行者：'partner' | otterId */
  actor: string;
  /** 代执行声明：'partner' | otterId——声明后按被代理者身份过守卫（留痕 actor 字段） */
  onBehalfOf?: string;
  /** 补标闭环口径（迁移时可标，写入留痕）：'fact' | 'decision'；未传不改动存量值 */
  closureKind?: MatterClosureKind | null;
  /** 载体补救（可选——祖父无载体件的唯一写通道）：传 carrier_kind 时 partner_board 自动清 ref，
   * scheduled_task/issue 必须携 carrier_ref；未传两字段不动存量值 */
  carrierKind?: MatterCarrierKind | null;
  carrierRef?: string | null;
  /** 同会话同态补证；显式 null 不允许清除已有强证据关联。 */
  mergeTarget?: Matter['mergeTarget'];
  resolution?: string | null;
  waitingOn?: string | null;
  waitingFor?: string | null;
  payload?: string | null;
}

/**
 * 机器证据判定（）：fact 型 owner 直关的补偿条件。
 * 认可形态（须命中其一）：
 * ① /issue 号（#后 2-6 位数字）
 * ② 7-40 位 hex commit sha
 * mergedAt/mergeCommit 关键词仅是辅助描述信号，不单独构成证据（对抗审视
 * 建议 1 收紧：否则「见上文 mergedAt」零锚点散文可直关，违背验收标准③
 * 「必含机器事实锚点」——关键词须与①或②同现，而同现时①/②已独立成立）
 */
export function hasMachineEvidence(text: string): boolean {
  return /#[0-9]{2,6}\b/.test(text)
    || /\b[0-9a-f]{7,40}\b/i.test(text);
}

/** 触发者分类（守卫 2/3 的输入） */
function classifyActor(actor: string, ownerOtterId: string | null): 'partner' | 'owner' | 'any_otter' {
  if (actor === 'partner') return 'partner';
  if (ownerOtterId && actor === ownerOtterId) return 'owner';
  return 'any_otter';
}

/** 触发者是否有权触发该迁移（any_otter = 任意獭，含 owner——通道 A 代执行路径） */
function actorAllowed(transition: MatterTransition, actorType: 'partner' | 'owner' | 'any_otter', actor: string): boolean {
  if (transition.allowed.includes(actorType)) return true;
  return transition.allowed.includes('any_otter') && actor !== 'partner';
}

/**
 * 宣告权守卫（闭环宣告权表 + fact 分流）：
 * - L1：獭自关留痕（搭档可翻案）——不变
 * - L2 decision/null：必须搭档确认（触发者身份须为 partner，含代执行声明）——不变
 * - L2 fact：owner 可携机器证据直关（resolution 必含 号/commit sha 锚点，缺证据照拒）；
 *   partner 确认路径不受影响（搭档永远有权确认）
 */
function assertCloseAuthority(
  matter: Matter, to: MatterState, actorIdentity: string,
  resolution: string | null | undefined, patchedClosureKind: MatterClosureKind | null | undefined,
): void {
  // 两个直达闭环起点：DONE_PENDING_CONFIRM（标准）/ WAITING_PARTNER（一步闭环）
  const isDirectClose = (matter.state === 'DONE_PENDING_CONFIRM' || matter.state === 'WAITING_PARTNER')
    && to === 'CLOSED';
  if (!isDirectClose || matter.level !== 'L2' || actorIdentity === 'partner') {
    return; // 非 L2 直关场景 / 搭档亲自确认——不拦
  }
  // 补标优先于存量值（本次调用补标 fact + 直关一步合法；审计面 closure_kind 列留痕）
  const effectiveKind = patchedClosureKind ?? matter.closureKind ?? null;
  if (effectiveKind === 'fact') {
    if (!resolution || !hasMachineEvidence(resolution)) {
      throw new DomainError(
        '宣告权拒绝：fact 型 L2 matter 的 owner 直关必须携机器证据——resolution 须含 PR/issue 号（如 #1535）'
        + '或 7-40 位 commit sha（mergedAt/mergeCommit 关键词不单独构成证据）',
        'validation',
      );
    }
    return; // fact 型 + 机器证据齐备 → owner 直关放行
  }
  if (matter.state === 'WAITING_PARTNER') {
    throw new DomainError(
      '宣告权拒绝：L2 decision 型 matter 不可从 WAITING_PARTNER 由 owner 直关——须两步：'
      + 'partner 裁决（WAITING_PARTNER → DONE_PENDING_CONFIRM，可代执行声明）后 partner 确认闭环；'
      + 'fact 型 owner 携机器证据（closure_kind=fact 或补标）可一步直关',
      'validation',
    );
  }
  throw new DomainError(
    '宣告权拒绝：L2 matter 的闭环必须搭档确认（DONE_PENDING_CONFIRM → CLOSED 仅 partner（含代执行声明）可触发；'
    + 'fact 型可由 owner 携机器证据直关——本件不是 fact 型或未补标）',
    'validation',
  );
}

/**
 * 目标态的默认 waitingOn（迁移语义的一部分：呈拍板等搭档/回 OPEN 清空）。
 * requested 语义：undefined = 未指定（按目标态默认）；null = 显式清空；字符串 = 指定。
 */
function defaultWaitingOn(matter: Matter, to: MatterState, requested: string | null | undefined): string | null {
  if (requested !== undefined) return requested;
  if (to === 'WAITING_PARTNER') return 'partner';
  if (to === 'OPEN') return null;
  return matter.waitingOn;
}

/** 认领/打回路径的默认等待方（消灭 stale 'partner' 行——dissolve 双扫描都依赖 waiting_on） */
function defaultWaitingOnForTransition(matter: Matter, to: MatterState, actor: string, requested: string | null | undefined): string | null {
  if (requested !== undefined) return requested;
  if (to !== 'WAITING_OTTER') return defaultWaitingOn(matter, to, requested);
  // OPEN→WAITING_OTTER 认领（矩阵 note「登记 waiting_on=otter:<id>」）：认领者=等待方
  if (matter.state === 'OPEN') return `otter:${actor}`;
  // 打回路径（partner 裁决打回/闭环打回）：默认等 owner 续办（——避免 stale partner 漏扫）
  return matter.ownerOtterId ? `otter:${matter.ownerOtterId}` : `otter:${actor}`;
}

/** 守卫编排：矩阵 + 触发者 + 宣告权（execute 只做编排；触发者身份 = 代执行声明 ?? 实际执行者） */
function assertTransitionAllowed(matter: Matter, input: TransitionMatterInput): void {
  const { to } = input;
  const transition = findMatterTransition(matter.state, to);
  if (!transition) {
    throw new DomainError(
      `非法迁移：${matter.state} → ${to} 不在合法迁移矩阵内（F20261006mtlp §2）`,
      'validation',
    );
  }
  const identity = input.onBehalfOf ?? input.actor;
  const actorType = classifyActor(identity, matter.ownerOtterId);
  if (!actorAllowed(transition, actorType, identity)) {
    throw new DomainError(
      `非法迁移触发者：${matter.state} → ${to} 只能由 ${transition.allowed.join('/')} 触发，` +
      `当前触发者 ${identity}（${actorType}${input.onBehalfOf ? `，代执行声明于 ${input.actor}` : ''}）无权`,
      'validation',
    );
  }
  assertCloseAuthority(matter, to, identity, input.resolution, input.closureKind);
}

/** resolvedBy 归一化（口径：partner / otter:<id>） */
function normalizedActor(actor: string): string {
  return actor === 'partner' ? 'partner' : `otter:${actor}`;
}

/**
 * 迁移 patch 构造（execute 只做编排；resolvedBy 单写记实际执行獭，无二次留痕写入）
 * carrierRef patch 联动规则（补救通道语义）：
 * - carrierKind 未传 → 两列不进入写集，保留数据库当前值
 * - carrierKind='partner_board' → ref 联动清空（搭档看板无引用）
 * - carrierKind=scheduled_task/issue → ref 取传入值（assertCarrier 已校验必填+形态）
 */
function resolveCarrierRefPatch(matter: Matter, input: TransitionMatterInput): string | null {
  if (input.carrierKind === undefined) return matter.carrierRef;
  if (input.carrierKind === 'partner_board' || input.carrierKind === null) return null;
  return input.carrierRef?.trim() || null;
}

/**
 * 同态载体补救写白名单（守卫旁路收窄——对检视发现「同态 patch 写边界未限定」的处置）：
 * 同态补救只接受 carrier 与 merge_target 列；payload/resolution/closureKind/waitingOn/waitingFor/onBehalfOf
 * 显式传入一律拒绝。closureKind 是宣告权分流输入（assertCloseAuthority 读「补标优先于存量」），
 * 同态预写 fact + 真迁 CLOSED 的两步绕过由此堵死——改这些字段请走真迁移路径过三重守卫。
 */
function assertSameStatePatchInput(input: TransitionMatterInput): void {
  const forbidden = ['payload', 'resolution', 'closureKind', 'waitingOn', 'waitingFor', 'onBehalfOf'] as const;
  for (const key of forbidden) {
    if (input[key] !== undefined) {
      throw new DomainError(
        `同态补救只接受 carrier_kind/carrier_ref 与 merge_target 列——${key} 不允许随同态补救写入（请走真迁移路径）`,
        'validation',
      );
    }
  }
}

/** 同态补救专用窄 patch：只写调用者显式提交的列，其余列不进入 SQL 写集。 */
function buildSameStatePatch(
  matter: Matter, input: TransitionMatterInput, now: string, mergeTarget: Matter['mergeTarget'],
): Parameters<MatterRepository['transition']>[2] {
  return {
    updatedAt: now,
    ...(input.carrierKind !== undefined ? {
      carrierKind: input.carrierKind,
      carrierRef: resolveCarrierRefPatch(matter, input),
    } : {}),
    ...(input.mergeTarget !== undefined ? { mergeTarget } : {}),
  };
}

/** waiting_since 写集计算：进 WAITING_PARTNER 写本轮等待起点；
 *  等待搭档集合内部迁移（→DONE_PENDING_CONFIRM，决定已做等确认收尾）保留本轮起点——
 *  日报与工具把 DPC 继续列为等待搭档，清了就把现行事项误当存量 fallback；
 *  真正离开等待搭档（认领/终态）置 NULL；其他迁移不碰（保留原值） */
function resolveWaitingSincePatch(matter: Matter, to: Matter['state'], now: string): string | null {
  if (to === 'WAITING_PARTNER') return now;
  if (to === 'DONE_PENDING_CONFIRM') return matter.waitingSince ?? now;
  if (matter.state === 'WAITING_PARTNER' || matter.state === 'DONE_PENDING_CONFIRM') return null;
  return matter.waitingSince;
}

/** 迁移 patch 构造（execute 只做编排；resolvedBy 单写记实际执行獭，无二次留痕写入） */
function buildTransitionPatch(
  matter: Matter, input: TransitionMatterInput, now: string,
): Parameters<MatterRepository['transition']>[2] {
  const isTerminal = input.to === 'CLOSED' || input.to === 'SUPERSEDED' || input.to === 'ABANDONED';
  // 同态补救（OPEN→OPEN 等携 carrier patch）：waitingOn 兜底存量——不触发认领/打回默认逻辑改写等待方
  const sameStatePatch = input.to === matter.state;
  const waitingOn = sameStatePatch
    ? (input.waitingOn !== undefined ? input.waitingOn : matter.waitingOn)
    : defaultWaitingOnForTransition(matter, input.to, input.actor, input.waitingOn);
  return {
    state: input.to,
    waitingOn,
    waitingFor: input.waitingFor ?? matter.waitingFor,
    payload: input.payload ?? matter.payload,
    resolution: input.resolution ?? matter.resolution,
    // 未显式提交的补标、载体与关联列不进入写集；避免真实迁移把并发补救写回旧快照。
    ...(input.closureKind !== undefined ? { closureKind: input.closureKind } : {}),
    ...(input.carrierKind !== undefined ? {
      carrierKind: input.carrierKind,
      carrierRef: resolveCarrierRefPatch(matter, input),
    } : {}),
    // resolvedBy 统一记实际执行獭（审计谁动了表）——被代理者身份经 resolution「代搭档执行：<原话>」留痕
    resolvedBy: normalizedActor(input.actor),
    updatedAt: now,
    waitingSince: resolveWaitingSincePatch(matter, input.to, now),
    // 真迁移离开终态时必须清闭环时间；同态补救走另一构造器，不碰此列。
    closedAt: isTerminal ? now : null,
  };
}

function assertTransitionPatchShape(input: TransitionMatterInput): void {
  if (input.mergeTarget === null) {
    throw new DomainError('merge_target 补证失败：清空既有合入关联不是补证', 'validation');
  }
  if (input.carrierKind !== undefined) {
    assertCarrier(input.carrierKind, input.carrierRef, false);
  } else if (input.carrierRef !== undefined) {
    throw new DomainError('载体补救失败：carrier_ref 必须搭配 carrier_kind 一起传', 'validation');
  }
}

export class TransitionMatter {
  constructor(private readonly repo: MatterRepository) {}

  async execute(input: TransitionMatterInput): Promise<Matter> {
    const matter = await this.repo.findById(input.matterId);
    // Why: 不存在与越界统一按未知目标处理——迁移、同态幂等和详情返回都不能泄露其他会话的台账。
    if (!matter || matter.conversationId !== input.conversationId) {
      throw new DomainError(`matter ${input.matterId} 不存在`, 'not_found');
    }
    assertTransitionPatchShape(input);
    if (matter.state === input.to) return this.applySameStatePatch(matter, input);

    // ---- 守卫 1+2+3：矩阵 + 触发者 + 宣告权 ----
    assertTransitionAllowed(matter, input);
    if (input.mergeTarget !== undefined) {
      throw new DomainError('merge_target 是补证字段，只能随同态窄补丁写入', 'validation');
    }
    const updated = await this.repo.transition(
      matter.id, matter.state, buildTransitionPatch(matter, input, new Date().toISOString()), matter.mergeTarget,
    );
    if (!updated) {
      return this.resolveConcurrentOutcome(matter, input.to, input.to === 'CLOSED' || input.to === 'SUPERSEDED' || input.to === 'ABANDONED');
    }
    return updated;
  }

  /** 同态窄补丁不是状态迁移；只允许载体与 merge_target，其余字段保持原值。 */
  private async applySameStatePatch(matter: Matter, input: TransitionMatterInput): Promise<Matter> {
    if (input.carrierKind === undefined && input.mergeTarget === undefined) return matter;
    if (matter.state === 'CLOSED' || matter.state === 'SUPERSEDED' || matter.state === 'ABANDONED') {
      throw new DomainError('终态 matter 不可同态补证或补救载体；请按既有翻案路径处理', 'validation');
    }
    if (input.carrierKind === null) {
      throw new DomainError(
        '载体补救失败：carrier_kind 只接受 scheduled_task/issue/partner_board——清空载体不是补救（处置请走 ABANDONED）',
        'validation',
      );
    }
    assertSameStatePatchInput(input);
    const mergeTarget = await this.resolveMergeTargetPatch(matter, input);
    const patched = await this.repo.transition(
      matter.id, matter.state, buildSameStatePatch(matter, input, new Date().toISOString(), mergeTarget), matter.mergeTarget,
    );
    if (!patched || patched.state !== matter.state) {
      throw new DomainError(`matter ${matter.id} 已被并发修改，同态补救未应用，请重读后重试`, 'conflict');
    }
    return patched;
  }

  private async resolveMergeTargetPatch(matter: Matter, input: TransitionMatterInput): Promise<Matter['mergeTarget']> {
    if (input.mergeTarget === undefined) return matter.mergeTarget;
    if (input.actor !== 'partner' && input.actor !== matter.ownerOtterId) {
      throw new DomainError('merge_target 补证只能由原 owner 或搭档执行', 'validation');
    }
    return assertMergeTargetEvidence(this.repo, input.conversationId, input.mergeTarget, { allowReceipt: true });
  }

  /**
   * 并发迁移已被另一方抢先（条件更新 changes=0）——读回当前态给调用方：
   * 已到目标态/已闭环 → 幂等返回；否则报冲突让调用方重试。
   */
  private async resolveConcurrentOutcome(matter: Matter, to: MatterState, isTerminal: boolean): Promise<Matter> {
    const current = await this.repo.findById(matter.id);
    if (current && (current.state === to || (current.state === 'CLOSED' && isTerminal))) {
      return current;
    }
    throw new DomainError(
      `matter ${matter.id} 状态已被并发迁移（期望 ${matter.state}，实际 ${current?.state ?? '不存在'}），请重试`,
      'conflict',
    );
  }
}
