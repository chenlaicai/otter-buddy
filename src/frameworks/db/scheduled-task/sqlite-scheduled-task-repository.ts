import type Database from 'better-sqlite3';
import { assertUpdated } from '../assert-updated';
import type {
  ScheduledTask,
  ScheduledTaskExecution,
  ScheduledTaskStatus,
  ExecutionStatus,
} from '@entities/scheduled-task/scheduled-task';
import type { ScheduledFailureReason } from '@entities/execution/scheduled-evidence';
import type {
  ScheduledTaskRepository,
  ListExecutionsOptions,
} from '@usecases/scheduled-task/scheduled-task-repository';
import {
  rowToScheduledTask,
  rowToExecution,
  taskToRow,
  type ScheduledTaskRow,
  type ScheduledTaskExecutionRow,
} from './scheduled-task-mapper';

/** 空串/undefined 统一归 null：message_id/ 带 FK 约束（REFERENCES messages/turns），
 * 空串会被外键拒绝。function executor 成功路径曾传 messageId=''
 * 导致撮合结果整笔回滚（FOREIGN KEY constraint failed）。 */
const toNullableId = (value: string | null | undefined): string | null => (value ? value : null);

export class SqliteScheduledTaskRepository implements ScheduledTaskRepository {
  constructor(private readonly db: Database.Database) {}

  async create(task: ScheduledTask): Promise<void> {
    const row = taskToRow(task);
    this.db.prepare(`
      INSERT INTO scheduled_tasks (
        id, conversation_id, name, schedule_type, cron, trigger_at, timezone, body, description,
        executor_role, talking_stone_passed_to, sender_id, status, consecutive_failures,
        last_triggered_at, restart_before_invoke, timeout_minutes, executor_type, function_name,
        target_machine_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.conversation_id, row.name, row.schedule_type, row.cron, row.trigger_at, row.timezone,
      row.body, row.description, row.executor_role, row.talking_stone_passed_to, row.sender_id, row.status,
      row.consecutive_failures, row.last_triggered_at, row.restart_before_invoke, row.timeout_minutes,
      row.executor_type, row.function_name, row.target_machine_id, row.created_at, row.updated_at,
    );
  }

  async getById(id: string): Promise<ScheduledTask | null> {
    const row = this.db.prepare(
      'SELECT * FROM scheduled_tasks WHERE id = ?',
    ).get(id) as ScheduledTaskRow | undefined;
    return row ? rowToScheduledTask(row) : null;
  }

  async getByConversationId(conversationId: string): Promise<ScheduledTask[]> {
    const rows = this.db.prepare(
      'SELECT * FROM scheduled_tasks WHERE conversation_id = ? ORDER BY created_at DESC',
    ).all(conversationId) as ScheduledTaskRow[];
    return rows.map(rowToScheduledTask);
  }

  async getAllActive(): Promise<ScheduledTask[]> {
    const rows = this.db.prepare(
      "SELECT * FROM scheduled_tasks WHERE status = 'active' ORDER BY created_at DESC",
    ).all() as ScheduledTaskRow[];
    return rows.map(rowToScheduledTask);
  }

  /** 全量任务（含 disabled）——prompt 启动对账用 */
  async getAll(): Promise<ScheduledTask[]> {
    const rows = this.db.prepare(
      'SELECT * FROM scheduled_tasks ORDER BY created_at DESC',
    ).all() as ScheduledTaskRow[];
    return rows.map(rowToScheduledTask);
  }

  async update(task: ScheduledTask): Promise<void> {
    const row = taskToRow(task);
    this.db.prepare(`
      UPDATE scheduled_tasks SET
        name = ?, schedule_type = ?, cron = ?, trigger_at = ?, timezone = ?, body = ?, description = ?,
        executor_role = ?, talking_stone_passed_to = ?, sender_id = ?, status = ?,
        consecutive_failures = ?, last_triggered_at = ?, restart_before_invoke = ?, timeout_minutes = ?,
        executor_type = ?, function_name = ?, target_machine_id = ?, updated_at = ?
      WHERE id = ?
    `).run(
      row.name, row.schedule_type, row.cron, row.trigger_at, row.timezone, row.body, row.description,
      row.executor_role, row.talking_stone_passed_to, row.sender_id, row.status,
      row.consecutive_failures, row.last_triggered_at, row.restart_before_invoke, row.timeout_minutes,
      row.executor_type, row.function_name, row.target_machine_id, row.updated_at,
      row.id,
    );
  }

  async updateStatus(id: string, status: ScheduledTaskStatus, updatedAt: string): Promise<void> {
    // changes=0（ID 不存在）时 fail-closed 抛错（族模式，断言收敛至 assertUpdated）
    const result = this.db.prepare(
      'UPDATE scheduled_tasks SET status = ?, updated_at = ? WHERE id = ?',
    ).run(status, updatedAt, id);
    assertUpdated(result, 'scheduled task', id);
  }

  async updateStatusForActiveOnceSlot(
    id: string, triggerAt: string | null, status: 'disabled' | 'error', updatedAt: string,
  ): Promise<boolean> {
    // Why: 在同一条语句检查原时隙并更新，避免读完后改期却被旧结果覆盖。
    const result = this.db.prepare(`
      UPDATE scheduled_tasks SET status = ?, updated_at = ?
      WHERE id = ? AND status = 'active' AND schedule_type = 'once' AND trigger_at IS ?
    `).run(status, updatedAt, id, triggerAt);
    return result.changes > 0;
  }

  async delete(id: string): Promise<void> {
    this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
  }

  async incrementConsecutiveFailures(id: string, updatedAt: string): Promise<number> {
    this.db.prepare(`
      UPDATE scheduled_tasks
      SET consecutive_failures = consecutive_failures + 1, updated_at = ?
      WHERE id = ?
    `).run(updatedAt, id);

    const row = this.db.prepare(
      'SELECT consecutive_failures FROM scheduled_tasks WHERE id = ?',
    ).get(id) as { consecutive_failures: number } | undefined;
    return row?.consecutive_failures ?? 0;
  }

  async resetConsecutiveFailures(id: string, updatedAt: string): Promise<void> {
    this.db.prepare(
      'UPDATE scheduled_tasks SET consecutive_failures = 0, updated_at = ? WHERE id = ?',
    ).run(updatedAt, id);
  }

  async claimTask(id: string, lastTriggeredAt: string, updatedAt: string): Promise<boolean> {
    const result = this.db.prepare(`
      UPDATE scheduled_tasks
      SET last_triggered_at = ?, updated_at = ?
      WHERE id = ?
        AND status = 'active'
        AND (last_triggered_at IS NULL OR datetime(last_triggered_at) < datetime(?, '-60 seconds'))
    `).run(lastTriggeredAt, updatedAt, id, lastTriggeredAt);
    return result.changes > 0;
  }

  async createExecution(execution: ScheduledTaskExecution): Promise<void> {
    this.db.prepare(`
      INSERT INTO scheduled_task_executions (
        id, task_id, triggered_at, completed_at, status,
        error_message, message_id, attempt_machine_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      execution.id, execution.taskId, execution.triggeredAt,
      execution.completedAt, execution.status, execution.errorMessage,
      toNullableId(execution.messageId), execution.attemptMachineId ?? null,
    );
  }

  async getExecutionById(id: string): Promise<ScheduledTaskExecution | null> {
    const row = this.db.prepare(
      'SELECT * FROM scheduled_task_executions WHERE id = ?',
    ).get(id) as ScheduledTaskExecutionRow | undefined;
    return row ? rowToExecution(row) : null;
  }

  /** 单调合并证据（严重度只升不降，S2 修订）：结果不可证只能升级、不能被抹掉——
   *  先离线后未知必须升为 unknown；先未知后较轻原因不得覆盖。
   *  attempt_machine_id 仅在行内为空时补写。SQL 守卫落仓储层，不靠调用方自觉。 */
  async mergeExecutionEvidence(
    executionId: string,
    reason: ScheduledFailureReason,
    attemptMachineId: string | null,
  ): Promise<void> {
    this.db.prepare(`
      UPDATE scheduled_task_executions
      SET failure_reason = CASE
        WHEN failure_reason IS NULL THEN ?
        WHEN (CASE failure_reason
                WHEN 'action_result_unknown' THEN 3
                WHEN 'target_machine_offline' THEN 2
                WHEN 'settlement_unconfirmed' THEN 1
                ELSE 0 END)
           < (CASE ? WHEN 'action_result_unknown' THEN 3
                     WHEN 'target_machine_offline' THEN 2
                     WHEN 'settlement_unconfirmed' THEN 1
                     ELSE 0 END)
          THEN ?
        ELSE failure_reason
      END,
          attempt_machine_id = COALESCE(attempt_machine_id, ?)
      WHERE id = ?
    `).run(reason, reason, reason, attemptMachineId, executionId);
  }

  async getRunningExecutions(taskId?: string): Promise<ScheduledTaskExecution[]> {
    const rows = this.db.prepare(`
      SELECT * FROM scheduled_task_executions
      WHERE status = 'running' AND (? IS NULL OR task_id = ?)
      ORDER BY triggered_at DESC
    `).all(taskId ?? null, taskId ?? null) as ScheduledTaskExecutionRow[];
    return rows.map(rowToExecution);
  }

  /** 启动对账误标「执行被中断」的 failed 行——对账分级修复时回查 invoke 是否真收尾。
   *  F20261223schof 起仅打捞遗留行（failure_reason IS NULL）：新版对账落 reason=reconcile_stale
   *  的行已有结算决定，不得再被修复路径回捞。 */
  async getReconciliationFailedExecutions(): Promise<ScheduledTaskExecution[]> {
    const rows = this.db.prepare(`
      SELECT * FROM scheduled_task_executions
      WHERE status = 'failed' AND error_message LIKE '%执行被中断%' AND failure_reason IS NULL
      ORDER BY triggered_at DESC
    `).all() as ScheduledTaskExecutionRow[];
    return rows.map(rowToExecution);
  }

  /** 启动对账不 increment consecutiveFailures；保留 ID 由 scheduler 以锚点后近期产出计算。 */
  async failAllRunningExecutions(preserveExecutionIds: string[] = []): Promise<number> {
    const placeholders = preserveExecutionIds.map(() => '?').join(', ');
    const preserveClause = preserveExecutionIds.length > 0 ? `AND id NOT IN (${placeholders})` : '';
    const result = this.db.prepare(`
      UPDATE scheduled_task_executions
      SET status = 'failed', completed_at = ?,
          error_message = COALESCE(error_message || '; ', '') || '进程重启对账：执行被中断，锚点后无近期产出证据',
          failure_reason = COALESCE(failure_reason, 'reconcile_stale'),
          settled_at = COALESCE(settled_at, ?)
      WHERE status = 'running' ${preserveClause}
    `).run(new Date().toISOString(), new Date().toISOString(), ...preserveExecutionIds);
    return result.changes;
  }

  async updateExecutionStatus(
    id: string,
    updates: {
      status: ExecutionStatus;
      completedAt?: string;
      errorMessage?: string;
      messageId?: string | null;
    },
  ): Promise<void> {
    this.db.prepare(`
      UPDATE scheduled_task_executions SET
        status = ?, completed_at = ?, error_message = ?,
        message_id = ?
      WHERE id = ?
    `).run(
      updates.status,
      updates.completedAt ?? null,
      updates.errorMessage ?? null,
      toNullableId(updates.messageId),
      id,
    );
  }

  /** 正向结算（F20261223schof）：status+settled_at 同一条 UPDATE 原子写入。
   *  status='completed' 时成功写条件化 `AND failure_reason IS NULL`——已有证据的行
   *  不得被写成成功（返回 false，调用方降级为 failed+settlement_unconfirmed）。 */
  async settleExecution(
    id: string,
    updates: {
      status: ExecutionStatus;
      completedAt: string;
      settledAt: string;
      errorMessage?: string | null;
      messageId?: string | null;
    },
  ): Promise<boolean> {
    const guard = updates.status === 'completed' ? 'AND failure_reason IS NULL' : '';
    const result = this.db.prepare(`
      UPDATE scheduled_task_executions SET
        status = ?, completed_at = ?, settled_at = ?,
        error_message = ?, message_id = ?
      WHERE id = ? ${guard}
    `).run(
      updates.status,
      updates.completedAt,
      updates.settledAt,
      updates.errorMessage ?? null,
      toNullableId(updates.messageId),
      id,
    );
    return result.changes > 0;
  }

  async getExecutions(
    taskId: string,
    options?: ListExecutionsOptions,
  ): Promise<ScheduledTaskExecution[]> {
    const limit = options?.limit ?? 20;
    const offset = options?.offset ?? 0;
    const rows = this.db.prepare(`
      SELECT * FROM scheduled_task_executions
      WHERE task_id = ?
      ORDER BY triggered_at DESC
      LIMIT ? OFFSET ?
    `).all(taskId, limit, offset) as ScheduledTaskExecutionRow[];
    return rows.map(rowToExecution);
  }

  async getExecutionCount(taskId: string): Promise<number> {
    const row = this.db.prepare(
      'SELECT COUNT(*) as count FROM scheduled_task_executions WHERE task_id = ?',
    ).get(taskId) as { count: number };
    return row.count;
  }
}
