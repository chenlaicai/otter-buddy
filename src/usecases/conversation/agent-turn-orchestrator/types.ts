import type { RoomUserAttempt } from "../entry-repository";
/**
 * AgentTurnOrchestrator 类型定义
 *
 * 彻底切换：turn 生命周期从 messages 行剥离到 invokes 行。
 * - TurnInput.invokeId 必填（invoke 是行动主体，messageId 退役）
 * - TurnCallbacks 全部 invoke 化（completeMessage/failMessage/... 已删除）
 */

import type { FailureReturn } from "@usecases/ports/yield-routing";
import type { Logger } from "@usecases/ports/logger";
import type { AgentMetricsPort } from "@usecases/ports/agent-metrics-port";
import type { AgentStreamEvent, ContextHandoffSignalData } from "@usecases/ports/sdk-invoke-port";
import type { AbortUnderlyingError } from "./exit-classifier";

/** 携带工具调用计数的 Error（abort 路径跨层传递用） */
export type ErrorWithToolCallCount = Error & {
  _toolCallCount?: number;
  _outputGuardMetadata?: { firstByteLatencyMs?: number; timeoutElapsedMs?: number; suspectedFreeze?: boolean };
  _modelAlias?: string;
  /** SDK 已消耗后抛错时，本次 attempt 的四分量增量。 */
  _tokenUsageDelta?: InvokeResultShape["tokenUsageDelta"];
};

/** invoke 结果形状 */
export interface InvokeResultShape {
  roomUserNaturalEnd?: RoomUserAttempt;
  roomTeamNaturalEnd?: string;
  text: string;
  /** 锁超时转 SDK 队列，当前 invoke 不执行模型、不重试。 */
  queued?: boolean;
  tokenUsageDelta?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  ctxTokens?: number;
  ctxMax?: number;
  modelAlias?: string;
  sessionRebuilt?: boolean;
  outputGuardMetadata?: { totalLength: number; tripped: boolean; reason?: string; firstByteLatencyMs?: number; timeoutElapsedMs?: number; suspectedFreeze?: boolean };
  /** LLM 直出文本（未通过 speak 输出，对其他人不可见）。用于检测"旁白流失"失败形态 */
  directText?: string;
  /** 末条 assistant 消息的 stopReason（透传自 buildInvokeResult）。
   *  length=输出被 token 上限截断——no_yield 失败文案据此区分「真没 yield」与「开口即截断」 */
  lastStopReason?: string;
  /** 运行中上下文触顶停车信号（非失败收尾，跳过 no_yield 重试） */
  contextHandoff?: ContextHandoffSignalData;
}

/** Attempt 执行结果 */
export interface AttemptResult {
  result: InvokeResultShape;
  toolCallCount: number;
}

/** 发言轮输入（invokeId 必填——invoke 是行动主体） */
export interface TurnInput {
  otterId: string;
  conversationId: string;
  /** invoke ID（状态机主体。普通回合在自然停手时核实该 ID 的交棒记录） */
  invokeId: string;
  userMessageContent: string;
  /** 用户原始消息。retry 会覆写 userMessageContent 为系统提醒文案，熔断摘要必须取此字段 */
  originalUserMessage: string;
  senderId: string;
  retryCount: number;
  manualRetry: boolean;
  attemptStartTime: number;
}

/**
 * 熔断信号载荷。挂在 TurnResult 上跨层上抛——
 * executeTurn 不在循环内消费（区别于重试），
 * 由 agent-invoker 检测后执行 restartSession + 全新 invoke。
 */
export interface CircuitBreakInfo {
  otterId: string;
  conversationId: string;
  originalUserMessage: string;
  failedInvokeId: string;
  toolCallCount: number;
}

/**
 * 首哑信号载荷（first-dumb）。大獭新建小獭后其首次 invoke 即
 * 配额型终态时挂在 TurnResult 上跨层上抛——对齐 _circuitBreak 同款跨层模式，
 * 由 agent-invoker 检测后唤醒大獭处置（restart_otter 换模型复活 / 升级搭档）。
 */
export interface ContentFilterInfo {
  otterId: string;
  conversationId: string;
  modelAlias: string;
  errorMessage: string;
  originalUserMessage: string;
  failedInvokeId: string;
  /** 0=首次失败，可换一次模型；>0=降级续跑仍失败，只通知不循环。 */
  retryCount: number;
}

export interface FirstDumbInfo {
  otterId: string;
  conversationId: string;
  modelAlias: string;
  resetHint?: string;
  errorMessage: string;
  /** 原派工任务（截断 500 字符，复活摘要素材） */
  originalUserMessage: string;
  failedInvokeId: string;
}

/** 发言轮结果（invokeId 主体，messageId 退役） */
export interface TurnResult {
  endUnconfirmed?: { persisted: boolean; message: string };
  failureReturn?: FailureReturn;
  invokeId: string;
  /** 所有 attempt 的已知增量之和；部分缺失时仍返回已知和。 */
  tokenUsageDelta?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** false=至少一个 attempt 无计量；不得把已知和当完整整 turn 总量。 */
  tokenUsageComplete?: boolean;
  duration: number;
  tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** degenerate 二次退化时携带，agent-invoker 执行熔断重启 */
  _circuitBreak?: CircuitBreakInfo;
  /** 非失败换世停车结果——由 agent-invoker 在锁外触发 unifiedHandoff 并续跑 */
  _contextHandoff?: ContextHandoffSignalData;
  /** 首哑 429 信号，agent-invoker 唤醒大獭处置 */
  _firstDumb?: FirstDumbInfo;
  /** 内容过滤终态，agent-invoker 换一次模型或唤醒大獭。 */
  _contentFilter?: ContentFilterInfo;
}

/** AttemptDriver - orchestrator 驱动 adapter 的执行面（仅限重执行当前轮） */
export interface AttemptDriver {
  /** 执行一次 agent invoke，返回结果 + toolCallCount */
  invoke(input: TurnInput, onEvent: (event: AgentStreamEvent) => void): Promise<AttemptResult>;
  /** 中止 agent 生成 */
  abort(otterId: string, invokeId?: string): void;
  /** 获取内部 abort 原因（outputGuard 等） */
  getInternalAbortReason(invokeId: string): string | undefined;
  /** 检查 invoke 是否被用户中止 */
  isUserAborted(invokeId: string): boolean;
  /** invoke 最近一次 SDK auto_retry 的底层 errorMessage（429 backoff 归因通道）。
   *  backoff 等待期间恒有值；retry 成功（auto_retry_end success=true）即清空——
   *  之后 abort 不再带 retry 归因；turn 结束兜底清理。无 retry 发生过 → undefined。 */
  getRetryErrorMessage?(invokeId: string): string | undefined;
  /** 建议1：turn 内末次 invoke 的 ctxTokens（水位状态数据源）。
   *  由实现层（agent-invoker createAttemptDriver）经旁路盒填充，orchestrator 不写。 */
  readonly _lastCtxTokens?: number;
}

/** healing 事件写入回调入参（完整实体由 invoker 层组装） */
export interface HealingEventInput {
  invokeId: string;
  conversationId: string;
  otterId: string;
  errorType: "degenerate" | "circuit_break" | "self_restart" | "guard_intercept" | "guard_bounce_flow" | "rate_limit" | "timeout_retry_exhausted" | "tool_failure" | "context_overflow" | "content_filter" | "sleep_freeze" | "other";
  severity: "low" | "medium" | "high";
  description: string;
  suggestion?: string;
  context?: Record<string, unknown>;
  /** 落地即终态（缺省 open）：配额耗尽属资源侧正常事实，按搭档边界拍板免处置——
   *  born-resolved 不进 open 消费面（self-healing-analysis findOpen / 8:30 消费即处置链），
   *  台账可查（findAll(resolved)/sqlite 直查），create_otter 24h 改派提示同步扫 resolved */
  initialStatus?: "open" | "resolved";
}

/** TurnCallbacks - orchestrator 回调 adapter 的接口（全部 invoke 化） */
export interface TurnCallbacks {
  /** 普通回合停手，仅在已交棒时原子落成功终态。 */
  completeYieldedInvoke(input: Pick<TurnInput, "conversationId" | "invokeId" | "otterId">, otterName: string, roomTeamAttempt?: string): Promise<{ id: string; body: string | null } | null>;
  markRoomUserEndUnconfirmed?(input: Pick<TurnInput,"conversationId"|"invokeId"|"otterId">, body: string): {id: string;body: string|null}|null;
  completeRoomUserInvoke?(input: Pick<TurnInput, "conversationId" | "invokeId" | "otterId">, name: string, attempt: RoomUserAttempt): {id: string; body: string | null} | null;
  /** 查询 invoke 状态 */
  getInvokeById(invokeId: string): Promise<{ status: string; toolCallCount: number; roomUserYieldCommitted?: boolean; roomTeamYieldCommitted?: boolean; talkingStonePassedTo?: string[] | null } | null>;
  /** 更新 invoke 状态（终态化） */
  updateInvokeStatus(invokeId: string, status: 'completed' | 'failed' | 'aborted'): Promise<void>;
  /** 更新 invoke token 用量（成功路径终态快照） */
  updateInvokeTokenUsage?(invokeId: string, input: number, output: number, cacheRead?: number, cacheWrite?: number): Promise<void>;
  /** 更新 invoke model 归属（usage 面板按模型统计单次问答均值的数据源） */
  updateInvokeModel?(invokeId: string, model: string): Promise<void>;
  /** 原子落异常终态及回传目标；null 表示无新终态，不得发布终态事件。 */
  createInvokeEndEntry(invokeId: string, status: 'failed' | 'aborted', body?: string, returnTargets?: string[]): Promise<{ entryId: string; body: string } | null>;
  /** 发送 invoke.end SSE 事件 */
  emitInvokeEnd(invokeId: string, status: 'completed' | 'failed' | 'aborted', duration: number, stats?: { toolCallCount?: number; tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }; invokeEndEntryId?: string; endBody?: string; otterName?: string; otterType?: string; otterColor?: string | null }): void;
  /** 写 healing 事件（degenerate guard 触发点数据源） */
  recordHealingEvent(input: HealingEventInput): Promise<void>;
  /**
   * 查询 otter 在滑窗内的 guard bounce 次数（errorType=guard_intercept 且 context.bounced=true，
   * 含调用时刻刚落账的本轮）。上限判定数据源；不可用时拋错由调用方 fail-closed 升级。
   */
  getRecentGuardBounces(otterId: string, windowMs: number): Promise<number>;
  /**
   * 查询滑窗内拦截结构化事件列表（疑似误拦降级通道数据源）。
   * 与 getRecentGuardBounces 同 errorType 查询，但数据源是拦截结构化事件
   * （pi-session-factory 落账，context 含 ruleId/ruleLayer/commandHead）而非 bounce:true 计数事件，
   * 每条对应一轮拦截。不可用时拋错由调用方 fail-closed。
   * 处置：额外归一 currentRuleLayer（宪法分层，高危层通知文案中性化用）。
   */
  getRecentGuardBounceEvents?(otterId: string, windowMs: number, guardReason?: string): Promise<Array<{ ruleId?: string; ruleLayer?: string; commandHead?: string; currentRuleId?: string; currentRuleLayer?: string }>>;
  /** 当前 active session 是否由熔断创建（上限判定） */
  isSessionCircuitBreakCreated(otterId: string): Promise<boolean>;
  /** 熔断是否可用。上限/二级判定依赖 healing_events 状态载体，repo 缺失时禁用并降级为旧 abort 语义 */
  isCircuitBreakerEnabled(): boolean;
  /** 发送系统消息（只写 entries + entry.system SSE，实现方负责） */
  sendSystem(conversationId: string, body: string): Promise<{ id: string; body: string | null; sequenceNum: number; createdAt: string }>;
  /** 查询 otter */
  getOtterById(otterId: string): Promise<{ name: string; type?: string; color?: string | null } | null>;
  /**
   * 首哑判定数据源——查 otter 在本 conversation 的 invoke 计数。
   * 当前 failed invoke 已入库（failTerminal 先于计数查询），count==1 即首次；
   * retry 走同 invoke 不增 count，天然幂等。SELECT COUNT 轻量口径（delta 复核建议 1）。
   */
  getInvokeCount(conversationId: string, otterId: string): Promise<number>;
  /** 查询用户显示名 */
  getPartnerLabel(): Promise<string>;
  /** SSE 事件推送（只允许 entry.x / invoke.x / turn.complete / error 等——message.x 已退役） */
  emitEvent(event: { event: string; data: Record<string, unknown> }): void;
  /** 日志 */
  logger: Logger;
  /** metrics（可选） */
  metrics?: AgentMetricsPort;
}

/** 路由上下文（封装路由方法的共享参数） */
export interface RouteContext {
  input: TurnInput;
  result: InvokeResultShape;
  /** 当前 attempt 的工具调用数（重试提醒等「上一次行动」语义用） */
  toolCallCount: number;
  /** 同一 invoke 跨 attempt 累计工具调用数——终态文案用（末次 attempt 零调用时不回退误标，12/09 实证） */
  cumulativeToolCallCount?: number;
  driver: AttemptDriver;
  callbacks: TurnCallbacks;
  startTime: number;
  /** LLM 输出了直出文本但未调 speak（旁白流失检测） */
  hasOrphanText?: boolean;
  /** 同一 invoke 已执行 attempts 的已知增量之和，终态统一读取。 */
  tokenUsageDelta?: TurnResult["tokenUsageDelta"];
  tokenUsageComplete: boolean;
}

/** 重试上下文 */
export interface RetryContext {
  input: TurnInput;
  failBody: string;
  retryMsg: string;
  tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  callbacks: TurnCallbacks;
  startTime: number;
}

/** 终态上下文 */
export interface TerminalContext {
  input: TurnInput;
  toolCallCount: number;
  callbacks: TurnCallbacks;
  startTime: number;
  kind: 'user' | 'guard';
  guardReason?: string;
  /** 用户中断时的底层 SDK 错误（用于中断归因） */
  underlyingError?: AbortUnderlyingError;
}
