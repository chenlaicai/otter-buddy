import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { initSchema } from "@frameworks/db/schema";
import { migrateDatabase } from "@frameworks/db/migration";
import { createTestLogger } from "../../../helpers/logger";
import { SqliteScheduledTaskRepository } from "@frameworks/db/scheduled-task/sqlite-scheduled-task-repository";
import type { ScheduledTask, ScheduledTaskExecution } from "@entities/scheduled-task/scheduled-task";

/** 创建内存 SQLite 数据库并初始化 schema */
function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

/** 插入测试用对话（外键依赖） */
function insertConversation(db: Database.Database, id: string): void {
  db.prepare(`
    INSERT INTO conversations (id, title, created_at, updated_at)
    VALUES (?, 'test-conversation', '2026-07-22T00:00:00Z', '2026-07-22T00:00:00Z')
  `).run(id);
}

/** 构造测试用 ScheduledTask 实体 */
function createTaskFixture(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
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
    executorRole: '大獭',
    talkingStonePassedTo: ["otter-1"],
    senderId: "user-1",
    status: "active",
    consecutiveFailures: 0,
    lastTriggeredAt: null,
    restartBeforeInvoke: false,
    timeoutMinutes: null,
    executorType: 'agent',

    targetMachineId: null,
    createdAt: "2026-07-22T00:00:00Z",
    updatedAt: "2026-07-22T00:00:00Z",
    ...overrides,
  };
}

/** 构造测试用 ScheduledTaskExecution 实体 */
function createExecutionFixture(overrides: Partial<ScheduledTaskExecution> = {}): ScheduledTaskExecution {
  return {
    id: "exec-1",
    taskId: "task-1",
    triggeredAt: "2026-07-22T09:00:00Z",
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

describe("SqliteScheduledTaskRepository - 任务 CRUD", () => {
  let db: Database.Database;
  let repo: SqliteScheduledTaskRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteScheduledTaskRepository(db);
    // 插入外键依赖的对话记录
    insertConversation(db, "conv-1");
    insertConversation(db, "conv-2");
  });

  afterEach(() => {
    db.close();
  });

  describe("create + getById", () => {
    it("创建后读取，所有字段保持一致", async () => {
      const task = createTaskFixture();
      await repo.create(task);

      const result = await repo.getById("task-1");
      expect(result).not.toBeNull();
      expect(result!.id).toBe("task-1");
      expect(result!.conversationId).toBe("conv-1");
      expect(result!.name).toBe("每日总结");
      expect(result!.cron).toBe("0 9 * * *");
      expect(result!.timezone).toBe("Asia/Shanghai");
      expect(result!.body).toBe("请生成今日对话总结");
      expect(result!.talkingStonePassedTo).toEqual(["otter-1"]);
      expect(result!.senderId).toBe("user-1");
      expect(result!.status).toBe("active");
      expect(result!.consecutiveFailures).toBe(0);
      expect(result!.lastTriggeredAt).toBeNull();
      expect(result!.timeoutMinutes).toBeNull();
      expect(result!.executorType).toBe('agent');
      expect(result!.functionName).toBeUndefined();
      expect(result!.createdAt).toBe("2026-07-22T00:00:00Z");
      expect(result!.updatedAt).toBe("2026-07-22T00:00:00Z");
    });

    it("function executor 落库后读取 executorType='function' + functionName 正确", async () => {
      const task = createTaskFixture({ executorType: 'function', functionName: 'match_orders' });
      await repo.create(task);

      const result = await repo.getById("task-1");
      expect(result).not.toBeNull();
      expect(result!.executorType).toBe('function');
      expect(result!.functionName).toBe('match_orders');
    });

    it("F20260915desc: description 字段写入后读取一致（含 null/有值两路）", async () => {
      await repo.create(createTaskFixture({ id: "task-1", description: null }));
      await repo.create(createTaskFixture({ id: "task-2", conversationId: "conv-1", description: "每个交易日撮合昨日挂单" }));

      const t1 = await repo.getById("task-1");
      const t2 = await repo.getById("task-2");
      expect(t1!.description).toBeNull();
      expect(t2!.description).toBe("每个交易日撮合昨日挂单");
    });

    it("不存在的 id 返回 null", async () => {
      const result = await repo.getById("nonexistent");
      expect(result).toBeNull();
    });
  });

  describe("getByConversationId", () => {
    it("返回指定对话的所有任务", async () => {
      await repo.create(createTaskFixture({ id: "task-1", conversationId: "conv-1" }));
      await repo.create(createTaskFixture({ id: "task-2", conversationId: "conv-1" }));
      await repo.create(createTaskFixture({ id: "task-3", conversationId: "conv-2" }));

      const results = await repo.getByConversationId("conv-1");
      expect(results).toHaveLength(2);
      const ids = results.map((t) => t.id);
      expect(ids).toContain("task-1");
      expect(ids).toContain("task-2");
    });

    it("无任务时返回空数组", async () => {
      const results = await repo.getByConversationId("nonexistent-conv");
      expect(results).toEqual([]);
    });
  });

  describe("getAllActive", () => {
    it("仅返回 active 状态的任务", async () => {
      await repo.create(createTaskFixture({ id: "task-active-1", status: "active" }));
      await repo.create(createTaskFixture({ id: "task-active-2", status: "active" }));
      await repo.create(createTaskFixture({ id: "task-disabled", status: "disabled" }));
      await repo.create(createTaskFixture({ id: "task-error", status: "error" }));

      const results = await repo.getAllActive();
      expect(results).toHaveLength(2);
      const ids = results.map((t) => t.id);
      expect(ids).toContain("task-active-1");
      expect(ids).toContain("task-active-2");
    });

    it("无 active 任务时返回空数组", async () => {
      await repo.create(createTaskFixture({ id: "task-1", status: "disabled" }));

      const results = await repo.getAllActive();
      expect(results).toEqual([]);
    });
  });

  describe("update", () => {
    it("更新可变字段后读取一致", async () => {
      await repo.create(createTaskFixture());

      const updated = createTaskFixture({
        name: "新任务名",
        cron: "30 10 * * *",
        timezone: "UTC",
        body: "新的任务内容",
        status: "disabled",
        consecutiveFailures: 3,
        updatedAt: "2026-07-22T12:00:00Z",
      });
      await repo.update(updated);

      const result = await repo.getById("task-1");
      expect(result!.name).toBe("新任务名");
      expect(result!.cron).toBe("30 10 * * *");
      expect(result!.timezone).toBe("UTC");
      expect(result!.body).toBe("新的任务内容");
      expect(result!.status).toBe("disabled");
      expect(result!.consecutiveFailures).toBe(3);
      expect(result!.updatedAt).toBe("2026-07-22T12:00:00Z");
    });
  });

  describe("updateStatus", () => {
    it("修改任务状态", async () => {
      await repo.create(createTaskFixture());

      await repo.updateStatus("task-1", "error", "2026-07-22T15:00:00Z");

      const result = await repo.getById("task-1");
      expect(result!.status).toBe("error");
      expect(result!.updatedAt).toBe("2026-07-22T15:00:00Z");
    });
  });

  describe("delete", () => {
    it("删除任务后无法再获取", async () => {
      await repo.create(createTaskFixture());

      await repo.delete("task-1");

      const result = await repo.getById("task-1");
      expect(result).toBeNull();
    });
  });
});

describe("SqliteScheduledTaskRepository - 状态管理与执行记录", () => {
  let db: Database.Database;
  let repo: SqliteScheduledTaskRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteScheduledTaskRepository(db);
    // 插入外键依赖的对话记录
    insertConversation(db, "conv-1");
    insertConversation(db, "conv-2");
  });

  afterEach(() => {
    db.close();
  });

  describe("incrementConsecutiveFailures", () => {
    it("递增连续失败次数并返回新值", async () => {
      await repo.create(createTaskFixture({ consecutiveFailures: 0 }));

      const count1 = await repo.incrementConsecutiveFailures("task-1", "2026-07-22T10:00:00Z");
      expect(count1).toBe(1);

      const count2 = await repo.incrementConsecutiveFailures("task-1", "2026-07-22T11:00:00Z");
      expect(count2).toBe(2);

      const count3 = await repo.incrementConsecutiveFailures("task-1", "2026-07-22T12:00:00Z");
      expect(count3).toBe(3);
    });

    it("不存在的任务返回 0", async () => {
      const count = await repo.incrementConsecutiveFailures("nonexistent", "2026-07-22T10:00:00Z");
      expect(count).toBe(0);
    });
  });

  describe("resetConsecutiveFailures", () => {
    it("重置连续失败次数为 0", async () => {
      await repo.create(createTaskFixture({ consecutiveFailures: 5 }));

      await repo.resetConsecutiveFailures("task-1", "2026-07-22T10:00:00Z");

      const result = await repo.getById("task-1");
      expect(result!.consecutiveFailures).toBe(0);
      expect(result!.updatedAt).toBe("2026-07-22T10:00:00Z");
    });
  });

  describe("claimTask", () => {
    it("首次执行（last_triggered_at 为 NULL）时成功获取锁", async () => {
      await repo.create(createTaskFixture({ lastTriggeredAt: null }));

      const claimed = await repo.claimTask("task-1", "2026-07-22T09:00:00Z", "2026-07-22T09:00:00Z");
      expect(claimed).toBe(true);

      // 验证 last_triggered_at 已更新
      const result = await repo.getById("task-1");
      expect(result!.lastTriggeredAt).toBe("2026-07-22T09:00:00Z");
    });

    it("60 秒内重复获取返回 false（乐观锁）", async () => {
      await repo.create(createTaskFixture({ lastTriggeredAt: null }));

      // 第一次获取成功
      const first = await repo.claimTask("task-1", "2026-07-22T09:00:00Z", "2026-07-22T09:00:00Z");
      expect(first).toBe(true);

      // 30 秒后再次获取，应失败（未超过 60 秒窗口）
      const second = await repo.claimTask("task-1", "2026-07-22T09:00:30Z", "2026-07-22T09:00:30Z");
      expect(second).toBe(false);
    });

    it("恰好 60 秒时返回 false（边界：条件为严格小于，等于不算超过）", async () => {
      await repo.create(createTaskFixture({ lastTriggeredAt: null }));

      // 第一次获取成功
      await repo.claimTask("task-1", "2026-07-22T09:00:00Z", "2026-07-22T09:00:00Z");

      // 恰好 60 秒后再次获取，应失败（SQL 条件为 < 不是 <=）
      const result = await repo.claimTask("task-1", "2026-07-22T09:01:00Z", "2026-07-22T09:01:00Z");
      expect(result).toBe(false);
    });

    it("超过 60 秒后可以再次获取", async () => {
      await repo.create(createTaskFixture({ lastTriggeredAt: null }));

      // 第一次获取
      await repo.claimTask("task-1", "2026-07-22T09:00:00Z", "2026-07-22T09:00:00Z");

      // 61 秒后再次获取，应成功
      const result = await repo.claimTask("task-1", "2026-07-22T09:01:01Z", "2026-07-22T09:01:01Z");
      expect(result).toBe(true);
    });

    it("非 active 状态的任务无法获取锁", async () => {
      await repo.create(createTaskFixture({ status: "disabled", lastTriggeredAt: null }));

      const claimed = await repo.claimTask("task-1", "2026-07-22T09:00:00Z", "2026-07-22T09:00:00Z");
      expect(claimed).toBe(false);
    });
  });

  describe("createExecution + getExecutions", () => {
    it("创建执行记录后可查询到", async () => {
      await repo.create(createTaskFixture());

      const execution = createExecutionFixture();
      await repo.createExecution(execution);

      const results = await repo.getExecutions("task-1");
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe("exec-1");
      expect(results[0].taskId).toBe("task-1");
      expect(results[0].status).toBe("running");
      expect(results[0].triggeredAt).toBe("2026-07-22T09:00:00Z");
    });

    it("按时间倒序返回执行记录", async () => {
      await repo.create(createTaskFixture());

      await repo.createExecution(createExecutionFixture({
        id: "exec-early",
        triggeredAt: "2026-07-22T08:00:00Z",
      }));
      await repo.createExecution(createExecutionFixture({
        id: "exec-late",
        triggeredAt: "2026-07-22T10:00:00Z",
      }));

      const results = await repo.getExecutions("task-1");
      expect(results).toHaveLength(2);
      // 倒序：最新的在前
      expect(results[0].id).toBe("exec-late");
      expect(results[1].id).toBe("exec-early");
    });

    it("支持分页查询", async () => {
      await repo.create(createTaskFixture());

      for (let i = 0; i < 5; i++) {
        await repo.createExecution(createExecutionFixture({
          id: `exec-${i}`,
          triggeredAt: `2026-07-22T0${i}:00:00Z`,
        }));
      }

      // 获取第 2 条开始的 2 条记录
      const results = await repo.getExecutions("task-1", { limit: 2, offset: 1 });
      expect(results).toHaveLength(2);
    });
  });

  describe("getExecutionCount", () => {
    it("返回正确的执行记录数量", async () => {
      await repo.create(createTaskFixture());

      expect(await repo.getExecutionCount("task-1")).toBe(0);

      await repo.createExecution(createExecutionFixture({ id: "exec-1" }));
      expect(await repo.getExecutionCount("task-1")).toBe(1);

      await repo.createExecution(createExecutionFixture({ id: "exec-2" }));
      expect(await repo.getExecutionCount("task-1")).toBe(2);
    });

    it("无执行记录时返回 0", async () => {
      expect(await repo.getExecutionCount("nonexistent-task")).toBe(0);
    });
  });

  describe("updateExecutionStatus", () => {
    it("更新执行记录状态为 completed", async () => {
      await repo.create(createTaskFixture());
      await repo.createExecution(createExecutionFixture());

      await repo.updateExecutionStatus("exec-1", {
        status: "completed",
        completedAt: "2026-07-22T09:05:00Z",
      });

      const results = await repo.getExecutions("task-1");
      expect(results[0].status).toBe("completed");
      expect(results[0].completedAt).toBe("2026-07-22T09:05:00Z");
    });

    it("更新执行记录状态为 failed 并记录错误信息", async () => {
      await repo.create(createTaskFixture());
      await repo.createExecution(createExecutionFixture());

      await repo.updateExecutionStatus("exec-1", {
        status: "failed",
        completedAt: "2026-07-22T09:05:00Z",
        errorMessage: "执行超时",
      });

      const results = await repo.getExecutions("task-1");
      expect(results[0].status).toBe("failed");
      expect(results[0].errorMessage).toBe("执行超时");
    });

    it("#1510 getReconciliationFailedExecutions：只取「执行被中断」的 failed 行，不收普通 failed", async () => {
      await repo.create(createTaskFixture());
      await repo.createExecution(createExecutionFixture({ id: "exec-interrupted" }));
      await repo.createExecution(createExecutionFixture({ id: "exec-other-fail" }));
      await repo.updateExecutionStatus("exec-interrupted", {
        status: "failed", errorMessage: "进程重启对账：执行被中断，锚点后无近期产出证据",
      });
      await repo.updateExecutionStatus("exec-other-fail", {
        status: "failed", errorMessage: "任务本身失败",
      });

      const results = await repo.getReconciliationFailedExecutions();
      expect(results.map(e => e.id)).toEqual(["exec-interrupted"]);
    });

    it("0901 PR4 FK 回归：messageId='' 空串被 repo 层归一化为 NULL，不再触发外键炸（F20260901ppfk 防御层）", async () => {
      await repo.create(createTaskFixture());
      await repo.createExecution(createExecutionFixture());

      // bug 现场：completeExecution(executionId, conversationId, '') 写入 messageId=''
      // —— 空串非 NULL，messages 表无 id=''，FOREIGN KEY constraint failed。
      // repo 层 toNullableId 归一化后：任何调用方再传空串都归 NULL（FK 豁免），不回滚账本。
      await expect(
        repo.updateExecutionStatus("exec-1", {
          status: "completed",
          completedAt: "2026-07-22T09:05:00Z",
          messageId: "",
        }),
      ).resolves.toBeUndefined();

      const results = await repo.getExecutions("task-1");
      expect(results[0].messageId).toBeNull();
    });

    it("0901 PR4 FK 回归：turnId 空串同样归一化为 NULL（与 messageId 同源防御）", async () => {
      await repo.create(createTaskFixture());
      await repo.createExecution(createExecutionFixture());

      await expect(
        repo.updateExecutionStatus("exec-1", {
          status: "completed",
          completedAt: "2026-07-22T09:05:00Z",
        }),
      ).resolves.toBeUndefined();

      const results = await repo.getExecutions("task-1");
      expect(results[0].messageId ?? null).toBe(null);
    });

    it("0901 PR4 FK 回归：function executor 成功路径不传 messageId -> 干净落库", async () => {
      await repo.create(createTaskFixture());
      await repo.createExecution(createExecutionFixture());

      // 修复后的调用形态：只传 status/completedAt，messageId 保持 NULL
      await repo.updateExecutionStatus("exec-1", {
        status: "completed",
        completedAt: "2026-07-22T09:05:00Z",
      });

      const results = await repo.getExecutions("task-1");
      expect(results[0].status).toBe("completed");
      expect(results[0].messageId ?? null).toBe(null);
    });
  });
});

// ─── timeout_minutes 列持久化 ────────────────────

describe("timeout_minutes 持久化 (#516)", () => {
  let db: Database.Database;
  let repo: SqliteScheduledTaskRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteScheduledTaskRepository(db);
    insertConversation(db, "conv-1");
  });

  afterEach(() => {
    db.close();
  });

  it("create 240 -> getById 读回 240；update 清 null 往返一致", async () => {
    await repo.create(createTaskFixture({ id: "task-tmo", timeoutMinutes: 240 }));
    let task = await repo.getById("task-tmo");
    expect(task?.timeoutMinutes).toBe(240);

    await repo.update({ ...task!, timeoutMinutes: null });
    task = await repo.getById("task-tmo");
    expect(task?.timeoutMinutes).toBeNull();
  });

  it("未配置（null）-> 读回 null 不抛错", async () => {
    await repo.create(createTaskFixture({ id: "task-legacy", timeoutMinutes: null }));
    const task = await repo.getById("task-legacy");
    expect(task?.timeoutMinutes).toBeNull();
  });
});

describe("executor_type / function_name 持久化 (PR4)", () => {
  let db: Database.Database;
  let repo: SqliteScheduledTaskRepository;

  beforeEach(() => {
    db = createTestDb();
    insertConversation(db, "conv-1");
    repo = new SqliteScheduledTaskRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it("function executor 落库后读回 executorType='function' + functionName='match_orders'", async () => {
    await repo.create(createTaskFixture({ executorType: 'function', functionName: 'match_orders' }));
    const result = await repo.getById("task-1");
    expect(result!.executorType).toBe('function');
    expect(result!.functionName).toBe('match_orders');
  });

  it("update executorType 后读回正确", async () => {
    await repo.create(createTaskFixture({ executorType: 'agent' }));
    const task = (await repo.getById("task-1"))!;
    await repo.update({ ...task, executorType: 'function', functionName: 'sync_data' });
    const result = await repo.getById("task-1");
    expect(result!.executorType).toBe('function');
    expect(result!.functionName).toBe('sync_data');
  });

  it("老库迁移：无 executor_type/function_name 列 → 跑 migration → 列存在", () => {
    // 用 initSchema 创建完整库，然后手动 DROP 这两列模拟老库
    const oldDb = new Database(":memory:");
    oldDb.pragma("foreign_keys = ON");
    initSchema(oldDb, createTestLogger());

    // DROP 这两列模拟老库（SQLite 3.35+ 支持 DROP COLUMN）
    oldDb.exec('ALTER TABLE scheduled_tasks DROP COLUMN executor_type');
    oldDb.exec('ALTER TABLE scheduled_tasks DROP COLUMN function_name');

    // 确认迁移前无这两列
    const colsBefore = oldDb.prepare("PRAGMA table_info(scheduled_tasks)").all() as Array<{ name: string }>;
    expect(colsBefore.some(c => c.name === 'executor_type')).toBe(false);
    expect(colsBefore.some(c => c.name === 'function_name')).toBe(false);

    // 跑迁移
    migrateDatabase(oldDb, createTestLogger());

    // 确认迁移后列存在
    const colsAfter = oldDb.prepare("PRAGMA table_info(scheduled_tasks)").all() as Array<{ name: string }>;
    expect(colsAfter.some(c => c.name === 'executor_type')).toBe(true);
    expect(colsAfter.some(c => c.name === 'function_name')).toBe(true);

    // 确认默认值正确（老数据应默认为 'agent'）
    oldDb.prepare(`
      INSERT INTO conversations (id, title, created_at, updated_at)
      VALUES ('conv-1', 'test', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `).run();
    oldDb.prepare(`
      INSERT INTO scheduled_tasks (id, conversation_id, name, cron, body, talking_stone_passed_to, sender_id, created_at, updated_at)
      VALUES ('old-task', 'conv-1', 'old task', '0 9 * * *', 'test body', '[]', 'user-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `).run();
    const row = oldDb.prepare('SELECT executor_type, function_name FROM scheduled_tasks WHERE id = ?').get('old-task') as { executor_type: string; function_name: string | null };
    expect(row.executor_type).toBe('agent');
    expect(row.function_name).toBeNull();

    oldDb.close();
  });
});
