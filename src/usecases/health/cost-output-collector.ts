/**
 * CostOutputCollector: 成本/产出数据采集
 *
 * 三条数据路径：
 * 1. LLMCallCollector: 读取旧 JSONL 与 Durable 会话用量 → per-otter per-day token/cost 聚合
 * 2. OtterOutputCollector: 查询 messages 表 → per-otter per-day 发言计数
 * 3. PR/文档计数器: git log → per-date PR 数；docs/features/ → per-date F 文档数
 *
 * 设计原则：
 * - 幂等：同日重扫产生相同结果（replaceForDate 语义）
 * - 数据边界：只取 usage/统计类字段，会话内容不入库
 * - Goodhart 防线：成本/产出只作信号不作 KPI
 *
 * 审视修复：
 * - Finding 2: 行内 otterId 提取（不再依赖 agent_sessions 表单一映射）
 * - Finding 3: 行级 timestamp 归属（不再按文件名前缀过滤跨日数据）
 * - Scope: 新增工具调用计数（tool_call_count）
 */

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type Database from "better-sqlite3";
import { shanghaiDateKey, resolveProvider } from "./session-date-provider";

const execFileAsync = promisify(execFile);

// ── Types ──

/** 单条 session JSONL assistant message 的 usage 原始结构 */
export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

/** Normal-store assistant activity; the adapter never passes transcript or tool arguments. */
export interface DurableUsageCall {
  date: string;
  otterId: string;
  model: string;
  provider: string;
  usage: SessionUsage;
  isError: boolean;
  toolCalls: number;
}

export type DurableUsageSource = (days: { since: string; today: string }) => AsyncIterable<DurableUsageCall>;

/** 单条 session JSONL message 行（部分字段） */
interface SessionMessageLine {
  type: "message";
  id: string;
  timestamp: string;
  message: {
    role: string;
    model?: string;
    usage?: SessionUsage;
    stopReason?: string;
    content?: Array<{ type: string; [k: string]: unknown }>;
    /** Pi 1.x message 行原生 provider 字段（部分版本存在） */
    provider?: string;
  };
}

/** session JSONL model_change 行 */
interface SessionModelChangeLine {
  type: "model_change";
  modelId: string;
  /** 原生 provider 字段（Pi session 写入形态）——真实 provider 主源 */
  provider?: string;
}

/** 聚合结果：per-otter per-day per-model 的 token/cost 统计 */
export interface OtterCostRecord {
  date: string;
  otterId: string;
  otterName: string;
  otterType: string;
  model: string;
  /** 真实 provider（session JSONL model_change.provider / message.model 前缀解析）。
   * 无法可靠解析时为 null——报告层归 unknown 桶，不把 alias 当真模型。 */
  provider: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  costTotal: number;
  callCount: number;
  /** stopReason=error 的调用数（模型失败次数） */
  errorCalls: number;
  // cacheHitRate 字段已删：不再单独写入快照，消费端从 cacheReadTokens/inputTokens 推导
}

/** 聚合结果：per-otter per-day 的产出计数 */
export interface OtterOutputRecord {
  date: string;
  otterId: string;
  otterName: string;
  messageCount: number;
  toolCallCount: number;
}

// ── LLMCallCollector: 解析 session JSONL ──

/** agent_sessions 表行（用于 session → otter 映射） */
export interface AgentSessionMapping {
  piSessionId: string;
  otterId: string;
  otterName: string;
  otterType: string;
}

/** 注入的 DB 查询函数：获取 session → otter 映射 */
export type AgentSessionSource = () => Promise<AgentSessionMapping[]>;

/** 从 JSONL 文件内容解析的 otter 身份信息 */
interface OtterIdentity {
  otterId: string;
  otterName: string;
  otterType: string;
}

/**
 * 从第一个 user message 的 system prompt 中提取 otterId/otterName/otterType。
 */
function parseOtterIdentityFromContent(
  content: Array<{ type: string; [k: string]: unknown }>,
): OtterIdentity | null {
  for (const block of content) {
    if (block.type !== "text") continue;
    const text = block.text as string;
    if (!text) continue;

    const idMatch = text.match(/ID[：:]+\s*([a-z0-9-]{3,36})/);
    const nameMatch = text.match(/名称[：:]\s*(.+)/);
    const typeMatch = text.match(/类型[：:]\s*(\S+)/);

    if (idMatch) {
      return {
        otterId: idMatch[1],
        otterName: nameMatch ? nameMatch[1].trim() : "unknown",
        otterType: typeMatch ? typeMatch[1] : "unknown",
      };
    }
  }
  return null;
}

/** 从 session ID 找映射，或从文件内容提取 otter 身份 */
function resolveOtterIdentity(
  sessionId: string,
  mappingBySession: Map<string, AgentSessionMapping>,
  lines: string[],
): OtterIdentity {
  const mapping = mappingBySession.get(sessionId);
  if (mapping) {
    return { otterId: mapping.otterId, otterName: mapping.otterName, otterType: mapping.otterType };
  }
  for (const line of lines) {
    const identity = tryExtractIdentityFromLine(line);
    if (identity) return identity;
  }
  return UNKNOWN_IDENTITY;
}

/** 尝试从单行 JSON 提取 otter 身份（仅 user message） */
function tryExtractIdentityFromLine(line: string): OtterIdentity | null {
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    if (obj.type !== "message") return null;
    const msg = obj as unknown as SessionMessageLine;
    if (msg.message.role !== "user" || !Array.isArray(msg.message.content)) return null;
    return parseOtterIdentityFromContent(msg.message.content);
  } catch {
    return null;
  }
}

const UNKNOWN_IDENTITY: OtterIdentity = { otterId: "unknown", otterName: "unknown", otterType: "unknown" };

/** 从文件名提取 session ID */
function extractSessionId(fileName: string): string {
  return fileName.replace(/\.jsonl$/, "").split("_").pop() ?? "";
}

/** 从文件名提取 session 开始日期（粗筛用） */
function extractFileDate(fileName: string): string {
  return fileName.slice(0, 10);
}

/** 单行状态机：跨行携带 currentModel/currentProvider（model_change 行更新），逐行产出记录 */
interface LineState {
  currentModel: string;
  currentProvider: string | null;
}

interface SessionActivity {
  costs: OtterCostRecord[];
  tools: Map<string, Map<string, number>>;
}

/** 处理一条已解析的 session JSONL 行（复杂度拆出自 parseSessionFile——守卫 max-statements/complexity） */
function applyModelChange(state: LineState, line: SessionModelChangeLine): void {
  state.currentModel = line.modelId ?? "unknown";
  if (typeof line.provider === "string" && line.provider) state.currentProvider = line.provider;
}

function consumeLine(
  state: LineState,
  obj: Record<string, unknown>,
  otterIdentity: OtterIdentity,
  sinceDate: string | undefined,
  activity: SessionActivity,
): void {
  if (obj.type === "model_change") return applyModelChange(state, obj as unknown as SessionModelChangeLine);
  if (obj.type !== "message") return;

  const msg = obj as unknown as SessionMessageLine;
  if (msg.message.role !== "assistant") return;

  // 日界从 UTC 裸 slice 改 Asia/Shanghai（搭档时区）——UTC 16:00 后的
  // 调用归错日（北京时间次日凌晨）。裸 slice(0,10) 是 UTC 日界，非本地日。
  const date = shanghaiDateKey(msg.timestamp);
  if (sinceDate && date < sinceDate) return;

  addToolCalls(activity.tools, date, otterIdentity.otterId, countToolCalls(msg.message.content));
  if (!msg.message.usage) return;

  // per-message provider（原生字段优先，回退当前 model_change 状态）
  const provider = resolveProvider(msg.message.provider ?? state.currentProvider, msg.message.model ?? state.currentModel);

  activity.costs.push(buildCostRecord(
    date, otterIdentity,
    msg.message.model ?? state.currentModel, msg.message.usage,
    { isError: msg.message.stopReason === "error", provider },
  ));
}

/** 读取 JSONL 文件，按消息 timestamp 过滤，提取 assistant 消息数据 */
function collectSessionLines(lines: string[], identity: OtterIdentity, since: string | undefined, activity: SessionActivity): void {
  const state: LineState = { currentModel: "unknown", currentProvider: null };
  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    consumeLine(state, obj, identity, since, activity);
  }
}

/** 统计 content 中 toolCall block 数 */
function countToolCalls(content?: Array<{ type: string; [k: string]: unknown }>): number {
  if (!Array.isArray(content)) return 0;
  return content.filter(b => b.type === "toolCall").length;
}


/** 构建单条 cost 记录（date+provider 合成 opts——max-params 守卫） */
function buildCostRecord(
  date: string,
  identity: OtterIdentity,
  model: string,
  usage: SessionUsage,
  context: { isError: boolean; provider?: string | null },
): OtterCostRecord {
  const { isError, provider = null } = context;
  return {
    date,
    otterId: identity.otterId,
    otterName: identity.otterName,
    otterType: identity.otterType,
    model,
    provider,
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    costInput: usage.cost.input,
    costOutput: usage.cost.output,
    costCacheRead: usage.cost.cacheRead,
    costCacheWrite: usage.cost.cacheWrite,
    costTotal: usage.cost.total,
    callCount: 1,
    errorCalls: isError ? 1 : 0,
  };
}

function usageKey(rec: Pick<OtterCostRecord, "date" | "otterId" | "provider" | "model">): string {
  return JSON.stringify([rec.date, rec.otterId, rec.provider, rec.model]);
}

function accumulateUsage(aggregate: Map<string, OtterCostRecord>, rec: OtterCostRecord): void {
  const key = usageKey(rec);
  const existing = aggregate.get(key);
  if (!existing) {
    aggregate.set(key, rec);
    return;
  }
  existing.inputTokens += rec.inputTokens;
  existing.outputTokens += rec.outputTokens;
  existing.cacheReadTokens += rec.cacheReadTokens;
  existing.cacheWriteTokens += rec.cacheWriteTokens;
  existing.totalTokens += rec.totalTokens;
  existing.costInput += rec.costInput;
  existing.costOutput += rec.costOutput;
  existing.costCacheRead += rec.costCacheRead;
  existing.costCacheWrite += rec.costCacheWrite;
  existing.costTotal += rec.costTotal;
  existing.callCount += rec.callCount;
  existing.errorCalls += rec.errorCalls;
}

/** Durable files name their owner at creation; use otters (including archived), not the active session ledger. */
export async function mergeDurableUsage(
  db: Database.Database,
  calls: AsyncIterable<DurableUsageCall>,
  legacy: SessionActivity,
): Promise<OtterCostRecord[]> {
  const identities = db.prepare("SELECT id AS otterId, name AS otterName, type AS otterType FROM otters").all() as OtterIdentity[];
  const byOtter = new Map(identities.map(i => [i.otterId, i]));
  const aggregate = new Map(legacy.costs.map(r => [usageKey(r), r]));
  for await (const call of calls) {
    const identity = byOtter.get(call.otterId) ?? { ...UNKNOWN_IDENTITY, otterId: call.otterId };
    const record = buildCostRecord(call.date, identity, call.model, call.usage, call);
    accumulateUsage(aggregate, record);
    addToolCalls(legacy.tools, call.date, call.otterId, call.toolCalls);
  }
  return [...aggregate.values()];
}

/** 加载 JSONL 文件列表，按 since 日期粗筛 */
async function listSessionFiles(sessionsDir: string, since?: string): Promise<string[]> {
  let files: string[];
  try {
    files = (await readdir(sessionsDir)).filter(f => f.endsWith(".jsonl"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  if (!since) return files;

  // 放宽 2 天以覆盖跨日 session
  const sinceDate = new Date(since.slice(0, 10));
  sinceDate.setDate(sinceDate.getDate() - 2);
  const fileFilterDate = sinceDate.toISOString().slice(0, 10);
  return files.filter(f => extractFileDate(f) >= fileFilterDate);
}

export async function collectLegacySessionActivity(
  sessionsDir: string,
  agentSessionSource: AgentSessionSource,
  options?: { since?: string },
): Promise<SessionActivity> {
  const mappings = await agentSessionSource();
  const mappingBySession = new Map(mappings.map(m => [m.piSessionId, m]));
  const files = await listSessionFiles(sessionsDir, options?.since);
  const since = options?.since?.slice(0, 10);
  const activity: SessionActivity = { costs: [], tools: new Map() };
  const aggregate = new Map<string, OtterCostRecord>();
  let unknown = 0;
  const unknownSamples: string[] = [];
  for (const file of files) {
    const content = await readFile(join(sessionsDir, file), "utf-8");
    const lines = content.split("\n").filter(Boolean);
    const sessionId = extractSessionId(file);
    const identity = resolveOtterIdentity(sessionId, mappingBySession, lines);
    if (identity === UNKNOWN_IDENTITY) {
      unknown++;
      if (unknownSamples.length < 5) unknownSamples.push(sessionId);
    }
    collectSessionLines(lines, identity, since, activity);
    for (const record of activity.costs) accumulateUsage(aggregate, record);
    activity.costs.length = 0;
  }
  if (unknown) {
    // eslint-disable-next-line no-console -- legacy collector has no logger port
    console.warn(`[cost-output] ${unknown} legacy session(s) could not be mapped to otter; usage attributed to 'unknown'; Sample IDs: ${JSON.stringify(unknownSamples)}`);
  }
  return { costs: [...aggregate.values()], tools: activity.tools };
}

export async function collectLlmCalls(sessionsDir: string, source: AgentSessionSource, options?: { since?: string }) {
  return (await collectLegacySessionActivity(sessionsDir, source, options)).costs;
}

export async function collectToolCallCounts(sessionsDir: string, source: AgentSessionSource, options?: { since?: string }) {
  return (await collectLegacySessionActivity(sessionsDir, source, options)).tools;
}

// ── OtterOutputCollector: entries 表发言 + 会话工具调用 ──

/**
 * 从 entries 表采集 per-otter per-day 的发言计数。
 * 同时合并会话中的工具调用计数。
 */
export function collectOtterOutput(
  db: Database.Database,
  toolCallCounts: Map<string, Map<string, number>>,
  options?: { since?: string },
): OtterOutputRecord[] {
  const since = options?.since ?? new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // 数据源切 entries（speak = 獭气泡产出；messages 表已 drop）
  // 日界统一 Asia/Shanghai（与会话采集同轨）。
  // 改了 toolCallCounts 的日键（shanghaiDateKey）但此处 SQL DATE() 仍是
  // UTC 日界——上海 0-8 点窗口：(a) messageCount 归 UTC 日与 toolCallCounts 的上海日
  // 键错配，toolCallCounts.get(r.date) 查不到、toolCallCount 静默归零；(b) cost 行与
  // output 行跨日分裂。SQLite 无时区支持，用 datetime(+8h) 后取 DATE 等价上海日。
  // 写入侧逐日 replaceForDate 幂等覆盖 + 60 天滚动全量重扫，口径修正后存量行自动重建。
  const rows = db.prepare(`
    SELECT
      DATE(e.created_at, '+8 hours') AS date,
      e.sender_id AS otterId,
      COALESCE(o.name, e.sender_name, e.sender_id) AS otterName,
      COUNT(*) AS messageCount
    FROM entries e
    LEFT JOIN otters o ON o.id = e.sender_id
    WHERE e.entry_type = 'speak'
      AND DATE(e.created_at, '+8 hours') >= ?
    GROUP BY DATE(e.created_at, '+8 hours'), e.sender_id
    ORDER BY date, otterId
  `).all(since) as Array<{ date: string; otterId: string; otterName: string; messageCount: number }>;

  const result = rows.map(r => ({
    date: r.date,
    otterId: r.otterId,
    otterName: r.otterName,
    messageCount: Number(r.messageCount),
    toolCallCount: toolCallCounts.get(r.date)?.get(r.otterId) ?? 0,
  }));
  appendToolOnlyOutput(db, result, toolCallCounts);
  return result;
}

/** A tool request does not require a speak bubble. Preserve those counts with a real zero speak count. */
function appendToolOnlyOutput(
  db: Database.Database,
  rows: OtterOutputRecord[],
  counts: Map<string, Map<string, number>>,
): void {
  const withMessages = new Set(rows.map(r => `${r.date}|${r.otterId}`));
  const name = db.prepare("SELECT name FROM otters WHERE id = ?").pluck();
  for (const [date, day] of counts) {
    for (const [otterId, toolCallCount] of day) {
      if (withMessages.has(`${date}|${otterId}`)) continue;
      rows.push({ date, otterId, otterName: (name.get(otterId) as string | undefined) ?? "unknown", messageCount: 0, toolCallCount });
    }
  }
}

function addToolCalls(target: Map<string, Map<string, number>>, date: string, otterId: string, count: number): void {
  if (count === 0) return;
  const day = target.get(date) ?? new Map<string, number>();
  day.set(otterId, (day.get(otterId) ?? 0) + count);
  target.set(date, day);
}

// ── PR 数采集（git log 统计合并提交） ──

/** per-date 的 PR 数 */
export interface PrCountRecord {
  date: string;
  prCount: number;
}

/**
 * 通过 git log 统计合并的 PR 数量。
 * GitHub merge commit 格式：Merge pull request from ...
 */
export async function collectPrCounts(
  repoPath: string,
  sinceDays = 60,
): Promise<PrCountRecord[]> {
  try {
    const sinceDate = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const { stdout } = await execFileAsync("git", [
      "log",
      "--oneline",
      "--since", sinceDate,
      "--merges",
      "--format=%aI",
    ], { cwd: repoPath, maxBuffer: 5 * 1024 * 1024 });

    const counts = new Map<string, number>();
    for (const line of stdout.trim().split("\n").filter(Boolean)) {
      const date = line.slice(0, 10);
      counts.set(date, (counts.get(date) ?? 0) + 1);
    }

    return [...counts.entries()].map(([date, prCount]) => ({ date, prCount }));
  } catch {
    return [];
  }
}

// ── F 文档数采集（docs/features/ 统计） ──

/** per-date 的 F 文档数 */
export interface FdocCountRecord {
  date: string;
  fdocCount: number;
}

// ── 每日派工数采集（dispatch_records 统计） ──

/** per-date 的派工数 */
export interface DispatchCountRecord {
  date: string;
  dispatchCount: number;
}

/**
 * 从 dispatch_records 表采集 per-date 的每日派工数。
 * 口径：按 dispatched_at 日期聚合（有 dispatched_at 的记录数 = 当日实际派出的工）。
 * 旧口径（「任务完成数」：只认 completed/failed 终态）自上线以来一直静默归零——
 * 终态从未有写入路径（见特性文档「数据层真相」），是死口径；本切换为客观可判定的
 * 「派工」事件。存量 in_progress 迁移时用原 updatedAt 填充 dispatched_at，历史不丢。
 */
export function collectDispatchTaskCounts(
  db: Database.Database,
  options?: { since?: string },
): DispatchCountRecord[] {
  const since = options?.since ?? new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const rows = db.prepare(`
    SELECT substr(dispatched_at, 1, 10) AS date, COUNT(*) AS count
    FROM dispatch_records
    WHERE dispatched_at IS NOT NULL AND substr(dispatched_at, 1, 10) >= ?
    GROUP BY substr(dispatched_at, 1, 10)
  `).all(since) as Array<{ date: string; count: number }>;

  return rows.map(r => ({ date: r.date, dispatchCount: r.count }));
}

/**
 * 通过 docs/features/ 目录中的 .md 文件名提取日期，统计每日 F 文档数。
 */
export async function collectFdocCounts(repoPath: string): Promise<FdocCountRecord[]> {
  const { collectFeatureDocs } = await import("./feature-doc-collector");
  const docs = await collectFeatureDocs(repoPath);

  const counts = new Map<string, number>();
  for (const doc of docs) {
    const date = doc.createdAt
      ? doc.createdAt.slice(0, 10)
      : extractDateFromId(doc.id);
    if (date) counts.set(date, (counts.get(date) ?? 0) + 1);
  }

  return [...counts.entries()].map(([date, fdocCount]) => ({ date, fdocCount }));
}

/** 从 F 文档 ID 提取日期（新写 FYYYYMMDDxxxxx；历史读取保持兼容） */
function extractDateFromId(id: string): string | null {
  const match = id?.match(/^F(\d{8})/);
  if (!match) return null;
  const d = match[1];
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
}
