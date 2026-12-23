import type {
  ScheduledTask,
  ScheduledTaskExecution,
  ScheduledTaskStatus,
  ExecutionStatus,
} from '@entities/scheduled-task/scheduled-task';
import type { ScheduledFailureReason } from '@entities/execution/scheduled-evidence';

export interface ListExecutionsOptions {
  limit?: number;
  offset?: number;
}

export interface ScheduledTaskRepository {
  // ScheduledTask CRUD
  create(task: ScheduledTask): Promise<void>;
  getById(id: string): Promise<ScheduledTask | null>;
  getByConversationId(conversationId: string): Promise<ScheduledTask[]>;
  getAllActive(): Promise<ScheduledTask[]>;
  /** 全量任务（含 disabled）——prompt 启动对账用。disabled 任务 body 漂移同样要治，
   *  重新启用时该跑新 prompt（实证：每日 issue 处理 disabled 且 body 落后模板 2000+ 字符） */
  getAll(): Promise<ScheduledTask[]>;
  update(task: ScheduledTask): Promise<void>;
  updateStatus(id: string, status: ScheduledTaskStatus, updatedAt: string): Promise<void>;
  /** 仅在写入时仍匹配启用的一次性时隙才落终态；任务已变更或删除时返回 false。 */
  updateStatusForActiveOnceSlot(
    id: string, triggerAt: string | null, status: 'disabled' | 'error', updatedAt: string,
  ): Promise<boolean>;
  delete(id: string): Promise<void>;

  // 连续失败管理
  incrementConsecutiveFailures(id: string, updatedAt: string): Promise<number>;
  resetConsecutiveFailures(id: string, updatedAt: string): Promise<void>;

  // 乐观锁抢占
  claimTask(id: string, lastTriggeredAt: string, updatedAt: string): Promise<boolean>;

  // 执行记录
  createExecution(execution: ScheduledTaskExecution): Promise<void>;
  getExecutionById(id: string): Promise<ScheduledTaskExecution | null>;
  /** 单调合并证据（只升不降，F20261223schof）：已写非空 failure_reason 的行不被覆盖。 */
  mergeExecutionEvidence(
    executionId: string,
    reason: ScheduledFailureReason,
    attemptMachineId: string | null,
  ): Promise<void>;
  /** 正向结算（F20261223schof）：completed 写条件化（failure_reason IS NULL），
   *  返回 false 表示行已有证据，调用方须降级。 */
  settleExecution(
    id: string,
    updates: {
      status: ExecutionStatus;
      completedAt: string;
      settledAt: string;
      errorMessage?: string | null;
      messageId?: string | null;
    },
  ): Promise<boolean>;
  /** 全部 running execution（可按任务过滤；无 20 条窗口，忙判/对账不能漏旧行）。 */
  getRunningExecutions(taskId?: string): Promise<ScheduledTaskExecution[]>;
  /** 取启动对账误标「执行被中断」的 failed 行——对账分级修复时回查其 invoke 是否真收尾。 */
  getReconciliationFailedExecutions(): Promise<ScheduledTaskExecution[]>;
  /** 启动对账：无近期产出证据的 running 翻篇为 failed；有证据的 ID 由调用方保留。
   *  @returns 翻篇行数（日志可见）。 */
  failAllRunningExecutions(preserveExecutionIds?: string[]): Promise<number>;
  updateExecutionStatus(
    id: string,
    updates: {
      status: ExecutionStatus;
      completedAt?: string;
      errorMessage?: string;
      messageId?: string | null;
    },
  ): Promise<void>;
  getExecutions(
    taskId: string,
    options?: ListExecutionsOptions,
  ): Promise<ScheduledTaskExecution[]>;
  getExecutionCount(taskId: string): Promise<number>;
}
