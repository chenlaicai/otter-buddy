/* eslint-disable max-lines -- 去重+拆分后约 700 行：entry CRUD + FTS/vec 检索 + 权重 + 暗化扫描 */

import type Database from "better-sqlite3";
import type { MemoryEntry, MemoryWeight, MemoryLayer, MemoryContentType } from "@entities/memory/memory-entry";
import type { MemoryEdge, EdgeType } from "@entities/memory/memory-edge";
import type { BeliefStatus } from "@entities/memory/belief";
import type {
  FTSHit,
  SearchFilters,
  VecHit,
  DarkEntry,
  EmbeddingQueueHealth,
  EmbeddingGeneration,
} from "@usecases/memory/memory-types";
import type { MemoryRepository } from "@usecases/memory/memory-repository";
import type { MemoryReader } from "@usecases/memory/memory-reader";
import type { MemoryWriter } from "@usecases/memory/memory-writer";
import { FTS_ONLY_CONTENT_TYPE } from "@usecases/memory/memory-vector-policy";
import type { MemoryQueue } from "@usecases/memory/memory-queue";
import type { EntryProjectionStore } from "@usecases/memory/entry-memory-projector";
import { FID_READ_ANCHOR_REGEX } from "@entities/document/fid-format";
import type { EmbedModelMeta } from "@usecases/memory/embedding-gateway";
import {
  bufferToFloat32Array,
  rowToMemoryEntry,
  rowToMemoryWeight,
  type FtsHighlightRow,
  type MemoryEntryRow,
  type MemoryWeightRow,
  type VecRow,
} from "./memory-mapper";
import type { SnippetHit } from "@usecases/memory/memory-types";
import { tokenizeWithJieba, tokenizeQuery } from "@frameworks/db/jieba-tokenizer";
import {
  createEdge,
  getEdgesByEntry,
  getEdgeById,
  getSupersededBy,
  deleteEdge,
  deleteEdgesByEntryIds,
} from "./memory-edge-queries";
import {
  enqueueRetry,
  claimPendingTasks,
  pendingTaskCount,
  pendingTaskStats,
  deadTaskCount,
  markTaskDone,
  markTaskAttemptFailed,
  resetPendingAttempts,
  purgeGhostTasks,
  countGhostTasks,
} from "./embedding-task-queue";

import { escapeFtsQuery } from "../fts-utils";
import { hashEntryProjectionContent } from "@usecases/memory/entry-projection-policy";

const DEFAULT_FTS_LIMIT = 50;
const MAX_GET_DETAILS_BATCH = 100;

export class SqliteMemoryRepository implements MemoryRepository, MemoryReader, MemoryWriter, MemoryQueue, EntryProjectionStore {
  private readonly db: Database.Database;
  /**
   * vec 表物理存在标志，构造时通过 checkVecTable 固化，readonly。
   * 不受 disableVec() 影响——区分"vec 表从未创建"vs"vec 表存在但运行时禁用"。
   * 用于 scanDarkEntries / hasEmbeddings / 各 DELETE vec 路径的守卫。
   */
  private readonly vecTableExists: boolean;
  /**
   * vec 路径运行时启用标志。构造时 = vecTableExists，可被 disableVec() 关闭。
   * 用于 storeEmbedding（写入）/ searchVec（查询）的运行时守卫。
   */
  private hasVec: boolean;

  constructor(db: Database.Database) {
    this.db = db;
    this.vecTableExists = this.checkVecTable();
    this.hasVec = this.vecTableExists;
  }

  /** 检查 memory_vec 是否可用（表存在且可查询） */
  private checkVecTable(): boolean {
    try {
      this.db.prepare("SELECT 1 FROM memory_vec LIMIT 1").get();
      return true;
    } catch {
      return false;
    }
  }

  /** 统一事务包装（替代 8 处手写 BEGIN/COMMIT/ROLLBACK） */
  private runInTx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * 单条 entry 的完整插入（entries + fts + fts_jieba + weights 四联）。
   * 此前在 storeEntry / replaceEntryBySource / replaceEntriesBySource 三处逐字重复，
   * schema 变更需同步改三处——统一为唯一写入路径。
   */
  private insertEntryRow(entry: MemoryEntry): EmbeddingGeneration {
    const version = { generation: 1, contentHash: hashEntryProjectionContent(entry.content) };
    this.db.prepare(`
      INSERT INTO memory_entries (id, layer, content_type, source_id, source_table,
        conversation_id, granularity, content, metadata, created_at, generation, content_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.layer,
      entry.contentType,
      entry.sourceId,
      entry.sourceTable,
      entry.conversationId ?? null,
      entry.granularity,
      entry.content,
      entry.metadata ? JSON.stringify(entry.metadata) : null,
      entry.createdAt,
      version.generation,
      version.contentHash,
    );
    // jieba 分词，支持中文短查询
    // 文档类条目（feature/research）把 sourceId（文档编号）注入 FTS 索引前缀——
    // 文档正文通常不含自己的编号，查「」时确定性最强的目标反而搜不到
    // （复测归因：12/79 残留零召回属此类）。只注入 FTS，不改 content 本体。
    // 正则改用 fid-format 真相源（{4,10}）——自编 {4} 漏掉 27 个长后缀文档
    const ftsText = (entry.sourceTable === "features" || entry.sourceTable === "research")
      && FID_READ_ANCHOR_REGEX.test(entry.sourceId)
      ? `${entry.sourceId} ${entry.content}`
      : entry.content;
    this.db.prepare(`
      INSERT INTO memory_fts_jieba (memory_entry_id, content) VALUES (?, ?)
    `).run(entry.id, tokenizeWithJieba(ftsText, { doubleWrite: true }));
    this.db.prepare(`
      INSERT INTO memory_weights (memory_entry_id, retrieval_count, last_retrieved_at, user_flagged)
      VALUES (?, 0, NULL, 0)
    `).run(entry.id);
    return version;
  }

  /**
   * 按 entry id 级联删除卫星数据（fts_jieba + vec? + weights +
   * embedding_tasks + edges，不含 memory_entries 本行——由调用方按 id 或按 source 删除）。
   * 此前在 deleteBySource / replaceEntryBySource / replaceEntriesBySource /
   * deleteBySourceAndType 四处逐字重复（历史上已被迫加过 3 次"联动清理"补丁）。
   * replaceEntryBySource 路径中边的重定向/删除已在调用前完成，此处 edges DELETE 为无害 no-op。
   */
  private cascadeDeleteSatellites(rowId: string): void {
    this.db.prepare("DELETE FROM memory_fts_jieba WHERE memory_entry_id = ?").run(rowId);
    // memory_vec 是 vec0 虚拟表，sqlite-vec 扩展不可用时表不存在（降级），删除前检查
    if (this.vecTableExists) {
      this.db.prepare("DELETE FROM memory_vec WHERE memory_entry_id = ?").run(rowId);
    }
    this.db.prepare("DELETE FROM memory_weights WHERE memory_entry_id = ?").run(rowId);
    // 联动清理 embedding_tasks（不依赖 FK CASCADE，与现有模式一致）
    this.db.prepare("DELETE FROM embedding_tasks WHERE entry_id = ?").run(rowId);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_vec_generations'").get()) {
      this.db.prepare("DELETE FROM memory_vec_generations WHERE entry_id = ?").run(rowId);
    }
    // 联动清理 memory_edges（同模式，不依赖 FK CASCADE）
    this.db.prepare("DELETE FROM memory_edges WHERE from_entry_id = ? OR to_entry_id = ?").run(rowId, rowId);
  }

  /**
   * jieba FTS 检索的共享 SQL（searchFTS 与 searchFTSWithHighlight
   * 此前的语句逐字相同，仅 SELECT 列消费方式不同——me.* 本就含 content，统一返回行）。
   *
   * 读放大降级：分词后 OR 连接的宽查询对全命中集 bm25 打分（实测 5 词 OR 命中
   * 11k 行/次耗 13.7ms，主线程同步阻塞）；两段式改为「多词 AND 优先（交集收敛，实测
   * 同 5 词 AND 命中 23 行耗 2.9ms）→ 空结果再回落 OR（保召回——短查询/停用词过滤后
   * 单词形态两者等价无额外成本）」。单词条与多词同现场景性能不退化；召回面 OR 段兑底。
   */
  private searchFtsJiebaRows(query: string, filters: SearchFilters): FtsHighlightRow[] {
    // 使用 jieba 分词表支持中文短查询
    const tokenizedQuery = tokenizeQuery(query);
    if (tokenizedQuery.length === 0) return [];

    const ct = this.buildContentTypeClause(filters);
    const runFts = (joiner: " AND " | " OR "): FtsHighlightRow[] => {
      const ftsQuery = tokenizedQuery.map((t: string) => escapeFtsQuery(t)).join(joiner);
      return this.db.prepare(`
        SELECT me.*, fts.rank AS bm25_score
        FROM memory_fts_jieba fts
        JOIN memory_entries me ON fts.memory_entry_id = me.id
        WHERE memory_fts_jieba MATCH ?
          AND (? IS NULL OR me.layer = ?)
          AND (? IS NULL OR me.granularity = ?)
          AND (? IS NULL OR me.conversation_id = ?)
          AND (? IS NULL OR me.created_at >= ?)
          ${ct.clause}
        ORDER BY fts.rank
        LIMIT ?
      `).all(
        ftsQuery,
        filters.layer ?? null, filters.layer ?? null,
        filters.granularity ?? null, filters.granularity ?? null,
        filters.conversationId ?? null, filters.conversationId ?? null,
        filters.createdAfter ?? null, filters.createdAfter ?? null,
        ...ct.params,
        DEFAULT_FTS_LIMIT,
      ) as FtsHighlightRow[];
    };

    // 两段式：多词 AND 优先（交集收敛降读放大）；空结果/单词形回落 OR（保召回）
    if (tokenizedQuery.length >= 2) {
      const andRows = runFts(" AND ");
      if (andRows.length > 0) return andRows;
    }
    return runFts(" OR ");
  }

  /** vec 表物理存在（不受 disableVec 影响） */
  hasVecTable(): boolean {
    return this.vecTableExists;
  }

  /** vec 路径当前是否运行时启用 */
  isVecEnabled(): boolean {
    return this.hasVec;
  }

  /**
   * + 
   * bootstrap 校验 embedding 版本不一致时调用，禁用 vec 路径。
   * - hasVec=false：searchVec / storeEmbedding 跳过，召回降级为纯 FTS
   * - 同步清空 memory_vec 表（vecTableExists 守卫），消除旧向量沉睡导致的混跑风险
   * - DELETE 包 try-catch：bootstrap 降级路径绝对不能因清表失败阻塞启动
   */
  disableVec(): void {
    this.hasVec = false;
    if (this.vecTableExists) {
      try {
        this.db.exec("DELETE FROM memory_vec");
      } catch (err) {
        // 清表失败不阻塞降级流程；下次 disableVec 或重启时再尝试
        // eslint-disable-next-line no-console -- repo 层无 logger 注入，console.warn 兜底
        console.warn(`[SqliteMemoryRepository] Failed to clear memory_vec during disableVec: ${err}`);
      }
    }
  }

  async storeEntry(entry: MemoryEntry): Promise<EmbeddingGeneration> {
    return this.runInTx(() => this.insertEntryRow(entry));
  }

  /** 统一投影：同 id 同内容重放零写入；内容变化时使旧 vec/task 失效。 */
  upsertEntryProjection(entry: MemoryEntry): { contentChanged: boolean } & EmbeddingGeneration {
    return this.runInTx(() => {
      const old = this.db.prepare("SELECT content, generation, content_hash FROM memory_entries WHERE id = ?").get(entry.id) as {
        content: string;
        generation: number;
        content_hash: string;
      } | undefined;
      if (old?.content === entry.content) {
        const contentHash = old.content_hash || hashEntryProjectionContent(entry.content);
        if (!old.content_hash) {
          this.db.prepare("UPDATE memory_entries SET content_hash = ? WHERE id = ?").run(contentHash, entry.id);
        }
        if (!this.db.prepare("SELECT 1 FROM memory_fts_jieba WHERE memory_entry_id = ?").get(entry.id)) {
          this.db.prepare("INSERT INTO memory_fts_jieba (memory_entry_id, content) VALUES (?, ?)")
            .run(entry.id, tokenizeWithJieba(entry.content, { doubleWrite: true }));
        }
        this.db.prepare("INSERT OR IGNORE INTO memory_weights (memory_entry_id, retrieval_count, last_retrieved_at, user_flagged) VALUES (?, 0, NULL, 0)").run(entry.id);
        return { contentChanged: false, generation: old.generation, contentHash };
      }

      if (!old) {
        return { contentChanged: true, ...this.insertEntryRow(entry) };
      }

      const version = { generation: old.generation + 1, contentHash: hashEntryProjectionContent(entry.content) };
      this.db.prepare(`
        UPDATE memory_entries SET layer = ?, content_type = ?, source_id = ?, source_table = ?,
          conversation_id = ?, granularity = ?, content = ?, metadata = ?, created_at = ?,
          generation = ?, content_hash = ?
        WHERE id = ?
      `).run(
        entry.layer, entry.contentType, entry.sourceId, entry.sourceTable,
        entry.conversationId ?? null, entry.granularity, entry.content,
        entry.metadata ? JSON.stringify(entry.metadata) : null, entry.createdAt,
        version.generation, version.contentHash, entry.id,
      );
      this.db.prepare("DELETE FROM memory_fts_jieba WHERE memory_entry_id = ?").run(entry.id);
      this.db.prepare("INSERT INTO memory_fts_jieba (memory_entry_id, content) VALUES (?, ?)")
        .run(entry.id, tokenizeWithJieba(entry.content, { doubleWrite: true }));
      if (this.vecTableExists) {
        this.db.prepare("DELETE FROM memory_vec WHERE memory_entry_id = ?").run(entry.id);
      }
      this.db.prepare("DELETE FROM embedding_tasks WHERE entry_id = ?").run(entry.id);
      // weights 与关系边随同一 entry.id 保留；新 embedding 由调用方或暗条目扫描补齐。
      return { contentChanged: true, ...version };
    });
  }

  /** 显式 cleanup 的完整卫星清理；启动迁移不得调用。 */
  deleteEntryProjection(entryId: string): void {
    this.runInTx(() => {
      this.cascadeDeleteSatellites(entryId);
      this.db.prepare("DELETE FROM memory_entries WHERE id = ?").run(entryId);
    });
  }

  /** 按 source 删除记忆条目（entries + fts + vec + weights 联动删除） */
  async deleteBySource(sourceTable: string, sourceId: string): Promise<void> {
    this.runInTx(() => {
      const rows = this.db
        .prepare("SELECT id FROM memory_entries WHERE source_table = ? AND source_id = ?")
        .all(sourceTable, sourceId) as Array<{ id: string }>;
      for (const row of rows) {
        this.cascadeDeleteSatellites(row.id);
      }
      this.db.prepare(
        "DELETE FROM memory_entries WHERE source_table = ? AND source_id = ?"
      ).run(sourceTable, sourceId);
    });
  }

  /** 按 source 原子替换（单事务删旧+插新），修复 */
  /** DELETE/SELECT WHERE 加 content_type 过滤，防 summary entry 和 body entry 互相删除 */
  /** 1:1 summary entry 的边做重定向（旧 id→新 id），不再静默删边。
   *  顺序：插新行 → 重定向边 → 按旧 id 删旧行（不能用 source 删，会误删新行）。
   * chunk 的 N:M replaceEntriesBySource 无法重定向，维持禁边。 */
  private replaceCurrentEntryRow(
    entry: MemoryEntry,
    old: { id: string; content: string; generation: number; content_hash: string },
  ): { embeddingKept: boolean } & EmbeddingGeneration {
    const contentChanged = old.content !== entry.content;
    const version = contentChanged
      ? { generation: old.generation + 1, contentHash: hashEntryProjectionContent(entry.content) }
      : { generation: old.generation, contentHash: old.content_hash || hashEntryProjectionContent(entry.content) };
    this.db.prepare(
      `UPDATE memory_entries SET layer = ?, content_type = ?, conversation_id = ?,
         granularity = ?, content = ?, metadata = ?, created_at = ?, generation = ?, content_hash = ?
       WHERE id = ?`,
    ).run(
      entry.layer,
      entry.contentType,
      entry.conversationId ?? null,
      entry.granularity,
      entry.content,
      entry.metadata ? JSON.stringify(entry.metadata) : null,
      entry.createdAt,
      version.generation,
      version.contentHash,
      entry.id,
    );
    this.db.prepare("DELETE FROM memory_fts_jieba WHERE memory_entry_id = ?").run(entry.id);
    const ftsText = (entry.sourceTable === "features" || entry.sourceTable === "research")
      && FID_READ_ANCHOR_REGEX.test(entry.sourceId)
      ? `${entry.sourceId} ${entry.content}`
      : entry.content;
    this.db.prepare("INSERT INTO memory_fts_jieba (memory_entry_id, content) VALUES (?, ?)")
      .run(entry.id, tokenizeWithJieba(ftsText, { doubleWrite: true }));
    let embeddingKept = false;
    if (this.vecTableExists) {
      const hasVec = (this.db
        .prepare("SELECT 1 FROM memory_vec WHERE memory_entry_id = ? LIMIT 1")
        .get(entry.id)) != null;
      if (!contentChanged && hasVec) {
        embeddingKept = true;
      } else {
        this.db.prepare("DELETE FROM memory_vec WHERE memory_entry_id = ?").run(entry.id);
      }
    }
    if (contentChanged) {
      this.db.prepare("DELETE FROM embedding_tasks WHERE entry_id = ?").run(entry.id);
    }
    return { embeddingKept, ...version };
  }

  async replaceEntryBySource(entry: MemoryEntry): Promise<{ embeddingKept: boolean } & EmbeddingGeneration> {
    return this.runInTx(() => {
      const oldRows = this.db
        .prepare("SELECT id, content, generation, content_hash FROM memory_entries WHERE source_table = ? AND source_id = ? AND content_type = ?")
        .all(entry.sourceTable, entry.sourceId, entry.contentType) as Array<{
          id: string;
          content: string;
          generation: number;
          content_hash: string;
        }>;
      if (oldRows.length === 1 && oldRows[0].id === entry.id) {
        return this.replaceCurrentEntryRow(entry, oldRows[0]);
      }

      const version = this.insertEntryRow(entry);
      oldRows.forEach((row, index) => {
        if (index === 0) {
          this.db.prepare("UPDATE memory_edges SET from_entry_id = ? WHERE from_entry_id = ?").run(entry.id, row.id);
          this.db.prepare("UPDATE memory_edges SET to_entry_id = ? WHERE to_entry_id = ?").run(entry.id, row.id);
        } else {
          this.db.prepare("DELETE FROM memory_edges WHERE from_entry_id = ? OR to_entry_id = ?").run(row.id, row.id);
        }
      });
      for (const row of oldRows) {
        this.cascadeDeleteSatellites(row.id);
        this.db.prepare("DELETE FROM memory_entries WHERE id = ?").run(row.id);
      }
      return { embeddingKept: false, ...version };
    });
  }

  /**
   * 按 source 原子替换多条 entry（1:N，单事务删旧全部+插新 N 条）。
   * 用于 chunk 索引：文档 reindex 时删旧全部 chunk + 插新 N 个 chunk。
   * 所有 entries 必须同 (sourceTable, sourceId, contentType)，不一致抛异常。
   *
   * opts.reuseEntryIds——复用集内的 entry 跳过删除重建
   * （向量/fts/weights 卫星数据全保留，仅 UPDATE metadata）。
   * 动机：归档-复活振荡下每轮全量 reindex 删旧插新，worker 已算好的向量被级联删
   * 白算 ~6200 条/轮，回填队列永不收敛（案发实测 pending 6301 且涨）。
   *
   * 并发正确性（检视鬾1）：复用集在事务内与现存行核实交集（stale id——并发
   * reindex 中已被另一次替换删掉的——降级为 INSERT 该 entry，entries 携带完整数据），
   * 并返回实际生效集。调用方以返回值决定 embedding 任务登记：stale 降级 = 新建，
   * 必须登记重算；否则会把文档 chunk 删成 0 且无任务可恢复。
   */
  async replaceEntriesBySource(entries: MemoryEntry[], opts?: { reuseEntryIds?: ReadonlySet<string> }): Promise<{ reusedEntryIds: Set<string> }> {
    if (entries.length === 0) return { reusedEntryIds: new Set() };
    const { sourceTable, sourceId, contentType } = entries[0];
    // 校验：所有 entries 必须同 source
    for (const e of entries) {
      if (e.sourceTable !== sourceTable || e.sourceId !== sourceId || e.contentType !== contentType) {
        throw new Error(
          `replaceEntriesBySource requires homogeneous source, got mixed: ${e.sourceTable}/${e.sourceId}/${e.contentType}`,
        );
      }
    }
    const requestedReuse = opts?.reuseEntryIds;
    const effectiveReuse = new Set<string>();

    const reused = this.runInTx(() => {
      // 删旧（同 source + 同 contentType 的全部 entry；实际复用集除外）
      const oldRows = this.db
        .prepare("SELECT id FROM memory_entries WHERE source_table = ? AND source_id = ? AND content_type = ?")
        .all(sourceTable, sourceId, contentType) as Array<{ id: string }>;
      const existing = new Set(oldRows.map(r => r.id));
      // 交集核实：stale 规划（行已不存在）不进入实际复用集
      for (const id of requestedReuse ?? []) {
        if (existing.has(id)) effectiveReuse.add(id);
      }
      for (const row of oldRows) {
        if (effectiveReuse.has(row.id)) continue;
        this.cascadeDeleteSatellites(row.id);
      }
      this.db.prepare(
        "DELETE FROM memory_entries WHERE source_table = ? AND source_id = ? AND content_type = ?"
          + (effectiveReuse.size > 0
            ? ` AND id NOT IN (${[...effectiveReuse].map(() => "?").join(",")})`
            : "")
      ).run(...(effectiveReuse.size > 0 ? [sourceTable, sourceId, contentType, ...effectiveReuse] : [sourceTable, sourceId, contentType]));

      for (const entry of entries) {
        if (effectiveReuse.has(entry.id)) {
          // 复用：仅 UPDATE metadata（chunk_index/chunk_total 等环境字段漂移随新值落库；
          // content 不变 → fts/vec/weights 不动，created_at 保留原值）
          this.db.prepare("UPDATE memory_entries SET metadata = ? WHERE id = ?").run(
            entry.metadata ? JSON.stringify(entry.metadata) : null,
            entry.id,
          );
        } else {
          // 新建（含 stale reuse 降级：规划复用但行已被并发替换删掉 → 行不存在，INSERT 不冲突）
          this.insertEntryRow(entry);
        }
      }
      return effectiveReuse;
    });
    return { reusedEntryIds: reused };
  }

  /**
   * 读同 source+contentType 的现存 entries——chunk 复用对齐用。
   * 返回全部字段（调用方按 content 比对），含 metadata（heading_path/char_count 复用判据）。
   */
  async findEntriesBySourceAndType(sourceTable: string, sourceId: string, contentType: MemoryContentType): Promise<MemoryEntry[]> {
    const rows = this.db
      .prepare("SELECT * FROM memory_entries WHERE source_table = ? AND source_id = ? AND content_type = ?")
      .all(sourceTable, sourceId, contentType) as MemoryEntryRow[];
    return rows.map(rowToMemoryEntry);
  }

  /**
   * 按 source + contentType 删除（body 清空时清理旧 chunk entries）。
   * 复用 replaceEntriesBySource 的 DELETE WHERE 模式（单事务删 entries+fts+vec+weights）。
   */
  async deleteBySourceAndType(sourceTable: string, sourceId: string, contentType: string): Promise<void> {
    this.runInTx(() => {
      const oldRows = this.db
        .prepare("SELECT id FROM memory_entries WHERE source_table = ? AND source_id = ? AND content_type = ?")
        .all(sourceTable, sourceId, contentType) as Array<{ id: string }>;
      for (const row of oldRows) {
        this.cascadeDeleteSatellites(row.id);
      }
      this.db.prepare(
        "DELETE FROM memory_entries WHERE source_table = ? AND source_id = ? AND content_type = ?"
      ).run(sourceTable, sourceId, contentType);
    });
  }

  async storeEmbedding(
    memoryEntryId: string,
    generation: number,
    contentHash: string,
    embedding: Float32Array,
  ): Promise<void> {
    if (!this.hasVec) return;
    this.runInTx(() => {
      const current = this.db.prepare("SELECT generation, content_hash FROM memory_entries WHERE id = ?")
        .get(memoryEntryId) as { generation: number; content_hash: string } | undefined;
      if (!current || current.generation !== generation || current.content_hash !== contentHash) return;

      const sidecar = this.db.prepare("SELECT generation, content_hash FROM memory_vec_generations WHERE entry_id = ?")
        .get(memoryEntryId) as { generation: number; content_hash: string } | undefined;
      if (sidecar && (sidecar.generation > generation
        || (sidecar.generation === generation && sidecar.content_hash !== contentHash))) return;
      if (sidecar?.generation === generation && sidecar.content_hash === contentHash) {
        const existing = this.db.prepare("SELECT 1 FROM memory_vec WHERE memory_entry_id = ?").get(memoryEntryId);
        if (existing) return;
      }

      this.db.prepare("DELETE FROM memory_vec WHERE memory_entry_id = ?").run(memoryEntryId);
      this.db.prepare(`
        INSERT INTO memory_vec (memory_entry_id, embedding)
        VALUES (?, ?)
      `).run(memoryEntryId, embedding);
      this.db.prepare(`
        INSERT INTO memory_vec_generations (entry_id, generation, content_hash, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(entry_id) DO UPDATE SET
          generation = excluded.generation,
          content_hash = excluded.content_hash,
          updated_at = excluded.updated_at
        WHERE memory_vec_generations.generation < excluded.generation
          OR (memory_vec_generations.generation = excluded.generation
            AND memory_vec_generations.content_hash = excluded.content_hash)
      `).run(memoryEntryId, generation, contentHash, new Date().toISOString());
    });
  }

  async getById(id: string): Promise<MemoryEntry | null> {
    const row = this.db.prepare(
      "SELECT * FROM memory_entries WHERE id = ?",
    ).get(id) as MemoryEntryRow | undefined;
    return row ? rowToMemoryEntry(row) : null;
  }

  /** 最近记忆（记忆搜索页初始态）——排除 chunk 分段碎片。
   *  不用 NOT LIKE '_chunk'（无 ESCAPE）：_ 在 LIKE 里是单字符通配，会误排除 xchunk 类 */
  async listRecent(limit: number): Promise<MemoryEntry[]> {
    const rows = this.db.prepare(
      `SELECT * FROM memory_entries
       WHERE content_type NOT IN ('feature_chunk', 'research_chunk', 'message_chunk')
       ORDER BY created_at DESC LIMIT ?`,
    ).all(limit) as MemoryEntryRow[];
    return rows.map(rowToMemoryEntry);
  }

  /**
   * 按 source_id + 可选 contentType 主键直查（anchor 短路用）。
   * 多条命中时取最新（created_at DESC）。
   */
  async getBySourceId(sourceId: string, contentType?: MemoryContentType): Promise<MemoryEntry | null> {
    const sql = contentType
      ? "SELECT * FROM memory_entries WHERE source_id = ? AND content_type = ? ORDER BY created_at DESC LIMIT 1"
      : "SELECT * FROM memory_entries WHERE source_id = ? ORDER BY created_at DESC LIMIT 1";
    const row = (contentType
      ? this.db.prepare(sql).get(sourceId, contentType)
      : this.db.prepare(sql).get(sourceId)) as MemoryEntryRow | undefined;
    return row ? rowToMemoryEntry(row) : null;
  }

  /**
   * 按 source + chunk_index 查邻域（±1）。
   * chunk_index 存在 metadata JSON 中，用 json_extract 查询。
   * 性能：当前文档总量约 500 条，全表扫可接受（简化方案，性能优化留 follow-up）。
   */
  async findNeighborsByChunkIndex(
    sourceTable: string,
    sourceId: string,
    chunkIndex: number,
  ): Promise<MemoryEntry[]> {
    const rows = this.db.prepare(`
      SELECT * FROM memory_entries
      WHERE source_table = ?
        AND source_id = ?
        AND content_type IN ('feature_chunk', 'research_chunk')
        AND json_extract(metadata, '$.chunk_index') IN (?, ?)
      ORDER BY json_extract(metadata, '$.chunk_index') ASC
    `).all(sourceTable, sourceId, chunkIndex - 1, chunkIndex + 1) as MemoryEntryRow[];
    return rows.map(rowToMemoryEntry);
  }

  /**
   * 按 conversation + createdAt 查前后各一条 message。
   * 返回最多 2 条（前一条 + 后一条），按 createdAt ASC 排序。
   */
  async findNeighborsByTime(
    conversationId: string,
    createdAt: string,
  ): Promise<MemoryEntry[]> {
    const before = this.db.prepare(`
      SELECT * FROM memory_entries
      WHERE conversation_id = ?
        AND content_type = 'message'
        AND created_at < ?
      ORDER BY created_at DESC LIMIT 1
    `).get(conversationId, createdAt) as MemoryEntryRow | undefined;

    const after = this.db.prepare(`
      SELECT * FROM memory_entries
      WHERE conversation_id = ?
        AND content_type = 'message'
        AND created_at > ?
      ORDER BY created_at ASC LIMIT 1
    `).get(conversationId, createdAt) as MemoryEntryRow | undefined;

    const result: MemoryEntry[] = [];
    if (before) result.push(rowToMemoryEntry(before));
    if (after) result.push(rowToMemoryEntry(after));
    return result;
  }

  async getDetails(ids: string[]): Promise<MemoryEntry[]> {
    if (ids.length === 0) return [];
    if (ids.length > MAX_GET_DETAILS_BATCH) {
      throw new Error(`getDetails batch size ${ids.length} exceeds limit ${MAX_GET_DETAILS_BATCH}`);
    }
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT * FROM memory_entries WHERE id IN (${placeholders})`,
    ).all(...ids) as MemoryEntryRow[];
    return rows.map(rowToMemoryEntry);
  }

  async getEmbedding(memoryEntryId: string): Promise<Float32Array | null> {
    const row = this.db.prepare(
      "SELECT embedding FROM memory_vec WHERE memory_entry_id = ?",
    ).get(memoryEntryId) as { embedding: Buffer } | undefined;
    if (!row) return null;
    return bufferToFloat32Array(row.embedding);
  }

  async getWeights(memoryEntryIds: string[]): Promise<MemoryWeight[]> {
    if (memoryEntryIds.length === 0) return [];
    const placeholders = memoryEntryIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT * FROM memory_weights WHERE memory_entry_id IN (${placeholders})`,
    ).all(...memoryEntryIds) as MemoryWeightRow[];
    return rows.map(rowToMemoryWeight);
  }

  async searchFTS(query: string, filters: SearchFilters): Promise<FTSHit[]> {
    const rows = this.searchFtsJiebaRows(query, filters);
    return rows.map(row => ({
      entryId: row.id,
      ftsRank: row.bm25_score,
      entry: rowToMemoryEntry(row),
    }));
  }

  async searchFTSWithHighlight(query: string, filters: SearchFilters): Promise<SnippetHit[]> {
    // 搜索走 jieba 表，高亮走原始内容（避免分词碎片化）
    const tokenizedQuery = tokenizeQuery(query);
    if (tokenizedQuery.length === 0) return [];
    const rows = this.searchFtsJiebaRows(query, filters);

    // 应用层 extractSnippet；文档类条目锚点命中时
    // 锚点词只注入 FTS 索引不在 content 本体，extractSnippet 找不到
    // token 会走「前 200 字符」fallback——snippet 与命中原因脱节。传 sourceIdPrefix
    // 让 fallback 带上文档标识，用户看到「为何命中」。
    return rows.map(row => {
      const content = row.content || '';
      const snippet = this.extractSnippet(content, tokenizedQuery, 100, row.source_id);
      return {
        entryId: row.id,
        ftsRank: row.bm25_score,
        entry: rowToMemoryEntry(row),
        snippet,
      };
    });
  }

  /**
   * 应用层后处理高亮。
   * 拿 jieba 分词结果在 content 里 indexOf 定位匹配 token,截窗口（前后各 100 字符）。
   * 性能保护：tokens.slice(0, 10) 限制扫描 token 数防 O(n*m) 爆炸。
   * fallback：全部 token 未匹配上时,返回前 200 字符。
   */
  private extractSnippet(content: string, tokens: string[], windowSize = 100, sourceIdPrefix?: string): string {
    if (!content) return '';
    let firstMatchPos = -1;
    for (const token of tokens.slice(0, 10)) {
      const idx = content.indexOf(token);
      if (idx >= 0) { firstMatchPos = idx; break; }
    }
    if (firstMatchPos < 0) {
      // token 全未命中（锚点命中的典型形态：锚点词只在 FTS 索引前缀里）——
      // fallback 带 sourceId 前缀回退，snippet 至少指回命中文档；无 sourceId 时维持原行为
      const fallbackBody = content.slice(0, 200);
      return sourceIdPrefix ? `[${sourceIdPrefix}] ${fallbackBody}` : fallbackBody;
    }
    const start = Math.max(0, firstMatchPos - windowSize);
    const end = Math.min(content.length, firstMatchPos + windowSize);
    return (start > 0 ? '...' : '') + content.slice(start, end) + (end < content.length ? '...' : '');
  }

  async searchVec(
    embedding: Float32Array,
    limit: number,
    filters: SearchFilters,
  ): Promise<VecHit[]> {
    if (!this.hasVec) return [];

    const ct = this.buildContentTypeClause(filters);
    const rows = this.db.prepare(`
      SELECT mv.memory_entry_id, mv.distance, me.*
      FROM memory_vec mv
      JOIN memory_entries me ON mv.memory_entry_id = me.id
      WHERE mv.embedding MATCH ?
        AND k = ?
        AND (? IS NULL OR me.layer = ?)
        AND (? IS NULL OR me.granularity = ?)
        AND (? IS NULL OR me.conversation_id = ?)
        AND (? IS NULL OR me.created_at >= ?)
        ${ct.clause}
      ORDER BY mv.distance
    `).all(
      embedding, limit,
      filters.layer ?? null, filters.layer ?? null,
      filters.granularity ?? null, filters.granularity ?? null,
      filters.conversationId ?? null, filters.conversationId ?? null,
      filters.createdAfter ?? null, filters.createdAfter ?? null,
      ...ct.params,
    ) as VecRow[];

    return rows.map(row => ({
      entryId: row.id,
      distance: row.distance,
      entry: rowToMemoryEntry(row),
    }));
  }

  /** 构造 contentType IN (...) 过滤子句（数组多选） */
  private buildContentTypeClause(filters: SearchFilters): { clause: string; params: unknown[] } {
    if (!filters.contentType?.length) return { clause: "", params: [] };
    const placeholders = filters.contentType.map(() => "?").join(",");
    return { clause: `AND me.content_type IN (${placeholders})`, params: [...filters.contentType] };
  }

  async incrementRetrievalCounts(memoryEntryIds: string[]): Promise<void> {
    if (memoryEntryIds.length === 0) return;
    this.runInTx(() => {
      const stmt = this.db.prepare(`
        UPDATE memory_weights
        SET retrieval_count = retrieval_count + 1, last_retrieved_at = datetime('now')
        WHERE memory_entry_id = ?
      `);
      for (const id of memoryEntryIds) {
        stmt.run(id);
      }
    });
  }

  async flagMemory(memoryEntryId: string, flagged: boolean): Promise<void> {
    this.db.prepare(`
      UPDATE memory_weights SET user_flagged = ? WHERE memory_entry_id = ?
    `).run(flagged ? 1 : 0, memoryEntryId);
  }

  async updateLayerByConversation(
    conversationId: string,
    from: MemoryLayer,
    to: MemoryLayer,
  ): Promise<void> {
    this.db.prepare(`
      UPDATE memory_entries SET layer = ?
      WHERE conversation_id = ? AND layer = ?
    `).run(to, conversationId, from);
  }

  /** 读取存储的 embedding 元信息（key-value 表） */
  async getEmbeddingMeta(): Promise<Partial<EmbedModelMeta>> {
    const rows = this.db.prepare(
      "SELECT key, value FROM embedding_meta",
    ).all() as Array<{ key: string; value: string }>;
    const meta: Partial<EmbedModelMeta> = {};
    for (const row of rows) {
      if (row.key === "model_id") meta.modelId = row.value;
      else if (row.key === "model_rev") meta.modelRev = row.value;
      else if (row.key === "dim") meta.dim = Number(row.value);
    }
    return meta;
  }

  /** 写入/更新 embedding 元信息（事务内全量覆盖） */
  async setEmbeddingMeta(meta: EmbedModelMeta): Promise<void> {
    const now = new Date().toISOString();
    this.runInTx(() => {
      const stmt = this.db.prepare(
        "INSERT OR REPLACE INTO embedding_meta (key, value, updated_at) VALUES (?, ?, ?)",
      );
      stmt.run("model_id", meta.modelId, now);
      stmt.run("model_rev", meta.modelRev, now);
      stmt.run("dim", String(meta.dim), now);
    });
  }

  /**
   * + 扫描无 vec 索引的暗化条目。
   * 用 NOT EXISTS 子查询规避 vec0 虚拟表 anti-join 限制。
   *
   * 关键修复：用 vecTableExists 守卫（而非 hasVec），
   * 使 disableVec 后仍能检测全表暗化（之前因 hasVec=false 直接返回空，检测能力丧失）。
   *
   * 返回值语义：
   * - vecDisabled=true + entries=[]：vec 表从未创建（schema 失败）
   * - vecDisabled=true + entries=[全表]：disableVec 清表后的全表暗化（可恢复）
   * - vecDisabled=false + entries=[N]：部分暗化（日常累积）
   */
  async scanDarkEntries(includeDead: boolean = false): Promise<{ entries: DarkEntry[]; total: number; vecDisabled: boolean }> {
    if (!this.vecTableExists) {
      return { entries: [], total: 0, vecDisabled: true };
    }
    try {
      // 默认排除 status='dead' 的 dead-letter，防报告噪音。
      // 排除 entry 已被删除的任务（JOIN 不到 memory_entries）——
      // 这类任务的 entry 永远不会回来（cascadeDeleteSatellites 已删 entry 行），
      // 迁移入队只会产生 claim 空转的幽灵任务（2026-10-23 实锤 1646 条
      // last_error='entry deleted'）。真缺 vec 的（entry 存在）才值得迁移。
      const deadFilter = includeDead ? "" : `
        AND NOT EXISTS (
          SELECT 1 FROM embedding_tasks et
          WHERE et.entry_id = me.id AND et.status = 'dead'
        )
      `;
      const ghostFilter = `
        AND NOT EXISTS (
          SELECT 1 FROM embedding_tasks et
          WHERE et.entry_id = me.id AND et.last_error LIKE '%entry deleted%'
        )
      `;
      const rows = this.db.prepare(`
        SELECT me.id, me.content_type, me.source_id, me.created_at
        FROM memory_entries me
        WHERE me.content_type != ? AND NOT EXISTS (
          SELECT 1 FROM memory_vec mv WHERE mv.memory_entry_id = me.id
        )
        ${deadFilter}
        ${ghostFilter}
        ORDER BY me.created_at DESC
        LIMIT 1000
      `).all(FTS_ONLY_CONTENT_TYPE) as Array<{ id: string; content_type: string; source_id: string; created_at: string }>;
      const entries: DarkEntry[] = rows.map(r => ({
        entryId: r.id,
        contentType: r.content_type,
        sourceId: r.source_id,
        createdAt: r.created_at,
      }));
      return { entries, total: entries.length, vecDisabled: !this.hasVec };
    } catch {
      return { entries: [], total: 0, vecDisabled: !this.hasVec };
    }
  }

  /**
   * + 批量查询 entry 是否有 vec 索引。
   * 返回 Map<entryId, hasVec>。
   *
   * 用 vecTableExists 守卫——表存在但清空（disableVec 后）时
   * IN 查询返回空，Map 全 false，正确反映"这些 entry 当前没 vec"。
   */
  async hasEmbeddings(entryIds: string[]): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    if (entryIds.length === 0) return result;
    for (const id of entryIds) result.set(id, false);
    if (!this.vecTableExists) return result;
    try {
      const placeholders = entryIds.map(() => "?").join(",");
      const rows = this.db.prepare(
        `SELECT memory_entry_id FROM memory_vec WHERE memory_entry_id IN (${placeholders})`,
      ).all(...entryIds) as Array<{ memory_entry_id: string }>;
      for (const r of rows) result.set(r.memory_entry_id, true);
    } catch {
      // vec0 IN 查询异常：保守返回全 false
    }
    return result;
  }

  /** 队列健康与单次检索的 topK 覆盖率分开读取，互不充当对方真值。 */
  async getEmbeddingQueueHealth(): Promise<EmbeddingQueueHealth> {
    const stats = await this.pendingTaskStats();
    return { pending: stats.pending, dead: deadTaskCount(this.db), oldestAgeSeconds: stats.oldestAgeSeconds };
  }

  /** embedding 失败入队重试（拆至 embedding-task-queue） */
  async enqueueRetry(entryId: string, error: unknown, priority?: number): Promise<void> {
    enqueueRetry(this.db, entryId, error, priority);
  }

  /** 一次性出清幽灵死信（清理脚本专用，运行时不调） */
  async purgeGhostTasks(): Promise<number> {
    return purgeGhostTasks(this.db);
  }

  /** 统计幽灵死信规模（dry-run 报告用） */
  async countGhostTasks(): Promise<number> {
    return countGhostTasks(this.db);
  }

  /** 原子认领 pending 任务（拆至 embedding-task-queue） */
  async claimPendingTasks(
    limit: number,
    tokenBudget?: number,
  ): Promise<Array<{
    entryId: string;
    content: string;
    attempts: number;
    lastAttemptAt: string | null;
    createdAt: string;
    priority: number;
  } & EmbeddingGeneration>> {
    return claimPendingTasks(this.db, limit, tokenBudget);
  }

  /** 当前 pending 任务总数（生产端水位闸门判据） */
  async pendingTaskCount(): Promise<number> {
    return pendingTaskCount(this.db);
  }

  /** 队列健康快照（最老任务年龄/优先级分布/最早可领取时间——
   * 持续出队验收抓手 + drain 续跑延迟计算依据（检视处置建议 2）） */
  async pendingTaskStats(): Promise<{
    pending: number;
    oldestAgeSeconds: number | null;
    ageP50Seconds: number | null;
    ageP95Seconds: number | null;
    byPriority: Record<number, number>;
    earliestNextRetryAt: string | null;
  }> {
    return pendingTaskStats(this.db);
  }

  /** task 成功，删除 task 行 */
  async markTaskDone(entryId: string, generation: number, contentHash: string): Promise<void> {
    markTaskDone(this.db, entryId, generation, contentHash);
  }

  /** task 失败；attempts 耗尽转 dead */
  async markTaskAttemptFailed(
    entryId: string,
    generation: number,
    contentHash: string,
    error: unknown,
    maxAttempts: number,
  ): Promise<void> {
    markTaskAttemptFailed(this.db, entryId, { generation, contentHash }, error, maxAttempts);
  }

  /** 启动迁移——pending 任务 attempts 归零（历史积压防永久占用熔断计数） */
  async resetPendingAttempts(): Promise<number> {
    return resetPendingAttempts(this.db);
  }

  // ---- 记忆关系层 ----

  /** 按 conversationId 获取消息条目（provenance 读路径） */
  async getEntriesByConversation(
    conversationId: string,
    opts?: { contentType?: MemoryContentType[]; limit?: number },
  ): Promise<MemoryEntry[]> {
    const limit = opts?.limit ?? 50;
    const types = opts?.contentType;
    if (types && types.length > 0) {
      const placeholders = types.map(() => "?").join(",");
      const rows = this.db.prepare(`
        SELECT * FROM memory_entries
        WHERE conversation_id = ? AND content_type IN (${placeholders})
        ORDER BY created_at ASC LIMIT ?
      `).all(conversationId, ...types, limit) as MemoryEntryRow[];
      return rows.map(rowToMemoryEntry);
    }
    const rows = this.db.prepare(`
      SELECT * FROM memory_entries
      WHERE conversation_id = ?
      ORDER BY created_at ASC LIMIT ?
    `).all(conversationId, limit) as MemoryEntryRow[];
    return rows.map(rowToMemoryEntry);
  }

  /** 创建关系边（拆至 memory-edge-queries） */
  async createEdge(input: {
    fromEntryId: string;
    toEntryId: string;
    edgeType: EdgeType;
    metadata?: Record<string, unknown>;
    createdBy?: string;
  }): Promise<string> {
    return createEdge(this.db, input);
  }

  /** 1 跳邻居查询（方向语义见 memory-edge-queries） */
  async getEdgesByEntry(entryId: string, opts?: {
    edgeTypes?: EdgeType[];
    direction?: "out" | "in";
  }): Promise<Array<{ edge: MemoryEdge; neighborEntry: MemoryEntry }>> {
    return getEdgesByEntry(this.db, entryId, opts);
  }

  /** 按 id 获取单条边 */
  async getEdgeById(edgeId: string): Promise<MemoryEdge | null> {
    return getEdgeById(this.db, edgeId);
  }

  /** 批量查候选条目里哪些被 supersede（旧→新映射）。 */
  async getSupersededBy(entryIds: string[]): Promise<Map<string, string>> {
    return getSupersededBy(this.db, entryIds);
  }

  /**
   * 按状态 + 时间闭区间列 belief（夜间审视清单数据源）。
   * 状态在 metadata JSON 内，用 json_extract 匹配；created_at 升序（现场时间先后）。
   */
  async listBeliefsByStatus(
    status: BeliefStatus,
    after: string,
    through: string,
  ): Promise<MemoryEntry[]> {
    const rows = this.db.prepare(`
      SELECT * FROM memory_entries
      WHERE content_type = 'belief'
        AND json_extract(metadata, '$.status') = ?
        AND created_at >= ?
        AND created_at <= ?
      ORDER BY created_at ASC
    `).all(status, after, through) as MemoryEntryRow[];
    // fail-loud 防线（防静默丢审）：区间内 metadata 缺 status 的 belief 行会从所有状态查询
    // 静默消失——当天信念“没人审”。这些行今天不可达（RecordBelief 唯一写者 + guard 给足 status），
    // 但 StoreMemory 通用路径不拦 contentType='belief' 直写，用最小代价探针挡住未来的旁路写入。
    const corrupt = this.db.prepare(`
      SELECT id FROM memory_entries
      WHERE content_type = 'belief'
        AND created_at >= ?
        AND created_at <= ?
        AND (metadata IS NULL OR json_extract(metadata, '$.status') IS NULL)
    `).all(after, through) as Array<{ id: string }>;
    if (corrupt.length > 0) {
      throw new Error(
        `belief 行缺 status 元数据，夜间审视清单无法精确归类（区间 [${after}, ${through}]）: ` +
        corrupt.map((r) => r.id).join(", "),
      );
    }
    return rows.map(rowToMemoryEntry);
  }

  /** 删除一条边（unlink_memory 用） */
  async deleteEdge(edgeId: string): Promise<void> {
    deleteEdge(this.db, edgeId);
  }

  /** 按 entry id 批量清理关联边（delete 路径联动） */
  async deleteEdgesByEntryIds(entryIds: string[]): Promise<void> {
    deleteEdgesByEntryIds(this.db, entryIds);
  }
}
