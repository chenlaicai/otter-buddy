import { DomainError } from '@entities/errors';
import type {
  ScheduledTask,
  ScheduledTaskExecution,
  ScheduledTaskStatus,
} from '@entities/scheduled-task/scheduled-task';
import {
  canTransitionTaskStatus,
  isValidCronExpression,
  isValidDescription,
  isValidTimezone,
  isValidTimeoutMinutes,
  isValidTriggerAt,
} from '@entities/scheduled-task/scheduled-task';
import type {
  ScheduledTaskRepository,
  ListExecutionsOptions,
} from './scheduled-task-repository';

/** 校验调度类型相关字段（cron/triggerAt），返回错误消息或 null */
function validateScheduleFields(input: CreateScheduledTaskInput): string | null {
  const scheduleType = input.scheduleType ?? 'cron';

  if (scheduleType === 'once') {
    if (!input.triggerAt) return 'triggerAt is required for scheduleType=once';
    if (!isValidTriggerAt(input.triggerAt)) return `Invalid triggerAt: ${input.triggerAt}`;
  } else {
    if (!input.cron) return 'cron is required for scheduleType=cron';
    if (!isValidCronExpression(input.cron)) return `Invalid cron expression: ${input.cron}`;
  }
  return null;
}

function normalizeScheduleInput(input: CreateScheduledTaskInput): Pick<ScheduledTask, 'scheduleType' | 'cron' | 'triggerAt'> {
  const scheduleType = input.scheduleType ?? 'cron';
  return {
    scheduleType,
    cron: scheduleType === 'once' ? '' : input.cron!,
    triggerAt: scheduleType === 'once' ? input.triggerAt! : null,
  };
}

/** watchlist-only patch 语义——读旧 body JSON、只替换 watchlist 字段。
 *  返回 null 表示 body 不是合法 JSON 对象（旧格式/非 JSON body 不兼容此通道），由调用方抛 400，
 *  避免把非 JSON body 静默重写而丢内容。其他字段（prompt 等）原样保留，调用方无需携带 prompt 全文。 */
export function applyWatchlistPatch(body: string, watchlist: string[]): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return JSON.stringify({ ...(parsed as Record<string, unknown>), watchlist });
}

/** 校验 CreateScheduledTaskInput，返回错误消息或 null */
function validateCreateInput(input: CreateScheduledTaskInput): string | null {
  const scheduleError = validateScheduleFields(input);
  if (scheduleError) return scheduleError;

  const timezone = input.timezone ?? 'Asia/Shanghai';
  if (!isValidTimezone(timezone)) return `Invalid timezone: ${timezone}`;
  // 缺 body 字段的合法 JSON（如有 cron 无 body）会在此处 undefined.length 抛 TypeError
  // 逃逸成 500——先判类型再比长度。注：null body 路径走不到这里（首行 cron 校验已拦），
  // 本防御针对「字段部分缺失」场景（对抗审视更正月因）
  if (typeof input.body !== 'string') return 'body is required';
  if (input.body.length > 10000) return 'body must be 10000 characters or less';
  if (input.description !== undefined && input.description !== null && !isValidDescription(input.description)) {
    return 'description must be 500 characters or less';
  }
  if (!isValidExecutorRole(input.executorRole)) {
    return 'executorRole must be non-empty';
  }

  const timeoutError = validateTimeoutMinutes(input.timeoutMinutes);
  if (timeoutError) return timeoutError;

  return null;
}

/** timeoutMinutes 校验（create/update 共用）。null/undefined 合法（用默认）。 */
function validateTimeoutMinutes(value: number | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (!isValidTimeoutMinutes(value)) {
    return `Invalid timeoutMinutes: ${value} (must be integer 1-1440)`;
  }
  return null;
}

export function isValidExecutorRole(role: string | undefined): boolean {
  return role === undefined || role.trim().length > 0;
}

export interface CreateScheduledTaskInput {
  conversationId: string;
  name: string;
  /** 调度类型：cron=周期性，once=一次性。默认 'cron' */
  scheduleType?: 'cron' | 'once';
  /** scheduleType='cron' 时必填 */
  cron?: string;
  /** scheduleType='once' 时必填，ISO 8601 时间 */
  triggerAt?: string;
  timezone?: string;
  body: string;
  /** 人类可读任务描述（≤500 字符），给人看的任务说明。可选。 */
  description?: string | null;
  /** 每次触发前是否重启执行獭的 session（默认 false） */
  restartBeforeInvoke?: boolean;
  /** 任务级链超时配置（分钟）。null/缺省 = 调度器默认（15 分钟）。上限 1440（24h）。 */
  timeoutMinutes?: number | null;
  /** agent 执行者角色名（默认大獭）；talkingStonePassedTo 仅为旧实例绑定的兼容写入面。 */
  executorRole?: string;
  talkingStonePassedTo?: string[];
  senderId?: string;
  /** PR4: 执行器类型（agent=LLM 会话，function=纯代码） */
  executorType?: 'agent' | 'function';
  /** PR4: function executor 时注册的函数名 */
  functionName?: string;
  /** 目标执行机绑定（F20261223schof）。null/缺省=不绑定。
   *  仅 agent 任务可绑定；离线机允许绑定（触发期由闸 fail-closed 裁决）。 */
  targetMachineId?: string | null;
}

export interface UpdateScheduledTaskInput {
  name?: string;
  scheduleType?: 'cron' | 'once';
  cron?: string;
  triggerAt?: string | null;
  timezone?: string;
  body?: string;
  /** 任务描述。传 null 清除。 */
  description?: string | null;
  executorRole?: string;
  talkingStonePassedTo?: string[];
  status?: ScheduledTaskStatus;
  /** 每次触发前是否重启执行獭的 session */
  restartBeforeInvoke?: boolean;
  /** 任务级链超时配置（分钟）。null = 回退调度器默认。 */
  timeoutMinutes?: number | null;
  /** PR4: 执行器类型（agent=LLM 会话，function=纯代码） */
  executorType?: 'agent' | 'function';
  /** PR4: function executor 时注册的函数名 */
  functionName?: string;
  /** 目标执行机绑定。传 null 清除绑定。 */
  targetMachineId?: string | null;
  /** watchlist-only patch——服务端读旧 body JSON、只替换 watchlist 字段。
   *  调用方不再携带 prompt 全文（旧通道丢一字即损坏）。与 body 字段互斥。 */
  watchlist?: string[];
}

export type TaskChangeCallback = (taskId: string, action: 'created' | 'updated' | 'deleted') => void;

/** 机器目录端口（F20261223schof）：target_machine_id 存在性/在线状态查询。
 *  数据源为 devices 配对台账（含离线设备）；未配对返回 null。 */
export interface MachineDirectory {
  getOnlineStatus(machineId: string): Promise<{ name: string; online: boolean } | null>;
}

/** target_machine_id 组合校验（create/update 共用，纯静态部分）。
 *  function 任务禁止绑定（function 执行在中枢本地，绑定无意义且会造成离线假象）。 */
export function validateTargetMachineCombination(
  executorType: 'agent' | 'function',
  targetMachineId: string | null | undefined,
): string | null {
  if (executorType === 'function' && targetMachineId) {
    return 'function executor 不支持 targetMachineId 绑定（function 在中枢本地执行）';
  }
  return null;
}

export class ManageScheduledTask {
  private onChangeCallbacks: TaskChangeCallback[] = [];

  constructor(
    readonly repo: ScheduledTaskRepository,
    private machineDirectory?: MachineDirectory,
  ) {}

  /** 装配顺序注入点（connectorRepo 晚于 usecases 诞生，同 SchedulerService.attachSignalRouter 先例）。 */
  attachMachineDirectory(directory: MachineDirectory): void {
    this.machineDirectory = directory;
  }

  /** 注册任务变更回调（用于通知 SchedulerService 清理 timer） */
  onChange(callback: TaskChangeCallback): void {
    this.onChangeCallbacks.push(callback);
  }

  private notifyChange(taskId: string, action: 'created' | 'updated' | 'deleted'): void {
    for (const cb of this.onChangeCallbacks) {
      cb(taskId, action);
    }
  }

  /** 目标机器在线状态查询（离线机显式提示的数据源；未绑定/未配对返回 null）。 */
  async getTargetMachineStatus(
    targetMachineId: string | null,
  ): Promise<{ name: string; online: boolean } | null> {
    if (!targetMachineId || !this.machineDirectory) return null;
    return this.machineDirectory.getOnlineStatus(targetMachineId);
  }

  /** 绑定机存在性校验（fail-closed）：未配对机器拒绝绑定；离线机放行（提示由调用方拼接）。 */
  private async assertTargetMachineExists(targetMachineId: string | null | undefined): Promise<void> {
    if (!targetMachineId || !this.machineDirectory) return;
    const status = await this.machineDirectory.getOnlineStatus(targetMachineId);
    if (!status) {
      throw new DomainError(`targetMachineId 不存在或未配对: ${targetMachineId}`, 'validation');
    }
  }

  /** 组合+存在性联合校验（create/update 共用，自两处拆出控复杂度）。 */
  private async assertTargetMachineValid(
    executorType: 'agent' | 'function',
    targetMachineId: string | null | undefined,
    checkExists = true,
  ): Promise<void> {
    const combinationError = validateTargetMachineCombination(executorType, targetMachineId);
    if (combinationError) {
      throw new DomainError(combinationError, 'validation');
    }
    if (checkExists) {
      await this.assertTargetMachineExists(targetMachineId);
    }
  }

  async create(input: CreateScheduledTaskInput): Promise<ScheduledTask> {
    const validationError = validateCreateInput(input);
    if (validationError) {
      throw new DomainError(validationError, 'validation');
    }
    await this.assertTargetMachineValid(input.executorType ?? 'agent', input.targetMachineId);

    const now = new Date().toISOString();
    const task: ScheduledTask = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      name: input.name,
      ...normalizeScheduleInput(input),
      timezone: input.timezone ?? 'Asia/Shanghai',
      body: input.body,
      description: input.description ?? null,
      executorRole: input.executorRole ?? '大獭',
      talkingStonePassedTo: input.talkingStonePassedTo ?? [],
      // 任务触发消息是「系统说的」——senderId 归属 system，不偷目标獭。
      // 历史默认值 talkingStonePassedTo[0] 是发送者语义与展示归属的混淆（生产实证：60+ 条
      // system 消息挂獭 id）。展示归属由前端显示层解决，数据层不撒谎。
      senderId: input.senderId ?? 'system',
      status: 'active',
      consecutiveFailures: 0,
      lastTriggeredAt: null,
      restartBeforeInvoke: input.restartBeforeInvoke ?? false,
      timeoutMinutes: input.timeoutMinutes ?? null,
      executorType: input.executorType ?? 'agent',
      functionName: input.functionName,
      targetMachineId: input.targetMachineId ?? null,
      createdAt: now,
      updatedAt: now,
    };

    await this.repo.create(task);
    this.notifyChange(task.id, 'created');
    return task;
  }

  async getById(id: string): Promise<ScheduledTask | null> {
    return this.repo.getById(id);
  }

  async getByConversationId(conversationId: string): Promise<ScheduledTask[]> {
    return this.repo.getByConversationId(conversationId);
  }

  // eslint-disable-next-line complexity -- PR4: update method handles many fields
  async update(id: string, input: UpdateScheduledTaskInput): Promise<ScheduledTask> {
    const task = await this.repo.getById(id);
    if (!task) {
      throw new DomainError(`ScheduledTask not found: ${id}`, 'not_found');
    }

    this.validateUpdateInput(task, input);
    // update 不变量：组合校验按生效后的终态判定（executorType 改 function 时已有绑定 → 拒；
    // 设置绑定时现有 executorType=function → 拒）；存在性校验 fail-closed。
    const effectiveExecutorType = input.executorType ?? task.executorType;
    const effectiveTargetMachineId =
      input.targetMachineId !== undefined ? input.targetMachineId : task.targetMachineId;
    await this.assertTargetMachineValid(effectiveExecutorType, effectiveTargetMachineId, !!input.targetMachineId);

    // watchlist patch——与 body 显式互斥，双传说明调用方语义混乱，拒之。
    let effectiveBody = input.body ?? task.body;
    if (input.watchlist !== undefined) {
      if (input.body !== undefined) {
        throw new DomainError('watchlist and body are mutually exclusive in update', 'validation');
      }
      const patched = applyWatchlistPatch(task.body, input.watchlist);
      if (patched === null) {
        // Why 400：请求格式合法但旧 body 不支持 patch（非 JSON 对象），修复责任在调用方
        throw new DomainError(
          `Cannot patch watchlist: task body is not a JSON object (taskId=${id}). Use full body update instead.`,
          'validation',
        );
      }
      effectiveBody = patched;
      // Why：patched body 是新入库值，必须同样满足 10000 上限不变量（prompt 近上限+巨长 watchlist 可超）。
      // 报错区分来源——旧通道超限是调用方 body 问题，patch 路径超限是合并 watchlist 后溢出，修复路径不同。
      if (effectiveBody.length > 10000) {
        throw new DomainError('patched body exceeds 10000 character limit after merging watchlist', 'validation');
      }
    }

    const now = new Date().toISOString();
    const updated: ScheduledTask = {
      ...task,
      name: input.name ?? task.name,
      scheduleType: input.scheduleType ?? task.scheduleType,
      cron: input.cron ?? task.cron,
      triggerAt: input.triggerAt !== undefined ? input.triggerAt : task.triggerAt,
      timezone: input.timezone ?? task.timezone,
      body: effectiveBody,
      description: input.description !== undefined ? input.description : task.description,
      executorRole: input.executorRole ?? task.executorRole,
      talkingStonePassedTo: input.talkingStonePassedTo ?? task.talkingStonePassedTo,
      status: input.status ?? task.status,
      restartBeforeInvoke: input.restartBeforeInvoke ?? task.restartBeforeInvoke,
      timeoutMinutes: input.timeoutMinutes !== undefined ? input.timeoutMinutes : task.timeoutMinutes,
      executorType: input.executorType ?? task.executorType,
      functionName: input.functionName ?? task.functionName,
      targetMachineId: input.targetMachineId !== undefined ? input.targetMachineId : task.targetMachineId,
      updatedAt: now,
    };

    await this.repo.update(updated);
    this.notifyChange(updated.id, 'updated');
    return updated;
  }

  private validateUpdateInput(task: ScheduledTask, input: UpdateScheduledTaskInput): void {
    this.validateUpdateFields(task, input);
    this.validateUpdateCrossFields(task, input);
  }

  /** 单字段格式校验 */
  private validateUpdateFields(task: ScheduledTask, input: UpdateScheduledTaskInput): void {
    if (input.status && input.status !== task.status) {
      if (!canTransitionTaskStatus(task.status, input.status)) {
        throw new DomainError(
          `Invalid status transition: ${task.status} -> ${input.status}`,
          'validation',
        );
      }
    }

    this.validateUpdateFieldFormats(input);

    if (input.body && input.body.length > 10000) {
      throw new DomainError('body must be 10000 characters or less', 'validation');
    }

    if (typeof input.description === 'string' && !isValidDescription(input.description)) {
      throw new DomainError('description must be 500 characters or less', 'validation');
    }
    if (!isValidExecutorRole(input.executorRole)) {
      throw new DomainError('executorRole must be non-empty', 'validation');
    }

    // watchlist patch 格式校验——通用通道不做 A 股代码格式假设，只保证结构。
    // Why 空数组合法：操盘 prompt 对空自选池有明确行为（报告搭档），清空自选池是合法操作。
    if (input.watchlist !== undefined) {
      if (
        !Array.isArray(input.watchlist) ||
        input.watchlist.some(code => typeof code !== 'string' || code.length === 0)
      ) {
        throw new DomainError('watchlist must be an array of non-empty strings', 'validation');
      }
    }
  }

  /** 单字段格式校验（cron/triggerAt/timezone/timeoutMinutes） */
  private validateUpdateFieldFormats(input: UpdateScheduledTaskInput): void {
    if (input.cron && !isValidCronExpression(input.cron)) {
      throw new DomainError(`Invalid cron expression: ${input.cron}`, 'validation');
    }

    if (input.triggerAt && !isValidTriggerAt(input.triggerAt)) {
      throw new DomainError(`Invalid triggerAt: ${input.triggerAt}`, 'validation');
    }

    if (input.timezone && !isValidTimezone(input.timezone)) {
      throw new DomainError(`Invalid timezone: ${input.timezone}`, 'validation');
    }

    // 任务级超时配置校验（null 表示清除配置，合法）
    const timeoutError = validateTimeoutMinutes(input.timeoutMinutes);
    if (timeoutError) {
      throw new DomainError(timeoutError, 'validation');
    }
  }

  /** scheduleType 与 cron/triggerAt 交叉校验 */
  private validateUpdateCrossFields(task: ScheduledTask, input: UpdateScheduledTaskInput): void {
    const effectiveScheduleType = input.scheduleType ?? task.scheduleType;

    if (effectiveScheduleType === 'once') {
      const effectiveTriggerAt = input.triggerAt !== undefined ? input.triggerAt : task.triggerAt;
      if (!effectiveTriggerAt) {
        throw new DomainError('triggerAt is required for scheduleType=once', 'validation');
      }
    }

    if (effectiveScheduleType === 'cron') {
      const effectiveCron = input.cron ?? task.cron;
      if (!effectiveCron) {
        throw new DomainError('cron is required for scheduleType=cron', 'validation');
      }
    }
  }

  async delete(id: string): Promise<void> {
    const task = await this.repo.getById(id);
    if (!task) {
      throw new DomainError(`ScheduledTask not found: ${id}`, 'not_found');
    }
    await this.repo.delete(id);
    this.notifyChange(id, 'deleted');
  }

  async getExecutions(
    taskId: string,
    options?: ListExecutionsOptions,
  ): Promise<{ executions: ScheduledTaskExecution[]; total: number }> {
    const [executions, total] = await Promise.all([
      this.repo.getExecutions(taskId, options),
      this.repo.getExecutionCount(taskId),
    ]);
    return { executions, total };
  }
}
