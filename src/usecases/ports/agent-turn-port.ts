/**
 * Agent 发言轮端口（usecases 层定义，interface-adapters 层实现）
 *
 * Why: 替代旧 AgentInvokePort（删除）。接口对齐 AgentInvoker 实际能力，
 * 干掉 AgentInvokePortAdapter 多余包装层。AgentInvoker 直接实现本接口。
 *
 * 旧 AgentInvokePort 的 invokeConversation 返回 { messageId, aggregatedTargets? }；
 * 本端口扩展为完整 TurnResult（含 duration、tokenUsage），与 orchestrator 对齐。
 */
import type { FailureReturn, PublishCommittedYield, RoomRecoveryAdmission } from "./yield-routing";
import type { SSEEvent } from "@contract/sse/events";
import type { ScheduledExecutionEvidenceHandle } from '@entities/execution/scheduled-evidence';

/** Agent 发言轮结果（彻底切换：invokeId 主体；messageId 为兼容别名=invokeId） */
export interface AgentTurnResult {
  invokeId: string;
  failureReturn?: FailureReturn;
  tokenUsageDelta?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** false=递归恢复或 turn 内至少一个 attempt 无计量；已知和仍保留。 */
  tokenUsageComplete?: boolean;
  messageId: string;
  duration: number;
  tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** @deprecated 仅旧调用者兼容，不参与调度。 */
  aggregatedTargets?: string[];
}

export interface InvokeConversationParams {
  otterId: string;
  conversationId: string;
  userMessageContent: string;
  senderId: string;
  /** 持久化外部 entry 投影出的受限档；由调度链显式传递。 */
  externalProfile?: "restricted";
  /** 本链触发 entry id；写 invoke.triggerEntryId 供外部适配器精确收敛轮次。 */
  triggerMessageId?: string;
  onSSEEvent?: (event: SSEEvent) => void;
  retryCount?: number;
  /** Web 手动重试标识（metrics retry label 区分 manual/auto） */
  manualRetry?: boolean;
  /** 多模态：当前任务消息携带的图片（ImageContent；≤2 图由服务端硬限制把关） */
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** 本批未读消息的最大 sequence_num（启动成功后推进游标用）。
   * port 声明补齐——实现方早已支持，缺声明让 recruiting 路径无法透传（游标不推进） */
  batchMaxSeq?: number;
  /** yield 派工的本次角色（reviewer 自动轮次采集） */
  assignmentRole?: "reviewer";
  onYieldCommitted?: PublishCommittedYield;
  yieldEntryId?: string;
  /** Internal exact queue claim. Only the first resumed hop carries it. */
  exactHandoffClaim?: { key: string; token: string };
  exactSignalClaim?: { key: string; token: string };
  /** 冷开从 Pi 权威记录带出的派工键；仅在业务 yield 尚未投影时使用。 */
  roomAssignmentKey?: string;
  roomRecovery?: RoomRecoveryAdmission;
  requiredExecutionMachineIds?: string[];
  /** 定时任务执行证据句柄（F20261223schof）——scheduler 触发路径注入；
   *  普通对话 invoke 缺省（无证据面，行为不变）。 */
  scheduledEvidence?: ScheduledExecutionEvidenceHandle;
  /** Committed yield fallback must not be silently re-admitted in another mode on lock timeout. */
  serialYield?: boolean;
  yieldHolderExcluded?: boolean;
  /** 发出獭决定的忙碌时投递方式（yield 参数透传）：interrupt=steer 打断，缺省=followUp 排队。 */
  yieldMode?: "interrupt";
}

export interface AgentTurnPort {
  /** 执行一轮 Agent 对话 */
  invokeConversation(params: InvokeConversationParams): Promise<AgentTurnResult>;

  /** 中止 Agent 生成 */
  abort(otterId: string, messageId: string): void;

  /** 目标獭是否有存活执行现场（activeSessions / 池内 streaming）。
   *  可选——scheduler 孤儿 running 执行扫描判活用；未实现按「无存活」处理（保守清理）。
   *  AgentInvoker 委托 PiSessionFactory.isRunning（U3 口径同源）。 */
  isRunning?(otterId: string): boolean;
}
