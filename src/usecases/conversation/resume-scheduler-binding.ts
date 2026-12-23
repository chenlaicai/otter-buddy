/**
 * 恢复可信根分类（F20261223schof 拍板④）：绑定 scheduler 运行中断不自动续跑。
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
import type { EntryRepository } from './entry-repository';
import type { InvokeRepository } from './invoke-repository';
import { isExactResumeKey } from '@entities/conversation/exact-resume-key';

export type SchedulerBindingVerdict =
  | { kind: 'bound'; machineIds: string[]; rootEntry: Entry }
  | { kind: 'unbound' }
  | { kind: 'unknown' };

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
  if (!triggerEntryId) return { kind: 'unknown' };
  const entry = await deps.entryRepo.getEntryById(triggerEntryId).catch(() => null);
  if (!entry) return { kind: 'unknown' };
  // 触发 entry 自身是 scheduler 锚点 → 直接判定（scheduler 直发触发形态）
  const direct = schedulerConstraintOf(entry);
  if (direct) return { kind: 'bound', machineIds: direct, rootEntry: entry };
  if (entry.metadata?.source === 'scheduler') return { kind: 'unbound' };
  // 触发 entry 是 user/yield——沿 invoke 祖先链上溯（与普遍 invoke 同逻辑）
  return classifyByEntryAncestry(deps, entry);
}

/** invoke 祖先链上溯（有界）：根 entry 判定。 */
async function classifyByEntryAncestry(deps: ClassifyDeps, start: Entry): Promise<SchedulerBindingVerdict> {
  let current: Entry = start;
  const seen = new Set<string>([current.id]);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const direct = schedulerConstraintOf(current);
    if (direct) return { kind: 'bound', machineIds: direct, rootEntry: current };
    if (current.metadata?.source === 'scheduler') return { kind: 'unbound' };
    if (!current.invokeId) return { kind: 'unbound' }; // 到根（user entry 等无 invoke 属主）
    const parent = await deps.invokeRepo.getInvokeById(current.invokeId).catch(() => null);
    if (!parent?.triggerEntryId) return { kind: 'unknown' }; // 根不可重建——保持 pending
    if (seen.has(parent.triggerEntryId)) return { kind: 'unknown' }; // 环防御
    seen.add(parent.triggerEntryId);
    const parentEntry = await deps.entryRepo.getEntryById(parent.triggerEntryId).catch(() => null);
    if (!parentEntry) return { kind: 'unknown' };
    current = parentEntry;
  }
  return { kind: 'unknown' }; // 超深——保持 pending，不误挂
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
  const invoke = await deps.invokeRepo.getInvokeById(invokeId).catch(() => null);
  if (!invoke) return { kind: 'unknown' };
  if (!invoke.triggerEntryId) return { kind: 'unbound' }; // scheduler 直调无锚点（旧形态）=遗留
  const entry = await deps.entryRepo.getEntryById(invoke.triggerEntryId).catch(() => null);
  if (!entry) return { kind: 'unknown' };
  return classifyByEntryAncestry(deps, entry);
}
