import { parseHealingTimestamp } from "@entities/healing/healing-timestamp";
/**
 * Healing 相关工具：speak healing 参数校验/落账和 healing event 管理。
 */

import type { HealingEventRepository, HealingEventBatchFilter } from "@usecases/healing/healing-event-repository";
import type { HealingEvent, HealingResolutionAction, HealingEventStatus, HealingErrorType, HealingSeverity } from "@entities/healing/healing-event";
import { healingAlertRegistry } from "@usecases/healing/healing-alert-registry";
import { isHealingProbeEvent } from "@usecases/healing/constants";
import type { Logger } from "@usecases/ports/logger";
import type { ToolContext, AgentTool, ToolResponse } from "@usecases/ports/agent-tools";
import { textResponse, errorResponse } from "@usecases/ports/agent-tools";

/** 模型自报 healing 的合法 type 集合（走 speak healing 参数，非框架层自动写库类型） */
const SELF_REPORT_TYPES: ReadonlySet<string> = new Set([
  'tool_failure', 'missing_context', 'wrong_tool', 'format_violation',
  'knowledge_gap', 'performance', 'other', 'tool_use_feedback', 'runtime_status_mismatch',
]);

const SELF_REPORT_SEVERITIES: ReadonlySet<string> = new Set(['low', 'medium', 'high']);
const MAX_FIELD_LENGTH = 500;
const MAX_ISSUES_PER_SPEAK = 10;

/** 完整 UUID 形态判定：命中则直传仓库层，否则按唯一前缀（短锚）展开 */
const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 短锚展开：完整 UUID 直传；空白条目直接拒（空串经 LIKE 转义会成 % 全表命中，
 *  单事件库下被误判唯一，绝不能进匹配路径）；其余先精确匹配（存量自定义 id 优先，
 *  避免存在更长同前缀兄弟时被误判歧义），miss 再按唯一前缀匹配——命中多条 = 歧义
 *  （列候选完整 id），零命中 = 不存在（fail-closed，不猜不静默）。
 *  处置简报样本行只展示事件 id 前 8 位并承诺工具接受短锚，本函数是承诺的兑现点。
 *  解析失败条目不执行、经 parseErrors 参与部分失败回执，语义与执行失败一致。 */
async function expandEventIds(
  healingRepo: HealingEventRepository,
  ids: string[],
): Promise<{ expandedIds: string[]; parseErrors: string[] }> {
  const expandedIds: string[] = [];
  const parseErrors: string[] = [];
  // 歧义候选展示上限：生产库 healing_events 已达 5451 行（2026-12-01 实测），
  // 短前缀输入可命中数十条，无界候选会撑爆回执——超限时列前 20 条并标注总量超限。
  const CANDIDATE_CAP = 20;
  for (const raw of ids) {
    if (!raw.trim()) {
      parseErrors.push('空白条目: eventIds 禁止空/空白字符串（空模式会全表命中，禁止猜事件）');
      continue;
    }
    if (FULL_UUID_RE.test(raw)) { expandedIds.push(raw); continue; }
    const exact = await healingRepo.findById(raw);
    if (exact) { expandedIds.push(exact.id); continue; }
    const matches = await healingRepo.findByIdPrefix(raw, CANDIDATE_CAP);
    if (matches.length === 0) {
      parseErrors.push(`${raw}: healing event 不存在: ${raw}`);
    } else if (matches.length > CANDIDATE_CAP) {
      const shown = matches.slice(0, CANDIDATE_CAP).map(m => m.id).join(', ');
      parseErrors.push(`${raw}: 短锚歧义，匹配超过 ${CANDIDATE_CAP} 条（列前 ${CANDIDATE_CAP} 条：${shown}）`);
    } else if (matches.length > 1) {
      parseErrors.push(`${raw}: 短锚歧义，匹配 ${matches.length} 条（${matches.map(m => m.id).join(', ')}）`);
    } else {
      expandedIds.push(matches[0].id);
    }
  }
  return { expandedIds, parseErrors };
}

/** speak healing 参数的 JSON Schema：白名单与 parseHealingParam 同源维护 */
export const SPEAK_HEALING_PARAM_SCHEMA = {
  type: "array",
  description: "系统自愈上报（可选）。遇系统问题（工具故障/检索缺失/格式异常/工具难用等）时填，每条一个 issue；没遇到问题就不传。",
  items: {
    type: "object",
    properties: {
      type: {
        type: "string",
        enum: [...SELF_REPORT_TYPES],
        description: "问题类型。工具难用/参数反直觉/多余报 tool_use_feedback（description 以 [tool:工具名] 开头）。",
      },
      severity: { type: "string", enum: [...SELF_REPORT_SEVERITIES], description: "严重度，缺省 low。" },
      description: { type: "string", description: "一句话描述问题（必填）。" },
      suggestion: { type: "string", description: "建议的处置（可选）。" },
    },
    required: ["type", "description"],
  },
} as const;

/** speak healing 参数解析后的一条 issue（已校验合法） */
export interface HealingIssueParam {
  type: HealingErrorType;
  severity: HealingSeverity;
  description: string;
  suggestion: string;
}

export interface HealingParamResult {
  issues: HealingIssueParam[];
  error: string | null;
}

/** 单条 severity 合法化（缺省 low；非法返回 error） */
function normalizeSeverity(raw: unknown, index: number): { value: HealingSeverity; error: null } | { value: null; error: string } {
  if (raw === undefined || raw === null) return { value: 'low', error: null };
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (!v) return { value: 'low', error: null };
    if (SELF_REPORT_SEVERITIES.has(v)) return { value: v as HealingSeverity, error: null };
  }
  return { value: null, error: `healing 参数第 ${index + 1} 条 severity 非法，可选 low / medium / high。` };
}

/** 单条 issue 合法化（非法返回可操作 error） */
function normalizeIssueItem(item: unknown, index: number): { issue: HealingIssueParam } | { error: string } {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return { error: `healing 参数第 ${index + 1} 条必须是对象（含 type/description 字段）。` };
  }
  const obj = item as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  if (!type) {
    return { error: `healing 参数第 ${index + 1} 条缺 type 字段（必填）。可选：${[...SELF_REPORT_TYPES].join(' / ')}。` };
  }
  if (!SELF_REPORT_TYPES.has(type)) {
    return { error: `healing 参数第 ${index + 1} 条 type "${type}" 不在白名单。可选：${[...SELF_REPORT_TYPES].join(' / ')}。` };
  }
  const description = typeof obj.description === 'string' ? obj.description.trim() : '';
  if (!description) {
    return { error: `healing 参数第 ${index + 1} 条缺 description 字段（必填，一句话描述问题）。` };
  }
  const severity = normalizeSeverity(obj.severity, index);
  if (severity.error) return { error: severity.error };
  return {
    issue: {
      type: type as HealingErrorType,
      severity: severity.value as HealingSeverity,
      description: description.slice(0, MAX_FIELD_LENGTH),
      suggestion: typeof obj.suggestion === 'string' ? obj.suggestion.trim().slice(0, MAX_FIELD_LENGTH) : '',
    },
  };
}

/**
 * 校验 speak 的 healing 结构化参数（healing 从 body 文本标签改为独立参数）。
 * 未传/空 → 空 issues；非法 → 可操作 error（原子阻断发言，不落账不建 entry）。
 */
export function parseHealingParam(raw: unknown): HealingParamResult {
  if (raw === undefined || raw === null) return { issues: [], error: null };
  if (!Array.isArray(raw)) {
    return { issues: [], error: 'healing 参数必须是 issue 数组（如 [{"type":"tool_use_feedback","description":"..."}]）；没遇到问题就不传该参数。' };
  }
  if (raw.length === 0) return { issues: [], error: null };
  if (raw.length > MAX_ISSUES_PER_SPEAK) {
    return { issues: [], error: `healing 参数最多 ${MAX_ISSUES_PER_SPEAK} 条（收到 ${raw.length} 条），请精简。` };
  }
  const issues: HealingIssueParam[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const normalized = normalizeIssueItem(raw[i], i);
    if ('error' in normalized) return { issues: [], error: normalized.error };
    issues.push(normalized.issue);
  }
  return { issues, error: null };
}

/**
 * 落账 healing issues（从 interceptHealingReport 迁移，参数法专用）。
 * high → healingAlertRegistry.enqueue + repo.create；fire-and-forget 双写各自失败不阻塞对方
 * （审计面以 healing_events 为准，语义同）。
 */
export function persistHealingIssues(issues: HealingIssueParam[], ctx: ToolContext, repo: HealingEventRepository, logger?: Logger): void {
  if (issues.length === 0) return;
  const now = new Date().toISOString();
  const meta = { otterId: ctx.otterId, conversationId: ctx.conversationId, messageId: ctx.currentMessageId };
  for (const issue of issues) {
    if (issue.severity === 'high') {
      logger?.warn('High severity healing event', { type: issue.type, description: issue.description });
      healingAlertRegistry.enqueue(ctx.conversationId, {
        eventId: crypto.randomUUID(),
        conversationId: ctx.conversationId,
        otterId: ctx.otterId,
        errorType: issue.type,
        description: issue.description,
        createdAt: now,
      });
    }
    repo.create({
      id: crypto.randomUUID(), messageId: ctx.currentMessageId, conversationId: ctx.conversationId,
      otterId: ctx.otterId, errorType: issue.type, severity: issue.severity,
      description: issue.description, suggestion: issue.suggestion,
      context: meta, status: 'open', resolution: null, createdAt: now, resolvedAt: null,
    }).catch(err => logger?.error('Failed to store healing event', err instanceof Error ? err : new Error(String(err))));
  }
}

type BatchAction = 'batch_resolve' | 'batch_bind';

const nonBlank = (v: unknown) => typeof v === 'string' && v.length > 0 && v === v.trim();
const positiveIssue = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isBoolean = (v: unknown) => typeof v === 'boolean';
const isString = (v: unknown) => typeof v === 'string';
const oneOf = (...values: string[]) => (v: unknown) => typeof v === 'string' && values.includes(v);
const hasValidCutoff = (v: unknown) => parseHealingTimestamp(v) !== null;
const commonBatchFields = {
  action: isString, dryRun: isBoolean,
  filterErrorType: (v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(v),
  filterRuleId: nonBlank,
  filterCreatedBefore: hasValidCutoff, filterCreatedAfter: hasValidCutoff,
};
const batchFields: Record<BatchAction, Record<string, (v: unknown) => boolean>> = {
  batch_resolve: {
    ...commonBatchFields,
    filterStatus: oneOf('open', 'resolved', 'dismissed'), filterBoundIssue: positiveIssue, filterSeverity: oneOf('low', 'medium', 'high'),
    resolutionAction: oneOf('prompt_updated', 'memory_added', 'tool_fixed', 'config_changed', 'no_action', 'deferred'),
    resolutionNotes: isString,
  },
  batch_bind: {
    ...commonBatchFields,
    issueNumber: positiveIssue, filterSeverity: oneOf('low', 'medium', 'high'),
  },
};

const BATCH_KEY_HINTS: Record<string, (action: BatchAction) => string> = {
  errorType: a => `${a} 不接受 errorType；请用 filterErrorType`,
  severity: a => `${a} 的严重度参数名是 filterSeverity（收到 severity）`,
  eventIds: a => a === 'batch_resolve' ? 'batch_resolve 不接受 eventIds；已知 ID 集合请用 action=resolve 在 eventIds 中一次传多个 ID' : 'batch_bind 按过滤条件归口，不接受 eventIds',
};
function batchFieldValueError(key: string, value: unknown): string {
  if (key === 'filterCreatedBefore' || key === 'filterCreatedAfter') return `${key} 必须是带明确时区、最多三位小数的 ISO 8601 时间戳（如 2026-08-25T00:00:00Z），收到：${String(value)}`;
  return key === 'issueNumber' ? 'issueNumber 必填且必须是正整数（GitHub issue 编号）' : `${key} 的值非法`;
}

/** 在参数转成仓库过滤之前拒绝被忽略的键和值；预览和写入口共用。 */
function validateBatchParams(action: BatchAction, params: Record<string, unknown>): string | null {
  const fields = batchFields[action];
  for (const [key, value] of Object.entries(params)) {
    if (Object.hasOwn(BATCH_KEY_HINTS, key)) return BATCH_KEY_HINTS[key](action);
    if (!Object.hasOwn(fields, key)) return `${action} 不接受参数 ${key}`;
    if (!fields[key](value)) return batchFieldValueError(key, value);
  }
  if (action === 'batch_bind' && !Object.hasOwn(params, 'issueNumber')) return 'issueNumber 必填且必须是正整数（GitHub issue 编号）';
  const scope = action === 'batch_bind'
    ? ['filterErrorType', 'filterRuleId', 'filterSeverity']
    : ['filterErrorType', 'filterRuleId', 'filterSeverity', 'filterBoundIssue', 'filterCreatedBefore', 'filterCreatedAfter'];
  if (!scope.some(key => Object.hasOwn(params, key))) return `${action} 需要至少一个过滤条件（${scope.join(' / ')}）`;
  return null;
}

/** 创建 healing event 管理工具 */
async function handleBatchResolve(
  params: Record<string, unknown>,
  healingRepo: HealingEventRepository,
): Promise<ToolResponse> {
  const error = validateBatchParams('batch_resolve', params);
  if (error) return errorResponse(`[错误] ${error}`);
  const filter: HealingEventBatchFilter = {
    status: (params.filterStatus as string as HealingEventStatus) ?? 'open',
    errorType: params.filterErrorType as HealingErrorType | undefined,
    severity: params.filterSeverity as HealingSeverity | undefined,
    createdBefore: params.filterCreatedBefore as string | undefined,
    createdAfter: params.filterCreatedAfter as string | undefined,
    // ruleId / boundIssue 透传——修复合入后的收尾环：
    // batch_resolve + filterBoundIssue=<N> 把该 issue 归口的事件族批量终结。
    // 未传 filterBoundIssue 时默认 boundIssue: null（只作用未归口事件；
    // 已归口事件走显式 filterBoundIssue=N 收尾）
    ruleId: params.filterRuleId as string | undefined,
    boundIssue: (params.filterBoundIssue as number | undefined) ?? null,
  };
  const resolution = {
    action: ((params.resolutionAction as string) ?? 'no_action') as HealingResolutionAction,
    decidedBy: 'agent' as const,
    decidedAt: new Date().toISOString(),
    notes: (params.resolutionNotes as string) ?? '',
  };
  const dryRun = (params.dryRun as boolean) ?? false;

  if (dryRun) {
    const result = await healingRepo.batchResolveByFilter(filter, resolution, { dryRun: true });
    return textResponse(JSON.stringify({ dryRun: true, matched: result.matched }, null, 2));
  }

  // 2026-12-23 搭档拍板：「未归口 high 禁批量静默」闸已移除（过度防御安全闸拆除）——
  // 批量 resolve 不再探测 high 计数，匹配集按 filter 直接批量处置。
  const result = await healingRepo.batchResolveByFilter(filter, resolution, { limit: 100 });
  return textResponse(JSON.stringify({
    matched: result.matched, resolved: result.resolved,
    resolvedIds: result.resolvedIds, resolutionNotes: resolution.notes,
    // Why: truncated 让 LLM 知道还有剩余未处置，需再次执行
    truncated: result.truncated, totalMatched: result.totalMatched,
  }, null, 2));
}

/** batch_bind——按 filter 批量归口到 GitHub issue（bind≠resolve）。
 *  issueNumber 必填 + filter 至少一个条件（防异质归口——无过滤全量 bind
 *  会把不相关事件族归到同一 issue）。
 *  语义：只作用未归口 open；bind 后事件保持 open（归口≠处置，终态走 resolve）。
 *  2026-12-23 搭档拍板：「issue 必须 OPEN」外部状态校验已移除（过度防御安全闸拆除）。 */
async function handleBatchBind(
  params: Record<string, unknown>,
  healingRepo: HealingEventRepository,
): Promise<ToolResponse> {
  const error = validateBatchParams('batch_bind', params);
  if (error) return errorResponse(`[错误] ${error}`);
  const issueNumber = params.issueNumber as number;
  const filter: HealingEventBatchFilter = {
    // bind 只作用 open——归口已处置事件无意义；repo 层双保险强制
    status: 'open',
    errorType: params.filterErrorType as HealingErrorType | undefined,
    ruleId: params.filterRuleId as string | undefined,
    severity: params.filterSeverity as 'low' | 'medium' | 'high' | undefined,
    createdBefore: params.filterCreatedBefore as string | undefined,
    createdAfter: params.filterCreatedAfter as string | undefined,
  };
  const dryRun = (params.dryRun as boolean) ?? false;

  return executeHealingBatchBind(filter, issueNumber, dryRun, healingRepo);
}

async function executeHealingBatchBind(
  filter: HealingEventBatchFilter,
  issueNumber: number,
  dryRun: boolean,
  healingRepo: HealingEventRepository,
): Promise<ToolResponse> {
  if (dryRun) {
    const result = await healingRepo.batchBindIssue(filter, issueNumber, { dryRun: true });
    return textResponse(JSON.stringify({ dryRun: true, matched: result.matched, issueNumber }, null, 2));
  }

  const result = await healingRepo.batchBindIssue(filter, issueNumber, { limit: 100 });
  return textResponse(JSON.stringify({
    matched: result.matched, bound: result.bound, boundIds: result.boundIds,
    issueNumber,
    // Why: truncated 让 LLM 知道还有剩余未归口，需再次执行（100/批）
    truncated: result.truncated, totalMatched: result.totalMatched,
  }, null, 2));
}

const QUERY_KEYS = new Set(['action', 'status', 'errorType', 'filterSeverity', 'eventIds', 'includeProbe']);
const QUERY_BAD_KEY_HINTS: Record<string, string> = {
  filterStatus: 'query 的状态参数是 status（不是 filterStatus）',
  filterErrorType: 'query 的错误类型参数是 errorType（不是 filterErrorType）',
  severity: 'query 的严重度参数是 filterSeverity（不是 severity）',
};
function isQueryIdList(v: unknown): boolean {
  return Array.isArray(v) && v.length >= 1 && v.length <= 200 && v.every(x => typeof x === 'string');
}
function queryParamError(p: Record<string, unknown>): string | null {
  for (const k of Object.keys(p)) {
    if (!QUERY_KEYS.has(k)) return `query 不支持参数 ${k}：${QUERY_BAD_KEY_HINTS[k] ?? 'batch 专用参数不适用于 query，请用 status / errorType / filterSeverity / eventIds'}`;
  }
  if (!oneOf('open', 'resolved', 'dismissed')(p.status ?? 'open')) return 'query 的 status 只能是 open/resolved/dismissed';
  if (p.filterSeverity !== undefined && !oneOf('low', 'medium', 'high')(p.filterSeverity)) return 'query 的 filterSeverity 只能是 low/medium/high';
  if (p.eventIds !== undefined && !isQueryIdList(p.eventIds)) return 'query 的 eventIds 必须是 1-200 个字符串 ID/短锚组成的数组';
  return null;
}
/** query：支持 status/errorType/filterSeverity/eventIds。参数不符报错不静默降级；传 eventIds 未显式传 status 时不限状态。 */
async function handleQuery(params: Record<string, unknown>, healingRepo: HealingEventRepository): Promise<ToolResponse> {
  const err = queryParamError(params);
  if (err) return errorResponse(`[错误] ${err}`);
  const keepFieldFilters = (e: HealingEvent) => (!params.errorType || e.errorType === params.errorType)
    && (!params.filterSeverity || e.severity === params.filterSeverity);
  if (params.eventIds !== undefined) {
    // 精确 ID 查询只应用显式给出的条件（status / includeProbe:false / errorType / filterSeverity），不套池级默认过滤
    const { expandedIds, parseErrors } = await expandEventIds(healingRepo, params.eventIds as string[]);
    if (parseErrors.length) return errorResponse(`[错误] query 的 eventIds 解析失败（fail-closed，未返回其他事件）：${parseErrors.join('; ')}`);
    const rows = await Promise.all([...new Set(expandedIds)].map(id => healingRepo.findById(id)));
    const matched = rows.filter((e): e is HealingEvent => e !== null && (!params.status || e.status === params.status)
      && keepFieldFilters(e) && (params.includeProbe !== false || !isHealingProbeEvent(e)));
    return textResponse(JSON.stringify(matched.slice(0, 200), null, 2));
  }
  // 仅在显式给了收窄条件时放宽拉取窗口再过滤，避免目标排在最近 50 条之外被静默漏掉
  const wide = Boolean(params.errorType || params.filterSeverity || params.includeProbe === false);
  const keep = (e: HealingEvent) => keepFieldFilters(e) && (params.includeProbe === true || !isHealingProbeEvent(e));
  const events = await healingRepo.findAll((params.status as 'open' | 'resolved' | 'dismissed') ?? 'open', wide ? 1000 : 50);
  return textResponse(JSON.stringify(events.filter(keep).slice(0, 50), null, 2));
}

/** 创建 healing event 管理工具 */
export function createManageHealingEventsTool(
  ctx: ToolContext,
  healingRepo: HealingEventRepository,
): AgentTool {
  const exec = async (_id: string, params: Record<string, unknown>): Promise<ToolResponse> => {
    const action = params.action as string;
    if (action === 'query') return handleQuery(params, healingRepo);
    if (action === 'batch_resolve') return handleBatchResolve(params, healingRepo);
    if (action === 'batch_bind') return handleBatchBind(params, healingRepo);
    const ids = params.eventIds as string[];
    if (!ids?.length) return errorResponse("[错误] eventIds 不能为空");
    if (action === 'resolve' || action === 'dismiss') {
      // 短锚支持：展开语义见 expandEventIds。dismiss 与 resolve 同构落
      // resolution——此前 dismiss 走 updateStatus 丢弃 resolutionNotes，终态记录
      // 只剩 status+resolved_at（「为何 dismiss」不可考）。
      const { expandedIds, parseErrors } = await expandEventIds(healingRepo, ids);
      const fn = action === 'resolve'
        ? (id: string) => healingRepo.resolve(id, { action: ((params.resolutionAction as string) ?? 'no_action') as HealingResolutionAction, decidedBy: 'agent' as const, decidedAt: new Date().toISOString(), notes: (params.resolutionNotes as string) ?? '' })
        : (id: string) => healingRepo.dismiss(id, { action: ((params.resolutionAction as string) ?? 'no_action') as HealingResolutionAction, decidedBy: 'agent' as const, decidedAt: new Date().toISOString(), notes: (params.resolutionNotes as string) ?? '' });
      const res = await Promise.allSettled(expandedIds.map(fn));
      const succeeded = res.filter(r => r.status === 'fulfilled').length;
      if (succeeded < ids.length) {
        const failedReasons = [
          ...parseErrors,
          ...res
            .map((r, i) => r.status === 'rejected' ? `${expandedIds[i]}: ${(r as PromiseRejectedResult).reason?.message ?? String((r as PromiseRejectedResult).reason)}` : null)
            .filter(Boolean),
        ].join('; ');
        return errorResponse(`[错误] 部分失败：${succeeded}/${ids.length} 成功。失败原因：${failedReasons}`);
      }
      return textResponse(`完成: ${succeeded}/${ids.length} 成功`);
    }
    return errorResponse(`[错误] 未知操作: ${action}。支持的操作：query / resolve / dismiss / batch_resolve / batch_bind。`);
  };
  return {
    name: "manage_healing_events",
    description: "查询和管理 healing events（系统自愈问题记录）. When: 查看自愈检测到的问题 / 标记已解决或忽略 / 同族事件批量归口到 issue. Not for: 主动注入 healing 标记 → 走 speak 的 healing 参数（结构化字段，勿在 body 文本里写标签）. Output: 问题列表或处置确认（action: query/resolve/dismiss/batch_resolve/batch_bind）. query 默认过滤健康探针（includeProbe: true 可含）；query 支持 status/errorType/filterSeverity/eventIds（传 eventIds 未传 status/includeProbe 不套默认过滤；filterStatus/filterErrorType 误传会报错指路）. batch_resolve: 按 filter 批量处置（filterErrorType/filterSeverity/filterRuleId/filterBoundIssue/filterCreatedBefore/filterCreatedAfter 至少一项；filterStatus 不能单独限定范围；不接受 query 的 errorType），单批上限 100，建议先 dryRun 预览再真实执行；响应含 truncated=true 时需再次执行处理剩余批次. batch_bind：按 filter 批量归口到 GitHub issue（bind≠resolve，事件保持 open 直到修复合入后收尾）——issueNumber 必填 + 至少一个过滤条件（防异质归口），guard_intercept 事件族按 filterErrorType=guard_intercept + filterRuleId=<指纹> 分组归口；只作用未归口 open 事件；单批 100，truncated=true 需再次执行. GOTCHA: resolve/dismiss 的 eventIds 接受完整 UUID 或唯一前缀短锚（如处置简报样本行的前 8 位）——非完整 UUID 形态按前缀匹配展开，命中多条=歧义报错并列候选，零命中=不存在报错；解析失败与执行失败合并列明（部分失败语义不变）. resolve/dismiss 对不存在或已终态（非 open）的 eventId 返回 isError 并列明失败 ID（fail-closed——假成功曾致回执与库状态不一致；dismiss 仅作用 open 态——已终态的再 dismiss 同样报错，防重复处置静默吞）；部分失败时同样返回 isError——需检查响应中失败计数.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["query", "resolve", "dismiss", "batch_resolve", "batch_bind"], description: "操作类型" },
        status: { type: "string", enum: ["open", "resolved", "dismissed"], description: "[query] 按状态筛选；batch_resolve 请用 filterStatus" },
        errorType: { type: "string", description: "[query] 按错误类型筛选；batch 请用 filterErrorType" },
        includeProbe: { type: "boolean", description: "true 时包含健康探针事件（默认过滤）。仅诊断探针落账时开启" },
        eventIds: { type: "array", items: { type: "string" }, description: "[query/resolve/dismiss] event ID/短锚列表——query 精确返回这些事件（不套默认状态/探针过滤）；resolve/dismiss 一次传多个 ID 批量处理（歧义/不存在 fail-closed）" },
        resolutionAction: { type: "string", enum: ["prompt_updated", "memory_added", "tool_fixed", "config_changed", "no_action", "deferred"], description: "修复行动" },
        resolutionNotes: { type: "string", description: "解决方式说明" },
        filterStatus: { type: "string", enum: ["open", "resolved", "dismissed"], description: "[batch_resolve] 按状态筛选，默认 open；不能单独使用" },
        filterErrorType: { type: "string", description: "[batch_resolve/batch_bind] 按错误类型筛选。guard_intercept 归口用 filterErrorType=guard_intercept" },
        filterRuleId: { type: "string", description: "[batch_resolve/batch_bind] 按 context.ruleId 筛选（guard_intercept 指纹分类器字段）——同 ruleId = 同根因事件族，归口/收尾按此分组" },
        filterSeverity: { type: "string", enum: ["low", "medium", "high"], description: "[query/batch_resolve/batch_bind] 按 severity 筛选" },
        filterBoundIssue: { type: "number", description: "[batch_resolve] 按归口 issue 编号筛选——修复合入后 batch_resolve + filterBoundIssue=<N> 收尾该 issue 归口的事件族" },
        filterCreatedBefore: { type: "string", description: "[batch_resolve/batch_bind] ISO 时间戳（带 Z 或明确偏移、最多三位小数），筛选 created_at < 此值的事件" },
        filterCreatedAfter: { type: "string", description: "[batch_resolve/batch_bind] ISO 时间戳（带 Z 或明确偏移、最多三位小数），筛选 created_at > 此值的事件" },
        issueNumber: { type: "number", description: "[batch_bind] 必填。归口目标 GitHub issue 编号" },
        dryRun: { type: "boolean", description: "[batch_resolve/batch_bind] true 时只返回匹配事件数，不执行" },
      },
      required: ["action"],
    },
    execute: exec,
  };
}
