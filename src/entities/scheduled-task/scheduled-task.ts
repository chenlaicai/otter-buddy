/** 定时任务状态 */
export type ScheduledTaskStatus = 'active' | 'disabled' | 'error';

export type { ScheduledFailureReason } from '../execution/scheduled-evidence';
import type { ScheduledFailureReason } from '../execution/scheduled-evidence';

/** 调度类型：cron=周期性，once=一次性 */
export type ScheduleType = 'cron' | 'once';

/** 执行记录状态。skipped=并发冲突（如 session 锁被活跃方持有），非任务失败，不计 consecutiveFailures */
export type ExecutionStatus = 'running' | 'completed' | 'failed' | 'skipped';

/** 执行器类型 */
export type ExecutorType = 'agent' | 'function';

/** 定时任务实体 */
export interface ScheduledTask {
  id: string;
  conversationId: string;
  name: string;
  /** 调度类型：cron=周期性，once=一次性 */
  scheduleType: ScheduleType;
  cron: string;
  /** 一次性触发的精确 ISO 时间（scheduleType=once 时必填） */
  triggerAt: string | null;
  timezone: string;
  body: string;
  /** 人类可读任务描述（≤500 字符）。面板优先显示此字段；
   *  未填时面板回退渲染 body/functionName（executorType=function 时 body 常为 '{}'） */
  description: string | null;
  /** 执行者角色名。agent 任务触发时按对话 active 名册解析到当前实例。 */
  executorRole: string;
  /** 旧实体 ID 绑定，仅作角色解析失败时的兼容读取；新写入不再绑定执行实例。 */
  talkingStonePassedTo: string[];
  senderId: string;
  status: ScheduledTaskStatus;
  consecutiveFailures: number;
  lastTriggeredAt: string | null;
  /** 每次触发前是否重启执行獭的 session（默认 false） */
  restartBeforeInvoke: boolean;
  /** 任务级链超时配置（分钟）。null = 用调度器默认（15 分钟）。
   *  语义：链静默容忍窗——窗口内链无任何活跃消息即视为死亡；链活跃则续期等待，直至硬上限。 */
  timeoutMinutes: number | null;
  /** PR4: 执行器类型（agent=LLM 会话，function=纯代码） */
  executorType: ExecutorType;
  /** PR4: function executor 时注册的函数名 */
  functionName?: string;
  /** 目标执行机绑定（F20261223schof，拍板①透传列）。null=不绑定（现状）。
   *  纯透传+触发快照源：调度器零机器决策，触发时把本值冻结进锚点 entry metadata，
   *  约束经信号链端到端流转到既有闸 fail-closed。function 任务禁止绑定。 */
  targetMachineId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 定时任务执行记录实体 */
export interface ScheduledTaskExecution {
  id: string;
  taskId: string;
  triggeredAt: string;
  completedAt: string | null;
  status: ExecutionStatus;
  errorMessage: string | null;
  messageId: string | null;
  /** 触发快照冻结的绑定机（佐证，F20261223schof）。 */
  attemptMachineId: string | null;
  /** 结构化失败归因（单调合并只升不降，F20261223schof）。 */
  failureReason: ScheduledFailureReason | null;
  /** 正向结算证明时间戳：completed 必须带 settledAt 才算正向证明（F20261223schof）。 */
  settledAt: string | null;
}

export type ScheduledTaskPendingStatus = 'pending' | 'consumed';
export type ScheduledTaskPendingResolution = 'executed' | 'skipped';

/** 忙时触发的待执行项：调度器入列即完成，后续由角色匹配的獭自主处置。 */
export interface ScheduledTaskPendingItem {
  id: string;
  taskId: string;
  conversationId: string;
  role: string;
  triggeredAt: string;
  status: ScheduledTaskPendingStatus;
  consumedAt: string | null;
  resolution: ScheduledTaskPendingResolution | null;
  resolutionReason: string | null;
}

/** 状态转换校验 */
export function canTransitionTaskStatus(
  from: ScheduledTaskStatus,
  to: ScheduledTaskStatus,
): boolean {
  // active -> disabled, error
  // disabled -> active
  // error -> active, disabled
  const validTransitions: Record<ScheduledTaskStatus, ScheduledTaskStatus[]> = {
    active: ['disabled', 'error'],
    disabled: ['active'],
    error: ['active', 'disabled'],
  };
  return validTransitions[from].includes(to);
}

/** Cron 表达式基本格式校验（5字段：分 时 日 月 周）
 *  实体层只做最基本的格式校验，语义校验由 CronParser 负责
 */
export function isValidCronExpression(cron: string): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  // 基本格式校验：每个字段只允许数字、*、/、-、,
  const basicPattern = /^[\d\s*/\-,]+$/;
  return parts.every(part => basicPattern.test(part));
}

/** ISO 8601 时间格式校验（scheduleType=once 时使用）
 *  校验规则：必须是合法 Date 且包含 'T' 分隔符（区分日期和时间）
 */
export function isValidTriggerAt(value: string): boolean {
  const date = new Date(value);
  return !isNaN(date.getTime()) && value.includes('T');
}

/** IANA 时区格式校验 */
export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 任务级超时配置校验（分钟）。允许 1-1440（1 分钟到 24 小时）。 */
export function isValidTimeoutMinutes(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 1440;
}

/** 任务描述校验（可选，≤500 字符）。一句话说明任务干什么，给人看。 */
export function isValidDescription(value: string): boolean {
  return value.length <= 500;
}
