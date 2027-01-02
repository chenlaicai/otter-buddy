import type { ReplyInput } from "@usecases/ports/reply-origin";
/**
 * SDK 级 Agent 调用端口（自 interface-adapters/agent-runtime/agent-invoke-port.ts
 * 改名上移，消除与 usecases/ports/agent-invoke-port.ts 的同名双定义——那边是 invokeConversation
 * 粒度、时删除；本接口是 SDK invoke 粒度，PiSessionFactory 结构匹配）。
 *
 * SDK 已换 pi-durable——事件经 durable-event-stream 转换层转回本形态，
 * 该 re-export 仅为兼容保留；类型自有化缓到 pi-coding-agent 退役时收编（见 docs/designs/runtime-contract.md）。
 */

import type { YieldCommitted } from "@usecases/ports/yield-routing";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ScheduledExecutionEvidenceHandle } from '@entities/execution/scheduled-evidence';

/**
 * Agent 流式事件。
 *
 * 保持弱类型 + 索引签名（兼容现有消费方 + 测试 mock）。需要 discriminated union 精确 narrowing
 * 时用 re-export 的 `AgentSessionEvent`（SDK 联合类型，要求 AgentMessage 完整字段，适合生产路径）。
 *
 * 遗漏 1：移除了死字段 `delta`——message_update 被 createEventHandler 过滤，
 * onEvent 永远收不到；delta 实际在 assistantMessageEvent 内层（output-guard.ts 直连 subscribe 提取）。
 */
export interface AgentStreamEvent {
  type: string;
  [key: string]: unknown;
}

/** Re-export SDK 精确类型，供需要 discriminated union narrowing 的消费方使用 */
export type { AgentSessionEvent };

/** 运行中上下文触顶停车信号（纯运行时透传，不落 DB）。lockKey 由 PiSessionFactory 按实际池锁同源给出。 */
export interface ContextHandoffSignalData {
  ctxTokens: number;
  threshold: number;
  lockKey: string;
}

/** Agent 执行结果（与 Pi 的 AgentRunResult 结构匹配） */
export interface AgentRunResult {
  /** 工具轮边界超阈值停车或贴窗 length 超阈值时携带——由上层锁外统一换世 */
  contextHandoff?: ContextHandoffSignalData;
  text: string;
  /** 锁超时后已交给持有者 SDK 队列，本次未执行模型。 */
  queued?: boolean;
  /** session 累计 token 消耗（成本口径，仅日志用；不代表上下文窗口占用） */
  tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** 单次 invoke 增量；与累计快照 tokenUsage 语义严格分离。 */
  tokenUsageDelta?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** 上下文窗口占用：末次 LLM 调用的 input+output+cacheRead+cacheWrite */
  ctxTokens?: number;
  ctxMax?: number;
  circuitBreakerMetadata?: { totalCalls: number; circuitReason?: string };
  outputGuardMetadata?: { totalLength: number; tripped: boolean; reason?: string; firstByteLatencyMs?: number; timeoutElapsedMs?: number; suspectedFreeze?: boolean };
  /** 本次 invoke 实际使用的模型别名（metrics model label 数据源） */
  modelAlias?: string;
  /** 本次 invoke 重建了全新 session */
  sessionRebuilt?: boolean;
  /** LLM 调用 restart_otter(self) 时，SDK 不执行 restart，改为标记信号由调用方处理 */
  /** synthesizePast 透传（restart_otter 工具参数——獭决定前世是否值得合成） */
  _selfRestart?: { otterId: string; conversationId: string; summary?: string; modelAlias?: string; synthesizePast?: boolean };
  /** LLM 直出文本（未通过 speak 输出，对其他人不可见）。用于检测"旁白流失"失败形态 */
  directText?: string;
  /** 末条 assistant 消息的 stopReason（length=生成被 token 上限截断） */
  lastStopReason?: string;
}

/** 压缩合成影子通道结果（直调 LLM，不经 invoke/锁/池） */
export interface SynthesisRunResult {
  /** LLM 直出文本 */
  directText: string;
  /** stopReason（length = 截断，调用方 fail-closed） */
  lastStopReason?: string;
  /** F3：传输类失败后兑底重试成功的模型别名（主模型成功时缺省）——
   *  观测用：日志/排排查一眼区分「主模型合成成功」与「兑底挽救成功」 */
  fallbackUsed?: string;
}

/** 动态上下文（与 Pi 的 DynamicContext 结构匹配） */
export interface DynamicContext {
  sessionSummary?: string;
  /** 对话工作区绝对路径 */
  workspacePath?: string;
  /** 件②文件轨迹（机械提取，借用式） */
  fileTrail?: string;
  /** 件③近期原文片段（借用式，消费即删） */
  recencyWindow?: string;
  /** 件④活状态盘点（机械 checklist，借用式） */
  stateInventory?: string;
  /** 高危 healing 事件提醒（渲染好的文本，借用式，消费即删） */
  healingAlerts?: string;
  /** pending 信号裁决提醒（大獭 invoke 头部注入，借用式消费即删） */
  signalAlerts?: string;
  /** 定时任务待执行提醒（状态镜像；pending 非零就每次注入，ack 才消失） */
  scheduledTaskAlerts?: string;
}

/** invoke() 选项 */
export interface InvokeOptions {
  dynamicContext?: DynamicContext;
  /** 对话调度携带；纯 session 直调（如麻将）可省略。 */
  conversationId?: string;
  /** 当前 streaming 消息 ID（speak 工具需要） */
  messageId?: string;
  onEvent?: (event: AgentStreamEvent) => void;
  /** 多模态：当前任务消息携带的图片（ImageContent：base64 data + mimeType）。
   *  策略在 usecases 组装（读盘 base64）；本 port 只透传机制。
   *  模型不支持 vision 时 SDK downgradeUnsupportedImages 自动降级占位符，otter 层不自判。 */
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** 只读模式——跳过消息持久化和 SSE 广播，用于交接摘要合成。
   *  Pi SDK 无原生 read-only 支持，靠 prompt 约束 + 工具白名单实现。 */
  readOnly?: boolean;
  /** 本批未读消息的最大 sequence_num（启动成功后推进游标用） */
  batchMaxSeq?: number;
  /** 当前 invoke ID（invoke 级上下文，由 agent-invoker 注入） */
  currentInvokeId?: string;
  /** Internal exact recovery: called before Pi may accept the input, not at app registration. */
  beforeDurableSubmit?: () => void;
  /** 受限外部会话：受限工具、独立 Session 与工作区 MCP，禁止普通池和其他工具面。 */
  externalProfile?: 'restricted';
  /** 恢复链已有动作的原执行机；仅恢复 invoke 注入，统一机器闸禁止换机。 */
  requiredExecutionMachineIds?: string[];
  /** 定时任务执行证据句柄——scheduler 触发路径注入，store 透传到闸。 */
  scheduledEvidence?: ScheduledExecutionEvidenceHandle;
  /** Committed yield fallback must not be silently re-admitted in another mode on lock timeout. */
  serialYield?: boolean;
  replyInput?: ReplyInput;
  suppressReplyEvidence?: boolean;
  serialYieldId?: string;
  yieldHolderExcluded?: boolean;
  yieldMode?: "interrupt";
  /** 彻底切换：SSE 发射通道（invoke 级注入，工具层发 entry.yield 等事件用） */
  emitEvent?: (event: { event: string; data: Record<string, unknown> }) => void;
  onYieldCommitted?: YieldCommitted;
  /** Host-issued assignment from a committed room yield. */
  teamSourceId?: string;
  /** 宿主按本 invoke 记录的取消；SDK signal 可能尚未同步。 */
  isHostAborted?: () => boolean;
}

/** jsonl entries 读取门面（统一交接原料源——可选，mock 缺省时调用方降级） */
export interface SessionEntryLike {
  type: string;
  id: string;
  [key: string]: unknown;
}

export interface SdkInvokePort {
  /** Persisted routing fact for a conversation; absence means the legacy per-otter runtime. */
  getExecutionRoute?(conversationId: string): { mode: 'room'; epoch: number } | undefined;
  invoke(otterId: string, message: string, options?: InvokeOptions): Promise<AgentRunResult>;
  /** →泛化：统一合成影子通道——临时 inMemory session 直调 LLM。
   *  不走 invoke/锁/池/共享 jsonl。modelOverride（可选）= 合成跟随新世模型。
   *  可选：mock 场景缺省时调用方降级（机械档案兜底）。 */
  runCompactionSynthesis?(otterId: string, prompt: string, modelOverride?: string): Promise<SynthesisRunResult>;
  /** 统一交接——获取 per-otter 锁（冻结窗口；waiter 超时交接模式 120s）。可选；lockKey 用于对齐房间等上下文池锁 */
  acquireSessionLock?(otterId: string, lockKey?: string): Promise<() => void>;
  /** 统一交接——只读当前 session 全部 entries（jsonl 切片原料；空/缺失返回 undefined）。可选 */
  readCurrentSessionEntries?(otterId: string, conversationId?: string): Promise<SessionEntryLike[] | undefined>;
  /** 当前 session jsonl 文件绝对路径（保留段截断标记的原文落点锚）。
   *  唯一调用时点 = 交接收集期（restartSession 之前）——此后 agent_sessions 账本翻到新世，
   *  再查即得新世文件（错误锚）。可选：mock 缺省时锚降级不阻塞交接。 */
  getCurrentSessionFile?(otterId: string, conversationId?: string): Promise<string | undefined>;
  /** 查询 otter 是否有进行中的 invoke（忙碌判定——手动重启 409 / UI 置灰数据源）。可选 */
  isRunning?(otterId: string, conversationId?: string): boolean;
  /** 精确活跃的普通池 invoke，不回退到仅按 otter 判断。 */
  isActivePooledInvoke?(otterId: string, invokeId: string): boolean;
  /** 中断指定 Otter 的 Agent 生成（messageId 用于定位并发 session） */
  abort(otterId: string, messageId?: string): void;
  /** 查询内部 abort 原因（OutputGuard 触发等），返回 undefined 表示非内部 abort */
  getInternalAbortReason(messageId: string): string | undefined;
}
