import type {
  ScheduledTask,
  ScheduledTaskExecution,
} from '@entities/scheduled-task/scheduled-task';

/** 创建定时任务请求 */
export interface CreateScheduledTaskRequestDTO {
  name: string;
  scheduleType?: 'cron' | 'once';
  cron?: string;
  triggerAt?: string;
  timezone?: string;
  body: string;
  /** 人类可读任务描述（≤500 字符），面板优先显示。可选 */
  description?: string | null;
  executorRole?: string;
  /** 旧实例绑定写入面（读取兼容）；新任务请使用 executorRole。 */
  talkingStonePassedTo?: string[];
  senderId?: string;
  /** 每次触发前是否重启执行獭的 session */
  restartBeforeInvoke?: boolean;
  /** 任务级链超时配置（分钟）。null/缺省 = 调度器默认（15 分钟） */
  timeoutMinutes?: number | null;
  /** 目标执行机绑定（F20261223schof）。缺省/null=不绑定；仅 agent 任务可绑定。 */
  targetMachineId?: string | null;
}

/** 更新定时任务请求 */
export interface UpdateScheduledTaskRequestDTO {
  name?: string;
  scheduleType?: 'cron' | 'once';
  cron?: string;
  triggerAt?: string | null;
  timezone?: string;
  body?: string;
  /** 任务描述。传 null 清除 */
  description?: string | null;
  executorRole?: string;
  /** watchlist-only patch——只替换 body JSON 中的 watchlist 字段，无需携带 prompt 全文。与 body 互斥。 */
  watchlist?: string[];
  talkingStonePassedTo?: string[];
  status?: 'active' | 'disabled' | 'error';
  /** 每次触发前是否重启执行獭的 session */
  restartBeforeInvoke?: boolean;
  /** 任务级链超时配置（分钟）。null = 回退调度器默认 */
  timeoutMinutes?: number | null;
  /** 目标执行机绑定。传 null 清除绑定。 */
  targetMachineId?: string | null;
}

/** 定时任务响应 */
export interface ScheduledTaskDTO {
  id: string;
  conversationId: string;
  name: string;
  scheduleType: 'cron' | 'once';
  cron: string;
  triggerAt: string | null;
  timezone: string;
  body: string;
  /** 人类可读任务描述（未设置时为 null，前端回退渲染 body/functionName） */
  description: string | null;
  executorRole: string;
  talkingStonePassedTo: string[];
  senderId: string;
  status: string;
  consecutiveFailures: number;
  lastTriggeredAt: string | null;
  /** */
  restartBeforeInvoke: boolean;
  /** 任务级链超时（分钟）。null = 调度器默认 */
  timeoutMinutes: number | null;
  /** 目标执行机绑定（null=不绑定） */
  targetMachineId: string | null;
  /** 绑定机在线状态（未绑定/目录不可用为 null）——离线机显式提示数据源 */
  targetMachineOnline?: boolean | null;
  nextTriggerAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 执行记录响应 */
export interface ScheduledTaskExecutionDTO {
  id: string;
  taskId: string;
  triggeredAt: string;
  completedAt: string | null;
  status: string;
  errorMessage: string | null;
  messageId: string | null;
  /** 触发快照冻结的绑定机（佐证） */
  attemptMachineId: string | null;
  /** 结构化失败归因（target_machine_offline/action_result_unknown/settlement_unconfirmed/reconcile_stale） */
  failureReason: string | null;
  /** 正向结算证明时间戳 */
  settledAt: string | null;
}

/** 执行历史列表响应 */
export interface ListExecutionsResponseDTO {
  executions: ScheduledTaskExecutionDTO[];
  total: number;
  limit: number;
  offset: number;
}

/** Entity -> DTO 转换 */
export function toScheduledTaskDTO(task: ScheduledTask, nextTriggerAt?: string | null): ScheduledTaskDTO {
  return {
    id: task.id,
    conversationId: task.conversationId,
    name: task.name,
    scheduleType: task.scheduleType,
    cron: task.cron,
    triggerAt: task.triggerAt,
    timezone: task.timezone,
    body: task.body,
    description: task.description ?? null,
    executorRole: task.executorRole,
    talkingStonePassedTo: task.talkingStonePassedTo,
    senderId: task.senderId,
    status: task.status,
    consecutiveFailures: task.consecutiveFailures,
    lastTriggeredAt: task.lastTriggeredAt,
    restartBeforeInvoke: task.restartBeforeInvoke,
    timeoutMinutes: task.timeoutMinutes,
    targetMachineId: task.targetMachineId ?? null,
    nextTriggerAt: nextTriggerAt ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

export function toExecutionDTO(execution: ScheduledTaskExecution): ScheduledTaskExecutionDTO {
  return {
    id: execution.id,
    taskId: execution.taskId,
    triggeredAt: execution.triggeredAt,
    completedAt: execution.completedAt,
    status: execution.status,
    errorMessage: execution.errorMessage,
    messageId: execution.messageId,
    attemptMachineId: execution.attemptMachineId ?? null,
    failureReason: execution.failureReason ?? null,
    settledAt: execution.settledAt ?? null,
  };
}
