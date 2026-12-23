import type { Context } from 'hono';
import type { ManageScheduledTask } from '@usecases/scheduled-task/manage-scheduled-task';
import type { SchedulerService } from '@usecases/scheduler/scheduler-service';
import type { CronParser } from '@usecases/scheduler/scheduler-service';
import type { Logger } from "@usecases/ports/logger";
import { handleError, param } from '../http-error';
import { safeJsonBody } from '../parse-json-body';
import {
  toScheduledTaskDTO,
  toExecutionDTO,
  type CreateScheduledTaskRequestDTO,
  type UpdateScheduledTaskRequestDTO,
} from '../dto/scheduled-task-dto';

export class ScheduledTaskController {
  constructor(

    private readonly manageScheduledTask: ManageScheduledTask,
    private readonly schedulerService: SchedulerService,
    private readonly cronParser: CronParser,
      private readonly logger: Logger,
  ) {}

  // Why: once 任务用 triggerAt 作为下次触发时间，不走 cron 解析
  private getNextTriggerAt(task: { scheduleType: string; cron: string; triggerAt: string | null; timezone: string }): string | null {
    if (task.scheduleType === 'once') {
      return task.triggerAt;
    }
    return this.cronParser.getNextTime(task.cron, task.timezone).toISOString();
  }

  /** 创建定时任务 */
  async create(c: Context): Promise<Response> {
    try {
      const conversationId = param(c, 'id');
      const body = await safeJsonBody<CreateScheduledTaskRequestDTO>(c);

      const task = await this.manageScheduledTask.create({
        conversationId,
        name: body.name,
        scheduleType: body.scheduleType,
        cron: body.cron,
        triggerAt: body.triggerAt,
        timezone: body.timezone,
        body: body.body,
        description: body.description,
        restartBeforeInvoke: body.restartBeforeInvoke,
        timeoutMinutes: body.timeoutMinutes,
        executorRole: body.executorRole,
        talkingStonePassedTo: body.talkingStonePassedTo,
        senderId: body.senderId,
        targetMachineId: body.targetMachineId,
      });

      // 离线机显式提示（拍板：创建不拒绝，提示随行）
      const machineStatus = await this.manageScheduledTask.getTargetMachineStatus(task.targetMachineId);
      const dto = toScheduledTaskDTO(task, this.getNextTriggerAt(task));
      dto.targetMachineOnline = machineStatus?.online ?? null;
      return c.json(dto, 201);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 列出对话的定时任务 */
  async listByConversation(c: Context): Promise<Response> {
    try {
      const conversationId = param(c, 'id');
      const tasks = await this.manageScheduledTask.getByConversationId(conversationId);

      const dtos = tasks.map(task => toScheduledTaskDTO(task, this.getNextTriggerAt(task)));

      return c.json(dtos);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 获取单个任务详情 */
  async getById(c: Context): Promise<Response> {
    try {
      const taskId = param(c, 'taskId');
      const task = await this.manageScheduledTask.getById(taskId);
      if (!task) {
        return c.json({ error: 'ScheduledTask not found' }, 404);
      }

      return c.json(toScheduledTaskDTO(task, this.getNextTriggerAt(task)));
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 更新任务 */
  async update(c: Context): Promise<Response> {
    try {
      const taskId = param(c, 'taskId');
      const body = await safeJsonBody<UpdateScheduledTaskRequestDTO>(c);

      const task = await this.manageScheduledTask.update(taskId, {
        name: body.name,
        scheduleType: body.scheduleType,
        cron: body.cron,
        triggerAt: body.triggerAt,
        timezone: body.timezone,
        body: body.body,
        description: body.description,
        watchlist: body.watchlist,
        executorRole: body.executorRole,
        talkingStonePassedTo: body.talkingStonePassedTo,
        status: body.status,
        restartBeforeInvoke: body.restartBeforeInvoke,
        timeoutMinutes: body.timeoutMinutes,
        targetMachineId: body.targetMachineId,
      });

      const machineStatus = await this.manageScheduledTask.getTargetMachineStatus(task.targetMachineId);
      const dto = toScheduledTaskDTO(task, this.getNextTriggerAt(task));
      dto.targetMachineOnline = machineStatus?.online ?? null;
      return c.json(dto);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 删除任务 */
  async delete(c: Context): Promise<Response> {
    try {
      const taskId = param(c, 'taskId');
      await this.manageScheduledTask.delete(taskId);
      return c.json({ status: 'deleted' });
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 手动触发 */
  async trigger(c: Context): Promise<Response> {
    try {
      const taskId = param(c, 'taskId');
      const result = await this.schedulerService.trigger(taskId);
      return c.json({ executionId: result.executionId });
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 查询执行历史 */
  async listExecutions(c: Context): Promise<Response> {
    try {
      const taskId = param(c, 'taskId');
      const limitStr = c.req.query('limit') ?? '20';
      const offsetStr = c.req.query('offset') ?? '0';
      const limit = Math.min(parseInt(limitStr, 10), 100); // 限制最大 100 条
      const offset = parseInt(offsetStr, 10);

      if (isNaN(limit) || isNaN(offset) || limit < 0 || offset < 0) {
        return c.json({ error: 'Invalid pagination parameters' }, 400);
      }

      const result = await this.manageScheduledTask.getExecutions(taskId, { limit, offset });

      return c.json({
        executions: result.executions.map(toExecutionDTO),
        total: result.total,
        limit,
        offset,
      });
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }
}
