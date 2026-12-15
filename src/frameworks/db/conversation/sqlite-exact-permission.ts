import type Database from "better-sqlite3";

export function canDispatchExact(db: Database.Database, conversationId: string, otterId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM conversation_participants p JOIN conversations c ON c.id=p.conversation_id
    JOIN otters o ON o.id=p.otter_id WHERE p.conversation_id=? AND p.otter_id=? AND p.status='active' AND o.status='active'
      AND c.kind<>'external' AND c.status='active' AND NOT EXISTS
        (SELECT 1 FROM conversation_runtime_routes WHERE conversation_id=c.id)`).get(conversationId, otterId);
}

/** Caller must have checked the exact reservation and updated the owned queue item. */
export function readyHandoffSignals(db: Database.Database, key: string): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prototype_handoff_signals'").get()) {
    db.prepare('UPDATE prototype_handoff_signals SET ready=1 WHERE handoff_key=?').run(key);
  }
}
