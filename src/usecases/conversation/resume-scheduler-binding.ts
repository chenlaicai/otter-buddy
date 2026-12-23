/**
 * 恢复可信根分类（拍板④）：绑定 scheduler 运行中断不自动续跑。
 *
 * 三种队列地址类型分别找可信根，不是 invoke 祖先遍历一把抓：
 * - 普通 invoke：invoke.triggerEntryId → entry 链上溯（yield entry.invokeId →
 *   上一 invoke.triggerEntryId …），根 entry metadata.source==='scheduler' 即 scheduler 运行；
 * - exact signal：key 内嵌触发 entry id（exact-resume:v1:[conv, otter, entryId]），直查该 entry；
 * - exact watermark：队列行 trigger_entry_id 即触发 entry（committed trigger 才有队列行），直查。
 *
 * 判定三态：bound（根带 source:'scheduler' + 冻结约束）/ unbound（无标记=遗留或普通对话）/
 * unknown（根不可重建或读失败——临时读失败保持 pending，事件驱动再评估，不误挂）。
 */
import type { Entry } from '@entities/conversation/entry';
import type { Invoke } from '@entities/conversation/invoke';
import type { EntryRepository } from './entry-repository';
import type { InvokeRepository } from './invoke-repository';
import { isExactResumeKey } from '@entities/conversation/exact-resume-key';
import { randomUUID } from 'node:crypto';
import type { ResumePendingRepository } from './resume-pending-repository';
import type { HealingEventRepository } from '@usecases/healing/healing-event-repository';
import type { Logger } from '@usecases/ports/logger';

export type SchedulerBindingVerdict =
  | { kind: 'bound'; machineIds: string[]; rootEntry: Entry }
  | { kind: 'unbound' }
  /** 临时读失败（查询抛错）——保持 pending，事件驱动再评估，不误挂。 */
  | { kind: 'unknown' }
  /** 确认根不可重建（查询成功但行不存在/地址缺失/环/超深）——
   *  方案：永久 pending 不可接受，落 source_unverifiable 终态（原因可查）。 */
  | { kind: 'unrebuildable' };

/** 上溯深度上限（防环/病态链）：真实獭链 hop 数远低于此。 */
const MAX_ANCESTOR_DEPTH = 32;

interface ClassifyDeps {
  entryRepo: EntryRepository;
  invokeRepo: InvokeRepository;
}

/** entry 是否 scheduler 触发锚点（服务端可信根标记）——命中返回冻结约束，未命中返回 null。 */
function schedulerConstraintOf(entry: Entry): string[] | null {
  if (entry.metadata?.source !== 'scheduler') return null;
  const raw = entry.metadata.requiredExecutionMachineIds;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return raw.every((v): v is string => typeof v === 'string' && v.length > 0) ? raw : null;
}

/** 跳解析结果：trigger_entry_id 是多态地址——entry id 或遗留 invoke 祖先 id
 *  （恢复链老形态，与 recovery-routing 的 getInvokeById→getEntryById 回落同款）。 */
type Hop = { kind: 'entry'; entry: Entry } | { kind: 'invoke'; invoke: Invoke } | null;

/** 按 id 解析下一跳：先 entry 后遗留 invoke；读抛错与查无行区分（前者 unknown 后者 unrebuildable）。 */
async function resolveHop(deps: ClassifyDeps, id: string): Promise<Hop | 'read-error'> {
  const entry = await deps.entryRepo.getEntryById(id).catch(() => 'read-error' as const);
  if (entry === 'read-error') return 'read-error';
  if (entry) return { kind: 'entry', entry };
  const invoke = await deps.invokeRepo.getInvokeById(id).catch(() => 'read-error' as const);
  if (invoke === 'read-error') return 'read-error';
  if (invoke) return { kind: 'invoke', invoke };
  return null;
}

/** 从遗留 invoke 祖先地址继续上溯（有界）：沿 invoke.triggerEntryId 链找 entry 根。 */
async function classifyFromLegacyInvoke(
  deps: ClassifyDeps,
  start: Invoke,
  seen: Set<string>,
): Promise<SchedulerBindingVerdict> {
  let current: Invoke = start;
  seen.add(current.id);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    if (!current.triggerEntryId) return { kind: 'unbound' }; // 到根（旧形态直调）=遗留
    if (seen.has(current.triggerEntryId)) return { kind: 'unrebuildable' }; // 环
    seen.add(current.triggerEntryId);
    const hop = await resolveHop(deps, current.triggerEntryId);
    if (hop === 'read-error') return { kind: 'unknown' };
    if (!hop) return { kind: 'unrebuildable' };
    if (hop.kind === 'entry') return classifyByEntryAncestry(deps, hop.entry, seen);
    current = hop.invoke;
  }
  return { kind: 'unrebuildable' }; // 超深=结构性病态
}

/** 从 exact key 解析触发 entry id（exact-resume:v1:[conv, otter, entryId]）。 */
function exactKeyTriggerEntryId(key: string): string | null {
  try {
    const parsed: unknown = JSON.parse(key.slice('exact-resume:v1:'.length));
    if (Array.isArray(parsed) && typeof parsed[2] === 'string') return parsed[2];
    return null;
  } catch {
    return null;
  }
}

/** 按触发 entry 直查判定（exact signal / watermark 共用）。 */
async function classifyByTriggerEntry(
  deps: ClassifyDeps,
  triggerEntryId: string | null,
): Promise<SchedulerBindingVerdict> {
  if (!triggerEntryId) return { kind: 'unrebuildable' }; // 地址缺失=确认不可重建
  const hop = await resolveHop(deps, triggerEntryId);
  if (hop === 'read-error') return { kind: 'unknown' }; // 临时读失败——保持 pending
  if (!hop) return { kind: 'unrebuildable' }; // 查询成功但行不存在=确认缺失
  if (hop.kind === 'invoke') {
    // 遗留 invoke 祖先地址（老恢复链形态）——继续沿其 trigger 链上溯
    return classifyFromLegacyInvoke(deps, hop.invoke, new Set([triggerEntryId]));
  }
  const entry = hop.entry;
  // 触发 entry 自身是 scheduler 锚点 → 直接判定（scheduler 直发触发形态）
  const direct = schedulerConstraintOf(entry);
  if (direct) return { kind: 'bound', machineIds: direct, rootEntry: entry };
  if (entry.metadata?.source === 'scheduler') return { kind: 'unbound' };
  // 触发 entry 是 user/yield——沿 invoke 祖先链上溯（与普遍 invoke 同逻辑）
  return classifyByEntryAncestry(deps, entry);
}

/** 上溯单步结果：下一跳 entry / 遗留 invoke / 终局判定（判别联合控复杂度）。 */
type AncestryStep = { next: Entry } | { legacy: Invoke } | SchedulerBindingVerdict;

/** 从 entry 经属主 invoke 解析下一跳（环/缺失/读失败在此定生死）。 */
async function ancestryStep(deps: ClassifyDeps, invokeId: string, seen: Set<string>): Promise<AncestryStep> {
  const parent = await deps.invokeRepo.getInvokeById(invokeId)
    .catch(() => 'read-error' as const);
  if (parent === 'read-error') return { kind: 'unknown' }; // 临时读失败
  if (!parent?.triggerEntryId) return { kind: 'unrebuildable' }; // 父 invoke 缺失=确认不可重建
  if (seen.has(parent.triggerEntryId)) return { kind: 'unrebuildable' }; // 环=结构性病态
  seen.add(parent.triggerEntryId);
  // trigger_entry_id 多态：entry id 或遗留 invoke 祖先 id
  const hop = await resolveHop(deps, parent.triggerEntryId);
  if (hop === 'read-error') return { kind: 'unknown' };
  if (!hop) return { kind: 'unrebuildable' };
  return hop.kind === 'invoke' ? { legacy: hop.invoke } : { next: hop.entry };
}

/** invoke 祖先链上溯（有界）：根 entry 判定。 */
async function classifyByEntryAncestry(
  deps: ClassifyDeps,
  start: Entry,
  seen: Set<string> = new Set([start.id]),
): Promise<SchedulerBindingVerdict> {
  let current: Entry = start;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const direct = schedulerConstraintOf(current);
    if (direct) return { kind: 'bound', machineIds: direct, rootEntry: current };
    if (current.metadata?.source === 'scheduler') return { kind: 'unbound' };
    if (!current.invokeId) return { kind: 'unbound' }; // 到根（user entry 等无 invoke 属主）
    const step = await ancestryStep(deps, current.invokeId, seen);
    if ('next' in step) { current = step.next; continue; }
    if ('legacy' in step) return classifyFromLegacyInvoke(deps, step.legacy, seen);
    return step;
  }
  return { kind: 'unrebuildable' }; // 超深=结构性病态（真实獭链远低于上限）
}

/**
 * 队列项可信根分类。
 * @param invokeId 队列地址（普通 invoke id 或 exact key）
 * @param triggerEntryId 队列行 trigger_entry_id（watermark 地址；可为 null）
 */
export async function classifySchedulerBinding(
  deps: ClassifyDeps,
  invokeId: string,
  triggerEntryId: string | null,
): Promise<SchedulerBindingVerdict> {
  // exact signal：key 内嵌触发 entry id——不是 invoke id，不能走祖先遍历
  if (isExactResumeKey(invokeId)) {
    return classifyByTriggerEntry(deps, exactKeyTriggerEntryId(invokeId));
  }
  // watermark 地址：队列行 trigger_entry_id 即 committed 触发 entry，直查
  if (triggerEntryId) {
    return classifyByTriggerEntry(deps, triggerEntryId);
  }
  // 普通 invoke：invoke.triggerEntryId 起上溯
  const invoke = await deps.invokeRepo.getInvokeById(invokeId)
    .catch(() => 'read-error' as const);
  if (invoke === 'read-error') return { kind: 'unknown' }; // 临时读失败
  if (!invoke) return { kind: 'unrebuildable' }; // invoke 行不存在=确认缺失
  if (!invoke.triggerEntryId) return { kind: 'unbound' }; // scheduler 直调无锚点（旧形态）=遗留
  const hop = await resolveHop(deps, invoke.triggerEntryId);
  if (hop === 'read-error') return { kind: 'unknown' };
  if (!hop) return { kind: 'unrebuildable' };
  if (hop.kind === 'invoke') return classifyFromLegacyInvoke(deps, hop.invoke, new Set([invoke.id]));
  return classifyByEntryAncestry(deps, hop.entry);
}

/** 守卫依赖面（resume-interrupted-service 注入）。 */
export interface GuardDeps {
  entryRepo: EntryRepository;
  invokeRepo: InvokeRepository;
  resumePendingRepo: ResumePendingRepository;
  sendSystemEntry: (conversationId: string, body: string) => Promise<unknown>;
  healingRepo?: HealingEventRepository | null;
  logger: Logger;
}

export interface ResumeQueueItem {
  invokeId: string;
  conversationId: string;
  otterId: string;
  triggerEntryId: string | null;
}

export interface ResumeTrigger {
  /** connector 完成上线后的定向重查；缺省为进程重启恢复。 */
  deviceOnline?: string;
  handoffReady?: true;
}

/** 守卫队列项面（与 ResumeQueueItem 结构兼容）。 */
export type GuardItem = ResumeQueueItem;

  /** 绑定 scheduler 运行的恢复守卫（拍板④）。
   *  返回 true = 本轮跳过（bound 已挂起 / unknown 保持 pending 待事件驱动再评估——
   *  临时读失败不误挂）；false = unbound 放行（legacy 语义不变）。 */
export async function guardSchedulerBoundResume(deps: GuardDeps, item: GuardItem): Promise<boolean> {
  // room 围栏行（claim 必拒）不可能是 scheduler 绑定运行——放行走既有 claim 拒绝路径，
  // 不让守卫的 invoke 读越过 room 的 stale-read 闸门（房间语义有独立溯源审查）。
  if (await deps.resumePendingRepo.isRoomFencedPending?.(item.invokeId).catch(() => false)) return false;
  const verdict: SchedulerBindingVerdict = await classifySchedulerBinding(
    { entryRepo: deps.entryRepo, invokeRepo: deps.invokeRepo },
    item.invokeId,
    item.triggerEntryId,
  ).catch((): SchedulerBindingVerdict => ({ kind: 'unknown' }));
  if (verdict.kind === 'unbound') return false;
  if (verdict.kind === 'bound') {
    await suspendSchedulerBoundRun(deps, item, verdict);
  } else if (verdict.kind === 'unrebuildable') {
    // 方案：确认根不可重建永久 pending 不可接受——source_unverifiable 终态（原因可查）
    await suspendWithReason(
      deps, item,
      'source_unverifiable',
      `[定时任务恢复终止] 一个中断运行的触发根不可重建（invoke/entry 行已不存在），`
      + `无法判定是否绑定任务，按 source_unverifiable 落终态不再自动恢复。`
      + `如需续跑请人工显式发起（挂起原因已持久留痕）。`,
    );
  }
  return true;
}

/** 通用挂起（原子认领 + 终态 + 原因 + 提示 + healing）——bound 与 unrebuildable 共用机械。 */
async function suspendWithReason(
  deps: GuardDeps,
  item: GuardItem,
  reason: string,
  noticeBody: string,
): Promise<void> {
  const won = await deps.resumePendingRepo.suspendResumeItem?.(
    item.invokeId, reason, new Date().toISOString(),
  ).catch(() => false);
  if (!won) return; // 他人已认领/已终态——提示归赢家（幂等）
  try {
    await deps.sendSystemEntry(item.conversationId, noticeBody);
  } catch (err) {
    deps.logger.warn('resume suspend notice failed (non-fatal, reason persisted)', {
      invokeId: item.invokeId, reason, error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!deps.healingRepo) return;
  try {
    await deps.healingRepo.create({
      id: randomUUID(), messageId: '', conversationId: item.conversationId, otterId: item.otterId,
      errorType: 'other', severity: 'medium',
      description: `恢复队列项已挂起：invoke ${item.invokeId}，原因 ${reason}`,
      suggestion: '人工核对后显式重跑或忽略',
      context: { invokeId: item.invokeId, reason, reasonCode: reason },
      status: 'open', resolution: null,
      createdAt: new Date().toISOString(), resolvedAt: null,
    });
  } catch (err) {
    deps.logger.warn('resume suspend healing write failed', {
      invokeId: item.invokeId, error: err instanceof Error ? err.message : String(err),
    });
  }
}

  /** 挂起绑定 scheduler 运行：failed 终态 + settle_reason 原子同写（原因可查——
   *  崩溃在终态后、提示前时原因仍可从队列行直查）+ 赢得方发提示（原子认领幂等）
   *  + healing 落账。提示尽力，终态可靠。 */
async function suspendSchedulerBoundRun(
  deps: GuardDeps,
  item: GuardItem,
  verdict: Extract<SchedulerBindingVerdict, { kind: 'bound' }>,
): Promise<void> {
    const reason = `scheduler-bound:${verdict.machineIds.join(',')}`;
    const won = await deps.resumePendingRepo.suspendResumeItem?.(
      item.invokeId, reason, new Date().toISOString(),
    ).catch(() => false);
    if (!won) return; // 他人已认领/已终态——提示归赢家（幂等）
    const senderName = verdict.rootEntry.senderName ?? '';
    const taskName = senderName.startsWith('scheduler:') ? senderName.slice('scheduler:'.length) : null;
    const body = `[定时任务恢复挂起] ${taskName ? `定时任务「${taskName}」` : '一个绑定定时任务'}的中断运行未自动续跑：`
      + `目标机 ${verdict.machineIds.join(', ')} 离线或结果未确认。请人工核对执行效果后显式重跑`
      + `（挂起原因已持久留痕：${reason}）。`;
    try {
      await deps.sendSystemEntry(item.conversationId, body);
    } catch (err) {
      deps.logger.warn('scheduler-bound suspend notice failed (non-fatal, reason persisted)', {
        invokeId: item.invokeId, error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!deps.healingRepo) return;
    try {
      await deps.healingRepo.create({
        id: randomUUID(), messageId: '', conversationId: item.conversationId, otterId: item.otterId,
        errorType: 'other', severity: 'medium',
        description: `绑定定时任务中断运行已挂起（不自动续跑）：invoke ${item.invokeId}，目标机 ${verdict.machineIds.join(', ')}`,
        suggestion: '人工核对原执行效果后显式重跑；禁止改派其他机器',
        context: { invokeId: item.invokeId, reason, reasonCode: 'scheduler-bound-suspend' },
        status: 'open', resolution: null,
        createdAt: new Date().toISOString(), resolvedAt: null,
      });
    } catch (err) {
      deps.logger.warn('scheduler-bound suspend healing write failed', {
        invokeId: item.invokeId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }


