/**
 * matter_sweep 报告文本组装（独立模块：控制单文件行数并让终态对账与预算截断规则可集中审阅）。
 */
import { matterShortAnchor } from "@usecases/matter/register-matter";
import {
  ZOMBIE_STALL_THRESHOLD_HOURS,
  type MatterSweep,
  type MatterSweepStall,
  type MatterSweepStalledRow,
  type MatterTerminalReconciliationResult,
  type MatterTerminalReconciliationItem,
} from "@usecases/matter/matter-sweep";

const SWEEP_SECTION_DISPLAY_LIMIT = 20;
const TERMINAL_ITEM_DISPLAY_LIMIT = 30;
const SWEEP_ITEM_TITLE_MAX = 100;

function truncateDisplayText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

/** 无载体 OPEN 节输出（拆出控 sweep exec 语句数——语义强于停滞「提醒」：点名要求当场三选一处置） */
function formatCarrierlessSection(carrierless: MatterSweepStall[]): string[] {
  if (carrierless.length === 0) {
    return ["无载体 OPEN 待处置：无"];
  }
  const lines = [`无载体 OPEN 待处置（${carrierless.length} 件——登记时没写载体的祖父债，要求当场三选一处置）：`];
  for (const m of carrierless.slice(0, SWEEP_SECTION_DISPLAY_LIMIT)) {
    lines.push(formatStallLine(m));
  }
  if (carrierless.length > SWEEP_SECTION_DISPLAY_LIMIT) {
    lines.push(`（本节共 ${carrierless.length} 件，仅展开前 ${SWEEP_SECTION_DISPLAY_LIMIT} 件，其余 ${carrierless.length - SWEEP_SECTION_DISPLAY_LIMIT} 件未展开以保输出预算）`);
  }
  lines.push("处置口径：①补定时任务载体（transition_matter 携 carrier_kind=scheduled_task+carrier_ref=任务ID）；②转正式 issue（补 carrier_kind=issue+carrier_ref=#号）；③不值得做→transition 到 ABANDONED 写明理由。跨对话 matter 你不可代处置——点名让 owner/搭档当场处置。");
  return lines;
}

function formatTerminalItemLine(item: MatterTerminalReconciliationItem): string {
  const { matter } = item;
  const owner = matter.ownerOtterId ? `owner=${matter.ownerOtterId}` : 'owner=未登记';
  const action = item.status === 'merged'
    ? '回原对话由 owner 核实残余义务后按既有 fact/裁决路径处置；跨对话不可代签'
    : item.status === 'open'
      ? 'PR 尚未合入，继续等待，不按已履行关账'
      : item.status === 'closed_unmerged'
        ? 'PR 未合入即关闭，回原对话人工分流'
        : '人工核验或修复取证后复扫；未知不计通过';
  return `[${matterShortAnchor(matter.id)}] ${truncateDisplayText(matter.title, SWEEP_ITEM_TITLE_MAX)}\n`
    + `  原对话: ${matter.conversationId} · 当前: ${matter.state} · 等待: ${matter.waitingOn ?? 'none'}${matter.waitingFor ? `（${matter.waitingFor}）` : ''}\n`
    + `  下一步: ${owner} / 搭档——${action}`;
}

function countTerminalStatuses(items: MatterTerminalReconciliationItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  return counts;
}

function groupTerminalItems(items: MatterTerminalReconciliationItem[]): Map<string, MatterTerminalReconciliationItem[]> {
  const groups = new Map<string, MatterTerminalReconciliationItem[]>();
  for (const item of items) {
    const target = item.matter.mergeTarget;
    const key = target ? `${target.host}/${target.repository}/${target.number}` : 'unbound';
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return groups;
}

function formatTerminalGroup(key: string, items: MatterTerminalReconciliationItem[]): string[] {
  const first = items[0]!;
  const target = first.matter.mergeTarget;
  const header = target
    ? `PR ${key} · ${first.evidence?.url ?? target.repository + '/pull/' + target.number}`
    : '未绑定 merge_target（不从标题或裸号猜测）';
  const lines = [header];
  if (first.evidence?.mergedAt) lines.push(`  合入证据: mergedAt=${first.evidence.mergedAt} · mergeCommit=${first.evidence.mergeCommit}`);
  if (first.reason) lines.push(`  取证状态: ${first.reason}`);
  for (const item of items) lines.push(formatTerminalItemLine(item));
  return lines;
}

function formatTerminalDetails(items: MatterTerminalReconciliationItem[]): string[] {
  const lines: string[] = [];
  let shown = 0;
  for (const [key, group] of groupTerminalItems(items)) {
    const remainingQuota = Math.max(0, TERMINAL_ITEM_DISPLAY_LIMIT - shown);
    const allowed = Math.min(group.length, remainingQuota);
    if (allowed > 0) {
      lines.push(...formatTerminalGroup(key, group.slice(0, allowed)));
      shown += allowed;
    }
  }
  if (shown < items.length) {
    lines.push(`（终态明细共 ${items.length} 件，仅展开前 ${shown} 件，其余 ${items.length - shown} 件省略；上方状态计数与覆盖口径均为全量）`);
  }
  return lines;
}

function formatResumeCursor(result: MatterTerminalReconciliationResult): string {
  const cursor = result.nextCursor
    ? JSON.stringify({ updated_at: result.nextCursor.updatedAt, id: result.nextCursor.id })
    : '从页首重扫';
  return `未扫页未计通过；续扫游标: ${cursor}`;
}

/** 全集与续扫尾段分开标记，避免尾段被当成清零证明。 */
function terminalCoverageLabel(result: MatterTerminalReconciliationResult): string {
  return result.fullCoverage ? '全集扫描完整' : result.complete ? '续扫尾段完整（非全集）' : '扫描中断';
}

function formatTerminalReconciliationSection(result: MatterTerminalReconciliationResult): string[] {
  const counts = countTerminalStatuses(result.items);
  const merged = counts.get('merged') ?? 0;
  const coverage = terminalCoverageLabel(result);
  const lines = [
    `终态对账：本次覆盖 ${result.scannedCount} 件 WAITING_PARTNER · ${result.pageCount} 页 · ${coverage} · fullCoverage=${result.fullCoverage}`,
    `状态计数：MERGED=${merged} · OPEN=${counts.get('open') ?? 0} · CLOSED未合入=${counts.get('closed_unmerged') ?? 0} · 未知=${counts.get('unknown') ?? 0} · 未绑定=${counts.get('unbound') ?? 0}`,
    `MERGED 且仍 WAITING_PARTNER = ${merged}（>0 表示问题还在；以下仅是证据与处置路由，不是自动关账）`,
  ];
  if (result.error) lines.push(`中断原因: ${result.error}`);
  if (!result.complete) lines.push(formatResumeCursor(result));
  if (result.complete && !result.fullCoverage) lines.push('本次仅覆盖续扫尾段，不得据此清零；请从页首完整重扫后再作全集判断。');
  lines.push(...formatTerminalDetails(result.items));
  return lines;
}

function formatStalledSection(result: Awaited<ReturnType<MatterSweep['execute']>>): string[] {
  const stalled = result.stalled;
  if (stalled.length === 0) return ['停滞 matter：无'];
  const lines = [`停滞 matter（${stalled.length} 件）：`];
  for (const matter of stalled.slice(0, SWEEP_SECTION_DISPLAY_LIMIT)) lines.push(formatStallLine(matter));
  if (stalled.length > SWEEP_SECTION_DISPLAY_LIMIT) {
    lines.push(`（本节共 ${stalled.length} 件，仅展开前 ${SWEEP_SECTION_DISPLAY_LIMIT} 件，其余 ${stalled.length - SWEEP_SECTION_DISPLAY_LIMIT} 件未展开以保输出预算）`);
  }
  if (result.truncated.stalled) lines.push('（已达 200 件上限——清单截断，尚有未显示的停滞件）');
  if (stalled.some(m => m.stalledHours > ZOMBIE_STALL_THRESHOLD_HOURS)) {
    // 僵尸债归口引导：超 14 天件不进对话呈报面，走维护通道处置
    lines.push('僵尸件归口：存在超 14 天停滞件——处置走维护通道（owner 转 issue / 日报段跟进 / 明确 ABANDONED），不在任何对话呈报面呈给搭档（含改写转述）。');
  }
  return lines;
}

function formatUnregisteredYieldSection(entries: Awaited<ReturnType<MatterSweep['execute']>>['unregisteredYields'], yieldLookbackDays: number): string[] {
  if (entries.length === 0) return [`候选漏登记 yield：本次未返回候选（近 ${yieldLookbackDays} 天）；不能据此断定没有漏登记。`];
  const lines = [`候选漏登记 yield（${entries.length} 条，近 ${yieldLookbackDays} 天，已排除已登记 matter）：`];
  for (const entry of entries.slice(0, SWEEP_SECTION_DISPLAY_LIMIT)) lines.push(formatYieldLine(entry));
  if (entries.length > SWEEP_SECTION_DISPLAY_LIMIT) {
    lines.push(`（本节共 ${entries.length} 条，仅展开前 ${SWEEP_SECTION_DISPLAY_LIMIT} 条，其余 ${entries.length - SWEEP_SECTION_DISPLAY_LIMIT} 条未展开以保输出预算）`);
  }
  lines.push('（这些是近窗口内未找到同一 originMessageId 对应待办的交回搭档记录。是否需要搭档行动未知，不等于正式待办；不要从交棒正文猜测意图。按 originMessageId 去重。）');
  return lines;
}

export function buildMatterSweepReport(
  result: Awaited<ReturnType<MatterSweep['execute']>>,
  yieldLookbackDays: number,
): string {
  // 呈报面禁线横幅常驻首行；终态对账紧随横幅前置，避免后方长清单挤占单响应显示预算
  const lines: string[] = [
    '⚠️ 獭侧维护视图（跨对话全量，含他对话与超龄僵尸件）——禁止呈报搭档（含改写转述）。',
    '搭档问「把待办列清楚/我有什么待办」的呈报通路：list_matters（本对话板）+ list_partner_pending_matters（跨对话等搭档动作的活件）——本输出不在呈报面。',
    '',
    ...formatTerminalReconciliationSection(result.terminalReconciliation),
    '',
    ...formatCarrierlessSection(result.carrierlessOpen),
  ];
  if (result.truncated.carrierlessOpen) lines.push('（已达 200 件上限——清单截断，尚有未显示的无载体件；请优先处置最早登记者）');
  lines.push('', ...formatStalledSection(result));
  lines.push('', ...formatUnregisteredYieldSection(result.unregisteredYields, yieldLookbackDays));
  return lines.join('\n');
}

/** 停滞 matter 单行格式化（短锚+标题+状态+等待方+等待时长） */
function formatStallLine(m: MatterSweepStall): string {
  const anchor = matterShortAnchor(m.id);
  const stateLabel = ({ OPEN: 'OPEN（无人认领）', WAITING_PARTNER: 'WAITING_PARTNER（等搭档）', WAITING_OTTER: 'WAITING_OTTER（等协作獭）' } as Record<string, string>)[m.state] ?? m.state;
  const waitDesc = m.waitingOn ? `等待 ${m.waitingOn}${m.waitingFor ? `（${m.waitingFor}）` : ''}` : '无明确等待方';
  return `[${anchor}] ${truncateDisplayText(m.title, SWEEP_ITEM_TITLE_MAX)}\n  状态: ${stateLabel} · ${m.stalledHours}h 未动 · ${waitDesc}`;
}

/** 漏登记 yield 单行格式化（yield 条目锚点+去重键+来源+时间） */
function formatYieldLine(y: MatterSweepStalledRow): string {
  const shortId = y.id.slice(0, 8);
  const bodyPreview = y.body ? (y.body.length > 60 ? y.body.slice(0, 60) + '…' : y.body) : '';
  return `[yield:${shortId}] ${y.senderName || y.senderId || '未知獭'} · ${y.createdAt}\n  originMessageId=${y.originMessageId}\n  ${bodyPreview}`;
}
