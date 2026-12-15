import type Database from "better-sqlite3";
import type { Entry } from "@entities/conversation/entry";
import { exactResumeKey } from "@entities/conversation/exact-resume-key";
import { SqliteResumePendingRepository } from "./sqlite-resume-pending-repository";

/** Read post-reconcile: unfinished exact work or any reservation needs its original protections. */
export function hasAcceptedHandoffWork(db: Database.Database): boolean {
  const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (hasTable("prototype_handoff_reservations") && db.prepare("SELECT 1 FROM prototype_handoff_reservations LIMIT 1").get()) return true;
  return hasTable("prototype_handoff_signals") && !!db.prepare(`SELECT 1 FROM prototype_handoff_signals s
    JOIN restart_pending_resumes q ON q.invoke_id=s.work_key WHERE q.status='pending' LIMIT 1`).get();
}

/** Sidecar of the existing recovery queue: no second claims or dispatch state. */
export class SqliteHandoffSignals {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS prototype_handoff_signals (
      work_key TEXT PRIMARY KEY REFERENCES restart_pending_resumes(invoke_id),
      handoff_key TEXT NOT NULL,
      ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0,1))
    ); CREATE INDEX IF NOT EXISTS idx_handoff_signals_blocker ON prototype_handoff_signals(handoff_key)`);
  }

  /** Called inside the actual entry + attachment transaction, after all validations. */
  admit(entry: Entry): void {
    if (entry.entryType !== "user" || entry.senderType !== "user" || entry.source !== "web" || !entry.yieldTargets?.length) return;
    this.admitTargets(entry.id, entry.conversationId, entry.yieldTargets, entry.createdAt);
  }

  private admitTargets(entryId: string, conversationId: string, targets: readonly string[], createdAt: string): void {
    const blocked = this.db.prepare(`SELECT p.otter_id,r.work_key FROM conversation_participants p
      JOIN conversations c ON c.id=p.conversation_id AND c.kind<>'external' AND c.status='active'
      JOIN otters o ON o.id=p.otter_id AND o.status='active'
      JOIN prototype_keyed_handoffs h ON json_extract(h.admission_json,'$.otterId')=p.otter_id
      JOIN prototype_handoff_reservations r ON r.work_key=h.work_key
      WHERE p.conversation_id=? AND p.status='active' AND p.otter_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM conversation_runtime_routes WHERE conversation_id=c.id)`)
      .all(conversationId, JSON.stringify(targets)) as Array<{ otter_id: string; work_key: string }>;
    const queue = new SqliteResumePendingRepository(this.db);
    for (const row of blocked) {
      const key = queue.enqueueExact({ conversationId, otterId: row.otter_id, triggerEntryId: entryId }, createdAt);
      this.db.prepare(`INSERT INTO prototype_handoff_signals(work_key,handoff_key) VALUES(?,?) ON CONFLICT DO NOTHING`).run(key, row.work_key);
    }
  }

  /** A handoff can have been admitted between message commit and live route entry. */
  ownOrAdmitAtRoute(conversationId: string, otterId: string, entryId: string): boolean {
    return this.db.transaction(() => {
      const key = exactResumeKey(conversationId, otterId, entryId);
      const exists = this.db.prepare("SELECT 1 FROM prototype_handoff_signals WHERE work_key=?");
      if (exists.get(key)) return true;
      const eligible = this.db.prepare(`SELECT created_at FROM entries
        WHERE id=? AND conversation_id=? AND entry_type='user' AND sender_type='user' AND status='completed'
          AND source='web' AND json_valid(yield_targets)
          AND ? IN (SELECT value FROM json_each(yield_targets))`).get(entryId, conversationId, otterId) as { created_at: string } | undefined;
      if (!eligible) return false;
      this.admitTargets(entryId, conversationId, [otterId], eligible.created_at);
      return !!exists.get(key);
    }).immediate();
  }

  ready(key: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM prototype_handoff_signals m JOIN restart_pending_resumes q ON q.invoke_id=m.work_key
      WHERE m.work_key=? AND m.ready=1 AND q.status='pending'
      AND NOT EXISTS (SELECT 1 FROM prototype_handoff_reservations r JOIN prototype_keyed_handoffs h ON h.work_key=r.work_key
        WHERE json_extract(h.admission_json,'$.otterId')=q.otter_id)`).get(key);
  }
}
