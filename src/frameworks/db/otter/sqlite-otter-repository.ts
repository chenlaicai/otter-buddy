import type Database from "better-sqlite3";
import { DomainError } from "@entities/errors";
import type { Otter } from "@entities/otter/otter";
import type {
  OtterSession,
  SessionStatus,
} from "@entities/otter/otter-session";
import type {
  ArchiveSessionParams,
  OtterRepository,
} from "@usecases/otter/otter-repository";
import { rowToOtter, rowToSession, type OtterRow, type SessionRow } from "./otter-mapper";
import { assertNotRetired } from "./assert-not-retired";
import { assertUpdated } from "../assert-updated";

export class SqliteOtterRepository implements OtterRepository {
  constructor(private readonly db: Database.Database) {}

  async createOtter(otter: Otter): Promise<void> {
    const roleName = otter.role?.name ?? null;
    const responsibilities = otter.role?.responsibilities
      ? JSON.stringify(otter.role.responsibilities)
      : null;

    this.db.prepare(`
      INSERT INTO otters (id, name, type, status, color, role_name, role_responsibilities, parent_otter_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      otter.id,
      otter.name,
      otter.type,
      otter.status,
      otter.color,
      roleName,
      responsibilities,
      otter.parentOtterId,
      otter.createdAt,
    );
  }

  async getById(id: string): Promise<Otter | null> {
    const row = this.db.prepare("SELECT * FROM otters WHERE id = ?").get(id) as OtterRow | undefined;
    return row ? rowToOtter(row) : null;
  }

  /**
   * 单条 IN 查询批量取，消除循环内逐个 getById 的 N+1（存量行为，issue 建议顺手治）。
   * 空数组直接返回空 Map（避免 `IN ()` 语法错）；重复 id 自动去重。
   */
  async getByIds(ids: string[]): Promise<Map<string, Otter>> {
    if (ids.length === 0) return new Map();
    const uniqueIds = [...new Set(ids)];
    const placeholders = uniqueIds.map(() => "?").join(", ");
    const rows = this.db.prepare(
      `SELECT * FROM otters WHERE id IN (${placeholders})`
    ).all(...uniqueIds) as OtterRow[];

    const result = new Map<string, Otter>();
    for (const row of rows) {
      const otter = rowToOtter(row);
      result.set(otter.id, otter);
    }
    return result;
  }

  /** 对话内小獭出生色占用集（join participants + otters，一次 SELECT）。
   *  占用范围 = active 参与者中 type='small' 且 color 非空（dissolved 獭已离场不占色）。 */
  async getColorOccupancy(conversationId: string): Promise<Map<string, number>> {
    const rows = this.db.prepare(`
      SELECT o.color AS color, COUNT(*) AS n
      FROM conversation_participants p
      JOIN otters o ON o.id = p.otter_id
      WHERE p.conversation_id = ? AND p.status = 'active' AND o.type = 'small' AND o.color IS NOT NULL
      GROUP BY o.color
    `).all(conversationId) as Array<{ color: string; n: number }>;
    const result = new Map<string, number>();
    for (const row of rows) result.set(row.color, row.n);
    return result;
  }

  async dissolve(otterId: string, dissolvedAt: string): Promise<void> {
    // changes=0（ID 不存在）时 fail-closed 抛错（族模式收尾，断言收敛至 assertUpdated）。
    // 上游 dissolve-otter.ts 有 getById + canDissolveOtter 双层前置防护，抛错只在删除竞态窗口触发。
    const result = this.db.prepare(`
      UPDATE otters SET status = 'dissolved', dissolved_at = ?
      WHERE id = ?
    `).run(dissolvedAt, otterId);
    assertUpdated(result, "otter", otterId);
  }

  async deleteOtter(otterId: string): Promise<void> {
    this.db.prepare("DELETE FROM otters WHERE id = ?").run(otterId);
  }

  async createSession(session: OtterSession): Promise<void> {
    this.db.transaction(() => {
      if (session.status === "active") assertNotRetired(this.db, [session.otterId]);
      this.db.prepare(`
        INSERT INTO otter_sessions (id, otter_id, status, previous_session_id, started_at, summary, model_alias)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(session.id, session.otterId, session.status, session.previousSessionId,
        session.startedAt, session.summary, session.modelAlias);
    }).immediate();
  }

  async getActiveSession(otterId: string): Promise<OtterSession | null> {
    const row = this.db.prepare(`
      SELECT * FROM otter_sessions
      WHERE otter_id = ? AND status = 'active'
      LIMIT 1
    `).get(otterId) as SessionRow | undefined;
    return row ? rowToSession(row) : null;
  }

  async archiveSession(
    sessionId: string,
    status: SessionStatus,
    params: ArchiveSessionParams,
    archivedAt: string,
  ): Promise<void> {
    const isNegativeCase = params.isNegativeCase ? 1 : 0;

    const archived = this.db.prepare(`
      UPDATE otter_sessions AS s
      SET status = ?, archived_at = ?,
          archive_reason = ?, is_negative_case = ?, summary = ?
      WHERE id = ? AND s.status = 'active'
        AND EXISTS (SELECT 1 FROM otters o WHERE o.id=s.otter_id AND o.status='active')
    `).run(status, archivedAt, params.reason, isNegativeCase, params.summary ?? null, sessionId);
    if (archived.changes !== 1) throw new DomainError(`会话已归档或小獭已退场（${sessionId}）`, "conflict");
  }

  async getSessionHistory(otterId: string): Promise<OtterSession[]> {
    const rows = this.db.prepare(`
      SELECT * FROM otter_sessions
      WHERE otter_id = ?
      ORDER BY started_at DESC
    `).all(otterId) as SessionRow[];
    return rows.map(rowToSession);
  }

  async getSessionById(sessionId: string): Promise<OtterSession | null> {
    const row = this.db.prepare("SELECT * FROM otter_sessions WHERE id = ?").get(sessionId) as SessionRow | undefined;
    return row ? rowToSession(row) : null;
  }

  async setSessionSummary(sessionId: string, summary: string): Promise<void> {
    this.db.prepare(`
      UPDATE otter_sessions SET summary = ? WHERE id = ?
    `).run(summary, sessionId);
  }
}
