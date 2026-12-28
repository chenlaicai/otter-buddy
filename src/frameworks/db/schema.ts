/* eslint-disable max-lines -- 合并 main 分支 healing events 表定义后行数增加 */
import type Database from "better-sqlite3";
import type { Logger } from "@usecases/ports/logger";
import { hashEntryProjectionContent } from "@usecases/memory/entry-projection-policy";

/**
 * 初始化全部 Schema（幂等，可重复调用）。
 * 所有 CREATE 使用 IF NOT EXISTS，单事务内执行。
 * 存量库补列例外：引入新列时可在建表块之后用「每列独立 try/catch 的 ALTER」幂等补列（先例：
 * introduced_by_pr / bound_issue / bound_at）——但索引/约束不得写在建表块内：存量库
 * IF NOT EXISTS no-op 后列尚不存在，会抛 no such column（事故教训），
 * 必须排在全部补列之后（同款约束见 migration.ts）。
 *
 * 后本函数承担双职责：新库建全表 + 老库补缺失表（bootstrap 无条件执行）。
 * ⚠️ 由此产生的约束：破坏性 schema 变更（改列类型/删列）不能只改这里的 CREATE——
 * 老库表已存在不会重建，必须同时在 migration.ts 写补丁。表级漏登的强制力由
 * tests/frameworks/db/migration-equivalence.guard.test.ts 守卫，此处约定只是人类提示。
 *
 * ⚠️ 时间戳双轨声明：
 * 本 schema 多处使用 `DEFAULT (datetime('now'))` 作为兜底默认值，但实际写入路径
 * 全部走 JS 侧 `new Date().toISOString()`（UTC 带 Z 后缀）。两者的区别：
 * - JS ISO 写入：`2026-09-20T14:00:00.000Z`（带 Z，前端 `new Date()` 解析为 UTC 正确偏移）
 * - DB DEFAULT：`2026-09-20 14:00:00`（无 Z，前端 `new Date()` 会误当本地时间解析，产生 8h 偏移）
 * 当前无路径依赖 DB DEFAULT，但若未来有代码路径依赖它写入，会产生无 Z 的 UTC 串，
 * 前端 new Date() 会误当本地时间。此处留注作为地雷标注，不改 schema 行为。
 */
// eslint-disable-next-line max-statements -- 多表初始化，语句数由表数量决定
export function initSchema(db: Database.Database, logger?: Logger): void {
  const startTime = Date.now();
  /** 执行前表快照——老库升级时差集日志可作为「补建发生」的可观测证据 */
  const tablesBefore = listTableNames(db);
  db.exec("BEGIN");

  try {
    createConversationTables(db);
    createMemoryTables(db);
    /** 夜间审视治量结构（幂等键 + 失败区间 + 连败计数）。
     *  新表只写 schema.ts 一处（bootstrap 无条件幂等 initSchema，老库自动补建）。 */
    createConsolidationStateTable(db);
    createTerminologyTables(db);
    createConversationInfoTables(db);
    createUnfurlCacheTable(db);
    createOtterTables(db);
    createParticipantTables(db);
    createAgentSessionsTable(db);
    createSettingsTable(db);
    createOtterContextTable(db);
    createDocumentTables(db);
    createScheduledTaskTables(db);
    createConnectionTables(db);
    createHealingEventTables(db);
    createUserReadStateTable(db);
    createHealthSnapshotsTable(db);
    createSignalsTable(db);
    createSignalEventsTable(db);
    /** matters 表（待办——per-conversation 承诺台账）。
     * 同构 signal_events但语义不同（持续工作单元 ≠ 瞬时信号），
     * 不复用。字段/索引严格按 字段表。 */
    createMattersTable(db);
    /** 派工台账正式表（本 PR 核心）。dispatch_attempts 与
     * restart_pending_resumes 随 main 批次（/ctlv）退役。 */
    createDispatchRecordsTable(db);
    createAttachmentTables(db);
    createPaperTradingTables(db);
    createInvokeTables(db);
    createEntryTables(db);
    createEntryFtsTable(db);
    createProjectionOutboxTable(db);
    /** 重启自动恢复队列重建（8/28 同名机制被 误删，
     *  invoke 模型重映射——invoke_id 为 PK 锚点）。schema.ts 单点登记
     * （模式：bootstrap 无条件幂等 initSchema，老库自动补建）。 */
    createRestartPendingResumesTable(db);
    /** 三麻：牌局元数据 + 逐帧快照（断线恢复/复盘/哈希链）。新表走 幂等补建 */
    createMahjongTables(db);
    /** connector 设备注册——devices（配对身份）+
     *  online_sessions（执行授权会话，总闸唯一事实源；每 device 至多一 online 行的
     * partial unique index 库层兜底）+ pairing_codes（一次性配对码）。新表走 幂等补建 */
    createConnectorRegistryTables(db);
    /** 中枢侧远程动作请求登记（五态投影，恢复摘要数据源） */
    createRemoteActionRequestsTable(db);
    /** 工作账本投影（work_items / work_item_traces / conversation_active_work）。
     *  独立工作 ≠ conversation 的成本归集单位——详见特性文档「核心数据结构」；
     * 新表走 幂等补建模式（bootstrap 无条件 initSchema，老库自动补建）。 */
    createWorkLedgerTables(db);

    db.exec("COMMIT");

    // 记录 Schema 初始化完成日志
    if (logger) {
      const duration = Date.now() - startTime;
      // 42 regular tables + 5 virtual tables (FTS/vec) = 47 total → +2 mahjong = 49 total
      // (含多模态 attachments 2表 + PR4 paper trading 9表 + dispatch_records + matters + mahjong 2表)
      // +3 work ledger 表 = 52 total
      logger.info('Schema initialized', {
        duration,
        tables: 53,
      });
      /** 补建差集——新库差集=全部表（与现状等价）；老库无缺表时差集为空不打扰 */
      const created = listTableNames(db).filter(t => !tablesBefore.includes(t));
      if (created.length > 0) {
        logger.info(`Schema init: ${created.length} tables created on existing database`, { created });
      }
    }
  } catch (error) {
    db.exec("ROLLBACK");

    // 记录 Schema 初始化失败日志
    if (logger) {
      logger.error('Schema initialization failed', error instanceof Error ? error : undefined);
    }

    throw error;
  }
}

/** sqlite_master 表名清单（type='table'）。守卫测试与差集日志共用。 */
function listTableNames(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>).map(r => r.name);
}

/** 三麻牌局比赛元数据 + 逐帧快照（哈希链：prev_hash→hash 防篡改，断线从最新帧恢复） */
function createMahjongTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mahjong_games (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      seed TEXT NOT NULL,
      status TEXT NOT NULL,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mahjong_frames (
      game_id TEXT NOT NULL REFERENCES mahjong_games(id),
      seq INTEGER NOT NULL,
      action_json TEXT,
      state_json TEXT NOT NULL,
      prev_hash TEXT,
      hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (game_id, seq)
    );
  `);
}

/** 对话上下文：conversations + messages + message_events + conversation_otters */
function createConversationTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      summary TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'normal',
      workspace_dir TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      archived_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_conversations_status ON conversations(status);

    CREATE TABLE IF NOT EXISTS conversation_runtime_routes (
      conversation_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL CHECK (mode = 'room'),
      epoch INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    );
  `);
  // 对话绑定移除（统一注册制）：存量库 DROP current_machine_id 列（幂等——新库建表
  // 已无该列，ALTER 抛错忽略；存量对话绑定语义由动作级 machine 显式参数取代）
  try {
    db.exec(`ALTER TABLE conversations DROP COLUMN current_machine_id`);
  } catch {
    // 列不存在（新库/已迁移），忽略
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_otters (
      conversation_id TEXT NOT NULL,
      otter_id TEXT NOT NULL,
      joined_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (conversation_id, otter_id),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id),
      FOREIGN KEY (otter_id) REFERENCES otters(id)
    );

    CREATE INDEX IF NOT EXISTS idx_conversation_otters_otter_id ON conversation_otters(otter_id);
  `);
}


/** 记忆上下文：memory_entries + memory_weights + FTS5 + vec0 */
/* eslint-disable max-lines-per-function -- 加入 embedding_meta 后表增多 */
function createMemoryTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_entries (
      id TEXT PRIMARY KEY,
      layer TEXT NOT NULL,
      content_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_table TEXT NOT NULL,
      conversation_id TEXT,
      granularity TEXT NOT NULL DEFAULT 'fine',
      content TEXT NOT NULL,
      metadata TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      generation INTEGER NOT NULL DEFAULT 1,
      content_hash TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    );

    CREATE INDEX IF NOT EXISTS idx_memory_entries_layer ON memory_entries(layer);
    CREATE INDEX IF NOT EXISTS idx_memory_entries_content_type ON memory_entries(content_type);
    CREATE INDEX IF NOT EXISTS idx_memory_entries_conversation_id ON memory_entries(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_memory_entries_source ON memory_entries(source_table, source_id);
    CREATE INDEX IF NOT EXISTS idx_memory_entries_created_at ON memory_entries(created_at);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_weights (
      memory_entry_id TEXT PRIMARY KEY,
      retrieval_count INTEGER NOT NULL DEFAULT 0,
      last_retrieved_at TEXT,
      user_flagged INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (memory_entry_id) REFERENCES memory_entries(id)
    );
  `);

  // jieba 分词表，支持中文短查询
  // F370: memory_fts (trigram) 只写不查，已移除——旧库残留表无害，不主动 DROP
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts_jieba USING fts5(
      memory_entry_id UNINDEXED,
      content
    );
  `);

  /** vec0 虚拟表：sqlite-vec 不可用时跳过（降级模式） */
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_vec USING vec0(
        memory_entry_id TEXT PRIMARY KEY,
        embedding FLOAT[1024]
      );
    `);
  } catch {
    // eslint-disable-next-line no-console -- schema 初始化不能依赖 frameworks/logger
    console.warn("sqlite-vec extension not available, falling back to FTS5-only search");
  }

  // Embedding 版本锚（key-value 结构）
  // 记录当前 memory_vec 中向量是用哪个 modelId/modelRev/dim 生成的，
  // bootstrap 时校验，不一致则降级为纯 FTS（避免新查询与旧向量混跑导致召回静默变差）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS embedding_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // 检索埋点——search_memory 真实调用记录。
  // 评估基线数据源：查询 + top 命中 + 对话上下文快照（标注者还原意图用）。
  // 上下文与 top ID 用 JSON 存 TEXT（一次性评估流程，不做关系型拆表）。
  // 只增不删（评估期结束后可整表 DROP）。无 FK——埋点是旁路观测，不与主数据耦合。
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_query_logs (
      id TEXT PRIMARY KEY,
      query TEXT NOT NULL,
      query_hash TEXT NOT NULL DEFAULT '',
      query_length INTEGER NOT NULL DEFAULT 0,
      log_mode TEXT NOT NULL DEFAULT 'metadata-only',
      conversation_id TEXT NOT NULL,
      caller_id TEXT,
      detail_level TEXT,
      library TEXT,
      limit_count INTEGER,
      top_entry_ids TEXT NOT NULL,
      total INTEGER NOT NULL,
      context_messages TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_search_query_logs_created
      ON search_query_logs (created_at);
  `);

  // 存量库迁移——埋点隐私边界三列（每列独立 try/catch 幂等，同 healing_events 模式）
  try {
    db.exec(`ALTER TABLE search_query_logs ADD COLUMN query_hash TEXT NOT NULL DEFAULT ''`);
  } catch {
    // 列已存在，忽略
  }
  try {
    db.exec(`ALTER TABLE search_query_logs ADD COLUMN query_length INTEGER NOT NULL DEFAULT 0`);
  } catch {
    // 列已存在，忽略
  }
  try {
    db.exec(`ALTER TABLE search_query_logs ADD COLUMN log_mode TEXT NOT NULL DEFAULT 'metadata-only'`);
  } catch {
    // 列已存在，忽略
  }
  // 新索引须在补列之后建：老库表存在但无 log_mode 列时，template 内建索引会因
  // 未知列整块 exec 失败（迁移测试实证）。conversation_id 索引服务按对话删除
  // （合规清除），(log_mode, created_at) 服务 redacted 有限保留期清理。
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_search_query_logs_conversation ON search_query_logs (conversation_id)`);
  } catch {
    // 已存在（或表刚建时已含同名列），忽略
  }
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_search_query_logs_mode_created ON search_query_logs (log_mode, created_at)`);
  } catch {
    // 已存在，忽略
  }

  // embedding 失败重试队列。
  // store-memory.ts 的 fire-and-forget embedding 失败后入队，
  // 由 EmbeddingRetryWorker tick 消费（指数退避），3 次失败转 dead-letter。
  // content 不冗余存储——retry worker 用 JOIN memory_entries 获取（entry content 不可变）。
  // 清理走手动 DELETE（在 deleteBySource/replaceEntryBySource 等），不依赖 FK CASCADE。
  db.exec(`
    CREATE TABLE IF NOT EXISTS embedding_tasks (
      entry_id TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_attempt_at TEXT,
      next_retry_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dead')),
      created_at TEXT NOT NULL,
      -- F20261105embqg：优先级（0=活消息 1=默认 2=全量重算）——claim 按此序消费，
      -- 积压泄洪期间活消息不被存量重算堵死（当日实锤：7300+ 条积压期间活消息入库延迟达 tick 周期）
      priority INTEGER NOT NULL DEFAULT 1,
      generation INTEGER NOT NULL DEFAULT 1,
      content_hash TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_embedding_tasks_status_retry
      ON embedding_tasks (status, next_retry_at);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_vec_generations (
      entry_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  ensureMemoryEmbeddingGenerations(db);

  // 记忆关系层——memory_entries 之间的有向关系边。
  // 把 flat 数据变成可声明、可遍历的记忆图，让 LLM 拼证据链/因果链/发展链。
  // 无 direction 字段——relates-to 查询层自动双向（from OR to），其余单向。
  // 不依赖 FK CASCADE（与 embedding_tasks 一致），清理走 deleteBySource 内手动 DELETE。
  //      文档 chunk entry（fine 粒度）sync 时 replaceEntriesBySource 删旧建新，
  // 所以 限制 link_memory 只能对 coarse entry 建边（CreateEdge use case 校验）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_edges (
      id TEXT PRIMARY KEY,
      from_entry_id TEXT NOT NULL,
      to_entry_id TEXT NOT NULL,
      edge_type TEXT NOT NULL CHECK (edge_type IN ('produced','references','supersedes','relates-to')),
      metadata TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by TEXT,
      CHECK (from_entry_id != to_entry_id),
      FOREIGN KEY (from_entry_id) REFERENCES memory_entries(id),
      FOREIGN KEY (to_entry_id) REFERENCES memory_entries(id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_edges_unique
      ON memory_edges(from_entry_id, to_entry_id, edge_type);
    CREATE INDEX IF NOT EXISTS idx_memory_edges_from ON memory_edges(from_entry_id, edge_type);
    CREATE INDEX IF NOT EXISTS idx_memory_edges_to ON memory_edges(to_entry_id, edge_type);
  `);
}

/** 加法升级并绑定既有任务与向量；已带代际的任务不得在重启时被重绑到另一代。 */
function ensureMemoryEmbeddingGenerations(db: Database.Database): void {
  try {
    db.exec("ALTER TABLE memory_entries ADD COLUMN generation INTEGER NOT NULL DEFAULT 1");
  } catch {
    // 列已存在。
  }
  try {
    db.exec("ALTER TABLE memory_entries ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''");
  } catch {
    // 列已存在。
  }
  try {
    db.exec("ALTER TABLE embedding_tasks ADD COLUMN generation INTEGER NOT NULL DEFAULT 1");
  } catch {
    // 列已存在。
  }
  try {
    db.exec("ALTER TABLE embedding_tasks ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''");
  } catch {
    // 列已存在。
  }

  const entries = db.prepare("SELECT id, content FROM memory_entries WHERE content_hash = ''")
    .all() as Array<{ id: string; content: string }>;
  const updateEntry = db.prepare("UPDATE memory_entries SET generation = 1, content_hash = ? WHERE id = ? AND content_hash = ''");
  for (const entry of entries) {
    updateEntry.run(hashEntryProjectionContent(entry.content), entry.id);
  }
  db.exec(`
    UPDATE embedding_tasks
    SET generation = (SELECT generation FROM memory_entries WHERE memory_entries.id = embedding_tasks.entry_id),
        content_hash = (SELECT content_hash FROM memory_entries WHERE memory_entries.id = embedding_tasks.entry_id)
    WHERE content_hash = ''
      AND EXISTS (SELECT 1 FROM memory_entries WHERE memory_entries.id = embedding_tasks.entry_id)
  `);
  const hasVec = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_vec'").get();
  if (hasVec) {
    db.exec(`
      INSERT OR IGNORE INTO memory_vec_generations (entry_id, generation, content_hash, updated_at)
      SELECT memory_entries.id, memory_entries.generation, memory_entries.content_hash, datetime('now')
      FROM memory_vec JOIN memory_entries ON memory_entries.id = memory_vec.memory_entry_id
    `);
  }
}

/** 夜间审视治量结构（otter-memory-design v4）。
 *  幂等键 review:{date}:{taskId} 一行一档；failed_range=[failed_after, failed_through] 区间不是点，
 *  连败计数绑定该区间；result_json 非空 = 已 settle（撞键直接返回原结果）。 */
function createConsolidationStateTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS consolidation_state (
      review_key TEXT PRIMARY KEY,
      failed_after TEXT,
      failed_through TEXT,
      failures INTEGER NOT NULL DEFAULT 0,
      result_json TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK ((failed_after IS NULL) = (failed_through IS NULL))
    );

    CREATE INDEX IF NOT EXISTS idx_consolidation_state_updated
      ON consolidation_state (updated_at);
  `);
}

/** 术语库：terminology_entries + terminology_fts */
function createTerminologyTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS terminology_entries (
      id TEXT PRIMARY KEY,
      term TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '[]',
      aliases_flat TEXT NOT NULL DEFAULT '',
      definition TEXT NOT NULL,
      context TEXT,
      examples TEXT,
      category TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_terminology_status ON terminology_entries(status);
    CREATE INDEX IF NOT EXISTS idx_terminology_category ON terminology_entries(category);
  `);

  /** 唯一索引仅对 active 状态生效，允许同名术语重新添加 */
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_terminology_term_active
    ON terminology_entries(term) WHERE status = 'active';
  `);

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS terminology_fts USING fts5(
      terminology_entry_id UNINDEXED,
      term,
      aliases_flat,
      definition,
      context,
      tokenize = 'trigram'
    );
  `);
}

/** unfurl 预览缓存表——「数据先行」原则的持久化载体。
 *  抓取结果（含失败）落库，渲染读库不触网；fetched_at 走应用层 ISO 8601 写入
 * （不设 SQL DEFAULT，防空格格式与 ISO 混排产生字典序偏移）。
 * source 三分支 TTL：og 永久 / failed 7 天窗口 / github-api 24h SWR。
 * state/additions/deletions：github-api 记录的结构化字段（PR 卡 join 投影数据源——
 * 方案 DDL 与 数据流存在张力，本实现按数据流要求补列，记录在特性文档实现偏差节）。 */
function createUnfurlCacheTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS unfurl_cache (
      url TEXT PRIMARY KEY,
      title TEXT,
      description TEXT,
      image TEXT,
      site_name TEXT,
      host TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'og',
      state TEXT,
      is_draft INTEGER,
      additions INTEGER,
      deletions INTEGER,
      error TEXT,
      fetched_at TEXT NOT NULL
    );
  `);

  // unfurl_cache 存量库迁移——is_draft 列（DRAFT 徽章数据源）。
  // 幂等同 introduced_by_pr 模式；每列独立 try/catch（-教训）。
  // 放本建表函数尾部（各表迁移归自己建表函数——healing 三列迁移同款惯例）
  try {
    db.exec(`ALTER TABLE unfurl_cache ADD COLUMN is_draft INTEGER`);
  } catch {
    // 列已存在，忽略
  }
}

/** 对话关键资源：linked_resources（统一产物模型，fact 为文本类事实子类型） */
function createConversationInfoTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS linked_resources (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      url TEXT,
      title TEXT,
      content TEXT,
      category TEXT,
      user_flagged INTEGER NOT NULL DEFAULT 0,
      metadata TEXT,
      linked_by TEXT NOT NULL,
      otter_id TEXT,
      auto_linked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL DEFAULT 'active',
      group_id TEXT,
      superseded_by TEXT,
      archived_by_otter_id TEXT,
      archived_at TEXT,
      archive_evidence TEXT,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    );

    CREATE INDEX IF NOT EXISTS idx_linked_resources_conversation_id ON linked_resources(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_linked_resources_type ON linked_resources(resource_type);
    CREATE INDEX IF NOT EXISTS idx_linked_resources_conversation_status ON linked_resources(conversation_id, status);
    CREATE INDEX IF NOT EXISTS idx_linked_resources_group_id ON linked_resources(group_id);
    CREATE INDEX IF NOT EXISTS idx_linked_resources_user_flagged ON linked_resources(conversation_id, user_flagged);
  `);
}

/** Otter 上下文：otters + otter_sessions */
function createOtterTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS otters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      -- F20260921otcl：出生颜色（色板 key，如 'teal'；大獭与未回填存量为 NULL）
      color TEXT,
      role_name TEXT,
      role_responsibilities TEXT,
      parent_otter_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      dissolved_at TEXT,
      FOREIGN KEY (parent_otter_id) REFERENCES otters(id)
    );

    CREATE INDEX IF NOT EXISTS idx_otters_type ON otters(type);
    CREATE INDEX IF NOT EXISTS idx_otters_status ON otters(status);
    CREATE INDEX IF NOT EXISTS idx_otters_parent_otter_id ON otters(parent_otter_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS otter_sessions (
      id TEXT PRIMARY KEY,
      otter_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      archived_at TEXT,
      archive_reason TEXT,
      is_negative_case INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      previous_session_id TEXT,
      model_alias TEXT,
      FOREIGN KEY (otter_id) REFERENCES otters(id),
      FOREIGN KEY (previous_session_id) REFERENCES otter_sessions(id)
    );

    CREATE INDEX IF NOT EXISTS idx_otter_sessions_otter_id ON otter_sessions(otter_id);
    CREATE INDEX IF NOT EXISTS idx_otter_sessions_status ON otter_sessions(status);
    CREATE INDEX IF NOT EXISTS idx_otter_sessions_negative ON otter_sessions(is_negative_case);
    CREATE INDEX IF NOT EXISTS idx_otter_sessions_previous ON otter_sessions(previous_session_id);
  `);
}

/** 对话参与者表（ConversationParticipant 实体，E3/E4 新增） */
function createParticipantTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_participants (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      otter_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      left_at TEXT,
      -- F20260902sgp2 S4c：游标 seq 刻度（turn 刻度列已随 F20260920trrt 退役，此列是唯一已读游标）
      last_read_seq INTEGER,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id),
      FOREIGN KEY (otter_id) REFERENCES otters(id),
      UNIQUE(conversation_id, otter_id)
    );

    CREATE INDEX IF NOT EXISTS idx_participants_conversation_id ON conversation_participants(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_participants_otter_id ON conversation_participants(otter_id);
    CREATE INDEX IF NOT EXISTS idx_participants_status ON conversation_participants(status);
  `);
}

/** Agent Session 映射表（Otter ↔ Pi Session） */
function createAgentSessionsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      otter_id TEXT PRIMARY KEY,
      pi_session_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (otter_id) REFERENCES otters(id)
    );
  `);
}

/** Settings 键值表 */
function createSettingsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

/** Otter 上下文存储（get_context / set_context 工具支撑） */
function createOtterContextTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS otter_context (
      otter_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (otter_id, key),
      FOREIGN KEY (otter_id) REFERENCES otters(id)
    );
  `);
}


/** 文档表：features + research（文档数据模型）
 * 移除 change_type/status/exploration_type 的 CHECK 约束，
 *  枚举合法性改由应用层 known-values.ts 单一真相源判定。DB 不再做枚举约束，
 *  避免工作流演进时 DB CHECK 与应用层同步过期（曾导致 41 文档入库失败）。 */
function createDocumentTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS features (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      summary TEXT NOT NULL CHECK(length(summary) BETWEEN 1 AND 500),
      body_hash TEXT,
      change_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      tags TEXT NOT NULL DEFAULT '[]',
      modules TEXT NOT NULL DEFAULT '[]',
      causal_links_from TEXT NOT NULL DEFAULT '[]',
      supersedes TEXT NOT NULL DEFAULT '[]',
      file_path TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_in_conversation_id TEXT,
      CHECK(id LIKE 'F%')
    );

    CREATE INDEX IF NOT EXISTS idx_features_status ON features(status);
    CREATE INDEX IF NOT EXISTS idx_features_created_at ON features(created_at);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS research (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      summary TEXT NOT NULL CHECK(length(summary) BETWEEN 1 AND 500),
      body_hash TEXT,
      exploration_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      tags TEXT NOT NULL DEFAULT '[]',
      conclusion TEXT,
      causal_links_from TEXT NOT NULL DEFAULT '[]',
      supersedes TEXT NOT NULL DEFAULT '[]',
      file_path TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_in_conversation_id TEXT,
      CHECK(id LIKE 'R%')
    );

    CREATE INDEX IF NOT EXISTS idx_research_status ON research(status);
    CREATE INDEX IF NOT EXISTS idx_research_created_at ON research(created_at);
    CREATE INDEX IF NOT EXISTS idx_research_exploration_type ON research(exploration_type);
  `);
}

/** 定时任务表：scheduled_tasks + scheduled_task_executions */
function createScheduledTaskTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      name TEXT NOT NULL,
      schedule_type TEXT NOT NULL DEFAULT 'cron',
      cron TEXT NOT NULL,
      trigger_at TEXT,
      timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
      body TEXT NOT NULL CHECK (length(body) <= 10000),
      description TEXT CHECK (description IS NULL OR length(description) <= 500),
      executor_role TEXT NOT NULL DEFAULT '大獭',
      talking_stone_passed_to TEXT NOT NULL DEFAULT '[]',
      sender_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'error')),
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_triggered_at TEXT,
      restart_before_invoke INTEGER NOT NULL DEFAULT 0,
      timeout_minutes INTEGER,
      executor_type TEXT NOT NULL DEFAULT 'agent' CHECK (executor_type IN ('agent', 'function')),
      function_name TEXT,
      /* 目标执行机透传列（F20261224schof）：NULL=不绑定（现状）。纯透传+触发快照源，
       * 调度器零机器决策；约束经锚点 entry metadata 冻结后端到端流转。 */
      target_machine_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_status ON scheduled_tasks(status);
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_conversation ON scheduled_tasks(conversation_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_task_executions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
      triggered_at TEXT NOT NULL,
      completed_at TEXT,
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
      error_message TEXT,
      message_id TEXT,
      /* 正向结算三列（F20261224schof）：attempt_machine_id=触发快照冻结的绑定机（佐证），
       * failure_reason=结构化失败归因（target_machine_offline/action_result_unknown/
       * settlement_unconfirmed/reconcile_stale，单调合并只升不降），
       * settled_at=已记录结算决定（completed 必须带 settled_at 才算正向证明）。 */
      attempt_machine_id TEXT,
      failure_reason TEXT,
      settled_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_executions_task ON scheduled_task_executions(task_id, triggered_at);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_task_pending_items (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      role TEXT NOT NULL,
      triggered_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'consumed')),
      consumed_at TEXT,
      resolution TEXT CHECK (resolution IS NULL OR resolution IN ('executed', 'skipped')),
      resolution_reason TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_pending_task_active
      ON scheduled_task_pending_items(task_id) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_scheduled_pending_conversation_role
      ON scheduled_task_pending_items(conversation_id, role, status, triggered_at);
  `);
}

/** 连接表：connections + connection_sessions（IM 大厅） */
function createConnectionTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      external_id TEXT NOT NULL,
      external_type TEXT NOT NULL DEFAULT 'feishu',
      metadata TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_connections_external_id
      ON connections(external_id) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_connections_status ON connections(status);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS connection_sessions (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      joined_at TEXT NOT NULL DEFAULT (datetime('now')),
      released_at TEXT,
      FOREIGN KEY (connection_id) REFERENCES connections(id),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_conn_sessions_conv_active
      ON connection_sessions(conversation_id) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_conn_sessions_conn_active
      ON connection_sessions(connection_id) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_conn_sessions_conn_history
      ON connection_sessions(connection_id, joined_at);
  `);
}

/** Healing events 表（Self-Healing 系统） */
function createHealingEventTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS healing_events (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      otter_id TEXT NOT NULL,
      error_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      description TEXT NOT NULL,
      suggestion TEXT NOT NULL DEFAULT '',
      context TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      resolution TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT,
      introduced_by_pr TEXT,
      -- #1271（F20261008hbbd）：归口链结构化——bound_issue 与 RHI signals.issue_number 同语义
      -- （字段化先例，可 SQL 聚合）；bind≠resolve，归口后事件保持 open 直到修复合入
      bound_issue INTEGER,
      bound_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_healing_events_status ON healing_events(status);
    CREATE INDEX IF NOT EXISTS idx_healing_events_severity ON healing_events(severity);
    CREATE INDEX IF NOT EXISTS idx_healing_events_created ON healing_events(created_at);
    CREATE INDEX IF NOT EXISTS idx_healing_events_type ON healing_events(error_type);
    CREATE INDEX IF NOT EXISTS idx_healing_events_otter ON healing_events(otter_id, created_at);
    -- F20260903ah68 S3.5：GateBanner 2s 轮询按 conversation 查 healing（getGateState）——
    -- mimo 审视焦点4：无此索引时每次查询全表扫，healing_events 增长后成性能瓶颈
    CREATE INDEX IF NOT EXISTS idx_healing_events_conversation ON healing_events(conversation_id, error_type, created_at);
  `);


  // 存量数据库迁移——introduced_by_pr 列
  // ALTER TABLE ADD COLUMN 幂等：列已存在时 SQLite 抛错，try/catch 静默处理
  // 策略：不引入独立迁移框架，保持 initSchema 幂等可重复调用的设计
  try {
    db.exec(`ALTER TABLE healing_events ADD COLUMN introduced_by_pr TEXT`);
  } catch {
    // 列已存在，忽略
  }
  // 存量库迁移——归口链两列。同 introduced_by_pr 幂等模式（迁移自检先例：
  // 生产副本真启动验证见 PR Verification 节）。-每列独立 try/catch——共用单块时
  // 第一列成功第二列抛错会被整体吞掉，半迁移状态只能靠 migration.ts 兜底，双路径不一致
  try {
    db.exec(`ALTER TABLE healing_events ADD COLUMN bound_issue INTEGER`);
  } catch {
    // 列已存在，忽略
  }
  try {
    db.exec(`ALTER TABLE healing_events ADD COLUMN bound_at TEXT`);
  } catch {
    // 列已存在，忽略
  }
  // 归口链查询索引——batch_bind 作用面探测（bound_issue IS NULL）
  // 与修复合入后按 issue 收尾（bound_issue = N）都是高频路径，无索引全表扫。
  // 必须放在补列之后：索引在建表块内时存量库（IF NOT EXISTS no-op、列尚不存在）启动即炸
  db.exec(`CREATE INDEX IF NOT EXISTS idx_healing_events_bound_issue ON healing_events(bound_issue)`);

  // embedding_tasks 存量库迁移——priority 列（0=活消息 1=默认 2=全量重算）。
  // 同 introduced_by_pr 幂等模式；存量行默认 1（默认级）。索引同样放在补列之后。
  try {
    db.exec(`ALTER TABLE embedding_tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 1`);
  } catch {
    // 列已存在，忽略
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_embedding_tasks_priority
    ON embedding_tasks(status, priority, next_retry_at)`);
}

/** Web 用户已读状态（消息级，与 otter 的 last_read_seq 独立）。
 *  单用户预留多用户：user_id 当前固定 "web-user"，多用户扩展时按 user 隔离。 */
function createUserReadStateTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_user_read_state (
      user_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      last_read_message_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, conversation_id),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    );

    CREATE INDEX IF NOT EXISTS idx_user_read_state_conv ON conversation_user_read_state(conversation_id);
  `);
}

/** 健康快照表（RHI 指标持久化） */
function createHealthSnapshotsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS health_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_date TEXT NOT NULL,
      metric_type TEXT NOT NULL,
      metric_key TEXT NOT NULL,
      metric_value REAL NOT NULL,
      metadata TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_date_type ON health_snapshots(snapshot_date, metric_type);
    CREATE INDEX IF NOT EXISTS idx_snapshots_key ON health_snapshots(metric_key);
  `);
}

/** 信号表（RHI 异常信号） */
function createSignalsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      signal_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      feature_id TEXT,
      file_path TEXT,
      evidence TEXT,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      occurrences INTEGER DEFAULT 1,
      status TEXT DEFAULT 'open',
      suggested_action TEXT,
      evidence_detail TEXT,
      confidence TEXT,
      -- F20260917trig：处置状态机四字段（全部 nullable/默认值，存量行为零变化）
      triage_status TEXT DEFAULT NULL,
      issue_number INTEGER DEFAULT NULL,
      triaged_at TEXT DEFAULT NULL,
      triage_note TEXT DEFAULT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      resolved_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_signals_type ON signals(signal_type);
    CREATE INDEX IF NOT EXISTS idx_signals_status ON signals(status);
    CREATE INDEX IF NOT EXISTS idx_signals_feature ON signals(feature_id);
  `);
}

function createDispatchRecordsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dispatch_records (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      otter_id TEXT NOT NULL,
      otter_name TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'created' CHECK(status IN ('created', 'dispatched', 'dissolved')),
      created_at TEXT NOT NULL,
      dispatched_at TEXT,
      dissolved_at TEXT,
      UNIQUE(otter_id, conversation_id, created_at)
    );

    CREATE INDEX IF NOT EXISTS idx_dispatch_records_conv ON dispatch_records(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_dispatch_records_status ON dispatch_records(status);
  `);
}

/** Signal events 表（獭间结构化信号台账，halt 落账 + objection/blocked）。
 *  注意与 health 域的 signals 表（healing 去重聚合）无关——命名区分见特性文档「为什么不复用」节。 */
function createSignalEventsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signal_events (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      from_otter_id TEXT NOT NULL,
      target_otter_id TEXT,
      type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'medium',
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      resolution TEXT,
      resolved_by TEXT,
      resolved_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_signal_events_conv ON signal_events(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_signal_events_status ON signal_events(status);
    CREATE INDEX IF NOT EXISTS idx_signal_events_type ON signal_events(type);
    CREATE INDEX IF NOT EXISTS idx_signal_events_target ON signal_events(target_otter_id, created_at);
  `);
}

/** Matters 表：待办——per-conversation 承诺台账。
 * 消费方声明（⑥纪律）：
 *  读方 = ①右侧栏「待办」tab ②restart 机械供料（handoff_open_matters）
 * ③三省吾身未闭环扫描④獭侧 matter 工具（list_matters/transition_matter）
 *  写路径 = usecases/matter 登记/裁决/闭环/翻案 usecase（状态迁移单入口，见 transition-matter.ts）。
 *  单一真相源纪律：状态只在 matters 表，流内消息只是投影。 */
function createMattersTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS matters (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      title TEXT NOT NULL,
      origin_message_id TEXT,
      owner_otter_id TEXT,
      level TEXT,
      closure_kind TEXT,
      merge_target TEXT,
      state TEXT NOT NULL,
      waiting_on TEXT,
      waiting_for TEXT,
      payload TEXT,
      resolution TEXT,
      resolved_by TEXT,
      waiting_since TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_matters_conv_state ON matters(conversation_id, state);
    CREATE INDEX IF NOT EXISTS idx_matters_state ON matters(state);
    CREATE INDEX IF NOT EXISTS idx_matters_waiting_on ON matters(waiting_on);
    CREATE INDEX IF NOT EXISTS idx_matters_terminal_page ON matters(state, updated_at, id);
  `);

  // 存量库迁移——closure_kind 列（存量 NULL 保守视同 decision，守卫不放开）。
  // 同 healing_events introduced_by_pr 幂等模式：列已存在时 SQLite 抛错，静默忽略。
  try {
    db.exec(`ALTER TABLE matters ADD COLUMN closure_kind TEXT`);
  } catch {
    // 列已存在，忽略
  }

  // 存量库迁移——carrier_kind/carrier_ref 列（载体声明，同 closure_kind 幂等模式）。
  // 存量 NULL = 无载体祖父债务（sweep carrierlessOpen 口径每日点名直至处置）。
  try {
    db.exec(`ALTER TABLE matters ADD COLUMN carrier_kind TEXT`);
  } catch {
    // 列已存在，忽略
  }
  try {
    db.exec(`ALTER TABLE matters ADD COLUMN carrier_ref TEXT`);
  } catch {
    // 列已存在，忽略
  }

  // 可空合入关联：存量 NULL 表示没有强证据，禁止从标题或裸号补猜。
  try {
    db.exec(`ALTER TABLE matters ADD COLUMN merge_target TEXT`);
  } catch {
    // 列已存在，忽略
  }

  // 存量库迁移——waiting_since 列（本轮等待起点：进 WAITING_PARTNER 时写入；存量 NULL 回退 created_at）。
  // 同 closure_kind 幂等模式：列已存在时 SQLite 抛错，静默忽略。
  try {
    db.exec(`ALTER TABLE matters ADD COLUMN waiting_since TEXT`);
  } catch {
    // 列已存在，忽略
  }

  // 拆除同 PR 唯一索引（搭档 2026-12-23 裁定「不要跟 PR 关联、不要各种闸」）：
  // 旧版曾建 idx_matters_single_waiting_per_target 部分唯一索引，待办不做 PR 关联的等待机制——
  // 同一 PR 多条待决策点是正常的多条独立待办，不拦不去重不提醒，幂等 DROP 清掉存量库已建的。
  db.exec('DROP INDEX IF EXISTS idx_matters_single_waiting_per_target');
}


/** 纸面交易账户表（PR4 账本引擎） */
function createPaperTradingTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS paper_accounts (
      id TEXT PRIMARY KEY,
      initial_cash REAL NOT NULL DEFAULT 1000000,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'suspended')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS paper_positions (
      account_id TEXT NOT NULL,
      code TEXT NOT NULL,
      shares INTEGER NOT NULL,
      avg_cost REAL NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (account_id, code),
      FOREIGN KEY (account_id) REFERENCES paper_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS paper_cash (
      account_id TEXT PRIMARY KEY,
      cash REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (account_id) REFERENCES paper_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS paper_orders (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      code TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('buy', 'sell')),
      shares INTEGER NOT NULL,
      reason TEXT NOT NULL CHECK(length(reason) >= 30),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'filled', 'rejected', 'expired')),
      reject_reason TEXT,
      FOREIGN KEY (account_id) REFERENCES paper_accounts(id)
    );

    CREATE INDEX IF NOT EXISTS idx_paper_orders_account ON paper_orders(account_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_paper_orders_status ON paper_orders(status);
    CREATE INDEX IF NOT EXISTS idx_paper_orders_code ON paper_orders(code);

    CREATE TABLE IF NOT EXISTS paper_trades (
      order_id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('buy', 'sell')),
      shares INTEGER NOT NULL,
      price REAL NOT NULL,
      fee REAL NOT NULL,
      trade_date TEXT NOT NULL,
      executed_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (order_id) REFERENCES paper_orders(id)
    );

    CREATE INDEX IF NOT EXISTS idx_paper_trades_date ON paper_trades(trade_date);
    CREATE INDEX IF NOT EXISTS idx_paper_trades_code ON paper_trades(code);

    CREATE TABLE IF NOT EXISTS paper_nav_history (
      account_id TEXT NOT NULL,
      date TEXT NOT NULL,
      cash REAL NOT NULL,
      market_value REAL NOT NULL,
      total REAL NOT NULL,
      nav REAL NOT NULL,
      PRIMARY KEY (account_id, date),
      FOREIGN KEY (account_id) REFERENCES paper_accounts(id)
    );

    CREATE INDEX IF NOT EXISTS idx_paper_nav_date ON paper_nav_history(account_id, date);

    CREATE TABLE IF NOT EXISTS paper_reports (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL DEFAULT '',
      date TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('daily', 'weekly')),
      numbers_md TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_paper_reports_date ON paper_reports(date);
    CREATE INDEX IF NOT EXISTS idx_paper_reports_account ON paper_reports(account_id, date);

    CREATE TABLE IF NOT EXISTS trading_calendar (
      date TEXT PRIMARY KEY,
      is_trading_day INTEGER NOT NULL DEFAULT 1,
      year INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_trading_calendar_year ON trading_calendar(year);

    CREATE TABLE IF NOT EXISTS paper_corporate_actions (
      code TEXT NOT NULL,
      date TEXT NOT NULL,
      detected_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (code, date)
    );
  `);
}



/** 附件表（多模态）：attachments（message_attachments 已随批4c 删除，关联走 entry_attachments）。
 *  附件与消息解耦（先上传拿 ID 再随消息引用）；sha256+uploader 唯一索引支持去重
 * （撞唯一索引返回已有行 id）。死字段教训：每字段消费方见特性文档。 */
function createAttachmentTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      file_path TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('image', 'document', 'audio', 'video')),
      size_bytes INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      caption TEXT,
      uploader_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_attachments_sha ON attachments(sha256, uploader_id, original_name, mime_type);
    CREATE INDEX IF NOT EXISTS idx_attachments_uploader ON attachments(uploader_id);
  `);
}

/** Invoke 表：invokes + invoke_events */
function createInvokeTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS invokes (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      otter_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed','aborted')),
      trigger_entry_id TEXT,
      talking_stone_passed_to TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      tool_call_count INTEGER DEFAULT 0,
      token_usage_input INTEGER,
      token_usage_output INTEGER,
      token_usage_cache_read INTEGER,
      token_usage_cache_write INTEGER,
      ctx_window_used INTEGER,
      /** 创建本 invoke 的进程 pid——孤儿判据（非本进程 pid 的 running = 旧进程遗留）。
       *  NULL = pid 列引入前的存量行（启动 reconcile 无条件清理）。 */
      pid INTEGER,
      metadata TEXT,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id),
      FOREIGN KEY (otter_id) REFERENCES otters(id)
    );

    CREATE INDEX IF NOT EXISTS idx_invokes_conversation ON invokes(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_invokes_otter ON invokes(otter_id);
    CREATE INDEX IF NOT EXISTS idx_invokes_status ON invokes(status);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS invoke_events (
      id TEXT PRIMARY KEY,
      invoke_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      sequence_num INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (invoke_id) REFERENCES invokes(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_invoke_events_invoke_seq ON invoke_events(invoke_id, sequence_num);
    CREATE INDEX IF NOT EXISTS idx_invoke_events_type ON invoke_events(event_type);
  `);
}

/** 重启自动恢复队列（同名机制重建，invoke 模型版）。
 *  原子 claim（attempts CAS）+ crash-resilience（pending 持久跨重启）+ 上限（exhausted）
 *  三保障承载体；scheduled 任务来源 invoke 不入队（trigger_entry_id 为 NULL 或
 *  指向 system entry——reconcile 入队时排除，防定时任务恢复重复产出）。 */
function createRestartPendingResumesTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS restart_pending_resumes (
      invoke_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      otter_id TEXT NOT NULL,
      trigger_entry_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'done', 'failed', 'exhausted')),
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      settled_at TEXT,
      /* 认领绑定 claim token/boot epoch（恢复者自身崩溃不留死锁，
       *  旧纪元残留可被新开机重认领——重认领前判旧持有者 pid 死活防双跑）
       *  + 恢复轮 invoke 审计链（追加式，多次恢复全历史） */
      claim_token TEXT,
      boot_epoch INTEGER,
      claim_pid INTEGER,
      recovery_invoke_id TEXT,
      /* 挂起原因持久留痕（F20261224schof）：绑定 scheduler 运行不自动续跑的
       * 收敛终态（failed）必须原因可查——与终态同一条 UPDATE 原子写入，
       * 崩溃在终态之后、提示之前时原因仍可从本行直查（不依赖尽力提示）。 */
      settle_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS restart_pending_source_reviews (
      invoke_id TEXT PRIMARY KEY REFERENCES restart_pending_resumes(invoke_id) ON DELETE CASCADE,
      reason TEXT NOT NULL CHECK(reason IN ('source_missing','source_mismatch')),
      created_at TEXT NOT NULL
    );

    -- The old binary only reads and claims from restart_pending_resumes. This ledger
    -- deliberately lives outside that table and is not a terminal execution result.
    CREATE TABLE IF NOT EXISTS restart_pending_held (
      invoke_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      otter_id TEXT NOT NULL,
      trigger_entry_id TEXT,
      attempts INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      settled_at TEXT,
      claim_token TEXT,
      boot_epoch INTEGER,
      claim_pid INTEGER,
      recovery_invoke_id TEXT,
      review_reason TEXT NOT NULL CHECK(review_reason IN ('source_missing','source_mismatch','restart_provenance_missing','route_already_committed')),
      held_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS restart_pending_held_prevent_enqueue
    BEFORE INSERT ON restart_pending_resumes
    WHEN EXISTS(SELECT 1 FROM restart_pending_held WHERE invoke_id=NEW.invoke_id)
    BEGIN SELECT RAISE(IGNORE); END;

    -- Convert the two previously persisted sideband representations before returning
    -- from schema init. Existing notices already belong to these facts; do not repeat.
    INSERT INTO restart_pending_held(invoke_id,conversation_id,otter_id,trigger_entry_id,attempts,created_at,
      settled_at,claim_token,boot_epoch,claim_pid,recovery_invoke_id,review_reason,held_at)
    SELECT p.invoke_id,p.conversation_id,p.otter_id,p.trigger_entry_id,p.attempts,p.created_at,
      p.settled_at,p.claim_token,p.boot_epoch,p.claim_pid,p.recovery_invoke_id,
      COALESCE(r.reason,'restart_provenance_missing'),COALESCE(r.created_at,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    FROM restart_pending_resumes p
    LEFT JOIN restart_pending_source_reviews r ON r.invoke_id=p.invoke_id
    LEFT JOIN invokes i ON i.id=p.invoke_id
    WHERE p.status='pending' AND (r.reason IS NOT NULL OR json_extract(i.metadata,'$.roomRestartReviewReason')='restart_provenance_missing')
    ON CONFLICT(invoke_id) DO NOTHING;
    DELETE FROM restart_pending_resumes WHERE invoke_id IN (SELECT invoke_id FROM restart_pending_held);

    CREATE INDEX IF NOT EXISTS idx_restart_pending_resumes_status ON restart_pending_resumes(status);
  `);
}

/** Entries 表（取代 messages + message_segments） */
function createEntryTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      sequence_num INTEGER NOT NULL,
      entry_type TEXT NOT NULL CHECK(entry_type IN ('speak','user','invoke_start','invoke_end','yield','system')),
      sender_type TEXT,
      sender_id TEXT,
      body TEXT,
      invoke_id TEXT,
      yield_targets TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      source TEXT,
      metadata TEXT,
      sender_name TEXT NOT NULL DEFAULT '',
      reply_origin_target_id TEXT,
      reply_origin_kind TEXT CHECK (
        (reply_origin_target_id IS NULL AND reply_origin_kind IS NULL) OR
        (reply_origin_target_id IS NOT NULL AND reply_origin_kind IS NOT NULL AND reply_origin_kind IN ('declared_reply','direct_input','handoff'))
      ),
      context_tokens INTEGER,
      context_tokens_max INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id),
      FOREIGN KEY (invoke_id) REFERENCES invokes(id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_conversation_seq ON entries(conversation_id, sequence_num);
    CREATE INDEX IF NOT EXISTS idx_entries_invoke ON entries(invoke_id);
    CREATE INDEX IF NOT EXISTS idx_entries_type ON entries(entry_type);
    CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status);
    CREATE INDEX IF NOT EXISTS idx_entries_created_at ON entries(created_at);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS entry_attachments (
      entry_id TEXT NOT NULL,
      attachment_id TEXT NOT NULL,
      sequence_num INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (entry_id, attachment_id),
      FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE,
      FOREIGN KEY (attachment_id) REFERENCES attachments(id)
    );

    CREATE INDEX IF NOT EXISTS idx_entry_attachments_attachment ON entry_attachments(attachment_id);
  `);
}

/** 源侧投递凭据只保存 ID 与附件意图，正文始终由 worker 回读 entries。 */
function createProjectionOutboxTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_projection_outbox (
      entry_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      attachment_intent_json TEXT,
      policy_version TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'done', 'skipped', 'dead')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memory_projection_outbox_due
      ON memory_projection_outbox(status, next_retry_at, created_at);
    CREATE INDEX IF NOT EXISTS idx_memory_projection_outbox_conversation
      ON memory_projection_outbox(conversation_id, entry_id);
  `);
}

/** Entries 全文搜索（取代 messages_fts） */
function createEntryFtsTable(db: Database.Database): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
      entry_id UNINDEXED,
      body,
      tokenize = 'trigram'
    );
  `);
}

/** 工作账本投影三表。
 *  工作定义（特性文档「目标」节）：有独立目标、边界和结束状态的一次工作承诺——
 *  一段对话可有多件工作，一件工作可跨对话。三表是只读观测投影的存储底座：
 *  - work_items：工作主档（含 origin 证据与 evidence_quality——历史部分归属不冒充精确账）
 *  - work_item_traces：trace→work 绑定（归属主键关系；invoke 经 metadata.traceId 派生）
 *  - conversation_active_work：per-conversation 显式 resume 锚点（新用户点火链默认不继承）
 *  检视轮次不建独立表：轮次是工作的附属生命周期（work_items.review_rounds JSON），
 *  新数据由 reviewer 完成 yield 时按 invoke 自动写入，非文本猜测或主动上报。 */
function createWorkLedgerTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_items (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      origin_kind TEXT NOT NULL CHECK(origin_kind IN ('feature', 'matter', 'manual', 'inferred-historical')),
      origin_id TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'delivered', 'merged', 'closed', 'cancelled')),
      conversation_id TEXT,
      created_by_otter_id TEXT,
      -- 结构化检视/复核轮次（JSON array：round_no/reviewer_otter_id/started_invoke_id/delta_invoke_id/state/timestamps）。
      -- 新轮次由 reviewer 完成 yield 自动记录；未知在报告层显示「未记录」而非 0。
      review_rounds TEXT,
      evidence_quality TEXT NOT NULL DEFAULT 'tracked' CHECK(evidence_quality IN ('tracked', 'historical-partial')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id),
      FOREIGN KEY (created_by_otter_id) REFERENCES otters(id)
    );

    CREATE INDEX IF NOT EXISTS idx_work_items_status ON work_items(status);
    CREATE INDEX IF NOT EXISTS idx_work_items_conversation ON work_items(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_work_items_origin ON work_items(origin_kind, origin_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS work_item_traces (
      work_id TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      bound_at TEXT NOT NULL,
      bound_via TEXT NOT NULL CHECK(bound_via IN ('track_work', 'artifact_group', 'matter_origin', 'historical_trace')),
      PRIMARY KEY (work_id, trace_id),
      FOREIGN KEY (work_id) REFERENCES work_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_work_item_traces_trace ON work_item_traces(trace_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_active_work (
      conversation_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      -- 来源：track_work resume 时锚定的触发消息（审计链），非自动继承判据
      anchored_entry_id TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (work_id) REFERENCES work_items(id) ON DELETE CASCADE,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
  `);
}

/** connector 注册三表（配对身份/执行授权会话/一次性配对码） */
function createConnectorRegistryTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      pair_token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_seen_at TEXT
    );

    CREATE TABLE IF NOT EXISTS online_sessions (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'online' CHECK(status IN ('online', 'offline')),
      connected_at TEXT NOT NULL,
      disconnected_at TEXT,
      disconnect_reason TEXT CHECK(disconnect_reason IS NULL OR disconnect_reason IN ('device-offline', 'heartbeat-timeout', 'hub-restart', 'auth-failed')),
      last_seen_at TEXT NOT NULL,
      protocol_version INTEGER,
      /* CASCADE：撤销设备 = 身份+token+会话史彻底清除（动作审计归 remote_action_requests） */
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    /* 每 device 至多一 online 行——总闸库层兜底：顶替写必须先关旧行（repo 事务内做），
     * 并发双上线撞索引即拒，不依赖应用层检查 */
    CREATE UNIQUE INDEX IF NOT EXISTS idx_online_sessions_device_online
      ON online_sessions(device_id) WHERE status = 'online';

    CREATE INDEX IF NOT EXISTS idx_online_sessions_status ON online_sessions(status);

    CREATE TABLE IF NOT EXISTS pairing_codes (
      code TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      redeemed_at TEXT
    );
  `);
}

/** 远程动作请求登记表（落点 + 恢复摘要并入） */
function createRemoteActionRequestsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_action_requests (
      action_id TEXT PRIMARY KEY,
      online_session_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested', 'succeeded', 'failed', 'interrupted', 'unknown')),
      error TEXT,
      result TEXT,
      created_at TEXT NOT NULL,
      settled_at TEXT,
      /* 关联维度（nullable——测试/内部调用可无 invoke 上下文）：恢复链按
       * conversation 并入远程动作五态；invoke 精确归因（hub 进程内 invoke 上下文可得） */
      conversation_id TEXT,
      invoke_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_remote_action_requests_session ON remote_action_requests(online_session_id);
    CREATE INDEX IF NOT EXISTS idx_remote_action_requests_status ON remote_action_requests(status);
    CREATE INDEX IF NOT EXISTS idx_remote_action_requests_conversation ON remote_action_requests(conversation_id, created_at);
  `);
}
