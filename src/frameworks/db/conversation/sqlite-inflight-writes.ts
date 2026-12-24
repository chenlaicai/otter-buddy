import type Database from "better-sqlite3";

export function failInFlightEntries(db: Database.Database, failedAt: string, noticeBody: string, options: {
  skipEntryIds?: ReadonlySet<string>;
  upsertEntryFts: (entryId: string, body: string) => void;
}): number {
  const inFlight = db.prepare(
    "SELECT id, conversation_id, sequence_num FROM entries WHERE status IN ('streaming', 'speaking')",
  ).all() as Array<{ id: string; conversation_id: string; sequence_num: number }>;
  if (inFlight.length === 0) return 0;

  let count = 0;
  db.transaction(() => {
    for (const entry of inFlight) {
      db.prepare("UPDATE entries SET status = 'failed', completed_at = ? WHERE id = ?").run(failedAt, entry.id);
      if (!options.skipEntryIds?.has(entry.id)) {
        const noticeId = `notice-${entry.id}`;
        const maxSeq = db.prepare("SELECT MAX(sequence_num) as max_seq FROM entries WHERE conversation_id = ?")
          .get(entry.conversation_id) as { max_seq: number };
        const newSeq = (maxSeq.max_seq ?? 0) + 1;
        db.prepare(`INSERT INTO entries (
          id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
          body, status, sender_name, created_at, completed_at
        ) VALUES (?, ?, ?, 'system', 'system', 'system', ?, 'completed', 'system', ?, ?)`)
          .run(noticeId, entry.conversation_id, newSeq, noticeBody, failedAt, failedAt);
        options.upsertEntryFts(noticeId, noticeBody);
      }
      count++;
    }
  })();
  return count;
}
