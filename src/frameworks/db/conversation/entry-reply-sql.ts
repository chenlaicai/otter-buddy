import type Database from "better-sqlite3";
import type { Entry } from "@entities/conversation/entry";
import type { EntryRow } from "./sqlite-entry-row";

export function persistEntryReplyOrigin(db: Database.Database, entry: Entry): void {
    const origin = entry.replyOrigin;
    if (!origin || entry.entryType !== "speak" || entry.source === "external") return;
    try {
      db.prepare(`
        UPDATE entries AS reply SET reply_origin_target_id = @target, reply_origin_kind = @kind
        WHERE reply.id = @id AND EXISTS (
          SELECT 1 FROM entries AS source WHERE source.id = @target AND source.conversation_id = reply.conversation_id
            AND source.sequence_num < reply.sequence_num AND source.status = 'completed'
            AND COALESCE(source.source, '') <> 'external'
            AND ((@kind = 'handoff' AND source.entry_type = 'speak' AND source.sender_type = 'otter') OR
                 (@kind IN ('direct_input','declared_reply') AND source.entry_type = 'user' AND source.sender_type = 'user'))
        )
      `).run({ id: entry.id, target: origin.entryId, kind: origin.kind });
    } catch { /* Optional attribution must not roll back the speech. */ }
}

export function readReplyTargets(db: Database.Database, conversationId: string, ids: string[]): EntryRow[] {
    if (!ids.length || ids.length > 40) return [];
    const rows = db.prepare(`SELECT * FROM entries WHERE conversation_id = ?
      AND id IN (${ids.map(() => "?").join(",")}) AND status = 'completed'
      AND entry_type IN ('user','speak') AND COALESCE(source, '') <> 'external'`)
      .all(conversationId, ...ids) as EntryRow[];
    return rows;
}

export function readReplyPage(db: Database.Database, conversationId: string, filter: { owner: string } | { target: string }, cursor: number | undefined, limit: number): EntryRow[] {
    const mine = "owner" in filter;
    const ordering = mine ? "sequence_num < ? ORDER BY sequence_num DESC" : "sequence_num > ? ORDER BY sequence_num ASC";
    const predicate = mine
      ? "entry_type = 'user' AND sender_type = 'user' AND source = 'web' AND json_extract(metadata, '$.authoredByUserId') = ?"
      : "entry_type = 'speak' AND reply_origin_target_id = ?";
    const rows = db.prepare(`SELECT * FROM entries WHERE conversation_id = ?
      AND status = 'completed' AND COALESCE(source, '') <> 'external' AND ${predicate} AND ${ordering} LIMIT ?`)
      .all(conversationId, mine ? filter.owner : filter.target, cursor ?? (mine ? Number.MAX_SAFE_INTEGER : 0), Math.min(limit, 41)) as EntryRow[];
    return rows;
}
