/**
 * 恢复终态合同（数据层）——挂起原子认领 + settle 收紧。
 *
 * 覆盖方案验收断言：
 * - suspendResumeItem：failed 终态 + settle_reason 原子同写；仅 pending 未认领行可挂起
 *   （并发赢家唯一，幂等——第二次挂起返回 false）
 * - 提示可漏但挂起原因崩溃后仍可查（settle_reason 随终态持久）
 * - settleResumeHeld 收紧：未持有 token 不得结算；已终态行不可再流转（status='pending' 前置）
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { initSchema } from "@frameworks/db/schema";
import { migrateDatabase } from "@frameworks/db/migration";
import { createTestLogger } from "../../../helpers/logger";
import { SqliteResumePendingRepository } from "@frameworks/db/conversation/sqlite-resume-pending-repository";

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  migrateDatabase(db, createTestLogger());
  return db;
}

function seedPendingRow(db: Database.Database, invokeId: string): void {
  db.prepare(`
    INSERT INTO conversations (id, title, created_at, updated_at)
    VALUES ('conv-1', 'test', '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z')
    ON CONFLICT(id) DO NOTHING
  `).run();
  db.prepare(`
    INSERT INTO restart_pending_resumes (invoke_id, conversation_id, otter_id, trigger_entry_id, status, attempts, created_at)
    VALUES (?, 'conv-1', 'otter-1', NULL, 'pending', 1, '2026-12-23T08:00:00Z')
  `).run(invokeId);
}

describe("S4 组合验收（guard × 真库队列行终态）", () => {
  let db: Database.Database;
  let repo: SqliteResumePendingRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteResumePendingRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  function makeGuardDeps() {
    const notices: string[] = [];
    return {
      notices,
      deps: {
        // 根不可重建：entry/invoke 查询成功但返回 null（确认缺失，非临时读错）
        entryRepo: { getEntryById: async () => null },
        invokeRepo: { getInvokeById: async () => null },
        resumePendingRepo: repo,
        sendSystemEntry: async (_cid: string, body: string) => { notices.push(body); },
        healingRepo: null,
        logger: createTestLogger(),
      },
    };
  }

  it("根不可重建（unrebuildable）→ source_unverifiable 终态：failed+原因可查+提示一次", async () => {
    seedPendingRow(db, "invoke-ghost");
    const { deps, notices } = makeGuardDeps();
    const { guardSchedulerBoundResume } = await import("@usecases/conversation/resume-scheduler-binding");

    const skipped = await guardSchedulerBoundResume(deps as never, {
      invokeId: "invoke-ghost", conversationId: "conv-1", otterId: "otter-1", triggerEntryId: null,
    });

    expect(skipped).toBe(true);
    const row = await repo.getByInvokeId("invoke-ghost");
    expect(row?.status).toBe("failed");
    expect(row?.settleReason).toBe("source_unverifiable");
    expect(notices.some(b => b.includes("source_unverifiable"))).toBe(true);
    // 幂等：二次守卫不再发提示（原子认领归赢家）
    await guardSchedulerBoundResume(deps as never, {
      invokeId: "invoke-ghost", conversationId: "conv-1", otterId: "otter-1", triggerEntryId: null,
    });
    expect(notices).toHaveLength(1);
  });

  it("临时读失败（unknown）→ 保持 pending 不动终态、不发提示", async () => {
    seedPendingRow(db, "invoke-1");
    const { deps, notices } = makeGuardDeps();
    deps.invokeRepo = { getInvokeById: async () => { throw new Error("db locked"); } };
    const { guardSchedulerBoundResume } = await import("@usecases/conversation/resume-scheduler-binding");

    const skipped = await guardSchedulerBoundResume(deps as never, {
      invokeId: "invoke-1", conversationId: "conv-1", otterId: "otter-1", triggerEntryId: null,
    });

    expect(skipped).toBe(true);
    const row = await repo.getByInvokeId("invoke-1");
    expect(row?.status).toBe("pending"); // 临时读失败保持 pending，事件驱动再评估
    expect(row?.settleReason).toBeNull();
    expect(notices).toHaveLength(0);
  });
});

describe("F20261223schof 恢复终态合同（restart_pending_resumes）", () => {
  let db: Database.Database;
  let repo: SqliteResumePendingRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteResumePendingRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  describe("suspendResumeItem 原子认领", () => {
    it("pending 未认领行可挂起：failed 终态 + settle_reason 原子同写（原因可查）", async () => {
      seedPendingRow(db, "invoke-1");
      const won = await repo.suspendResumeItem("invoke-1", "scheduler-bound:connector-abcd1234", "2026-12-23T09:00:00Z");
      expect(won).toBe(true);
      const row = await repo.getByInvokeId("invoke-1");
      expect(row?.status).toBe("failed");
      expect(row?.settledAt).toBe("2026-12-23T09:00:00Z");
      expect(row?.settleReason).toBe("scheduler-bound:connector-abcd1234");
    });

    it("幂等：已挂起行第二次挂起返回 false（提示归赢家，不重复发）", async () => {
      seedPendingRow(db, "invoke-1");
      expect(await repo.suspendResumeItem("invoke-1", "scheduler-bound:m1", "2026-12-23T09:00:00Z")).toBe(true);
      expect(await repo.suspendResumeItem("invoke-1", "scheduler-bound:m1", "2026-12-23T09:01:00Z")).toBe(false);
      // 原因不被第二次覆写
      const row = await repo.getByInvokeId("invoke-1");
      expect(row?.settleReason).toBe("scheduler-bound:m1");
    });

    it("已认领行不可挂起（claim_token 非 NULL——恢复进行中，不归挂起路径）", async () => {
      // 精确恢复钥匙：认领会走源审查（缺 invokes 源行 fail-closed 移 held 表）——
      // 本组考队列合同不考源审查，用精确钥匙绕开审查让认领真实发生。
      const key = "exact-resume:v1:invoke-1";
      seedPendingRow(db, key);
      expect(await repo.claimPendingResume(key, { token: "tok-1", bootEpoch: 100, pid: 1234 })).toBe(true);
      const won = await repo.suspendResumeItem(key, "scheduler-bound:m1", "2026-12-23T09:00:00Z");
      expect(won).toBe(false);
      const row = await repo.getByInvokeId(key);
      expect(row?.status).toBe("pending");
    });
  });

  describe("settleResumeHeld 收紧（未持有 token 不得结算 + status='pending' 前置）", () => {
    it("持有者带 token 可结算；settleReason 随终态原子写入", async () => {
      const key = "exact-resume:v1:invoke-1";
      seedPendingRow(db, key);
      expect(await repo.claimPendingResume(key, { token: "tok-1", bootEpoch: 100, pid: 1234 })).toBe(true);
      const settled = await repo.settleResumeHeld(key, "tok-1", "done", "2026-12-23T09:00:00Z");
      expect(settled).toBe(true);
      const row = await repo.getByInvokeId(key);
      expect(row?.status).toBe("done");
    });

    it("无 token 不得结算（claim_token IS NULL 兼容路径退役）", async () => {
      seedPendingRow(db, "invoke-1");
      const settled = await repo.settleResumeHeld("invoke-1", "any-token", "done", "2026-12-23T09:00:00Z");
      expect(settled).toBe(false);
      const row = await repo.getByInvokeId("invoke-1");
      expect(row?.status).toBe("pending");
    });

    it("错 token 不得结算（他人持有不覆盖）", async () => {
      const key = "exact-resume:v1:invoke-1";
      seedPendingRow(db, key);
      expect(await repo.claimPendingResume(key, { token: "tok-owner", bootEpoch: 100, pid: 1234 })).toBe(true);
      const settled = await repo.settleResumeHeld(key, "tok-other", "failed", "2026-12-23T09:00:00Z");
      expect(settled).toBe(false);
      const row = await repo.getByInvokeId(key);
      expect(row?.status).toBe("pending");
    });

    it("已终态行不可再流转（status='pending' 原子前置）", async () => {
      const key = "exact-resume:v1:invoke-1";
      seedPendingRow(db, key);
      expect(await repo.claimPendingResume(key, { token: "tok-1", bootEpoch: 100, pid: 1234 })).toBe(true);
      expect(await repo.settleResumeHeld(key, "tok-1", "done", "2026-12-23T09:00:00Z")).toBe(true);
      // 已 done 的行即便利 token 匹配也不可再写（原子前置）
      expect(await repo.settleResumeHeld(key, "tok-1", "failed", "2026-12-23T09:05:00Z")).toBe(false);
      const row = await repo.getByInvokeId(key);
      expect(row?.status).toBe("done");
    });
  });
});
