import type Database from "better-sqlite3";
import { assertUpdated } from "../assert-updated";
import type {
  ArtifactStatus,
  Conversation,
  ConversationKind,
  ConversationParticipant,
  ConversationStatus,
  LinkedResource,
} from "@entities/conversation/conversation";
import type {
  ConversationListResult,
  ConversationRepository,
  ListConversationsFilter,
} from "@usecases/conversation/conversation-repository";
import {
  rowToConversation,
  type ConversationRow,
} from "./conversation-mapper";
import * as mixins from "./conversation-repository-mixins";

import type { Logger } from "@usecases/ports/logger";

/**
 * 列表查询 where 子句与参数构建（status/kind/search 过滤）。
 * 缺省 status = 仅 active（弱状态两态：归档对话移入独立空间，不出现在默认列表）。
 * search 转义 LIKE 通配符（%/\\_）防误匹配——标题关键字属用户任意输入，
 * 不转义则搜 "50%" 会命中所有含 "50" 的标题（LIKE 注入的退化形态）
 */
function buildConversationListWhere(options?: ListConversationsFilter): {
  whereClause: string;
  filterParams: Array<string | number>;
} {
  // (条件片段, 参数) 对——无参数片段的 param 为 null；线性拼装，压复杂度
  const clauses: Array<{ sql: string; param: string | null }> = [];
  if (options?.status) {
    clauses.push({ sql: "AND c.status = ?", param: options.status });
  } else {
    clauses.push({ sql: "AND c.status != 'archived'", param: null });
  }
  if (options?.kind) clauses.push({ sql: "AND c.kind = ?", param: options.kind });
  // pinned=false → 仅非置顶（普通区分页排除置顶，total 与 items 口径一致）
  if (options?.pinned === false) clauses.push({ sql: "AND c.pinned = 0", param: null });
  if (options?.pinned === true) clauses.push({ sql: "AND c.pinned = 1", param: null });
  const search = options?.search?.trim();
  if (search) {
    const escaped = `%${search.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
    clauses.push({ sql: "AND c.title LIKE ? ESCAPE '\\'", param: escaped });
  }
  return {
    whereClause: `WHERE 1=1 ${clauses.map(cl => cl.sql).join(" ")}`,
    filterParams: clauses.flatMap(cl => (cl.param !== null ? [cl.param] : [])),
  };
}

/** 对话列表最后活动：异常终态需要介入；正常生命周期边界不顶起对话。 */
const LAST_ACTIVITY_ENTRY_PREDICATE = `(
  entry_type IN ('user', 'speak', 'system')
  OR (
    entry_type = 'invoke_end'
    AND json_extract(metadata, '$.invokeStatus') IN ('aborted', 'failed')
  )
)`;

// 其它獭在运行时先显示处理中；结束时再回到本会话独立的待人事实。
const ACTIVITY_STATUS_SQL = `CASE
  WHEN EXISTS (SELECT 1 FROM invokes WHERE conversation_id = c.id AND status = 'running')
    THEN 'processing'
  WHEN c.status = 'active' AND (
    EXISTS (
      SELECT 1 FROM matters m WHERE m.conversation_id = c.id
        AND m.state IN ('WAITING_PARTNER', 'DONE_PENDING_CONFIRM')
    ) OR EXISTS (
      SELECT 1 FROM entries r WHERE r.conversation_id = c.id AND r.entry_type = 'yield'
        AND json_extract(r.metadata, '$.userActionRequired') = 1
        AND r.sequence_num > COALESCE((
          SELECT MAX(u.sequence_num) FROM entries u
          WHERE u.conversation_id = c.id AND u.entry_type = 'user'
        ), 0)
        -- 若已落到待办，状态以待办为准；回复只清理尚无待办的请求提示。
        AND NOT EXISTS (SELECT 1 FROM matters m WHERE m.conversation_id = c.id AND m.origin_message_id = r.id)
    )
  )
    THEN 'awaiting_user'
  ELSE 'idle'
END`;

export class SqliteConversationRepository implements ConversationRepository {
  /** 多模态：附件 repo（消息组装点①——repository 加载回填 attachments） */
  /** 附件 JOIN 降级时留痕（不再吞错——真实 DB 故障须可观测） */
  private readonly logger?: Logger;

  constructor(
    private readonly db: Database.Database,
    logger?: Logger,
  ) {
    this.logger = logger;
  }



  // ── Conversation CRUD ──

  async create(conversation: Conversation, otterIds?: string[]): Promise<void> {
    this.db.exec("BEGIN");
    try {
      this.db.prepare(`
        INSERT INTO conversations (id, title, status, summary, pinned, kind, workspace_dir, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        conversation.id, conversation.title, conversation.status,
        conversation.summary, conversation.pinned ? 1 : 0,
        conversation.kind ?? "normal",
        conversation.workspaceDir,
        conversation.createdAt, conversation.updatedAt,
      );

      // Only conversations created through the post-room repository path get a route row.
      // Legacy rows deliberately have no route and remain on the per-otter runtime.
      this.db.prepare(`INSERT INTO conversation_runtime_routes (conversation_id, mode, epoch, created_at)
        VALUES (?, 'room', 1, ?)`).run(conversation.id, conversation.createdAt);

      if (otterIds && otterIds.length > 0) {
        const stmt = this.db.prepare(
          "INSERT INTO conversation_otters (conversation_id, otter_id) VALUES (?, ?)",
        );
        for (const otterId of otterIds) {
          stmt.run(conversation.id, otterId);
        }
      }

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async getById(id: string): Promise<Conversation | null> {
    const row = this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined;
    return row ? rowToConversation(row) : null;
  }

  async updateStatus(id: string, status: ConversationStatus, timestamp: string): Promise<void> {
    // 弱状态两态——completed 退役，只剩 archived 写入路径
    if (status === "archived") {
      // changes=0（ID 不存在）时 fail-closed 抛错（族模式）。上游
      // manage-conversation.archive 已有 getById 前置防护（not_found + canArchiveConversation
      // 拦重复归档），此处抛错只在「前置检查与写入间的删除竞态窗口」触发，不改变幂等语义
      const result = this.db.prepare(`UPDATE conversations SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?`)
        .run(timestamp, timestamp, id);
      assertUpdated(result, 'conversation', id);
    } else {
      throw new Error(`Unsupported status transition: ${status}`);
    }
  }

  /** 类别单向升级（normal→external）。WHERE 带 kind='normal' 保证幂等且
   *  绝不降档；changes=0 时区分「已是目标类别」（幂等 OK）与「其他类别」（fail-closed 抛错）。 */
  async updateKind(id: string, kind: ConversationKind, timestamp: string): Promise<void> {
    if (kind !== "external") throw new Error(`Unsupported kind promotion: ${kind}`);
    const result = this.db
      .prepare(`UPDATE conversations SET kind = ?, updated_at = ? WHERE id = ? AND kind = 'normal'`)
      .run(kind, timestamp, id);
    if (result.changes > 0) return;
    const row = this.db.prepare(`SELECT kind FROM conversations WHERE id = ?`).get(id) as { kind?: string } | undefined;
    if (row?.kind === kind) return;
    assertUpdated(result, 'conversation', id);
  }

  async getIdsByOtterId(otterId: string): Promise<string[]> {
    const rows = this.db.prepare(
      "SELECT conversation_id FROM conversation_otters WHERE otter_id = ?",
    ).all(otterId) as { conversation_id: string }[];
    if (rows.length > 0) return rows.map(r => r.conversation_id);
    // fallback 查 conversation_participants——小獭经 invite_otter 加入对话
    //  只写 participants 不写 conversation_otters（两表数据不一致的历史遗留），导致
    //  resolveRestartConversationId 找不到对话 → restartWithUnifiedHandoff 降级 bare restart
    //  → 无系统消息（搭档点小獭重启獭生按钮没有 ⏳/✅ 反馈的根因）。
    //  此处不改写 schema/迁移数据，只在查询层做兼容——参与者表是现行归属真相源。
    const participantRows = this.db.prepare(
      "SELECT conversation_id FROM conversation_participants WHERE otter_id = ? AND status = 'active'",
    ).all(otterId) as { conversation_id: string }[];
    return [...new Set(participantRows.map(r => r.conversation_id))];
  }

  async getAllIds(options?: { limit?: number; offset?: number }): Promise<string[]> {
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const rows = this.db.prepare(
      "SELECT id FROM conversations ORDER BY pinned DESC, created_at DESC LIMIT ? OFFSET ?",
    ).all(limit, offset) as { id: string }[];
    return rows.map(r => r.id);
  }

  async updatePinned(id: string, pinned: boolean): Promise<void> {
    this.db.prepare("UPDATE conversations SET pinned = ? WHERE id = ?")
      .run(pinned ? 1 : 0, id);
  }

  /** 收篇摘要落库（助理对话软轮换用） */
  async updateSummary(id: string, summary: string): Promise<void> {
    this.db.prepare("UPDATE conversations SET summary = ?, updated_at = ? WHERE id = ?")
      .run(summary, new Date().toISOString(), id);
  }

  // ── Participants (static association) ──

  async getOtterIds(conversationId: string): Promise<string[]> {
    const rows = this.db.prepare(
      "SELECT otter_id FROM conversation_otters WHERE conversation_id = ?",
    ).all(conversationId) as { otter_id: string }[];
    return rows.map(r => r.otter_id);
  }

  // ── Key Resources（委托给 mixin） ──

  async linkResource(resource: LinkedResource): Promise<void> { mixins.linkResource(this.db, resource); }
  async getLinkedResources(conversationId: string, filters?: { status?: ArtifactStatus; resourceType?: string }): Promise<LinkedResource[]> { return mixins.getLinkedResources(this.db, conversationId, filters); }
  async getLinkedResourceById(id: string): Promise<LinkedResource | null> { return mixins.getLinkedResourceById(this.db, id); }
  async getLinkedResourcesByGroup(conversationId: string, groupId: string): Promise<LinkedResource[]> { return mixins.getLinkedResourcesByGroup(this.db, conversationId, groupId); }
  async findPrRegistrationCandidates(canonicalUrl: string, limit: number): Promise<LinkedResource[]> { return mixins.findPrRegistrationCandidates(this.db, canonicalUrl, limit); }
  async updateResourceStatus(id: string, status: ArtifactStatus, supersededBy?: string): Promise<void> { mixins.updateResourceStatus(this.db, id, status, supersededBy); }
  async updateResourceArchiveAudit(id: string, audit: { archivedByOtterId: string; archivedAt: string; archiveEvidence: string }): Promise<void> { mixins.updateResourceArchiveAudit(this.db, id, audit); }
  async supersedeLinkedResource(existingId: string, newResource: LinkedResource): Promise<void> { mixins.supersedeLinkedResource(this.db, existingId, newResource); }
  async flagResource(id: string, flagged: boolean): Promise<void> { mixins.flagResource(this.db, id, flagged); }

  // ── Participant 管理（委托给 mixin） ──

  async createParticipant(participant: ConversationParticipant): Promise<void> { mixins.createParticipant(this.db, participant); }
  async createParticipants(participants: ConversationParticipant[]): Promise<void> { mixins.createParticipants(this.db, participants); }
  async getParticipant(conversationId: string, otterId: string): Promise<ConversationParticipant | null> { return mixins.getParticipant(this.db, conversationId, otterId); }
  async getActiveParticipants(conversationId: string): Promise<ConversationParticipant[]> { return mixins.getActiveParticipants(this.db, conversationId); }
  async updateParticipantLeave(participantId: string, leftAt: string): Promise<void> { mixins.updateParticipantLeave(this.db, participantId, leftAt); }
  async updateLastReadSeq(conversationId: string, otterId: string, seq: number): Promise<void> { mixins.updateLastReadSeq(this.db, conversationId, otterId, seq); }
  /** seq 刻度存量回填（一次性，启动时调用） */
  backfillLastReadSeq(): number { return mixins.backfillLastReadSeq(this.db); }
  /** 进场游标零点修正存量迁移（一次性，启动时调用） */
  advanceZeroCursorsForActiveJoin(): number { return mixins.advanceZeroCursorsForActiveJoin(this.db); }
  async markParticipantLeft(conversationId: string, otterId: string): Promise<void> { mixins.markParticipantLeft(this.db, conversationId, otterId); }
  // ── 闲置预警新口径（发言 seq 差 + 时间护栏）读时聚合三查询 ──
  getMaxEntrySeq(conversationId: string): number { return mixins.getMaxEntrySeq(this.db, conversationId); }
  getLastSpeakBySender(conversationId: string): Map<string, { seq: number; createdAt: string }> { return mixins.getLastSpeakBySender(this.db, conversationId); }
  getLastInvokeStartedAtByOtter(conversationId: string): Map<string, string> { return mixins.getLastInvokeStartedAtByOtter(this.db, conversationId); }

  // ── Web 用户已读状态（消息级，与 otter 的 turn 级独立） ──

  async getUserReadState(conversationId: string, userId: string): Promise<{ lastReadSeq: number } | null> {
    const row = this.db.prepare(
      "SELECT last_read_message_seq FROM conversation_user_read_state WHERE user_id = ? AND conversation_id = ?",
    ).get(userId, conversationId) as { last_read_message_seq: number } | undefined;
    return row ? { lastReadSeq: row.last_read_message_seq } : null;
  }

  async upsertUserReadState(conversationId: string, userId: string, lastReadSeq: number): Promise<void> {
    /** ON CONFLICT 用 MAX：只前进不后退（用户向上回看旧消息不应降低已读位置） */
    this.db.prepare(`
      INSERT INTO conversation_user_read_state (user_id, conversation_id, last_read_message_seq, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(user_id, conversation_id) DO UPDATE SET
        last_read_message_seq = MAX(excluded.last_read_message_seq, last_read_message_seq),
        updated_at = datetime('now')
    `).run(userId, conversationId, lastReadSeq);
  }

  async getUnreadCount(conversationId: string, userId: string): Promise<number> {
    // 批4c：数据源切 entries（messages 表 drop）——跳过用户自己的气泡
    const row = this.db.prepare(`
      SELECT COUNT(*) as cnt FROM entries
      WHERE conversation_id = ?
        AND sequence_num > COALESCE(
          (SELECT last_read_message_seq FROM conversation_user_read_state WHERE user_id = ? AND conversation_id = ?), 0
        )
        AND entry_type IN ('speak', 'system')
    `).get(conversationId, userId, conversationId) as { cnt: number };
    return row.cnt;
  }


  async listConversationsWithMeta(
    userId: string,
    options?: ListConversationsFilter,
  ): Promise<ConversationListResult> {
    // 批4c：数据源切 entries（messages 表 drop）——
    // unread/activity/last 预览全部从时间线读取；activity 判据 = running invoke（invokes 表）
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const { whereClause, filterParams } = buildConversationListWhere(options);
    const params: Array<string | number> = [userId, ...filterParams, limit, offset];
    const rows = this.db.prepare(`
      SELECT c.*,
        COALESCE(u.last_read_message_seq, 0) AS last_read_seq,
        (SELECT COUNT(*) FROM entries e WHERE e.conversation_id = c.id
          AND e.sequence_num > COALESCE(u.last_read_message_seq, 0)
          AND e.entry_type IN ('speak', 'system')) AS unread_count,
        le.id AS last_entry_id,
        le.created_at AS last_entry_ts,
        le.body AS last_entry_body,
        (SELECT GROUP_CONCAT(otter_id, ',') FROM conversation_otters WHERE conversation_id = c.id) AS otter_ids_flat,
        ${ACTIVITY_STATUS_SQL} AS activity_status
      FROM conversations c
      LEFT JOIN conversation_user_read_state u ON u.conversation_id = c.id AND u.user_id = ?
      LEFT JOIN entries le ON le.id = (
        SELECT id FROM entries WHERE conversation_id = c.id
          AND ${LAST_ACTIVITY_ENTRY_PREDICATE}
        ORDER BY sequence_num DESC LIMIT 1
      )
      ${whereClause}
      ORDER BY c.pinned DESC, COALESCE(le.created_at, c.created_at) DESC LIMIT ? OFFSET ?
    `).all(...params) as Array<ConversationRow & {
      last_read_seq: number; unread_count: number;
      last_entry_id: string | null; last_entry_ts: string | null; last_entry_body: string | null;
      otter_ids_flat: string | null;
      activity_status: 'processing' | 'awaiting_user' | 'idle';
    }>;
    // total = 满足过滤条件的总数（不含分页），供前端页码跳转
    const totalRow = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM conversations c ${whereClause}`,
    ).get(...filterParams) as { cnt: number };
    const items = rows.map(row => {
      const conv = rowToConversation(row);
      const preview = row.last_entry_body
        ? (row.last_entry_body as string).replace(/<[^>]*>/g, "").slice(0, 50)
        : null;
      return {
        ...conv,
        otterIds: row.otter_ids_flat ? row.otter_ids_flat.split(",") : [],
        unreadCount: row.unread_count,
        lastMessagePreview: preview,
        lastMessageTs: row.last_entry_ts,
        activityStatus: row.activity_status,
      };
    });
    return { items, total: totalRow.cnt };
  }

  // ── Message 全文搜索（FTS5） ──

  /** 按 metadata 查重。支持单条（externalId）和批量（externalIds 数组）两种格式。 */

  /** 按 invokeGroupId 查询 invoke 消息链（首个 message + speak messages） */
}
