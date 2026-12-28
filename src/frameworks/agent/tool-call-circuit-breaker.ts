/**
 * ToolCallCircuitBreaker：Agent 工具调用熔断器。
 *
 * 防止 agent 陷入无限工具调用循环，保护 token 资源。
 * 通过 tool_execution_start 事件拦截，利用 session.steer() 注入纠正提示。
 *
 * 行为范式（事件驱动两档制，）：
 *   首次触发规则 → steer 警告；警告后仍不纠正、继续触发规则满 maxRepeatAfterWarning 次
 *   → terminate 当场中断。中途出现任何一次正常调用（allow）即解除警告状态。
 *   时间维度的挂死保护由 per-event 超时（circuit-breaker-helpers 中 resettable timer）负责，熔断器只管行为模式。
 *
 * 设计文档：-agent-circuit-breaker（初版）、（事件驱动改造）
 */

import type { Logger } from "@usecases/ports/logger";

export interface CircuitBreakerConfig {
  maxConsecutiveIdentical: number;
  /** 首次 steer 警告后，容忍的继续触发次数；超过则 terminate */
  maxRepeatAfterWarning: number;
  /** 单次工具调用最大执行时间（ms），超过则 abort */
  maxPerEventTimeMs: number;
  slidingWindowSize: number;
  slidingWindowRepeat: number;
}

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = {
  maxConsecutiveIdentical: 5,
  maxRepeatAfterWarning: 5,
  maxPerEventTimeMs: 600_000,
  slidingWindowSize: 6,
  slidingWindowRepeat: 3,
};

interface CheckResult {
  blocked: boolean;
  reason?: string;
  action: "allow" | "warn" | "steer" | "terminate";
  /** terminate 的触发规则标识，用于向上传递 abort 原因 */
  trigger?: string;
  /** steer 的规则来源：仅滑窗 steer 触发清窗（B-3 连续同签名不涉及） */
  origin?: "consecutive" | "sliding_window";
  /**
   * 同签名第 2 次触发 steer（补防，）：该签名已复犯——上次警告未生效，
   * 交由调用方写入粘滞黑名单物理拦截。首次 steer 不标记（纯警告，误伤优先）。
   */
  repeatOffender?: boolean;
}

/**
 * 命令分发器：首个词是这些命令时，子命令才有区分度
 * （`git status` 与 `git commit` 是不同行为，`ls -a` 与 `ls -l` 不是）。
 */
const COMMAND_DISPATCHERS = new Set([
  "git", "gh", "npm", "npx", "yarn", "pnpm", "bun", "deno", "node",
  "docker", "docker-compose", "kubectl", "sudo", "brew", "cargo", "go",
  "pip", "pip3", "python", "python3", "make", "mvn", "gradle", "poetry", "uv",
]);

/** 包装命令：穿透取真实命令（`sudo git status` 按 `git status` 计） */
const COMMAND_WRAPPERS = new Set(["sudo", "time", "env", "nice", "watch"]);

/** 带子命令值的 flag：跳过 flag 时需连值一起跳（`git -C /repo status` → `git status`） */
const VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

const basename = (word: string): string => word.split("/").pop() ?? word;

/** 提取 bash 命令的行为签名：按 shell 操作符切段，取每段的命令词（分发器带子命令），忽略参数 */
function bashCommandSignature(command: string): string {
  return command
    .split(/&&|\|\||[;|\n]/)
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      const words = segment.split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
      let i = 0;
      while (i < words.length && (COMMAND_WRAPPERS.has(basename(words[i])) || words[i].startsWith("-"))) i++;
      if (i >= words.length) return "";
      const cmd = basename(words[i]);
      if (!COMMAND_DISPATCHERS.has(cmd)) return cmd;
      for (let j = i + 1; j < words.length; j++) {
        const w = words[j];
        if (w.startsWith("-")) {
          if (VALUE_FLAGS.has(w)) j++;
          continue;
        }
        return `${cmd} ${w}`;
      }
      return cmd;
    })
    .filter(Boolean)
    .join(" | ");
}

/** 短内容指纹（djb2，限长防大文件拖慢）：区分「同一文件的不同编辑」与「同一编辑的反复重试」 */
function contentDigest(text: string): string {
  const bound = text.length > 4096 ? text.slice(0, 4096) : text;
  let h = 5381;
  for (let i = 0; i < bound.length; i++) {
    h = ((h << 5) + h + bound.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

/** 提取 edit/write 的内容指纹；无内容信息时返回空串 */
function editContentDigest(toolName: string, a: Record<string, unknown>): string {
  if (toolName === "write" && typeof a.content === "string") {
    return contentDigest(a.content);
  }
  if (toolName === "edit") {
    if (Array.isArray(a.edits)) {
      const pairs = a.edits
        .map((e) => {
          const p = (e ?? {}) as Record<string, unknown>;
          return `${String(p.oldText ?? p.old_string ?? "")}→${String(p.newText ?? p.new_string ?? "")}`;
        })
        .join("\n");
      if (pairs) return contentDigest(pairs);
    }
    const single = `${String(a.oldText ?? a.old_string ?? "")}→${String(a.newText ?? a.new_string ?? "")}`;
    if (single !== "→") return contentDigest(single);
  }
  return "";
}

/** 文件类工具签名：read 取路径；edit/write 取路径+内容指纹（区分不同编辑与同一编辑重试） */
function fileToolSignature(toolName: string, a: Record<string, unknown>): string {
  const path = a.path ?? a.filePath ?? a.file_path;
  if (typeof path !== "string" || !path) return toolName;
  if (toolName === "read") return `read: ${path}`;
  const digest = editContentDigest(toolName, a);
  return digest ? `${toolName}: ${path}#${digest}` : `${toolName}: ${path}`;
}

/** 实体工具签名：工具名 + 实体标识；标识缺失时退回工具名（连续缺参被 steer 是合理纠错信号）。先例泛化 */
function entityToolSignature(toolName: string, key: string, value: unknown): string {
  return typeof value === "string" && value ? `${toolName}: ${value}` : toolName;
}

/**
 * 简单实体工具表：工具名 → 实体键。异实体即不同签名（批量流合法），同实体连发累计（幂等值得提醒）。
 * 同族收口：带实体参数却漏进签名表的工具统一走表（避免 managementToolSignature
 * switch 逐 case 膨胀——复杂度 lint 曾卡在 20/12，收口用数据表非控制流）。
 */
const ENTITY_KEYED_TOOLS: Record<string, string> = {
  "archive_artifact_for_reconciliation": "artifactId",
  "resolve_signal": "signalId",
  "add_terminology": "term",
  "create_scheduled_task": "name",
  "get_context": "key",
  "set_context": "key",
  "delete_context": "key",
  "transition_matter": "matter_id",
  "get_message": "messageId",
  "get_related": "entry_id",
};

function entityKeyedToolSignature(toolName: string, a: Record<string, unknown>): string | null {
  // 对账批量归档：不同批次 items 是不同操作，签名按条数+ID 摘要区分；同一批重发仍累计。
  if (toolName === "archive_artifact_for_reconciliation" && Array.isArray(a.items)) {
    const ids = a.items
      .map((it) => (it && typeof it === "object" ? (it as Record<string, unknown>).artifactId : undefined))
      .filter((x): x is string => typeof x === "string" && x.length > 0);
    const sortedIds = ids.slice().sort();
    return `${toolName}: batch#${sortedIds.length}#${contentDigest(sortedIds.join("\n"))}`;
  }
  const key = ENTITY_KEYED_TOOLS[toolName];
  return key ? entityToolSignature(toolName, key, a[key]) : null;
}

/** Otter 管理工具签名：dissolve/restart 取 otterId；create 取 name。*/
function otterToolSignature(toolName: string, a: Record<string, unknown>): string | null {
  if (toolName === "dissolve_otter" || toolName === "restart_otter") {
    return entityToolSignature(toolName, "otterId", a.otterId);
  }
  if (toolName === "create_otter") {
    return entityToolSignature(toolName, "name", a.name);
  }
  return null;
}

function pushIfString(parts: string[], value: unknown): void {
  if (typeof value === "string" && value) parts.push(value);
}

function pushIfPrefixed(parts: string[], prefix: string, value: unknown): void {
  if (typeof value === "string" && value) parts.push(`${prefix}:${value}`);
}

/** eventIds 直拼上限：超出收敛为「前 N + 计数 + 指纹」（与 get_memory_detail >2 摘要同构），防 100 ID 直拼进 steer 文本与 warn 日志 */
const HEALING_EVENT_IDS_INLINE_MAX = 5;

/**
 * 收集 manage_healing_events 的过滤特征（行为维度）。
 * query 侧旋钮（status/errorType/includeProbe）不入签名——查询旋钮非实体标识，
 * 同 action 连发正是卡壳语义（特性文档设计决策）。
 */
function healingFilterParts(a: Record<string, unknown>): string[] {
  const parts: string[] = [];
  if (Array.isArray(a.eventIds)) {
    const ids = a.eventIds.filter((x): x is string => typeof x === "string" && Boolean(x));
    if (ids.length > HEALING_EVENT_IDS_INLINE_MAX) {
      const rest = ids.length - HEALING_EVENT_IDS_INLINE_MAX;
      const head = ids.slice(0, HEALING_EVENT_IDS_INLINE_MAX).join(",");
      parts.push(`${head},+${rest}#${contentDigest(ids.join(","))}`);
    } else {
      parts.push(...ids);
    }
  }
  // bound:N 是 batch_resolve 收尾过滤；issue:N 是 batch_bind 归口目标——两个不同参数不同前缀，避免同值混淆
  if (typeof a.filterBoundIssue === "number" && Number.isFinite(a.filterBoundIssue)) {
    parts.push(`bound:${a.filterBoundIssue}`);
  }
  if (typeof a.issueNumber === "number" && Number.isFinite(a.issueNumber)) {
    parts.push(`issue:${a.issueNumber}`);
  }
  pushIfString(parts, a.filterRuleId);
  pushIfString(parts, a.filterErrorType);
  pushIfPrefixed(parts, "status", a.filterStatus);
  pushIfPrefixed(parts, "sev", a.filterSeverity);
  pushIfPrefixed(parts, "before", a.filterCreatedBefore);
  pushIfPrefixed(parts, "after", a.filterCreatedAfter);
  return parts;
}

/**
 * manage_healing_events 签名：action + 过滤特征（行为维度）。
 * 同一 action 不同过滤特征不算重复（resolve 不同 event / bind 到不同 issue /
 * 按不同时间窗分批都是不同操作）；无过滤特征时同 action 连发保留兜底——
 * query 连发正是卡壳语义。
 * 已知限制（特性文档 2.3）：truncated=true 续跑是协议规定的合法重复，同签名累计；
 * 跨调用批次状态会破坏签名无状态性，接受该限制。
 */
function healingEventsSignature(a: Record<string, unknown>): string {
  const action = typeof a.action === "string" && a.action ? a.action : "";
  const parts = healingFilterParts(a);
  if (!action && parts.length === 0) return "manage_healing_events";
  return parts.length > 0
    ? `manage_healing_events: ${action} [${parts.join(",")}]`
    : `manage_healing_events: ${action}`;
}

function haltOtterSignature(toolName: string, a: Record<string, unknown>): string {
  const id = typeof a.otterId === "string" && a.otterId
    ? a.otterId
    : (typeof a.otterName === "string" && a.otterName ? a.otterName : "");
  return entityToolSignature(toolName, "otterId|otterName", id);
}

function mergePrSignature(a: Record<string, unknown>): string {
  const pr = a.prNumber;
  if (typeof pr === "number" && Number.isFinite(pr)) return `merge_pr: ${pr}`;
  if (typeof pr === "string" && pr) return `merge_pr: ${pr}`;
  return "merge_pr";
}

function memoryDetailSignature(a: Record<string, unknown>): string {
  if (Array.isArray(a.ids) && a.ids.length > 0) {
    const ids = a.ids.filter((x): x is string => typeof x === "string" && Boolean(x));
    if (ids.length > 0) {
      return ids.length <= 2
        ? `get_memory_detail: ${ids.join(",")}`
        : `get_memory_detail: ${ids.length}#${contentDigest(ids.join("\n"))}`;
    }
  }
  return "get_memory_detail";
}

function registerMatterSignature(a: Record<string, unknown>): string {
  const title = typeof a.title === "string" ? a.title : "";
  return title ? `register_matter#${contentDigest(title)}` : "register_matter";
}

function updateArtifactStatusSignature(a: Record<string, unknown>): string {
  // 不同产物/目标状态是不同操作；残参异常调用仍退化工具名。
  const artifactId = strOrEmpty(a.artifactId);
  const status = strOrEmpty(a.status);
  return artifactId && status ? `update_artifact_status: ${artifactId}:${status}` : "update_artifact_status";
}

/**
 * 带实体参数的管理工具签名（先例泛化）：
 * 批量操作不同实体（合入不同 PR、halt 不同 otter、迁移不同 matter、查不同消息/记忆）
 * 不算重复；同一实体连续操作才累计。标识缺失时退回工具名。
 * 设计哲学：签名只取「行为」（实体标识），忽略无关参数值。
 * 残余口子收口——link_memory、workspace 读写、create_linked_resource、
 * set_context、search 三件套五组同类接入（各自判据见各签名函数）。关键取舍：
 * 实体相同即同签名（type/关系等附加参数不区分）——同一实体的连发
 * 是值得提醒的模式（幂等声明/同 key 反写），「不同实体」才是正当批量流。
 */
function managementToolSignature(toolName: string, a: Record<string, unknown>): string | null {
  switch (toolName) {
    case "update_artifact_status":
      return updateArtifactStatusSignature(a);
    case "triage_signal":
      return triageSignalSignature(toolName, a);
    case "merge_pr":
      return mergePrSignature(a);
    case "halt_otter":
    case "unhalt_otter":
      return haltOtterSignature(toolName, a);
    case "get_memory_detail":
      return memoryDetailSignature(a);
    case "manage_healing_events":
      return healingEventsSignature(a);
    case "register_matter":
      return registerMatterSignature(a);
    // 残余口子收口（续接下方 residualToolSignature，控制单函数复杂度）
    default:
      return residualToolSignature(toolName, a);
  }
}

/** 残余口子：link_memory/workspace 读写/create_linked_resource/set_context/search 三件套 */
function residualToolSignature(toolName: string, a: Record<string, unknown>): string | null {
  switch (toolName) {
    case "link_memory":
    case "unlink_memory":
      return memoryEdgeSignature(toolName, a);
    case "create_linked_resource":
      return linkedResourceSignature(a);
    case "search_memory":
    case "search_messages":
    case "search_terminology":
      // 检索词是内容非实体（issue 建议与 speak 同构）——同词重搜算重复，换词不算
      return typeof a.query === "string" && a.query ? `${toolName}#${contentDigest(a.query)}` : toolName;
    default:
      return null;
  }
}

/** link_memory/unlink_memory 签名：from→to 组合。分桶语义（A1 + delta-）：produced/references/supersedes 有向边两方向独立；relates-to 对称边反向建边字典序归一（签名带≈标记，与有向边分桶——同对混 type 连发不互累计，B-3b 滑窗兜底）；unlink_memory 恒有向（删哪条边有方向性，无论 type） */
function memoryEdgeSignature(toolName: string, a: Record<string, unknown>): string {
  const from = strOrEmpty(a.from_id);
  const to = strOrEmpty(a.to_id);
  if (!from && !to) return toolName;
  const symmetric = isSymmetricEdge(toolName, a.type, from, to);
  const [head, tail] = symmetric ? [min(from || to, to || from), max(from, to)] : [from, to];
  return `${toolName}: ${head || "?"}→${tail || "?"}${symmetric ? "≈" : ""}`;
}

const strOrEmpty = (v: unknown): string => (typeof v === "string" && v ? v : "");
const min = (x: string, y: string): string => (x < y ? x : y);
const max = (x: string, y: string): string => (x < y ? y : x);

/** 对称边判定：仅 link_memory + relates-to 且两端俱全才归一 */
function isSymmetricEdge(toolName: string, type: unknown, from: string, to: string): boolean {
  return toolName === "link_memory" && type === "relates-to" && !!from && !!to;
}

/**
 * create_linked_resource 签名：类型 + 内容指纹。
 * 同类型不同内容不算重复（登记不同 PR/fact/文件是正当批量）；同类型同内容算重复
 * （幂等登记值得提醒）。取首序 url → content → title（修正：url 是
 * 资源定位主键且多与 title 并存——title 优先会把「同 title 不同 url」的正当批量
 * 误归同签名，也会让「同 url 改 title」的幂等重登记签名漂移）。
 */
function linkedResourceSignature(a: Record<string, unknown>): string {
  const type = typeof a.resourceType === "string" && a.resourceType ? a.resourceType : "";
  const content = typeof a.url === "string" && a.url ? a.url
    : typeof a.content === "string" && a.content ? a.content
    : typeof a.title === "string" && a.title ? a.title
    : "";
  return type && content ? `create_linked_resource: ${type}#${contentDigest(content)}` : "create_linked_resource";
}

/**
 * 构建工具调用的行为签名（"连续相同"的判据）。
 * 同名工具不同行为不算重复：bash 看命令词、read 看目标路径、edit/write 看路径+内容指纹；
 * 真正的卡壳（同一命令反复失败、同一编辑反复重试、反复读同一文件）才会累计。
 *
 * speak 加入 body 内容指纹——连续 speak 不同内容不算重复，
 * 同一 speak 内容反复输出才累计（与 write/edit 同理）。
 * 出口统一 capSignature——签名会注入 steer 提示与 warn 日志，
 * 任何路径的超长签名（如 100 eventIds）收敛为截断+指纹。
 */
export function buildToolSignature(toolName: string, args?: unknown): string {
  return capSignature(rawToolSignature(toolName, args));
}

/** 签名长度上限：触发 steer 时签名注入 LLM 纠正提示，卡壳时 token 最不该浪费 */
const SIGNATURE_MAX_LENGTH = 200;

function capSignature(sig: string): string {
  if (sig.length <= SIGNATURE_MAX_LENGTH) return sig;
  return `${sig.slice(0, SIGNATURE_MAX_LENGTH - 12)}#…${contentDigest(sig)}`;
}

function rawToolSignature(toolName: string, args?: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  return dispatchToolSignature(toolName, a) ?? toolName;
}

/** 文件/工作区工具判定：read/write/edit + workspace 列/读/写/删——独立函数控 dispatchToolSignature 复杂度 */
function isFileOrWorkspaceTool(toolName: string): boolean {
  return toolName === "read"
    || toolName === "write"
    || toolName === "edit"
    || toolName === "workspace_list"
    || toolName === "workspace_read"
    || toolName === "workspace_write"
    || toolName === "workspace_delete";
}

/** triage_signal 批量路径的过滤特征（与 manage_healing_events 的 healingFilterParts 同构）。 */
function triageSignalFilterParts(a: Record<string, unknown>): string[] {
  const parts: string[] = [];
  // issueNumber=batch_bind 归口目标；filterIssueNumber=batch_dismiss 收尾过滤——不同参数不同前缀防同值混淆
  if (typeof a.issueNumber === "number" && Number.isFinite(a.issueNumber)) parts.push(`issue:${a.issueNumber}`);
  if (typeof a.filterIssueNumber === "number" && Number.isFinite(a.filterIssueNumber)) parts.push(`fissue:${a.filterIssueNumber}`);
  if (typeof a.filterSignalType === "string" && a.filterSignalType) parts.push(`type:${a.filterSignalType}`);
  if (typeof a.filterSeverity === "string" && a.filterSeverity) parts.push(`sev:${a.filterSeverity}`);
  return parts;
}

/** triage_signal 签名：单条实体=signalId（number/string）；批量路径按动作 + 过滤特征分签名——不同 issue/信号类型/严重度是不同批量操作。dryRun 不入签名（不改变目标集）。 */
function triageSignalSignature(toolName: string, a: Record<string, unknown>): string {
  const sid = a.signalId;
  if (typeof sid === "number" && Number.isFinite(sid)) return `triage_signal: ${sid}`;
  if (typeof sid === "string" && sid) return `triage_signal: ${sid}`;
  const action = typeof a.action === "string" && a.action ? a.action : "";
  const parts = triageSignalFilterParts(a);
  if (!action && parts.length === 0) return toolName;
  return parts.length > 0 ? `triage_signal: ${action} [${parts.join(",")}]` : `triage_signal: ${action}`;
}

/** 分发链：命中专用签名则返回，否则 null 退回工具名 */
function dispatchToolSignature(toolName: string, a: Record<string, unknown>): string | null {
  if (toolName === "bash") return bashSignature(a);
  if (isFileOrWorkspaceTool(toolName)) return fileOrWorkspaceSignature(toolName, a);
  // speak 签名含 body 内容指纹，区分不同输出与同一输出重试
  if (toolName === "speak" && typeof a.body === "string") {
    return `speak#${contentDigest(a.body)}`;
  }
  // otter 管理工具签名含实体标识——批量解散/重启不同 otter 不算重复
  const otterSig = otterToolSignature(toolName, a);
  if (otterSig !== null) return otterSig;
  // 同族收口：简单实体工具（表驱动）——异实体批量不算重复
  const entityKeyedSig = entityKeyedToolSignature(toolName, a);
  if (entityKeyedSig !== null) return entityKeyedSig;
  // + 带实体参数的管理工具签名——批量管理操作不同实体不算重复
  return managementToolSignature(toolName, a);
}

/** bash 签名：命令行为；无命令内容时退回工具名 */
function bashSignature(a: Record<string, unknown>): string | null {
  if (typeof a.command !== "string") return null;
  const sig = bashCommandSignature(a.command);
  return sig ? `bash: ${sig}` : "bash";
}

/**
 * 文件类签名分发：read/write/edit 走 fileToolSignature；workspace 列/读/写/删同构接入（
 * 独立实现——workspace path 是相对沙箱根的短路径，语义独立）。
 */
function fileOrWorkspaceSignature(toolName: string, a: Record<string, unknown>): string {
  if (toolName === "workspace_list" || toolName === "workspace_read" || toolName === "workspace_write" || toolName === "workspace_delete") {
    return workspaceToolSignature(toolName, a);
  }
  return fileToolSignature(toolName, a);
}

/** workspace 签名：list/read/delete 取 path；write 取 path+内容指纹 */
function workspaceToolSignature(toolName: string, a: Record<string, unknown>): string {
  const path = a.path;
  if (typeof path !== "string" || !path) return toolName;
  if (toolName === "workspace_list" || toolName === "workspace_read" || toolName === "workspace_delete") return `${toolName}: ${path}`;
  const digest = typeof a.content === "string" ? contentDigest(a.content) : "";
  return digest ? `workspace_write: ${path}#${digest}` : `workspace_write: ${path}`;
}

/**
 * 滑动窗口检测：最近 K 次工具调用中，相同工具组合（集合相等）重复出现 M 次。
 * B-3b：检测跨工具交替循环（如 A-B-C-A-B-C）。
 */
function detectSlidingWindowRepeat(
  history: string[],
  windowSize: number,
  repeatThreshold: number,
): boolean {
  if (history.length < windowSize * repeatThreshold) return false;

  const recent = history.slice(-windowSize * repeatThreshold);
  const patternCount = new Map<string, number>();

  for (let i = 0; i <= recent.length - windowSize; i++) {
    const window = recent.slice(i, i + windowSize);
    const pattern = [...window].sort().join(",");
    patternCount.set(pattern, (patternCount.get(pattern) ?? 0) + 1);
  }

  for (const count of patternCount.values()) {
    if (count >= repeatThreshold) return true;
  }
  return false;
}

export class ToolCallCircuitBreaker {
  private static readonly MAX_HISTORY = 100;
  private callCount = 0;
  private readonly callHistory: string[] = [];
  private consecutiveCount = 0;
  private lastSignature: string | null = null;
  private lastCheckResult: CheckResult | null = null;
  /** 自上次 allow 以来连续 steer 的次数；allow 即清零（行为纠正即解除警告） */
  private steerStrikes = 0;
  /**
   * 滑窗 steer 清窗后的「未成熟期」。
   * 置位期间：滑窗判定暂停（窗口从零重灌）；allow 不清零 steerStrikes——防止真循环
   * 借重灌期的 allow 洗掉警告记录（重灌期恰好无滑窗命中、全产生 allow）。
   * 窗口重新积累满 windowSize*repeat 条时自动成熟，恢复正常判定与 strike 重置。
   */
  private windowImmature = false;
  /**
   * 补防：已触发过 steer 的签名集合。同签名第 2 次 steer = 复犯
   * （上次警告未生效）→ repeatOffender 标记，调用方写入粘滞黑名单物理拦截。
   * 修复 B-3+变调穿插类逃逸：穿插 allow 洗掉全局 strike、滑窗多重集永不命中，
   * terminate 数学上不可达（检视实证 780 次调用 0 terminate）。
   */
  private steeredSignatures = new Set<string>();

  constructor(
    private readonly config: CircuitBreakerConfig,
    private readonly otterId: string,
    private readonly logger: Logger,
    private readonly stageId?: string,
  ) {}


  /**
   * 检查工具调用是否应被拦截。
   * 由 tool_execution_start 事件驱动，args 为事件携带的工具参数（用于行为签名）。
   */
  check(toolName: string, args?: unknown): CheckResult {
    this.callCount++;
    const signature = buildToolSignature(toolName, args);
    this.callHistory.push(signature);
    if (this.callHistory.length > ToolCallCircuitBreaker.MAX_HISTORY) {
      this.callHistory.shift();
    }
    this.updateConsecutive(signature);

    const result = this.evaluate(signature);
    this.lastCheckResult = result;
    return result;
  }

  /** 更新连续相同签名计数 */
  private updateConsecutive(signature: string): void {
    if (signature === this.lastSignature) {
      this.consecutiveCount++;
    } else {
      this.consecutiveCount = 1;
      this.lastSignature = signature;
    }
  }

  /** 按优先级评估规则；steer 触发满 maxRepeatAfterWarning 次升级为 terminate */
  private evaluate(signature: string): CheckResult {
    // 重灌满 windowSize*repeat 条即成熟——本次调用起恢复滑窗判定与 strike 重置。
    // 真循环重灌满时恰好模式完成，本次判定即命中（strike 继续涨）；纠正后的新序列到 18 条时
    // 无模式命中，后续 allow 正常清零 strike（警告解除）。
    if (this.windowImmature && this.callHistory.length >= this.config.slidingWindowSize * this.config.slidingWindowRepeat) {
      this.windowImmature = false;
    }

    const result = this.checkConsecutive(signature)
      ?? this.checkSlidingWindow()
      ?? { blocked: false, action: "allow" as const };

    if (result.action === "allow") {
      // 未成熟期的 allow 不清零 strike——重灌期恰好无滑窗命中、全产生 allow，
      // 若照旧清零则真循环每轮重灌都会洗掉 strike，永不 terminate（防护弱化）。
      // 成熟后的 allow = 真正度过了完整窗口周期未复发，才解除警告。
      if (!this.windowImmature) this.steerStrikes = 0;
      return result;
    }
    if (result.action === "steer") {
      // 补防：同签名第 2 次 steer = 复犯（首次警告未生效）。首次 steer 只记集合
      // 不标记（误伤优先——单次误报仍可自由纠正）；复犯标记 repeatOffender 交由
      // 调用方写粘滞黑名单物理拦截，补回 「复又发作」防线被穿插 allow 洗掉的口子。
      if (this.steeredSignatures.has(signature)) {
        result.repeatOffender = true;
      } else {
        this.steeredSignatures.add(signature);
      }
      this.steerStrikes++;
      if (this.steerStrikes > this.config.maxRepeatAfterWarning) {
        this.logCircuitBreak("ignored_steer");
        return {
          blocked: true,
          reason: `Force terminated: ${this.steerStrikes} steers ignored (last: ${result.reason})`,
          action: "terminate",
          trigger: "ignored_steer",
        };
      }
      // 滑窗 steer 时清空窗口历史并进入未成熟期。
      // 旧行为：旧模式残留窗口 → 后续每次 check 继续命中 → strike 只能靠 allow 清零但窗口
      // 持续命中期间永无 allow → 响应警告也注定 terminate（死刑链，近 7 天 54 次中断/239 次
      // 门拦截根因一）。清窗后：改换新序列 → 重灌无命中 → 成熟后 allow → strike 清零恢复
      // 自由；真死循环 → 每重灌满一轮命中一次 → strike 继续累计 → terminate 仍到达（防护
      // 不弱化，代价是真循环终止点后移，见特性文档取舍）。连续同签名卡壳由 B-3 兑住，不清窗。
      if (result.origin === "sliding_window") {
        this.callHistory.length = 0;
        this.windowImmature = true;
      }
    }
    return result;
  }

  /** B-3: 连续相同行为检查（按签名，同名工具不同行为不计） */
  private checkConsecutive(signature: string): CheckResult | null {
    if (this.consecutiveCount <= this.config.maxConsecutiveIdentical) return null;
    return { blocked: true, reason: `Consecutive identical call "${signature}" ${this.consecutiveCount} times. Break the pattern.`, action: "steer", origin: "consecutive" };
  }

  /** B-3b: 滑动窗口跨工具交替循环检查 */
  private checkSlidingWindow(): CheckResult | null {
    // 未成熟期（滑窗 steer 清窗后的重灌阶段）不判定——窗口尚在积累。
    // B-3 连续同签名检查不受未成熟期影响（真卡壳在重灌期也要抓得住）。
    if (this.windowImmature) return null;
    if (!detectSlidingWindowRepeat(this.callHistory, this.config.slidingWindowSize, this.config.slidingWindowRepeat)) return null;
    return { blocked: true, reason: `Repeating tool call pattern detected in sliding window (K=${this.config.slidingWindowSize}, M=${this.config.slidingWindowRepeat}). Break the cycle.`, action: "steer", origin: "sliding_window" };
  }

  /** 获取调用历史（用于 B-6 完整日志） */
  getCallHistory(): string[] {
    return [...this.callHistory];
  }

  /** 获取元数据（用于 B-7 消息元数据记录） */
  getMetadata(): { totalCalls: number; circuitReason?: string } {
    return {
      totalCalls: this.callCount,
      circuitReason: this.lastCheckResult?.action !== "allow"
        ? this.lastCheckResult?.reason
        : undefined,
    };
  }

  /** B-6: 记录完整调用历史到日志 */
  private logCircuitBreak(trigger: string): void {
    this.logger.warn(
      `[circuit-breaker] CIRCUIT_BREAK: otter=${this.otterId} trigger=${trigger} calls=${this.callCount} history=[${this.callHistory.join(",")}]`,
    );
  }
}
