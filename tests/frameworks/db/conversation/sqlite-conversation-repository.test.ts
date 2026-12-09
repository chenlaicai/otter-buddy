import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { initSchema } from "@frameworks/db/schema";
import { SqliteConversationRepository } from "@frameworks/db/conversation/sqlite-conversation-repository";
import type { Conversation } from "@entities/conversation/conversation";
import type { Entry } from "@entities/conversation/entry";
import { SqliteEntryRepository } from "@frameworks/db/conversation/sqlite-entry-repository";
import { SqliteInvokeRepository } from "@frameworks/db/conversation/sqlite-invoke-repository";
import { SqliteOtterRepository } from "@frameworks/db/otter/sqlite-otter-repository";

/** 创建内存 SQLite 数据库并初始化 schema */
function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

/** 插入 otter 记录（外键依赖） */
function insertOtter(db: Database.Database, id: string): void {
  db.prepare(`
    INSERT INTO otters (id, name, type, created_at)
    VALUES (?, 'test-otter', 'assistant', '2026-07-22T00:00:00Z')
  `).run(id);
}

/** 插入待办（活动状态投影的唯一等待来源） */
function insertMatter(db: Database.Database, conversationId: string, state: "WAITING_PARTNER" | "DONE_PENDING_CONFIRM"): void {
  const now = "2026-07-22T00:00:00Z";
  db.prepare(`
    INSERT INTO matters (id, conversation_id, title, state, created_at, updated_at)
    VALUES (?, ?, '测试待办', ?, ?, ?)
  `).run(`m-${conversationId}-${state}`, conversationId, state, now, now);
}

/** 构造测试用 Conversation 实体 */
function conversationFixture(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: "conv-1",
    title: "测试对话",
    status: "active",
    summary: null,
    pinned: false,
    kind: "normal",
    workspaceDir: null,
    createdAt: "2026-07-22T00:00:00Z",
    updatedAt: "2026-07-22T00:00:00Z",
    completedAt: null,
    archivedAt: null,
    ...overrides,
  };
}


describe("SqliteConversationRepository - 对话基础操作", () => {
  let db: Database.Database;
  let repo: SqliteConversationRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteConversationRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  describe("create + getById", () => {
    it("创建对话后读取，所有字段保持一致", async () => {
      await repo.create(conversationFixture());

      const result = await repo.getById("conv-1");
      expect(result).not.toBeNull();
      expect(result!.id).toBe("conv-1");
      expect(result!.title).toBe("测试对话");
      expect(result!.status).toBe("active");
      expect(result!.summary).toBeNull();
      expect(result!.createdAt).toBe("2026-07-22T00:00:00Z");
      expect(result!.updatedAt).toBe("2026-07-22T00:00:00Z");
      expect(result!.completedAt).toBeNull();
      expect(result!.archivedAt).toBeNull();
    });

    // kind 透传回归（线上 bug——mapper 双值折叠把 web-assistant 折成 normal，
    // 侧栏分组认不出，web 助理对话掉进普通组）
    it("F20260929wak1：kind=web-assistant 透传不折叠为 normal（getById 路径）", async () => {
      await repo.create(conversationFixture({ id: "conv-wa", kind: "web-assistant" }));
      const result = await repo.getById("conv-wa");
      expect(result!.kind).toBe("web-assistant");
    });

    it("F20260929wak1：kind=web-assistant 在 listWithMeta 路径同样透传（侧栏分组数据源）", async () => {
      await repo.create(conversationFixture({ id: "conv-wa", kind: "web-assistant" }));
      const { items } = await repo.listConversationsWithMeta("web-user");
      const wa = items.find(c => c.id === "conv-wa");
      expect(wa!.kind).toBe("web-assistant");
    });

    it("F20260929wak1：kind=assistant 不回归（合法枚举护栏）", async () => {
      await repo.create(conversationFixture({ id: "conv-as", kind: "assistant" }));
      const as = await repo.getById("conv-as");
      expect(as!.kind).toBe("assistant");
    });

    // 回退分支用例——列 NOT NULL DEFAULT 'normal'（migration.ts:746），但旧库 PRAGMA
    // 探测前路径/手工改库仍可能遇到非枚举值，回退 normal 兑底并锁死行为
    it("F20260929wak1：kind 非法值回退 normal（回退分支锁——防未来枚举变更时静默放行怪值）", async () => {
      await repo.create(conversationFixture({ id: "conv-bogus" }));
      await db.exec("UPDATE conversations SET kind = 'bogus' WHERE id = 'conv-bogus'");
      const result = await repo.getById("conv-bogus");
      expect(result!.kind).toBe("normal");
    });

    it("创建对话时关联 otterIds", async () => {
      insertOtter(db, "otter-1");
      insertOtter(db, "otter-2");

      await repo.create(conversationFixture(), ["otter-1", "otter-2"]);

      const otterIds = await repo.getOtterIds("conv-1");
      expect(otterIds).toHaveLength(2);
      expect(otterIds).toContain("otter-1");
      expect(otterIds).toContain("otter-2");
    });

    it("不存在的对话返回 null", async () => {
      const result = await repo.getById("nonexistent");
      expect(result).toBeNull();
    });

    it("F20261009s6ej6：conversation_otters 无记录时 fallback 查 conversation_participants", async () => {
      // Why：小獭经 invite_otter 加入对话只写 participants 不写 conversation_otters（历史遗留），
      //  导致 restartWithUnifiedHandoff 的 resolveRestartConversationId 找不到对话 → 裸重启无系统消息。
      insertOtter(db, "otter-1");
      await repo.create(conversationFixture());
      // 不经 conversation_otters，直接写 participants（模拟 invite_otter 路径）
      db.prepare(`
        INSERT INTO conversation_participants (id, conversation_id, otter_id, status, created_at)
        VALUES ('p-1', 'conv-1', 'otter-1', 'active', '2026-10-09T00:00:00Z')
      `).run();

      const ids = await repo.getIdsByOtterId("otter-1");
      expect(ids).toEqual(["conv-1"]);
    });

    it("F20261009s6ej6：两表都有记录时优先 conversation_otters，不重复", async () => {
      insertOtter(db, "otter-1");
      await repo.create(conversationFixture(), ["otter-1"]);
      db.prepare(`
        INSERT INTO conversation_participants (id, conversation_id, otter_id, status, created_at)
        VALUES ('p-1', 'conv-1', 'otter-1', 'active', '2026-10-09T00:00:00Z')
      `).run();

      const ids = await repo.getIdsByOtterId("otter-1");
      expect(ids).toEqual(["conv-1"]); // 去重，不返回两次
    });

    it("F20261009s6ej6：participants 中 left 状态不返回（只认 active）", async () => {
      insertOtter(db, "otter-1");
      await repo.create(conversationFixture());
      db.prepare(`
        INSERT INTO conversation_participants (id, conversation_id, otter_id, status, created_at, left_at)
        VALUES ('p-1', 'conv-1', 'otter-1', 'left', '2026-10-09T00:00:00Z', '2026-10-09T01:00:00Z')
      `).run();

      const ids = await repo.getIdsByOtterId("otter-1");
      expect(ids).toEqual([]);
    });
  });

  describe("updateStatus", () => {
    // 弱状态两态——completed 写入路径退役，只剩 archived
    it("将对话状态更新为 archived 并设置 archivedAt", async () => {
      await repo.create(conversationFixture());

      await repo.updateStatus("conv-1", "archived", "2026-07-22T12:00:00Z");

      const result = await repo.getById("conv-1");
      expect(result!.status).toBe("archived");
      expect(result!.archivedAt).toBe("2026-07-22T12:00:00Z");
    });

    it("不支持的状态转换抛出异常", async () => {
      await repo.create(conversationFixture());

      await expect(repo.updateStatus("conv-1", "active" as any, "2026-07-22T10:00:00Z")).rejects.toThrow();
    });
  });

  describe("updatePinned + getAllIds 排序", () => {
    it("updatePinned 更新 pinned 状态", async () => {
      await repo.create(conversationFixture());

      await repo.updatePinned("conv-1", true);
      expect((await repo.getById("conv-1"))!.pinned).toBe(true);

      await repo.updatePinned("conv-1", false);
      expect((await repo.getById("conv-1"))!.pinned).toBe(false);
    });

    it("getAllIds 按 pinned DESC, created_at DESC 排序", async () => {
      await repo.create(conversationFixture({ id: "conv-a", createdAt: "2026-07-01T00:00:00Z" }));
      await repo.create(conversationFixture({ id: "conv-b", createdAt: "2026-07-02T00:00:00Z" }));
      await repo.create(conversationFixture({ id: "conv-c", createdAt: "2026-07-03T00:00:00Z" }));

      await repo.updatePinned("conv-a", true);

      const ids = await repo.getAllIds();
      expect(ids[0]).toBe("conv-a");
      expect(ids[1]).toBe("conv-c");
      expect(ids[2]).toBe("conv-b");
    });
  });

  afterEach(() => {
    db.close();
  });
});

describe("SqliteConversationRepository - listConversationsWithMeta 活动状态派生（F20260805actv；批4c 切 entries/invokes）", () => {
  let db: Database.Database;
  let repo: SqliteConversationRepository;
  let entryRepo: SqliteEntryRepository;
  let invokeRepo: SqliteInvokeRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteConversationRepository(db);
    entryRepo = new SqliteEntryRepository(db);
    invokeRepo = new SqliteInvokeRepository(db);
    new SqliteOtterRepository(db).createOtter({
      id: "otter-1", name: "小獭", type: "small", status: "active",
      color: null,
      role: null, parentOtterId: null,
      createdAt: "2026-01-01T00:00:00Z", dissolvedAt: null,
    });
  });

  afterEach(() => {
    db.close();
  });

  function entryFixture(overrides: Partial<Entry> = {}): Entry {
    const id = overrides.id ?? "entry-1";
    return {
      id, conversationId: "conv-1", sequenceNum: 0,
      entryType: "speak", senderType: "otter", senderId: "otter-1",
      body: "气泡内容", invokeId: null, yieldTargets: null,
      status: "completed",
      source: null, metadata: null, senderName: "otter",
      contextTokens: null, contextTokensMax: null,
      createdAt: "2026-07-22T00:00:00Z", completedAt: "2026-07-22T00:00:00Z",
      ...overrides,
    };
  }

  it("存在 running invoke 时派生为 processing", async () => {
    await repo.create(conversationFixture());
    await invokeRepo.createInvoke({
      id: "inv-1", conversationId: "conv-1", otterId: "otter-1", turnId: "turn-1",
      status: "running", triggerType: "user_message", triggerSource: "web",
      toolCallCount: 0, tokenUsage: null, talkingStonePassedTo: null,
      startedAt: "2026-07-22T00:00:00Z", endedAt: null,
    } as never);

    const { items: [item] } = await repo.listConversationsWithMeta("user-1");
    expect(item.activityStatus).toBe("processing");
  });

  it("active 对话 + 无标记的旧交棒 → idle", async () => {
    await repo.create(conversationFixture());
    await entryRepo.createEntryAtomic(entryFixture({ entryType: "yield", yieldTargets: ["user"] }));

    const { items: [item] } = await repo.listConversationsWithMeta("user-1");
    expect(item.activityStatus).toBe("idle");
  });

  it("active 对话 + 无任何 entry → idle", async () => {
    await repo.create(conversationFixture());

    const { items: [item] } = await repo.listConversationsWithMeta("user-1");
    expect(item.activityStatus).toBe("idle");
  });

  it("archived 对话即使有 entries 也派生为 idle（F20260922cgrp：completed 退役，非活跃 = archived）", async () => {
    await repo.create(conversationFixture({ status: "archived", archivedAt: "2026-07-22T01:00:00Z" }));
    await entryRepo.createEntryAtomic(entryFixture());

    // 默认过滤（不含 archived）下 archived 对话不出现——显式 status 过滤拉取
    const { items: [item] } = await repo.listConversationsWithMeta("user-1", { status: "archived" });
    expect(item.activityStatus).toBe("idle");
  });

  it("未读计数按 speak/system entries 计（跳过 user 气泡）", async () => {
    await repo.create(conversationFixture());
    await entryRepo.createEntryAtomic(entryFixture({ id: "e-1", entryType: "user", senderType: "user", senderId: "user-1", body: "用户发言" }));
    await entryRepo.createEntryAtomic(entryFixture({ id: "e-2", entryType: "speak" }));
    await entryRepo.createEntryAtomic(entryFixture({ id: "e-3", entryType: "system", senderType: "system", senderId: "system", body: "系统条目" }));

    const { items: [item] } = await repo.listConversationsWithMeta("user-1");
    expect(item.unreadCount).toBe(2);
  });

  it("异常中断/失败作为最后活动刷新预览和排序，正常边界条目不参与", async () => {
    await repo.create(conversationFixture({ id: "conv-a", createdAt: "2026-07-22T00:00:00Z" }));
    await entryRepo.createEntryAtomic(entryFixture({
      id: "a-old", conversationId: "conv-a", createdAt: "2026-07-22T01:00:00Z", body: "中断前最后发言",
    }));
    await entryRepo.createEntryAtomic(entryFixture({
      id: "a-start", conversationId: "conv-a", entryType: "invoke_start", senderType: null, senderId: null,
      createdAt: "2026-07-22T02:00:00Z", body: "开始行动",
    }));
    await entryRepo.createEntryAtomic(entryFixture({
      id: "a-abort", conversationId: "conv-a", entryType: "invoke_end", senderType: null, senderId: null,
      createdAt: "2026-07-22T03:00:00Z", body: "[系统保护] 生成过程超时，已自动中断。",
      metadata: { invokeStatus: "aborted" },
    }));

    await repo.create(conversationFixture({ id: "conv-b", createdAt: "2026-07-22T00:00:00Z" }));
    await entryRepo.createEntryAtomic(entryFixture({
      id: "b-message", conversationId: "conv-b", createdAt: "2026-07-22T02:30:00Z", body: "另一对话发言",
    }));
    await entryRepo.createEntryAtomic(entryFixture({
      id: "b-yield", conversationId: "conv-b", entryType: "yield", senderType: null, senderId: null,
      createdAt: "2026-07-22T02:40:00Z", body: "交给 user",
    }));
    await entryRepo.createEntryAtomic(entryFixture({
      id: "b-end", conversationId: "conv-b", entryType: "invoke_end", senderType: null, senderId: null,
      createdAt: "2026-07-22T02:50:00Z", body: "正常结束",
    }));

    const { items } = await repo.listConversationsWithMeta("user-1");
    expect(items.map(item => item.id)).toEqual(["conv-a", "conv-b"]);
    expect(items[0].lastMessageTs).toBe("2026-07-22T03:00:00Z");
    expect(items[0].lastMessagePreview).toBe("[系统保护] 生成过程超时，已自动中断。");
    expect(items[1].lastMessageTs).toBe("2026-07-22T02:30:00Z");
    expect(items[1].lastMessagePreview).toBe("另一对话发言");
  });

  it("异常失败也参与最后活动", async () => {
    await repo.create(conversationFixture());
    await entryRepo.createEntryAtomic(entryFixture({
      id: "old-visible", createdAt: "2026-07-22T01:00:00Z", body: "旧可见发言",
    }));
    await entryRepo.createEntryAtomic(entryFixture({
      id: "failed-newer-seq", entryType: "invoke_end", senderType: null, senderId: null,
      createdAt: "2026-07-22T02:00:00Z", body: "[错误] 模型调用失败",
      metadata: { invokeStatus: "failed" },
    }));

    const { items: [item] } = await repo.listConversationsWithMeta("user-1");
    expect(item.lastMessageTs).toBe("2026-07-22T02:00:00Z");
    expect(item.lastMessagePreview).toBe("[错误] 模型调用失败");
  });

  it("多对话并发时各自独立派生状态（等待中只由待办驱动）", async () => {
    await repo.create(conversationFixture({ id: "conv-a", createdAt: "2026-07-22T00:00:00Z" }));
    await invokeRepo.createInvoke({
      id: "inv-a", conversationId: "conv-a", otterId: "otter-1", turnId: "turn-a",
      status: "running", triggerType: "user_message", triggerSource: "web",
      toolCallCount: 0, tokenUsage: null, talkingStonePassedTo: null,
      startedAt: "2026-07-22T00:00:00Z", endedAt: null,
    } as never);

    await repo.create(conversationFixture({ id: "conv-b", createdAt: "2026-07-22T00:01:00Z" }));
    insertMatter(db, "conv-b", "WAITING_PARTNER");

    // conv-d：历史 yield 条目带 userActionRequired，投影不再认它 → idle
    //（yield 收敛为单一 to 参数后，交回搭档本身不表达「要不要人动手」）
    await repo.create(conversationFixture({ id: "conv-d", createdAt: "2026-07-22T00:01:30Z" }));
    await entryRepo.createEntryAtomic(entryFixture({ id: "e-d", conversationId: "conv-d", entryType: "yield", yieldTargets: ["user"], metadata: { userActionRequired: true } }));

    await repo.create(conversationFixture({ id: "conv-c", createdAt: "2026-07-22T00:02:00Z" }));

    const { items } = await repo.listConversationsWithMeta("user-1");
    const byId = Object.fromEntries(items.map(i => [i.id, i.activityStatus]));
    expect(byId["conv-a"]).toBe("processing");
    expect(byId["conv-b"]).toBe("awaiting_user");
    expect(byId["conv-c"]).toBe("idle");
    expect(byId["conv-d"]).toBe("idle");
  });

  it("事故链路回归（#1249）：孤儿 running invoke 被 reconcile 清理后，左栏状态从 processing 恢复 awaiting_user", async () => {
    // 事故现场（9/29 13:09 目击）：对话实际等待用户，但 invokes 表残留
    // 窗口期写入的 running 记录，派生 SQL 判为 processing，左栏滞留「处理中」。
    // 根因修复 = （bootTs 守卫 + 周期清理）；本用例锁死事故链路末端的
    // 状态一致性：reconcile 清理后，同一对话的派生状态必须回到 awaiting_user。
    await repo.create(conversationFixture());
    insertMatter(db, "conv-1", "WAITING_PARTNER");
    await invokeRepo.createInvoke({
      id: "inv-orphan", conversationId: "conv-1", otterId: "otter-1", turnId: "turn-1",
      status: "running", triggerType: "user_message", triggerSource: "web",
      toolCallCount: 0, tokenUsage: null, talkingStonePassedTo: null,
      // 窗口期写入：startedAt 早于新进程 bootTs
      startedAt: "2026-09-29T12:00:00Z", endedAt: null,
    } as never);

    // 事故态：孤儿 running 存在 → 左栏 processing
    const before = await repo.listConversationsWithMeta("user-1");
    expect(before.items[0].activityStatus).toBe("processing");

    // 的清理动作：failRunningInvokes(guard 守卫) 把窗口期孤儿置 failed
    // （rebase 适配：签名演进 bootTs: string → guard: FailRunningInvokesGuard，）
    //  事故形态复刻：该 invoke 无 pid 字段（旧世界存量，列引入前写入）→ pid IS NULL 命中清理，
    //   与本进程 pid 无关；startedAt < beforeTs 同为满足但非判据主力（OR 语义，检视严重2核实）。
    const failed = await invokeRepo.failRunningInvokes("2026-09-30T00:00:00Z", {
      excludePid: process.pid, beforeTs: "2026-09-29T13:00:00Z",
    });
    expect(failed).toHaveLength(1);
    expect(failed[0].id).toBe("inv-orphan");

    // 恢复断言：清理后同一对话派生为 awaiting_user——验证断言的数据层支撑
    const after = await repo.listConversationsWithMeta("user-1");
    expect(after.items[0].activityStatus).toBe("awaiting_user");
  });

  it("时间戳守卫回归（#1240/F20261005g1240）：pid 复用兜底——本 pid 但 startedAt < beforeTs 的遗留行被清理，晚于 boot 的活跃 invoke 不误杀", async () => {
    // 检视獭-1269 严重2指出：事故链路用例的 invoke 无 pid（NULL 分支命中），beforeTs 成死条件——
    //  时间戳守卫语义（pid 复用场景：上代进程复用本 pid 时靠时间区分）无回归锚。本用例补上：
    //  判据 OR 关系 = pid IS NULL / pid≠本pid / started_at < beforeTs 任一命中即清理（sqlite-invoke-repository.ts:234）。
    await repo.create(conversationFixture());
    await entryRepo.createEntryAtomic(entryFixture({ yieldTargets: ["user"] }));
    // 形态①：pid 恰复用本进程 pid，但写入早于 boot（上代进程遗留）→ 时间戳分支命中，应清理
    await invokeRepo.createInvoke({
      id: "inv-stale-same-pid", conversationId: "conv-1", otterId: "otter-1", turnId: "turn-1",
      status: "running", triggerType: "user_message", triggerSource: "web",
      toolCallCount: 0, tokenUsage: null, talkingStonePassedTo: null,
      pid: process.pid, startedAt: "2026-09-29T12:00:00Z", endedAt: null,
    } as never);
    // 形态②：本进程活跃 invoke（pid 本 pid + 写入晚于 boot）→ 唯一豁免，不清理
    await invokeRepo.createInvoke({
      id: "inv-active", conversationId: "conv-1", otterId: "otter-1", turnId: "turn-2",
      status: "running", triggerType: "user_message", triggerSource: "web",
      toolCallCount: 0, tokenUsage: null, talkingStonePassedTo: null,
      pid: process.pid, startedAt: "2026-09-30T01:00:00Z", endedAt: null,
    } as never);

    const failed = await invokeRepo.failRunningInvokes("2026-09-30T00:00:00Z", {
      excludePid: process.pid, beforeTs: "2026-09-29T13:00:00Z",
    });

    // beforeTs 是唯一区分判据：pid 相同，早写入被清、晚写入豁免——死条件情形（篡 beforeTs 到
    //  startedAt 之后）下形态①会漏清（断言变红），真锚成立。
    expect(failed.map(f => f.id)).toEqual(["inv-stale-same-pid"]);

    // 活跃 invoke 仍 running → 左栏 processing（豁免生效，不误杀）
    const after = await repo.listConversationsWithMeta("user-1");
    expect(after.items[0].activityStatus).toBe("processing");
  });
});

describe("SqliteConversationRepository - listConversationsWithMeta 标题搜索（F20260916lpsc）", () => {
  let db: Database.Database;
  let repo: SqliteConversationRepository;

  beforeEach(async () => {
    db = createTestDb();
    repo = new SqliteConversationRepository(db);
    await repo.create(conversationFixture({ id: "conv-1", title: "工作区优化讨论", createdAt: "2026-07-22T00:00:00Z" }));
    await repo.create(conversationFixture({ id: "conv-2", title: "记忆搜索方案", createdAt: "2026-07-22T00:01:00Z" }));
    await repo.create(conversationFixture({ id: "conv-3", title: "50% 进度报告", createdAt: "2026-07-22T00:02:00Z" }));
    await repo.create(conversationFixture({ id: "conv-4", title: "已归档的工作区对话", status: "archived", archivedAt: "2026-07-22T01:00:00Z", createdAt: "2026-07-22T00:03:00Z" }));
  });

  afterEach(() => {
    db.close();
  });

  it("search 关键字按标题子串过滤", async () => {
    const { items } = await repo.listConversationsWithMeta("user-1", { search: "工作区" });
    expect(items.map(i => i.id)).toEqual(["conv-1"]);
  });

  it("search 不命中的归档对话不返回", async () => {
    // conv-4 标题含「工作区」但已归档——archived 排除规则优先
    const { items } = await repo.listConversationsWithMeta("user-1", { search: "已归档" });
    expect(items).toEqual([]);
  });

  it("search 中的 LIKE 通配符 % 被转义为字面量", async () => {
    // 「50%」若未转义会命中所有含「50」的标题；转义后仅精确命中 conv-3
    const { items } = await repo.listConversationsWithMeta("user-1", { search: "50%" });
    expect(items.map(i => i.id)).toEqual(["conv-3"]);
  });

  it("search 中的下划线被转义为字面量", async () => {
    await repo.create(conversationFixture({ id: "conv-5", title: "a_b 测试", createdAt: "2026-07-22T00:04:00Z" }));
    const { items } = await repo.listConversationsWithMeta("user-1", { search: "a_b" });
    expect(items.map(i => i.id)).toEqual(["conv-5"]);
  });

  it("search 空白字符串退化为不过滤", async () => {
    const { items } = await repo.listConversationsWithMeta("user-1", { search: "   " });
    expect(items.length).toBe(3);
  });

  it("search 与 limit/offset 组合", async () => {
    await repo.create(conversationFixture({ id: "conv-6", title: "工作区二期", createdAt: "2026-07-22T00:05:00Z" }));
    const page1 = await repo.listConversationsWithMeta("user-1", { search: "工作区", limit: 1, offset: 0 });
    const page2 = await repo.listConversationsWithMeta("user-1", { search: "工作区", limit: 1, offset: 1 });
    expect(page1.items.length).toBe(1);
    expect(page2.items.length).toBe(1);
    expect(page1.items[0].id).not.toBe(page2.items[0].id);
    // total = 满足过滤条件的总数（不含分页）
    expect(page1.total).toBe(2);
  });
});

describe("SqliteConversationRepository - 助理对话排序与分页（F20260918imas）", () => {
  let db: Database.Database;
  let repo: SqliteConversationRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteConversationRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it("F20260920imax：助理对话不沉底——与普通对话同列自然排序（置顶优先 + 最新活跃优先），前端按 kind 分组呈现", async () => {
    await repo.create(conversationFixture({ id: "conv-a", title: "微信助理 · x1", pinned: false, createdAt: "2026-07-22T00:04:00Z" }));
    await repo.create(conversationFixture({ id: "conv-n1", title: "普通对话", pinned: false, createdAt: "2026-07-22T00:01:00Z" }));
    await repo.create(conversationFixture({ id: "conv-n2", title: "置顶对话", pinned: true, createdAt: "2026-07-22T00:02:00Z" }));
    await repo.create(conversationFixture({ id: "conv-b", title: "飞书助理 · y2", pinned: true, createdAt: "2026-07-22T00:03:00Z" }));

    const { items, total } = await repo.listConversationsWithMeta("user-1");
    // 置顶优先（普通与助理平权），组内按 created_at DESC
    expect(items.map(i => i.id)).toEqual(["conv-b", "conv-n2", "conv-a", "conv-n1"]);
    expect(total).toBe(4);
  });

  it("分页跨页边界：limit 切页不丢不重（自然排序，助理不再被强制排尾）", async () => {
    await repo.create(conversationFixture({ id: "conv-n1", title: "普通一", createdAt: "2026-07-22T00:01:00Z" }));
    await repo.create(conversationFixture({ id: "conv-n2", title: "普通二", createdAt: "2026-07-22T00:02:00Z" }));
    await repo.create(conversationFixture({ id: "conv-a", title: "微信助理 · x1", createdAt: "2026-07-22T00:03:00Z" }));

    const page1 = await repo.listConversationsWithMeta("user-1", { limit: 2, offset: 0 });
    const page2 = await repo.listConversationsWithMeta("user-1", { limit: 2, offset: 2 });
    expect(page1.items.map(i => i.id)).toEqual(["conv-a", "conv-n2"]);
    expect(page2.items.map(i => i.id)).toEqual(["conv-n1"]);
    expect(page1.total).toBe(3);
  });
});

describe("SqliteConversationRepository - listConversationsWithMeta pinned 过滤（F20260922cgrp delta，检视严重 1）", () => {
  let db: Database.Database;
  let repo: SqliteConversationRepository;

  beforeEach(async () => {
    db = createTestDb();
    repo = new SqliteConversationRepository(db);
    await repo.create(conversationFixture({ id: "conv-p1", title: "置顶一", pinned: true, createdAt: "2026-07-22T00:01:00Z" }));
    await repo.create(conversationFixture({ id: "conv-n1", title: "普通一", pinned: false, createdAt: "2026-07-22T00:02:00Z" }));
    await repo.create(conversationFixture({ id: "conv-n2", title: "普通二", pinned: false, createdAt: "2026-07-22T00:03:00Z" }));
  });

  afterEach(() => {
    db.close();
  });

  it("pinned: false 排除置顶——items 与 total 口径一致（组头计数不再双重计数）", async () => {
    const { items, total } = await repo.listConversationsWithMeta("user-1", { pinned: false });
    expect(items.map(i => i.id)).toEqual(["conv-n2", "conv-n1"]);
    expect(total).toBe(2);
  });

  it("pinned: true 仅置顶", async () => {
    const { items, total } = await repo.listConversationsWithMeta("user-1", { pinned: true });
    expect(items.map(i => i.id)).toEqual(["conv-p1"]);
    expect(total).toBe(1);
  });

  it("缺省不过滤（含置顶）", async () => {
    const { total } = await repo.listConversationsWithMeta("user-1");
    expect(total).toBe(3);
  });
});

describe("updateKind（F20261119extsg：外部接入存量绑定单向升档）", () => {
  let db: Database.Database;
  let repo: SqliteConversationRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteConversationRepository(db);
  });

  afterEach(() => db.close());

  async function seed(id: string, kind: Conversation["kind"]): Promise<void> {
    await repo.create(conversationFixture({ id, kind }));
  }

  it("normal -> external 落库", async () => {
    await seed("conv-1", "normal");
    await repo.updateKind("conv-1", "external", "2026-11-19T00:00:00Z");
    expect((await repo.getById("conv-1"))?.kind).toBe("external");
  });

  it("已是 external 幂等（不抛错）", async () => {
    await seed("conv-1", "external");
    await expect(repo.updateKind("conv-1", "external", "2026-11-19T00:00:00Z")).resolves.toBeUndefined();
  });

  it("拒绝降档目标（kind != external 直接抛错）", async () => {
    await seed("conv-1", "external");
    await expect(repo.updateKind("conv-1", "normal" as never, "2026-11-19T00:00:00Z")).rejects.toThrow(/Unsupported kind promotion/);
    expect((await repo.getById("conv-1"))?.kind).toBe("external");
  });

  it("对话不存在 -> fail-closed 抛错", async () => {
    await expect(repo.updateKind("nonexistent", "external", "2026-11-19T00:00:00Z")).rejects.toThrow();
  });

  it("其他类别不会被静默改写", async () => {
    await seed("conv-1", "assistant");
    await expect(repo.updateKind("conv-1", "external", "2026-11-19T00:00:00Z")).rejects.toThrow();
    expect((await repo.getById("conv-1"))?.kind).toBe("assistant");
  });
});
