import { ROOM_EXECUTION_MODE } from "@entities/conversation/execution-mode";
import { exactResumeKey } from "@entities/conversation/exact-resume-key";
import type Database from "better-sqlite3";
import { TURN_DELTA_TOKEN_USAGE_SEMANTICS } from "@entities/conversation/invoke";
import type {
  Invoke,
  InvokeStatus,
  InvokeEvent,
  InvokeEventType,
} from "@entities/conversation/invoke";
import { canDispatchExact, readyHandoffSignals } from "./sqlite-exact-permission";
import { assertNotRetired } from "../otter/assert-not-retired";
import { ExactSignalReservationConflict, ExactWatermarkPermissionDenied } from "@usecases/conversation/invoke-repository";
import type {
  InvokeRepository,
  GetInvokesOptions,
  FailRunningInvokesGuard, ExactInvokeOwnership,
} from "@usecases/conversation/invoke-repository";

/** Invoke 表行类型 */
export interface InvokeRow {
  id: string;
  conversation_id: string;
  otter_id: string;
  status: string;
  trigger_entry_id: string | null;
  talking_stone_passed_to: string | null;
  started_at: string;
  ended_at: string | null;
  tool_call_count: number;
  token_usage_input: number | null;
  token_usage_output: number | null;
  token_usage_cache_read: number | null;
  token_usage_cache_write: number | null;
  ctx_window_used: number | null;
  pid: number | null;
  metadata: string | null;
}

export function rowToInvoke(row: InvokeRow): Invoke {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    otterId: row.otter_id,
    status: row.status as InvokeStatus,
    triggerEntryId: row.trigger_entry_id,
    talkingStonePassedTo: row.talking_stone_passed_to
      ? (JSON.parse(row.talking_stone_passed_to) as string[])
      : null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    toolCallCount: row.tool_call_count,
    tokenUsageInput: row.token_usage_input,
    tokenUsageOutput: row.token_usage_output,
    tokenUsageCacheRead: row.token_usage_cache_read,
    tokenUsageCacheWrite: row.token_usage_cache_write,
    ctxWindowUsed: row.ctx_window_used,
    pid: row.pid ?? null,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
  };
}

interface InvokeEventRow {
  id: string;
  invoke_id: string;
  event_type: string;
  payload: string;
  sequence_num: number;
  created_at: string;
}

function rowToInvokeEvent(row: InvokeEventRow): InvokeEvent {
  return {
    id: row.id,
    invokeId: row.invoke_id,
    eventType: row.event_type as InvokeEventType,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    sequenceNum: row.sequence_num,
    createdAt: row.created_at,
  };
}

function hasHandoffSignals(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prototype_handoff_signals'").get();
}

/** Inside the same transaction as marking the dead invoke failed. An exact item
 * gets a new owner, keeping its attempts; the legacy scanner must not queue a child. */
function reopenUnenteredExact(db: Database.Database, key: string, invokeId: string, failedAt: string): "reopened" | "blocked" {
  if (hasHandoffSignals(db)) {
    const mention = db.prepare(`UPDATE restart_pending_resumes SET status='pending',settled_at=NULL,recovery_invoke_id=NULL
      WHERE invoke_id=? AND status='done' AND recovery_invoke_id=?
        AND EXISTS (SELECT 1 FROM prototype_handoff_signals WHERE work_key=?)`).run(key, invokeId, key);
    if (mention.changes === 1) return "reopened";
  }
  const reserved = db.prepare(`INSERT OR IGNORE INTO prototype_handoff_reservations(file,work_key,source_generation,target_generation)
    SELECT json_extract(h.admission_json,'$.file'),h.work_key,s.previous_session_id,s.id
    FROM prototype_keyed_handoffs h
    JOIN restart_pending_resumes q ON q.invoke_id=h.work_key AND q.status='done' AND q.recovery_invoke_id=?
    JOIN otter_sessions s ON s.id=json_extract(h.admission_json,'$.target') AND s.status='active' AND s.otter_id=q.otter_id
      AND s.previous_session_id=json_extract(h.admission_json,'$.source')
    JOIN agent_sessions p ON p.otter_id=q.otter_id AND p.pi_session_id=json_extract(h.admission_json,'$.piSession')
    WHERE h.work_key=? AND h.receipt IS NOT NULL`).run(invokeId, key);
  if (reserved.changes !== 1) {
    // Do not replace a different reservation, and never ask legacy recovery to guess a target generation.
    db.prepare(`UPDATE restart_pending_resumes SET status='failed',settled_at=?
      WHERE invoke_id=? AND status='done' AND recovery_invoke_id=?`).run(failedAt, key, invokeId);
    return "blocked";
  }
  if (hasHandoffSignals(db)) db.prepare('UPDATE prototype_handoff_signals SET ready=0 WHERE handoff_key=?').run(key);
  db.prepare(`UPDATE restart_pending_resumes SET status='pending',settled_at=NULL,recovery_invoke_id=NULL
    WHERE invoke_id=? AND recovery_invoke_id=?`).run(key, invokeId);
  return "reopened";
}

export class SqliteInvokeRepository implements InvokeRepository {
  constructor(private readonly db: Database.Database) {}

  async createInvoke(invoke: Invoke): Promise<void> {
    this.db.transaction(() => this.insertInvoke(invoke)).immediate();
  }

  /** Claim check and real invoke registration are one SQLite transaction. */
  async createExactRecoveryInvoke(invoke: Invoke, ownership: ExactInvokeOwnership): Promise<void> {
    const trigger = invoke.triggerEntryId;
    if (!trigger || ownership.key !== exactResumeKey(invoke.conversationId, invoke.otterId, trigger)
      || invoke.status !== 'running') throw new Error('Invoke does not match exact recovery work');
    const denied = this.db.transaction(() => {
      if (ownership.generationId && !canDispatchExact(this.db, invoke.conversationId, invoke.otterId)) {
        this.rejectRegisteredWatermark(invoke, ownership, trigger);
        return true;
      }
      if (!ownership.generationId && hasHandoffSignals(this.db)) this.assertHandoffSignalDispatch(invoke, ownership.key);
      const updated = this.db.prepare(`UPDATE restart_pending_resumes
        SET recovery_invoke_id = ?, status = 'done', settled_at = ?
        WHERE invoke_id = ? AND status = 'pending' AND claim_token = ?
          AND conversation_id = ? AND otter_id = ? AND trigger_entry_id = ? AND recovery_invoke_id IS NULL`)
        .run(invoke.id, invoke.startedAt, ownership.key, ownership.token, invoke.conversationId, invoke.otterId, trigger);
      if (updated.changes !== 1) throw new Error('Exact recovery owner lost or already dispatched');
      if (ownership.generationId) this.releaseRegisteredHandoff(invoke, ownership);
      else if (this.db.prepare("SELECT 1 FROM entries WHERE id=? AND entry_type='yield'").get(trigger)) {
        throw Error('Exact yield dispatch requires its registered generation');
      }
      this.insertInvoke(ownership.generationId
        ? { ...invoke, metadata: { ...invoke.metadata, exactWatermarkKey: ownership.key } }
        : { ...invoke, metadata: { ...invoke.metadata, exactSignalKey: ownership.key } });
      return false;
    }).immediate();
    if (denied) throw new ExactWatermarkPermissionDenied('Watermark target no longer authorized');
  }

  private rejectRegisteredWatermark(invoke: Invoke, ownership: ExactInvokeOwnership, trigger: string): void {
    const closed = this.db.prepare(`UPDATE restart_pending_resumes SET status='failed', settled_at=?
      WHERE invoke_id=? AND status='pending' AND claim_token=? AND recovery_invoke_id IS NULL
        AND conversation_id=? AND otter_id=? AND trigger_entry_id=?`)
      .run(invoke.startedAt, ownership.key, ownership.token, invoke.conversationId, invoke.otterId, trigger);
    if (closed.changes !== 1) throw Error('Exact watermark no longer owned by claimant');
    this.releaseRegisteredHandoff(invoke, ownership);
  }

  async failExactInvokeStart(invokeId: string, ownership: ExactInvokeOwnership, failedAt: string): Promise<void> {
    this.db.transaction(() => {
      const failed = this.db.prepare(`UPDATE invokes SET status='failed', ended_at=? WHERE id=? AND status='running'
        AND json_extract(metadata,'$.exactSdkEntry') IS NULL
        AND COALESCE(json_extract(metadata,'$.exactWatermarkKey'),json_extract(metadata,'$.exactSignalKey'))=?`)
        .run(failedAt, invokeId, ownership.key);
      const settled = this.db.prepare(`UPDATE restart_pending_resumes SET status='failed', settled_at=?
        WHERE invoke_id=? AND status='done' AND recovery_invoke_id=? AND claim_token=?`)
        .run(failedAt, ownership.key, invokeId, ownership.token);
      if (failed.changes !== 1 || settled.changes !== 1) throw Error('Exact invoke start ownership changed before failure settlement');
    }).immediate();
  }

  /** After this boundary the SDK may have accepted work: do not replay the original input blindly. */
  markExactSdkEntry(invokeId: string): void {
    const marked = this.db.prepare(`UPDATE invokes SET metadata=json_set(metadata,'$.exactSdkEntry',1)
      WHERE id=? AND status='running' AND COALESCE(json_extract(metadata,'$.exactWatermarkKey'),json_extract(metadata,'$.exactSignalKey')) IS NOT NULL`).run(invokeId);
    if (marked.changes !== 1) throw Error('Exact invoke no longer owns SDK entry');
  }

  private assertHandoffSignalDispatch(invoke: Invoke, key: string): void {
    const registered = this.db.prepare('SELECT 1 FROM prototype_handoff_signals WHERE work_key=?').get(key);
    if (!registered) throw Error('Missing exact handoff signal');
    if (!canDispatchExact(this.db, invoke.conversationId, invoke.otterId)) {
      throw Error('Exact signal cannot dispatch to a target outside its admission permissions');
    }
    const invalid = this.db.prepare(`SELECT 1 FROM prototype_handoff_signals m WHERE m.work_key=? AND m.ready=0
      UNION SELECT 1 FROM prototype_handoff_reservations r JOIN prototype_keyed_handoffs h ON h.work_key=r.work_key
      WHERE json_extract(h.admission_json,'$.otterId')=?`).get(key, invoke.otterId);
    if (invalid) throw new ExactSignalReservationConflict('Exact signal target still has a handoff reservation');
  }

  private releaseRegisteredHandoff(invoke: Invoke, ownership: ExactInvokeOwnership): void {
    const released = this.db.prepare(`DELETE FROM prototype_handoff_reservations AS r
      WHERE r.work_key=? AND r.target_generation=? AND EXISTS (
        SELECT 1 FROM prototype_keyed_handoffs h
        JOIN otter_sessions s ON s.id=r.target_generation AND s.previous_session_id=r.source_generation
        JOIN agent_sessions p ON p.otter_id=s.otter_id AND p.pi_session_id=json_extract(h.admission_json,'$.piSession')
        WHERE h.work_key=r.work_key AND h.receipt IS NOT NULL AND s.status='active' AND s.otter_id=?
      )`).run(ownership.key, ownership.generationId, invoke.otterId);
    if (released.changes !== 1) throw Error('Exact handoff target is not registered or no longer active');
    readyHandoffSignals(this.db, ownership.key);
  }

  private insertInvoke(invoke: Invoke): void {
    assertNotRetired(this.db, [invoke.otterId]);
    this.db.prepare(`
      INSERT INTO invokes (
        id, conversation_id, otter_id, status, trigger_entry_id,
        talking_stone_passed_to, started_at, ended_at, tool_call_count,
        token_usage_input, token_usage_output, token_usage_cache_read, token_usage_cache_write,
        ctx_window_used, pid, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      invoke.id, invoke.conversationId, invoke.otterId, invoke.status,
      invoke.triggerEntryId,
      invoke.talkingStonePassedTo ? JSON.stringify(invoke.talkingStonePassedTo) : null,
      invoke.startedAt, invoke.endedAt, invoke.toolCallCount,
      invoke.tokenUsageInput, invoke.tokenUsageOutput,
      invoke.tokenUsageCacheRead,
      invoke.tokenUsageCacheWrite,
      invoke.ctxWindowUsed ?? null,
      invoke.pid ?? null,
      invoke.metadata ? JSON.stringify(invoke.metadata) : null,
    );
  }

  async updateInvokeStatus(
    invokeId: string,
    status: InvokeStatus,
    endedAt?: string,
  ): Promise<void> {
    if (endedAt) {
      this.db.prepare(
        `UPDATE invokes SET status = ?, ended_at = ? WHERE id = ?
          AND (json_extract(metadata,'$.roomOrdinaryRestartEligible') IS NULL OR ?<>'running')`,
      ).run(status, endedAt, invokeId, status);
    } else {
      this.db.prepare(
        `UPDATE invokes SET status = ? WHERE id = ?
          AND (json_extract(metadata,'$.roomOrdinaryRestartEligible') IS NULL OR ?<>'running')`,
      ).run(status, invokeId, status);
    }
  }

  async updateInvokeTalkingStonePassedTo(
    invokeId: string,
    talkingStonePassedTo: string[],
  ): Promise<void> {
    this.db.prepare(
      "UPDATE invokes SET talking_stone_passed_to = ? WHERE id = ?",
    ).run(JSON.stringify(talkingStonePassedTo), invokeId);
  }

  async updateInvokeToolCallCount(invokeId: string, count: number): Promise<void> {
    this.db.prepare(
      "UPDATE invokes SET tool_call_count = ? WHERE id = ?",
    ).run(count, invokeId);
  }

  async updateInvokeTokenUsage(
    invokeId: string,
    input: number,
    output: number,
    cacheRead?: number,
    cacheWrite?: number,
  ): Promise<void> {
    // 四列与语义证据原子写入；json_set 合并保留 trace/model 等既有 metadata。
    this.db.prepare(
      "UPDATE invokes SET token_usage_input = ?, token_usage_output = ?, token_usage_cache_read = ?, token_usage_cache_write = ?, metadata = json_set(COALESCE(metadata, '{}'), '$.tokenUsageSemantics', ?) WHERE id = ?",
    ).run(input, output, cacheRead ?? null, cacheWrite ?? null, TURN_DELTA_TOKEN_USAGE_SEMANTICS, invokeId);
  }

  /** 更新末次 LLM 往返的上下文窗口占用（invoke.tick 数据落库，右栏刷新恢复用） */
  async updateInvokeCtxWindowUsed(invokeId: string, ctxWindowUsed: number): Promise<void> {
    this.db.prepare(
      "UPDATE invokes SET ctx_window_used = ? WHERE id = ?",
    ).run(ctxWindowUsed, invokeId);
  }

  async updateInvokeMetadata(
    invokeId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    this.db.prepare(
      `UPDATE invokes SET metadata = json_patch(
        CASE WHEN json_extract(metadata,'$.executionMode')=@roomMode
          THEN json_set(json(@incoming),'$.executionMode',@roomMode) ELSE json(@incoming) END,
        json_object('roomUserAttempt',json_extract(metadata,'$.roomUserAttempt'),
          'roomUserYieldCommitted',json_extract(metadata,'$.roomUserYieldCommitted'),
          'roomOrdinaryRestartEligible',json_extract(metadata,'$.roomOrdinaryRestartEligible'),
          'roomRestartReviewReason',json_extract(metadata,'$.roomRestartReviewReason')))
        WHERE id=@invokeId`,
    ).run({incoming:JSON.stringify(metadata),invokeId,roomMode:ROOM_EXECUTION_MODE});
  }

  async getInvokeById(id: string): Promise<Invoke | null> {
    const row = this.db.prepare("SELECT * FROM invokes WHERE id = ?")
      .get(id) as InvokeRow | undefined;
    return row ? rowToInvoke(row) : null;
  }

  async getInvokes(
    conversationId: string,
    options?: GetInvokesOptions,
  ): Promise<Invoke[]> {
    const limit = options?.limit ?? 50;
    let sql = "SELECT * FROM invokes WHERE conversation_id = ?";
    const params: unknown[] = [conversationId];

    if (options?.status) {
      sql += " AND status = ?";
      params.push(options.status);
    }
    if (options?.otterId) {
      sql += " AND otter_id = ?";
      params.push(options.otterId);
    }
    if (options?.before) {
      sql += " AND started_at < (SELECT started_at FROM invokes WHERE id = ?)";
      params.push(options.before);
    }

    sql += " ORDER BY started_at DESC LIMIT ?";
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as InvokeRow[];
    return rows.map(rowToInvoke);
  }

  async sumConversationTokenUsage(
    conversationId: string,
    startedAtFrom: string,
    startedAtTo: string,
  ): Promise<number> {
    const row = this.db.prepare(`
      SELECT SUM(COALESCE(token_usage_input, 0) + COALESCE(token_usage_output, 0)) AS total
      FROM invokes
      WHERE conversation_id = ? AND started_at >= ? AND started_at < ?
    `).get(conversationId, startedAtFrom, startedAtTo) as { total: number | null };
    return row.total ?? 0;
  }

  async getActiveInvokeByOtterId(
    conversationId: string,
    otterId: string,
  ): Promise<Invoke | null> {
    const row = this.db.prepare(
      "SELECT * FROM invokes WHERE conversation_id = ? AND otter_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
    ).get(conversationId, otterId) as InvokeRow | undefined;
    return row ? rowToInvoke(row) : null;
  }

  async getInvokeByTriggerEntryId(triggerEntryId: string): Promise<Invoke | null> {
    const row = this.db.prepare(
      "SELECT * FROM invokes WHERE trigger_entry_id = ?",
    ).get(triggerEntryId) as InvokeRow | undefined;
    return row ? rowToInvoke(row) : null;
  }

  async getLatestInvokeByOtter(
    conversationId: string,
    otterId: string,
    afterStartedAt: string,
  ): Promise<Invoke | null> {
    const row = this.db.prepare(
      "SELECT * FROM invokes WHERE conversation_id = ? AND otter_id = ? AND started_at > ? ORDER BY started_at DESC LIMIT 1",
    ).get(conversationId, otterId, afterStartedAt) as InvokeRow | undefined;
    return row ? rowToInvoke(row) : null;
  }

  /** 重建：重启 reconcile——running invokes 全部置 failed，
   *  单条 UPDATE...RETURNING 原子返回被标记行详情（消 SELECT-then-UPDATE 竞态，
   *  恢复入队的数据源）。SQLite 3.35+ 支持 RETURNING（better-sqlite3 13.0.3 已验证）。 */
  /** 判据升级：时间戳守卫 → pid 归属。无 guard = 全量清理
   *  （启动路径：进程刚起，库里任何 running 都不可能属于本进程）；
   *  guard.excludePid = 排除本进程 pid（延迟补跑/周期兑底路径）；
   *  guard.beforeTs = pid 复用兑底（旧进程复用本 pid 时其遗留行写入必早于本进程 boot）。 */
  async failRunningInvokes(
    failedAt: string,
    guard?: FailRunningInvokesGuard,
  ): Promise<
    Array<{
      id: string;
      conversationId: string;
      otterId: string;
      triggerEntryId: string | null;
      metadata: Record<string, unknown> | null;
      exactRecovery?: "reopened" | "blocked";
    }>
  > {
    // 判据拼装（OR 关系，见 FailRunningInvokesGuard）：清理 = 非本 pid（NULL 亦属旧世界——列引入前存量）
    // OR 写入早于 boot（pid 复用兜底）。唯一豁免 = 本 pid 且晚于 boot（本进程活跃）。
    // pid 参数保持数字类型绑定，避免字符串比较导致判据永假。
    let where = "WHERE status = 'running'";
    const params: unknown[] = [];
    if (guard) {
      where += " AND (pid IS NULL OR pid != ? OR started_at < ?)";
      params.push(guard.excludePid, guard.beforeTs);
    }
    const rows = this.failRunningAndRestoreUnenteredExact(failedAt, where, params) as Array<{
      id: string;
      conversation_id: string;
      otter_id: string;
      trigger_entry_id: string | null;
      metadata: string | null;
      exactRecovery?: "reopened" | "blocked";
      committedYield: number;
    }>;
    return rows.map(row => ({
      id: row.id,
      conversationId: row.conversation_id,
      otterId: row.otter_id,
      triggerEntryId: row.trigger_entry_id,
      metadata: row.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : null,
      committedYield: row.committedYield === 1,
      ...(row.exactRecovery && { exactRecovery: row.exactRecovery }),
    }));
  }

  private failRunningAndRestoreUnenteredExact(failedAt: string, where: string, params: unknown[]): unknown[] {
    const committed = `EXISTS (SELECT 1 FROM entries y WHERE y.invoke_id=invokes.id
      AND y.conversation_id=invokes.conversation_id AND y.entry_type='yield' AND y.status='completed')`;
    const fromYield = `EXISTS (SELECT 1 FROM entries y WHERE y.conversation_id=invokes.conversation_id
      AND y.entry_type='yield' AND y.status='completed' AND (y.id=invokes.trigger_entry_id OR y.id=json_extract(invokes.metadata,'$.yieldEntryId')))`;
    return this.db.transaction(() => {
      const failed = this.db.prepare(`UPDATE invokes SET status='failed', ended_at=?,
        metadata=CASE WHEN json_extract(metadata,'$.executionMode')=?
          AND COALESCE(json_extract(metadata,'$.roomUserYieldCommitted'),0)<>1
          AND json_extract(metadata,'$.roomTeamAttempt') IS NULL
          AND json_extract(metadata,'$.roomYieldFence') IS NULL
          AND json_extract(metadata,'$.roomAssignmentKey') IS NULL
          AND NOT ${committed} AND NOT ${fromYield}
          AND json_extract(metadata,'$.externalProfile') IS NULL
          AND json_extract(metadata,'$.exactWatermarkKey') IS NULL
          AND json_extract(metadata,'$.exactSignalKey') IS NULL
          AND NOT EXISTS(SELECT 1 FROM restart_pending_resumes p WHERE p.invoke_id=invokes.id)
          THEN json_set(metadata,'$.roomOrdinaryRestartEligible',1) ELSE metadata END ${where}
        RETURNING id, conversation_id, otter_id, trigger_entry_id, metadata,
          (${committed} OR (json_extract(metadata,'$.executionMode')=? AND ${fromYield})) AS committedYield,
          CASE WHEN json_extract(metadata,'$.exactSdkEntry') IS NULL
            THEN COALESCE(json_extract(metadata,'$.exactWatermarkKey'),json_extract(metadata,'$.exactSignalKey')) END AS unentered_key`)
        .all(failedAt, ROOM_EXECUTION_MODE, ...params, ROOM_EXECUTION_MODE) as Array<{ id: string; unentered_key: string | null }>;
      return failed.map(row => row.unentered_key === null ? row : {
        ...row, exactRecovery: reopenUnenteredExact(this.db, row.unentered_key, row.id, failedAt),
      });
    }).immediate();
  }

  async appendInvokeEvent(event: InvokeEvent): Promise<void> {
    this.db.prepare(`
      INSERT INTO invoke_events (id, invoke_id, event_type, payload, sequence_num, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      event.id, event.invokeId, event.eventType,
      JSON.stringify(event.payload), event.sequenceNum, event.createdAt,
    );
  }

  async getInvokeEvents(invokeId: string): Promise<InvokeEvent[]> {
    const rows = this.db.prepare(
      "SELECT * FROM invoke_events WHERE invoke_id = ? ORDER BY sequence_num ASC",
    ).all(invokeId) as InvokeEventRow[];
    return rows.map(rowToInvokeEvent);
  }

  async getInvokeEventsByInvokeIds(invokeIds: string[]): Promise<InvokeEvent[]> {
    if (invokeIds.length === 0) return [];
    const placeholders = invokeIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT * FROM invoke_events WHERE invoke_id IN (${placeholders}) ORDER BY sequence_num ASC`,
    ).all(...invokeIds) as InvokeEventRow[];
    return rows.map(rowToInvokeEvent);
  }

  async getMaxEventSequenceNum(invokeId: string): Promise<number> {
    const row = this.db.prepare(
      "SELECT MAX(sequence_num) as max_seq FROM invoke_events WHERE invoke_id = ?",
    ).get(invokeId) as { max_seq: number | null };
    return row.max_seq ?? 0;
  }
}
