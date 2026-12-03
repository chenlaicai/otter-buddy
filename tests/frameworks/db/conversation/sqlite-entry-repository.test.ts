import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { initSchema } from "@frameworks/db/schema";
import { SqliteEntryRepository } from "@frameworks/db/conversation/sqlite-entry-repository";
import { SqliteInvokeRepository } from "@frameworks/db/conversation/sqlite-invoke-repository";
import type { Entry } from "@entities/conversation/entry";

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
    VALUES (?, 'test-otter', 'assistant', '2026-09-10T00:00:00Z')
  `).run(id);
}

/** 插入 conversation 记录 */
function insertConversation(db: Database.Database, id: string): void {
  db.prepare(`
    INSERT INTO conversations (id, title, status, created_at, updated_at)
    VALUES (?, '测试对话', 'active', '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z')
  `).run(id);
}

/** 构造测试用 Entry 实体 */
function entryFixture(overrides: Partial<Entry> = {}): Entry {
  const id = overrides.id ?? "entry-1";
  return {
    id,
    conversationId: "conv-1",
    sequenceNum: 1,
    entryType: "speak",
    senderType: "otter",
    senderId: "otter-1",
    body: "你好，我是獭",
    invokeId: null,
    yieldTargets: null,
    status: "completed",
    source: "web",
    metadata: null,
    senderName: "测试獭",
    contextTokens: null,
    contextTokensMax: null,
    createdAt: "2026-09-10T00:01:00Z",
    completedAt: "2026-09-10T00:01:00Z",
    ...overrides,
  };
}

/** 插入 attachments + entry_attachments 种子（delta 回修：真 sqlite 投影断言） */
function insertAttachment(db: Database.Database, attId: string, entryId: string, seq: number): void {
  db.prepare(`
    INSERT INTO attachments (id, sha256, file_path, original_name, mime_type, kind, size_bytes, width, height, caption, uploader_id)
    VALUES (?, ?, ?, ?, ?, 'image', 123, 800, 600, NULL, 'user-1')
  `).run(attId, `sha-${attId}`, `/tmp/${attId}.png`, `${attId}.png`, "image/png");
  db.prepare(`
    INSERT INTO entry_attachments (entry_id, attachment_id, sequence_num)
    VALUES (?, ?, ?)
  `).run(entryId, attId, seq);
}

/** 创建测试用 invoke */
async function createTestInvoke(repo: SqliteInvokeRepository, id: string): Promise<void> {
  return repo.createInvoke({
    id,
    conversationId: "conv-1",
    otterId: "otter-1",
    status: "running",
    triggerEntryId: null,
    talkingStonePassedTo: null,
    startedAt: "2026-09-10T00:01:00Z",
    endedAt: null,
    toolCallCount: 0,
    tokenUsageInput: null,
    tokenUsageOutput: null,
    tokenUsageCacheRead: null,
    tokenUsageCacheWrite: null, ctxWindowUsed: null,
    pid: null,
    metadata: null,
  });
}

describe("SqliteEntryRepository - 条目基础操作", () => {
  let db: Database.Database;
  let repo: SqliteEntryRepository;
  let invokeRepo: SqliteInvokeRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteEntryRepository(db);
    invokeRepo = new SqliteInvokeRepository(db);
    insertOtter(db, "otter-1");
    insertConversation(db, "conv-1");
  });

  afterEach(() => {
    db.close();
  });

  describe("createEntry", () => {
    it("should create a speak entry", async () => {
      const entry = entryFixture();
      await repo.createEntry(entry);

      const loaded = await repo.getEntryById("entry-1");
      expect(loaded).not.toBeNull();
      expect(loaded!.entryType).toBe("speak");
      expect(loaded!.body).toBe("你好，我是獭");
      expect(loaded!.status).toBe("completed");
    });

    it("should create an invoke_start entry", async () => {
      await createTestInvoke(invokeRepo, "invoke-1");
      const entry = entryFixture({
        id: "invoke-start-1",
        entryType: "invoke_start",
        senderType: null,
        senderId: null,
        body: "🦦 测试獭开始行动～",
        invokeId: "invoke-1",
      });
      await repo.createEntry(entry);

      const loaded = await repo.getEntryById("invoke-start-1");
      expect(loaded).not.toBeNull();
      expect(loaded!.entryType).toBe("invoke_start");
      expect(loaded!.body).toBe("🦦 测试獭开始行动～");
    });

    it("should create a yield entry", async () => {
      await createTestInvoke(invokeRepo, "invoke-1");
      const entry = entryFixture({
        id: "yield-1",
        entryType: "yield",
        senderType: null,
        senderId: null,
        body: "→ 交给 测试獭",
        invokeId: "invoke-1",
        yieldTargets: ["otter-1"],
      });
      await repo.createEntry(entry);

      const loaded = await repo.getEntryById("yield-1");
      expect(loaded).not.toBeNull();
      expect(loaded!.entryType).toBe("yield");
      expect(loaded!.yieldTargets).toEqual(["otter-1"]);
    });
  });

  describe("getEntries", () => {
    it("读时投影 senderOtterType：历史大獭不在名册也能带出 big", async () => {
      db.prepare("UPDATE otters SET id = 'history-big', type = 'big' WHERE id = 'otter-1'").run();
      await repo.createEntry(entryFixture({ senderId: 'history-big' }));
      const entries = await repo.getEntries('conv-1');
      expect(entries[0]?.senderOtterType).toBe('big');
    });

    it("should get entries by conversation", async () => {
      await repo.createEntry(entryFixture({ id: "entry-1", sequenceNum: 1 }));
      await repo.createEntry(entryFixture({ id: "entry-2", sequenceNum: 2 }));
      await repo.createEntry(entryFixture({ id: "entry-3", sequenceNum: 3 }));

      const entries = await repo.getEntries("conv-1");
      expect(entries.length).toBe(3);
      expect(entries[0].sequenceNum).toBe(3); // DESC order
    });

    it("should filter by entry type", async () => {
      await repo.createEntry(entryFixture({ id: "entry-1", entryType: "speak", sequenceNum: 1 }));
      await repo.createEntry(entryFixture({ id: "entry-2", entryType: "user", sequenceNum: 2, senderType: "user", senderId: "user-1" }));
      await repo.createEntry(entryFixture({ id: "entry-3", entryType: "speak", sequenceNum: 3 }));

      const speakEntries = await repo.getEntries("conv-1", { entryType: "speak" });
      expect(speakEntries.length).toBe(2);
      expect(speakEntries.every(e => e.entryType === "speak")).toBe(true);
    });

    it("should filter by status", async () => {
      await repo.createEntry(entryFixture({ id: "entry-1", status: "completed", sequenceNum: 1 }));
      await repo.createEntry(entryFixture({ id: "entry-2", status: "streaming", sequenceNum: 2 }));

      const completed = await repo.getEntries("conv-1", { status: "completed" });
      expect(completed.length).toBe(1);
      expect(completed[0].status).toBe("completed");
    });
  });

  describe("getFirstSystemEntrySince（#1510 锚点按时间回查）", () => {
    it("按 senderName + since 返回最早一条 system entry，不受其后条目数量影响", async () => {
      await repo.createEntry(entryFixture({
        id: "anchor-old", entryType: "system", senderType: "system", senderId: null,
        senderName: "scheduler:每日补丁清单回看", createdAt: "2026-10-22T00:00:01.000Z", sequenceNum: 1,
      }));
      // 锚点后塞 60 条更新 system entry（不同 senderName）——旧实现对账用最近 50 条必漏此锚点
      for (let i = 0; i < 60; i++) {
        await repo.createEntry(entryFixture({
          id: `other-${i}`, entryType: "system", senderType: "system", senderId: null,
          senderName: "scheduler:其他任务", createdAt: `2026-11-15T00:00:${String(i).padStart(2, "0")}.000Z`,
          sequenceNum: 2 + i,
        }));
      }

      const anchor = await repo.getFirstSystemEntrySince(
        "conv-1", "scheduler:每日补丁清单回看", "2026-10-22T00:00:00.000Z",
      );
      expect(anchor?.id).toBe("anchor-old");
    });

    it("ASC 取最早：同 senderName 短窗多锚点时不串锚", async () => {
      await repo.createEntry(entryFixture({
        id: "anchor-1st", entryType: "system", senderType: "system", senderId: null,
        senderName: "scheduler:每日补丁清单回看", createdAt: "2026-10-22T00:00:01.000Z", sequenceNum: 1,
      }));
      await repo.createEntry(entryFixture({
        id: "anchor-2nd", entryType: "system", senderType: "system", senderId: null,
        senderName: "scheduler:每日补丁清单回看", createdAt: "2026-10-22T00:03:00.000Z", sequenceNum: 2,
      }));

      const anchor = await repo.getFirstSystemEntrySince(
        "conv-1", "scheduler:每日补丁清单回看", "2026-10-22T00:00:00.000Z",
      );
      expect(anchor?.id).toBe("anchor-1st");
    });

    it("since 之后不存在时返回 null", async () => {
      const anchor = await repo.getFirstSystemEntrySince(
        "conv-1", "scheduler:每日补丁清单回看", "2026-10-22T00:00:00.000Z",
      );
      expect(anchor).toBeNull();
    });
  });

  describe("updateEntryStatus", () => {
    it("should update entry status", async () => {
      await repo.createEntry(entryFixture({ id: "entry-1", status: "streaming" }));
      await repo.updateEntryStatus("entry-1", "completed", "2026-09-10T00:02:00Z");

      const loaded = await repo.getEntryById("entry-1");
      expect(loaded!.status).toBe("completed");
      expect(loaded!.completedAt).toBe("2026-09-10T00:02:00Z");
    });

    it("#1403：不存在的 ID 抛错（changes=0 不静默成功，含/不含 completedAt 两形态）", async () => {
      await expect(repo.updateEntryStatus("entry-nonexistent", "completed"))
        .rejects.toThrow(/entry 不存在/);
      await expect(repo.updateEntryStatus("entry-nonexistent", "completed", "2026-09-10T00:02:00Z"))
        .rejects.toThrow(/entry 不存在/);
    });
  });

  describe("updateEntryBody", () => {
    it("should update entry body and FTS", async () => {
      await repo.createEntry(entryFixture({ id: "entry-1", body: "原始内容" }));
      await repo.updateEntryBody("entry-1", "新内容");

      const loaded = await repo.getEntryById("entry-1");
      expect(loaded!.body).toBe("新内容");

      const searchResults = await repo.searchEntries("conv-1", "新内容");
      expect(searchResults.length).toBe(1);
      expect(searchResults[0].id).toBe("entry-1");
    });
  });

  describe("searchEntries", () => {
    it("should search entries by body", async () => {
      await repo.createEntry(entryFixture({ id: "entry-1", body: "这是一个测试消息" }));
      await repo.createEntry(entryFixture({ id: "entry-2", body: "另一个消息", sequenceNum: 2 }));

      // trigram 分词需要 ≥3 字符的查询词
      const results = await repo.searchEntries("conv-1", "这是一个");
      expect(results.length).toBe(1);
      expect(results[0].body).toBe("这是一个测试消息");
    });
  });

  describe("getMaxSequenceNum", () => {
    it("should return max sequence number", async () => {
      await repo.createEntry(entryFixture({ id: "entry-1", sequenceNum: 5 }));
      await repo.createEntry(entryFixture({ id: "entry-2", sequenceNum: 10 }));

      const maxSeq = await repo.getMaxSequenceNum("conv-1");
      expect(maxSeq).toBe(10);
    });

    it("should return 0 for empty conversation", async () => {
      const maxSeq = await repo.getMaxSequenceNum("conv-empty");
      expect(maxSeq).toBe(0);
    });
  });
});

describe("SqliteEntryRepository - 附件投影（F20260913ctlv delta 回修：真 sqlite，堵 mock 盲区）", () => {
  let db: Database.Database;
  let repo: SqliteEntryRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteEntryRepository(db);
    insertOtter(db, "otter-1");
    insertConversation(db, "conv-1");
  });

  afterEach(() => {
    db.close();
  });

  it("getEntryById 投影含真实附件 id/mimeType/width/height（非占位空值）", async () => {
    // 落一条 user entry + 两个附件关联
    await repo.createEntry(entryFixture({ id: "entry-att", entryType: "user", senderType: "user", senderId: "user-1" }));
    insertAttachment(db, "att-real-1", "entry-att", 0);
    insertAttachment(db, "att-real-2", "entry-att", 1);

    const entry = await repo.getEntryById("entry-att");
    expect(entry).not.toBeNull();
    expect(entry!.attachments).toHaveLength(2);
    // 核心断言：投影真值（回修前 id:""/mimeType:""/width:null 占位 → 破图 404）
    expect(entry!.attachments![0]!.id).toBe("att-real-1");
    expect(entry!.attachments![0]!.mimeType).toBe("image/png");
    expect(entry!.attachments![0]!.width).toBe(800);
    expect(entry!.attachments![0]!.height).toBe(600);
    expect(entry!.attachments![0]!.originalName).toBe("att-real-1.png");
    expect(entry!.attachments![0]!.sizeBytes).toBe(123);
    // 按挂载序排列
    expect(entry!.attachments![1]!.id).toBe("att-real-2");
  });

  it("getEntries 批量路径投影同真值（历史端点数据源）", async () => {
    await repo.createEntry(entryFixture({ id: "entry-att2", entryType: "user", senderType: "user", senderId: "user-1" }));
    insertAttachment(db, "att-real-3", "entry-att2", 0);

    const entries = await repo.getEntries("conv-1", { limit: 50 });
    const withAtt = entries.find(e => e.id === "entry-att2");
    expect(withAtt?.attachments).toHaveLength(1);
    expect(withAtt!.attachments![0]!.id).toBe("att-real-3");
    expect(withAtt!.attachments![0]!.mimeType).toBe("image/png");
    expect(withAtt!.attachments![0]!.width).toBe(800);
  });

  it("无附件条目 attachments 字段不携带（undefined 而非空数组）", async () => {
    await repo.createEntry(entryFixture({ id: "entry-plain" }));
    const entry = await repo.getEntryById("entry-plain");
    expect(entry!.attachments).toBeUndefined();
  });
});


describe("getSelfYieldDecisionEntries（#530 专用决定性记录查询，F20261026ctbg）", () => {
  let db: Database.Database;
  let repo: SqliteEntryRepository;
  let invokeRepo: SqliteInvokeRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteEntryRepository(db);
    invokeRepo = new SqliteInvokeRepository(db);
    insertOtter(db, "otter-1");
    insertOtter(db, "otter-2");
    insertConversation(db, "conv-1");
  });
  afterEach(() => { db.close(); });

  /** 生产形态 seed：yield 条目 senderId 恒 null（send-entry.ts 写入形态），归属走 invoke 行 */
  async function seedYield(id: string, seq: number, invokeId: string, yieldTargets: string[], invokeOwner: string, conversationId = "conv-1"): Promise<void> {
    await invokeRepo.createInvoke({
      id: invokeId, conversationId, otterId: invokeOwner, status: "completed",
      triggerEntryId: null, talkingStonePassedTo: null,
      startedAt: "2026-09-10T00:01:00Z", endedAt: "2026-09-10T00:02:00Z",
      toolCallCount: 0, tokenUsageInput: null, tokenUsageOutput: null, tokenUsageCacheRead: null, tokenUsageCacheWrite: null, ctxWindowUsed: null,
      pid: null, metadata: null,
    });
    await repo.createEntry(entryFixture({
      id, conversationId, sequenceNum: seq, entryType: "yield", senderType: null, senderId: null,
      body: "", invokeId, yieldTargets,
    }));
  }

  it("生产形态（senderId=null，归属在 invoke 行）：自己 to≠self 的 yield 必须被返回（介入类①证据不能丢）", async () => {
    // otter-1 自己 yield 给 otter-2（to≠self）——修复前 sender_id = ? 恒不命中会丢掉这行 → 计数虚高误 abort
    await seedYield("ey-3", 3, "inv-3", ["otter-2"], "otter-1");
    await seedYield("ey-cur", 500, "inv-current", ["otter-1"], "otter-1");
    const result = await repo.getSelfYieldDecisionEntries("conv-1", "otter-1", "ey-cur", 4);
    expect(result.map(e => e.id)).toContain("ey-3");
  });

  it("自己 self-yield 的 yield 返回（计数证据）", async () => {
    await seedYield("ey-1", 1, "inv-1", ["otter-1"], "otter-1");
    await seedYield("ey-2", 2, "inv-2", ["otter-1"], "otter-1");
    await seedYield("ey-cur", 500, "inv-current", ["otter-1"], "otter-1");
    const result = await repo.getSelfYieldDecisionEntries("conv-1", "otter-1", "ey-cur", 4);
    expect(result.map(e => e.id)).toEqual(["ey-2", "ey-1"]);
  });

  it("外部 yield 指向该獭返回；不相关外部 yield 与透明条目（speak/invoke_end）不占窗口", async () => {
    await seedYield("ey-ext-in", 1, "inv-a", ["otter-1"], "otter-2");   // 外部指向我 → 决定性
    await seedYield("ey-ext-out", 2, "inv-b", ["otter-2"], "otter-2");  // 外部与我无关 → 透明
    await repo.createEntry(entryFixture({ id: "sp-1", sequenceNum: 3, entryType: "speak", senderType: "otter", senderId: "otter-2", body: "hi", invokeId: null }));
    await seedYield("ey-cur", 500, "inv-current", ["otter-1"], "otter-1");
    const result = await repo.getSelfYieldDecisionEntries("conv-1", "otter-1", "ey-cur", 4);
    expect(result.map(e => e.id)).toEqual(["ey-ext-in"]);
  });

  it("同一 invoke 的先前交棒计入；当前与之后的交棒排除", async () => {
    await invokeRepo.createInvoke({
      id: "inv-current", conversationId: "conv-1", otterId: "otter-1", status: "running",
      triggerEntryId: null, talkingStonePassedTo: null,
      startedAt: "2026-09-10T00:01:00Z", endedAt: null,
      toolCallCount: 0, tokenUsageInput: null, tokenUsageOutput: null, tokenUsageCacheRead: null, tokenUsageCacheWrite: null, ctxWindowUsed: null,
      pid: null, metadata: null,
    });
    await repo.createEntry(entryFixture({
      id: "ey-cur", sequenceNum: 5, entryType: "yield", senderType: null, senderId: null,
      body: "", invokeId: "inv-current", yieldTargets: ["otter-1"],
    }));
    await seedYield("ey-old", 4, "inv-old", ["otter-1"], "otter-1");
    await repo.createEntry(entryFixture({ id: "ey-same", sequenceNum: 3, entryType: "yield", senderType: null, senderId: null, invokeId: "inv-current", yieldTargets: ["otter-1"] }));
    await repo.createEntry(entryFixture({ id: "ey-later", sequenceNum: 6, entryType: "yield", senderType: null, senderId: null, invokeId: "inv-current", yieldTargets: ["otter-2"] }));
    const result = await repo.getSelfYieldDecisionEntries("conv-1", "otter-1", "ey-cur", 4);
    expect(result.map(e => e.id)).toEqual(["ey-old", "ey-same"]);
  });

  it("同一海獭的另一会话自投不计入，另一会话的条目也不能当本会话的扫描边界", async () => {
    insertConversation(db, "conv-2");
    await seedYield("ey-own", 1, "inv-own", ["otter-1"], "otter-1");
    await seedYield("ey-foreign", 2, "inv-foreign", ["otter-1"], "otter-1", "conv-2");
    await seedYield("ey-cur", 3, "inv-current", ["otter-1"], "otter-1");
    expect((await repo.getSelfYieldDecisionEntries("conv-1", "otter-1", "ey-cur", 4)).map(e => e.id)).toEqual(["ey-own"]);
    expect(await repo.getSelfYieldDecisionEntries("conv-1", "otter-1", "ey-foreign", 4)).toEqual([]);
  });

  it("超过 100 条透明条目后，4 条旧 self-yield 仍全部命中（窗口盲区修复的核心断言）", async () => {
    for (let i = 0; i < 120; i++) {
      await repo.createEntry(entryFixture({
        id: `noise-${i}`, sequenceNum: 100 + i, entryType: i % 2 ? "speak" : "invoke_end",
        senderType: "otter", senderId: "otter-2", body: "noise", invokeId: null,
      }));
    }
    for (let i = 0; i < 4; i++) {
      await seedYield(`ey-self-${i}`, 10 + i, `inv-s${i}`, ["otter-1"], "otter-1");
    }
    await seedYield("ey-cur", 500, "inv-current", ["otter-1"], "otter-1");
    const result = await repo.getSelfYieldDecisionEntries("conv-1", "otter-1", "ey-cur", 4);
    expect(result).toHaveLength(4);
    expect(result.every(e => e.id.startsWith("ey-self-"))).toBe(true);
  });
});
