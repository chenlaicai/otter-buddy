import { persistEntryReplyOrigin, readReplyPage, readReplyTargets } from "./entry-reply-sql";
import type { RoomUserAttempt } from "@usecases/conversation/entry-repository";
import { bindRoomUserAttempt as bindRoomUserAttemptWrite, completeRoomUserAttempt as completeRoomUserAttemptWrite, markRoomUserEndUnconfirmed as markRoomUserEndUnconfirmedWrite } from "./sqlite-room-user-writes";
import { failInFlightEntries as failInFlightEntriesWrite } from "./sqlite-inflight-writes";
import { assertNotRetired } from "../otter/assert-not-retired";
import type Database from "better-sqlite3";
import { claimAbnormalInvokeEnd, claimYieldCommit, claimYieldedInvokeEnd, hasOpenCompletedContinuation } from "./invoke-terminal-writes";
import { attachEntryAttachment, bindEntryAttachments, bindEntryAttachmentsBestEffort, getEntryAttachments, getAttachmentRefsByIds, upsertEntryFts } from "./entry-attachment-helpers";
import type { Entry, EntryMetadata, EntryStatus } from "@entities/conversation/entry";
import type { AttachmentRef } from "@entities/conversation/attachment";
import type {
  CreateEntryOptions,
  EntryRepository,
  GetEntriesOptions,
  YieldCommit,
} from "@usecases/conversation/entry-repository";
import { enqueueProjectionOutbox } from "../memory/projection-outbox-repository";
import { assertUpdated } from "../assert-updated";
import { escapeFtsQuery } from "../fts-utils";

import { rowToEntry, type EntryRow } from "./sqlite-entry-row";

/** 批量填充 entries 的发送者身份（读路径 join otters，不入库）。
 * 同批带出 type，名册外历史发言不再靠名册猜 small。 */
async function attachSenderIdentity(db: Database.Database, entries: Entry[]): Promise<void> {
  const otterIds = [...new Set(entries.filter(e => e.senderType === "otter" && e.senderId).map(e => e.senderId as string))];
  if (otterIds.length === 0) return;
  const placeholders = otterIds.map(() => "?").join(", ");
  const rows = db.prepare(`
    SELECT id, color, type FROM otters WHERE id IN (${placeholders})
  `).all(...otterIds) as Array<{ id: string; color: string | null; type: string }>;
  const identityById = new Map(rows.map(r => [r.id, r]));
  for (const e of entries) {
    if (e.senderType === "otter" && e.senderId) {
      const identity = identityById.get(e.senderId);
      e.senderColor = identity?.color ?? null;
      if (identity?.type === 'big' || identity?.type === 'small') e.senderOtterType = identity.type;
    }
  }
}

export class SqliteEntryRepository implements EntryRepository {
  private admitHandoffSignal?: (entry: Entry) => void;

  constructor(private readonly db: Database.Database) {}

  attachHandoffSignalAdmission(admit: (entry: Entry) => void): void {
    this.admitHandoffSignal = admit;
  }

  async createEntry(entry: Entry, options?: CreateEntryOptions): Promise<void> {
    const insert = this.db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata,
        sender_name, context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.transaction(() => {
      insert.run(
        entry.id, entry.conversationId, entry.sequenceNum, entry.entryType,
        entry.senderType, entry.senderId, entry.body, entry.invokeId,
        entry.yieldTargets ? JSON.stringify(entry.yieldTargets) : null,
        entry.status, entry.source,
        entry.metadata ? JSON.stringify(entry.metadata) : null,
        entry.senderName, entry.contextTokens, entry.contextTokensMax,
        entry.createdAt, entry.completedAt,
      );
      this.indexCreatedEntry(entry, options);
    })();
  }

  async createEntries(entries: Entry[]): Promise<void> {
    const insert = this.db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata,
        sender_name, context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.transaction(() => {
      for (const entry of entries) {
        insert.run(
          entry.id, entry.conversationId, entry.sequenceNum, entry.entryType,
          entry.senderType, entry.senderId, entry.body, entry.invokeId,
          entry.yieldTargets ? JSON.stringify(entry.yieldTargets) : null,
          entry.status, entry.source,
          entry.metadata ? JSON.stringify(entry.metadata) : null,
          entry.senderName, entry.contextTokens, entry.contextTokensMax,
          entry.createdAt, entry.completedAt,
        );
        this.upsertEntryFts(entry.id, entry.body ?? "");
      }
    })();
  }

  /** INSERT ... SELECT MAX+1 消灭序号的读后写竞态；调用者须在事务内更新投影。 */
  private insertWithSequence(entry: Entry, options?: CreateEntryOptions): void {
    const inserted = this.db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata,
        sender_name, context_tokens, context_tokens_max, created_at, completed_at
      )
      SELECT ?, ?, COALESCE(MAX(sequence_num), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      FROM entries WHERE conversation_id = ?
    `).run(
      entry.id, entry.conversationId, entry.entryType,
      entry.senderType, entry.senderId, entry.body, entry.invokeId,
      entry.yieldTargets ? JSON.stringify(entry.yieldTargets) : null,
      entry.status, entry.source,
      entry.metadata ? JSON.stringify(entry.metadata) : null,
      entry.senderName, entry.contextTokens, entry.contextTokensMax,
      entry.createdAt, entry.completedAt,
      entry.conversationId,
    );
    if (!inserted.changes) throw new Error("条目未插入，拒绝提交事务");
    persistEntryReplyOrigin(this.db, entry);
    this.indexCreatedEntry(entry, options);
  }

  /** Internal: reuse normal sequence/index projection in a caller-owned SQLite transaction. */
  insertRestartReviewNotice(entry: Entry): void {
    if (!this.db.inTransaction || entry.entryType !== 'system') throw new Error('restart review requires a system entry in a transaction');
    this.insertWithSequence(entry);
  }

  async createEntryAtomic(entry: Entry, options?: CreateEntryOptions): Promise<Entry> {
    this.db.transaction(() => {
      this.insertWithSequence(entry, options);
      this.admitHandoffSignal?.(entry);
    })();
    return (await this.getEntryById(entry.id)) ?? entry;
  }

  async createEntriesAtomic(entries: Entry[]): Promise<Entry[]> {
    if (entries.length === 0) return [];
    this.db.transaction(() => {
      for (const entry of entries) this.insertWithSequence(entry);
    })();
    return Promise.all(entries.map(async entry => (await this.getEntryById(entry.id)) ?? entry));
  }

  async commitYieldAtomic(input: YieldCommit) {
    return this.db.transaction(() => {
      const invoke = claimYieldCommit(this.db, input);
      if (!invoke) return null;
      const { yieldEntry, endEntry } = input;
      this.insertWithSequence({
        ...yieldEntry, metadata: { ...yieldEntry.metadata, ...(input.speakEntryId ? { yieldSpeakEntryId: input.speakEntryId } : {}), ...(input.roomUserAttempt && { roomUserAttempt: input.roomUserAttempt.token }) },
      });
      if (endEntry) this.insertWithSequence(endEntry);
      const byId = this.db.prepare("SELECT * FROM entries WHERE id = ?");
      return {
        invoke,
        yieldEntry: rowToEntry(byId.get(yieldEntry.id) as EntryRow),
        ...(endEntry && { invokeEndEntry: rowToEntry(byId.get(endEntry.id) as EntryRow) }),
      };
    })();
  }

  // Internal DB seam. Not exposed on EntryRepository or bound to a runtime consumer in this slice.
  bindRoomUserAttempt(invokeId: string, conversationId: string, actorId: string, attempt: RoomUserAttempt, previous: RoomUserAttempt | null): boolean {
    return bindRoomUserAttemptWrite(this.db, { invokeId, conversationId, actorId, attempt, previous });
  }

  markRoomUserEndUnconfirmed(notice: Entry, otterId: string): boolean {
    return markRoomUserEndUnconfirmedWrite(this.db, notice, otterId, entry => this.insertWithSequence(entry));
  }

  completeRoomUserAttempt(end: Entry, actorId: string, verified: RoomUserAttempt): boolean {
    return completeRoomUserAttemptWrite(this.db, end, actorId, verified, entry => this.insertWithSequence(entry));
  }

  async completeYieldedInvokeAtomic(end: Entry, otterId: string, roomTeamAttempt?: string): Promise<Entry | null> {
    return this.db.transaction(() => {
      if (!claimYieldedInvokeEnd(this.db, end, otterId, roomTeamAttempt)) return null;
      this.insertWithSequence(end);
      return rowToEntry(this.db.prepare("SELECT * FROM entries WHERE id = ?").get(end.id) as EntryRow);
    })();
  }

  async getCommittedYieldIds(conversationId: string, invokeId: string): Promise<string[]> {
    return (this.db.prepare(`SELECT id FROM entries WHERE conversation_id=? AND invoke_id=?
      AND entry_type='yield' AND status='completed' ORDER BY sequence_num`).all(conversationId, invokeId) as Array<{id: string}>).map(row => row.id);
  }

  hasOpenCompletedContinuation(invokeId: string): boolean {
    return hasOpenCompletedContinuation(this.db, invokeId);
  }

  async endInvokeAbnormallyAtomic(endEntry: Entry, otterId: string, status: "aborted" | "failed", returnTargets?: string[]): Promise<Entry | null> {
    const inserted = this.db.transaction(() => {
      if (!claimAbnormalInvokeEnd(this.db, endEntry, otterId, status, returnTargets)) return false;
      this.insertWithSequence(endEntry);
      return true;
    })();
    return inserted ? this.getEntryById(endEntry.id) : null;
  }

  async updateEntryStatus(
    entryId: string,
    status: EntryStatus,
    completedAt?: string,
  ): Promise<void> {
    // changes=0（ID 不存在）时 fail-closed 抛错（族模式收尾，断言收敛至 assertUpdated）。
    // 当前全仓零调用方（恢复流改写走别的路径），fail-closed 是防御未知未来调用方的静默假成功。
    const result = completedAt
      ? this.db.prepare(
          "UPDATE entries SET status = ?, completed_at = ? WHERE id = ?",
        ).run(status, completedAt, entryId)
      : this.db.prepare(
          "UPDATE entries SET status = ? WHERE id = ?",
        ).run(status, entryId);
    assertUpdated(result, "entry", entryId);
  }

  async updateEntryBody(entryId: string, body: string): Promise<void> {
    this.db.transaction(() => {
      this.db.prepare("UPDATE entries SET body = ? WHERE id = ?").run(body, entryId);
      this.upsertEntryFts(entryId, body);
    })();
  }

  /** 信号销账：consumed 标记写 metadata */
  async updateEntryMetadata(entryId: string, metadata: EntryMetadata): Promise<void> {
    this.db.prepare("UPDATE entries SET metadata = ? WHERE id = ?").run(JSON.stringify(metadata), entryId);
  }

  async updateEntryInvokeId(entryId: string, invokeId: string): Promise<void> {
    this.db.prepare("UPDATE entries SET invoke_id = ? WHERE id = ?").run(invokeId, entryId);
  }

  async getEntryById(id: string): Promise<Entry | null> {
    const row = this.db.prepare("SELECT * FROM entries WHERE id = ?").get(id) as EntryRow | undefined;
    if (!row) return null;
    const entry = rowToEntry(row);
    await this.attachAttachments([entry]);
    await attachSenderIdentity(this.db, [entry]);
    return entry;
  }

  async getLegacyYieldSpeech(conversationId: string, invokeId: string, yieldSequence: number): Promise<Entry | null> {
    // The referenced speak must be the latest boundary in this invoke and not already
    // precede an earlier yield. An intervening yield consumes that speech for routing:
    // a subsequent yield without a fresh speak must not re-deliver the prior body.
    const candidate = this.db.prepare(`
      SELECT id, entry_type FROM entries
      WHERE conversation_id = ? AND invoke_id = ? AND sequence_num < ? AND entry_type IN ('speak', 'invoke_end', 'yield')
      ORDER BY sequence_num DESC LIMIT 1
    `).get(conversationId, invokeId, yieldSequence) as { id: string; entry_type: string } | undefined;
    return candidate?.entry_type === 'speak' ? this.getEntryById(candidate.id) : null;
  }

  async getEntryByShortAnchor(conversationId: string, prefix: string): Promise<Entry | "ambiguous" | null> {
    // 用对话索引缩小搜索空间；比较字面前缀，不让模式通配符参与匹配。
    const rows = this.db.prepare(`
      SELECT * FROM entries WHERE conversation_id = ? AND substr(id, 1, 8) = ? COLLATE NOCASE LIMIT 2
    `).all(conversationId, prefix) as EntryRow[];
    if (rows.length === 0) return null;
    if (rows.length > 1) return "ambiguous";
    return (await this.hydrateEntries(rows))[0];
  }

  async getEntries(
    conversationId: string,
    options?: GetEntriesOptions,
  ): Promise<Entry[]> {
    const limit = options?.limit ?? 50;
    const conditions: string[] = ["conversation_id = ?"];
    const params: unknown[] = [conversationId];

    this.addOptionalCondition(conditions, params, "status", options?.status);
    this.addOptionalCondition(conditions, params, "sender_type", options?.senderType);
    this.addOptionalCondition(conditions, params, "entry_type", options?.entryType);
    if (options?.before) {
      conditions.push("sequence_num < (SELECT sequence_num FROM entries WHERE id = ?)");
      params.push(options.before);
    }

    const sql = `SELECT * FROM entries WHERE ${conditions.join(" AND ")} ORDER BY sequence_num DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as EntryRow[];
    return this.hydrateEntries(rows);
  }

  async getSelfYieldDecisionEntries(conversationId: string, otterId: string, beforeYieldEntryId: string, limit: number): Promise<Entry[]> {
    // The yield sequence is the boundary, not the first row of its invoke:
    // admitted successors of that same invoke may already have yielded.
    const rows = this.db.prepare(`
      SELECT e.* FROM entries e
      LEFT JOIN invokes inv ON inv.id = e.invoke_id
      WHERE e.conversation_id = ?
        AND e.sequence_num < (SELECT sequence_num FROM entries WHERE conversation_id = ? AND id = ? AND entry_type = 'yield')
        AND (
          e.entry_type = 'user'
          OR (e.entry_type = 'yield' AND (COALESCE(e.sender_id, inv.otter_id) = ? OR e.yield_targets LIKE ?))
        )
      ORDER BY e.sequence_num DESC
      LIMIT ?
    `).all(conversationId, conversationId, beforeYieldEntryId, otterId, `%"${otterId}"%`, limit) as EntryRow[];
    return this.hydrateEntries(rows);
  }

  /** 行→实体水合共享路径：附件挂载（默认含发送者身份挂载；轻量查询可关）——各查询方法共享，收敛重复样板 */
  private async hydrateEntries(rows: EntryRow[], options?: { withIdentity?: boolean }): Promise<Entry[]> {
    const entries = rows.map(rowToEntry);
    await this.attachAttachments(entries);
    if (options?.withIdentity !== false) await attachSenderIdentity(this.db, entries);
    return entries;
  }

  private addOptionalCondition(
    conditions: string[],
    params: unknown[],
    column: string,
    value: unknown,
  ): void {
    if (value !== undefined) {
      conditions.push(`${column} = ?`);
      params.push(value);
    }
  }

  async getReplyReaderTargets(conversationId: string, ids: string[]): Promise<Entry[]> {
    return this.hydrateEntries(readReplyTargets(this.db, conversationId, ids));
  }

  async getReplyReaderPage(conversationId: string, filter: { owner: string } | { target: string }, cursor: number | undefined, limit: number): Promise<Entry[]> {
    return this.hydrateEntries(readReplyPage(this.db, conversationId, filter, cursor, limit));
  }

  async getEntriesBefore(entryId: string, count: number): Promise<Entry[]> {
    const entry = this.db.prepare("SELECT sequence_num, conversation_id FROM entries WHERE id = ?")
      .get(entryId) as { sequence_num: number; conversation_id: string } | undefined;
    if (!entry) return [];

    const rows = this.db.prepare(
      "SELECT * FROM entries WHERE conversation_id = ? AND sequence_num < ? ORDER BY sequence_num DESC LIMIT ?",
    ).all(entry.conversation_id, entry.sequence_num, count) as EntryRow[];
    return this.hydrateEntries(rows);
  }

  async getEntriesAfter(entryId: string, count: number): Promise<Entry[]> {
    const entry = this.db.prepare("SELECT sequence_num, conversation_id FROM entries WHERE id = ?")
      .get(entryId) as { sequence_num: number; conversation_id: string } | undefined;
    if (!entry) return [];

    const rows = this.db.prepare(
      "SELECT * FROM entries WHERE conversation_id = ? AND sequence_num > ? ORDER BY sequence_num ASC LIMIT ?",
    ).all(entry.conversation_id, entry.sequence_num, count) as EntryRow[];
    return this.hydrateEntries(rows);
  }

  /** since 之后最早一条 system entry（ASC，窗口内最早 = 本次触发锚点）。 */
  async getFirstSystemEntrySince(
    conversationId: string,
    senderName: string,
    sinceIso: string,
  ): Promise<Entry | null> {
    const row = this.db.prepare(`
      SELECT * FROM entries
      WHERE conversation_id = ?
        AND entry_type = 'system'
        AND sender_name = ?
        AND created_at >= ?
      ORDER BY sequence_num ASC
      LIMIT 1
    `).get(conversationId, senderName, sinceIso) as EntryRow | undefined;
    return row ? (await this.hydrateEntries([row]))[0] ?? null : null;
  }

  /**
   * 彻底切换：獭未读注入数据源——entries 表。
   * 游标：conversation_participants.last_read_seq（语义切到 entries.sequence_num）。
   * 注入内容：user / system / speak entries（排除自己）——未终态条目排除。
   */
  async getUnreadEntries(conversationId: string, otterId: string): Promise<Entry[]> {
    const participant = this.db.prepare(`
      SELECT last_read_seq FROM conversation_participants
      WHERE conversation_id = ? AND otter_id = ? AND status = 'active'
    `).get(conversationId, otterId) as { last_read_seq: number | null } | undefined;
    if (!participant || participant.last_read_seq == null) return [];

    const rows = this.db.prepare(`
      SELECT * FROM entries
      WHERE conversation_id = ? AND sequence_num > ?
        AND sender_id != ?
        AND entry_type IN ('user', 'system', 'speak')
        AND status = 'completed'
      ORDER BY sequence_num ASC
    `).all(conversationId, participant.last_read_seq, otterId) as EntryRow[];
    return this.hydrateEntries(rows, { withIdentity: false });
  }

  async getMaxSequenceNum(conversationId: string): Promise<number> {
    const row = this.db.prepare(
      "SELECT MAX(sequence_num) as max_seq FROM entries WHERE conversation_id = ?",
    ).get(conversationId) as { max_seq: number | null };
    return row.max_seq ?? 0;
  }

  /** 批4a：metadata.externalId(s) 查重（招聘桥接入站去重） */
  async findByExternalId(externalId: string): Promise<Entry | null> {
    const row = this.db.prepare(`
      SELECT * FROM entries WHERE
        JSON_EXTRACT(metadata, '$.externalId') = ?
        OR EXISTS (SELECT 1 FROM JSON_EACH(JSON_EXTRACT(metadata, '$.externalIds')) WHERE value = ?)
      LIMIT 1
    `).get(externalId, externalId) as EntryRow | undefined;
    if (!row) return null;
    const entry = rowToEntry(row);
    await this.attachAttachments([entry]);
    return entry;
  }

  async searchEntries(
    conversationId: string,
    query: string,
    limit = 20,
  ): Promise<Entry[]> {
    const ftsQuery = escapeFtsQuery(query);
    const rows = this.db.prepare(`
      SELECT e.* FROM entries e
      INNER JOIN entries_fts f ON e.id = f.entry_id
      WHERE e.conversation_id = ? AND entries_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `).all(conversationId, ftsQuery, limit) as EntryRow[];
    return this.hydrateEntries(rows, { withIdentity: false });
  }

  async attachAttachment(entryId: string, attachmentId: string, sequenceNum = 0): Promise<void> {
    return attachEntryAttachment(this.db, entryId, attachmentId, sequenceNum);
  }

  async getAttachments(entryId: string): Promise<Array<{ attachmentId: string; sequenceNum: number }>> {
    return getEntryAttachments(this.db, entryId);
  }

  async getAttachmentRefsByIds(ids: string[]): Promise<AttachmentRef[]> {
    return getAttachmentRefsByIds(this.db, ids);
  }

  async getInFlightEntries(conversationId: string): Promise<Entry[]> {
    const rows = this.db.prepare(
      "SELECT * FROM entries WHERE conversation_id = ? AND status IN ('streaming', 'speaking') ORDER BY sequence_num",
    ).all(conversationId) as EntryRow[];
    return this.hydrateEntries(rows, { withIdentity: false });
  }

  async failInFlightEntries(
    failedAt: string,
    noticeBody: string,
    skipEntryIds?: ReadonlySet<string>,
  ): Promise<number> {
    return failInFlightEntriesWrite(this.db, failedAt, noticeBody, {
      skipEntryIds, upsertEntryFts: (entryId, body) => this.upsertEntryFts(entryId, body),
    });
  }

  private indexCreatedEntry(entry: Entry, options?: CreateEntryOptions): void {
    // We already hold the host write transaction. Reject explicit target signals
    // before attachment/FTS/projection writes; this rolls back the entry and its route.
    if (entry.yieldTargets && (entry.entryType === "user" || entry.entryType === "system" || entry.entryType === "yield")) {
      assertNotRetired(this.db, entry.yieldTargets);
    }
    const intent = options?.attachmentIds === undefined ? options?.attachmentIntentIds
      : (options.allowAttachmentBindingFailure ? bindEntryAttachmentsBestEffort : bindEntryAttachments)(this.db, entry.id, options.attachmentIds);
    this.upsertEntryFts(entry.id, entry.body ?? "", intent);
  }

  private upsertEntryFts(entryId: string, body: string, attachmentIntentIds?: string[]): void {
    upsertEntryFts(this.db, entryId, body);
    enqueueProjectionOutbox(this.db, entryId, attachmentIntentIds);
  }


  private async attachAttachments(entries: Entry[]): Promise<void> {
    if (entries.length === 0) return;
    for (const entry of entries) {
      if (entry.entryType === "speak" || entry.entryType === "user") {
        // 全列查询——此前只查 4 列，id/mimeType/width/height
        // 为硬编码占位（id:"" 拼出 /api/attachments/ 破图 404；透出层修复后成毒数据）
        const attRows = this.db.prepare(`
          SELECT a.id, a.kind, a.original_name, a.mime_type, a.size_bytes, a.width, a.height, a.caption
          FROM entry_attachments ea JOIN attachments a ON a.id = ea.attachment_id
          WHERE ea.entry_id = ? ORDER BY ea.sequence_num ASC
        `).all(entry.id) as Array<{
          id: string;
          kind: string;
          original_name: string;
          mime_type: string;
          size_bytes: number;
          width: number | null;
          height: number | null;
          caption: string | null;
        }>;
        if (attRows.length > 0) {
          entry.attachments = attRows.map(r => ({
            id: r.id,
            kind: r.kind as "image" | "document" | "audio" | "video",
            originalName: r.original_name,
            mimeType: r.mime_type,
            sizeBytes: r.size_bytes,
            width: r.width,
            height: r.height,
            caption: r.caption,
          }));
        }
      }
    }
  }
}
