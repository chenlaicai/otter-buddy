/**
 * F20261223schof 定时任务离线语义——数据层验收测试。
 *
 * 覆盖方案验收断言：
 * - 单调合并只升不降（failure_reason/attempt_machine_id 不被覆盖）
 * - settleExecution 正向结算（status+settled_at 原子同写；completed 写条件化）
 * - 对账三路同守卫（running→completed 只认 settled_at；failed→completed 修复限遗留行；
 *   stale fail 补 reconcile_stale）
 * - 迁移幂等（5 列 ADD COLUMN 可重复执行）
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { initSchema } from "@frameworks/db/schema";
import { migrateDatabase } from "@frameworks/db/migration";
import { createTestLogger } from "../../../helpers/logger";
import { SqliteScheduledTaskRepository } from "@frameworks/db/scheduled-task/sqlite-scheduled-task-repository";
import type { ScheduledTask, ScheduledTaskExecution } from "@entities/scheduled-task/scheduled-task";

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  migrateDatabase(db, createTestLogger());
  return db;
}

function insertConversation(db: Database.Database, id: string): void {
  db.prepare(`
    INSERT INTO conversations (id, title, created_at, updated_at)
    VALUES (?, 'test-conversation', '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z')
  `).run(id);
}

function taskFixture(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task-1",
    conversationId: "conv-1",
    name: "每日总结",
    scheduleType: "cron",
    cron: "0 9 * * *",
    triggerAt: null,
    timezone: "Asia/Shanghai",
    body: "请生成今日对话总结",
    description: null,
    executorRole: "大獭",
    talkingStonePassedTo: [],
    senderId: "system",
    status: "active",
    consecutiveFailures: 0,
    lastTriggeredAt: null,
    restartBeforeInvoke: false,
    timeoutMinutes: null,
    executorType: "agent",
    targetMachineId: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    ...overrides,
  };
}

function executionFixture(overrides: Partial<ScheduledTaskExecution> = {}): ScheduledTaskExecution {
  return {
    id: "exec-1",
    taskId: "task-1",
    triggeredAt: "2026-12-23T09:00:00Z",
    completedAt: null,
    status: "running",
    errorMessage: null,
    messageId: null,
    attemptMachineId: null,
    failureReason: null,
    settledAt: null,
    ...overrides,
  };
}

describe("F20261223schof 定时任务离线语义（数据层）", () => {
  let db: Database.Database;
  let repo: SqliteScheduledTaskRepository;

  beforeEach(async () => {
    db = createTestDb();
    insertConversation(db, "conv-1");
    repo = new SqliteScheduledTaskRepository(db);
    await repo.create(taskFixture());
  });

  afterEach(() => {
    db.close();
  });

  describe("透传列与快照佐证", () => {
    it("target_machine_id 透传：绑定任务落库后可读回；NULL=不绑定（现状）", async () => {
      await repo.create(taskFixture({ id: "task-bound", targetMachineId: "connector-abcd1234" }));
      const bound = await repo.getById("task-bound");
      expect(bound?.targetMachineId).toBe("connector-abcd1234");
      const unbound = await repo.getById("task-1");
      expect(unbound?.targetMachineId).toBeNull();
    });

    it("createExecution 落 attempt_machine_id（触发快照佐证）", async () => {
      await repo.createExecution(executionFixture({ attemptMachineId: "connector-abcd1234" }));
      const exec = await repo.getExecutionById("exec-1");
      expect(exec?.attemptMachineId).toBe("connector-abcd1234");
      expect(exec?.failureReason).toBeNull();
      expect(exec?.settledAt).toBeNull();
    });
  });

  describe("单调合并（严重度只升不降，SQL 守卫落仓储层）", () => {
    it("未知结果只能升级不能被抹掉：先离线后未知 → 升 unknown（S2 修订核心）", async () => {
      await repo.createExecution(executionFixture());
      await repo.mergeExecutionEvidence("exec-1", "target_machine_offline", "connector-abcd1234");
      // 后到更严重证据（结果未知=可能已产生效果）必须升级覆盖较轻的离线拒绝
      await repo.mergeExecutionEvidence("exec-1", "action_result_unknown", "connector-other99");
      const exec = await repo.getExecutionById("exec-1");
      expect(exec?.failureReason).toBe("action_result_unknown");
      // attempt 不随升级覆盖（首记优先——本次执行首次触及的机器）
      expect(exec?.attemptMachineId).toBe("connector-abcd1234");
    });

    it("降级禁止：先未知后较轻原因（离线/未确认/对账）不得覆盖", async () => {
      await repo.createExecution(executionFixture());
      await repo.mergeExecutionEvidence("exec-1", "action_result_unknown", "connector-abcd1234");
      await repo.mergeExecutionEvidence("exec-1", "target_machine_offline", "connector-other99");
      await repo.mergeExecutionEvidence("exec-1", "settlement_unconfirmed", null);
      await repo.mergeExecutionEvidence("exec-1", "reconcile_stale", null);
      const exec = await repo.getExecutionById("exec-1");
      expect(exec?.failureReason).toBe("action_result_unknown");
      expect(exec?.attemptMachineId).toBe("connector-abcd1234");
    });

    it("混合态断言：行内 reason 与 attempt 可来自不同记录点（先 attempt 后 reason）", async () => {
      await repo.createExecution(executionFixture({ attemptMachineId: "connector-abcd1234" }));
      await repo.mergeExecutionEvidence("exec-1", "action_result_unknown", "connector-other99");
      const exec = await repo.getExecutionById("exec-1");
      // attempt 已有值（快照）不被证据覆盖；reason 从空升为非空
      expect(exec?.attemptMachineId).toBe("connector-abcd1234");
      expect(exec?.failureReason).toBe("action_result_unknown");
    });
  });

  describe("正向结算证明", () => {
    it("settleExecution completed：status+settled_at 原子同写", async () => {
      await repo.createExecution(executionFixture());
      const ok = await repo.settleExecution("exec-1", {
        status: "completed",
        completedAt: "2026-12-23T09:05:00Z",
        settledAt: "2026-12-23T09:05:00Z",
      });
      expect(ok).toBe(true);
      const exec = await repo.getExecutionById("exec-1");
      expect(exec?.status).toBe("completed");
      expect(exec?.settledAt).toBe("2026-12-23T09:05:00Z");
    });

    it("成功写条件化：已有证据的行 completed 写被拒（返回 false），可降级 failed", async () => {
      await repo.createExecution(executionFixture());
      await repo.mergeExecutionEvidence("exec-1", "target_machine_offline", "connector-abcd1234");
      const ok = await repo.settleExecution("exec-1", {
        status: "completed",
        completedAt: "2026-12-23T09:05:00Z",
        settledAt: "2026-12-23T09:05:00Z",
      });
      expect(ok).toBe(false);
      // 行未被写成 completed
      let exec = await repo.getExecutionById("exec-1");
      expect(exec?.status).toBe("running");
      // 降级路径：补 settlement_unconfirmed 证据（单调合并不覆盖已有 reason）后 failed 结算
      await repo.mergeExecutionEvidence("exec-1", "settlement_unconfirmed", null);
      const failed = await repo.settleExecution("exec-1", {
        status: "failed",
        completedAt: "2026-12-23T09:05:00Z",
        settledAt: "2026-12-23T09:05:00Z",
        errorMessage: "正向完成证明缺失",
      });
      expect(failed).toBe(true);
      exec = await repo.getExecutionById("exec-1");
      expect(exec?.status).toBe("failed");
      expect(exec?.failureReason).toBe("target_machine_offline"); // 先到证据不被 settlement_unconfirmed 覆盖
      expect(exec?.settledAt).toBe("2026-12-23T09:05:00Z");
    });
  });

  describe("对账三路同守卫", () => {
    it("stale fail 补 reconcile_stale + settled_at（启动对账翻篇行带结算决定）", async () => {
      await repo.createExecution(executionFixture());
      const changed = await repo.failAllRunningExecutions([]);
      expect(changed).toBe(1);
      const exec = await repo.getExecutionById("exec-1");
      expect(exec?.status).toBe("failed");
      expect(exec?.failureReason).toBe("reconcile_stale");
      expect(exec?.settledAt).not.toBeNull();
    });

    it("failed→completed 修复限遗留行：带 reason 的行不被回捞", async () => {
      // 遗留行（旧版本对账标的，无 failure_reason）
      await repo.createExecution(executionFixture({ id: "legacy-1" }));
      db.prepare(`
        UPDATE scheduled_task_executions
        SET status = 'failed', error_message = '进程重启对账：执行被中断，锚点后无近期产出证据'
        WHERE id = 'legacy-1'
      `).run();
      // 新版对账行（带 reconcile_stale）
      await repo.createExecution(executionFixture({ id: "new-1" }));
      await repo.failAllRunningExecutions([]);

      const repairable = await repo.getReconciliationFailedExecutions();
      expect(repairable.map(e => e.id)).toEqual(["legacy-1"]);
    });
  });

  describe("迁移幂等", () => {
    it("5 列 ADD COLUMN 可重复执行（幂等）", () => {
      const cols = (table: string) =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name);
      expect(cols("scheduled_tasks")).toContain("target_machine_id");
      expect(cols("scheduled_task_executions")).toEqual(
        expect.arrayContaining(["attempt_machine_id", "failure_reason", "settled_at"]),
      );
      expect(cols("restart_pending_resumes")).toContain("settle_reason");
      // 重复执行迁移不抛（幂等）
      expect(() => migrateDatabase(db, createTestLogger())).not.toThrow();
    });
  });
});
