import type { Entry, EntrySource, EntryStatus, EntryType, SenderType } from "@entities/conversation/entry";
import type { EntryMetadata } from "@entities/conversation/entry";

export interface EntryRow {
  id: string;
  conversation_id: string;
  sequence_num: number;
  entry_type: string;
  sender_type: string | null;
  sender_id: string | null;
  body: string | null;
  invoke_id: string | null;
  yield_targets: string | null;
  status: string;
  source: string | null;
  metadata: string | null;
  sender_name: string;
  reply_origin_target_id?: string | null;
  reply_origin_kind?: NonNullable<Entry["replyOrigin"]>["kind"] | null;
  context_tokens: number | null;
  context_tokens_max: number | null;
  created_at: string;
  completed_at: string | null;
}

export function rowToEntry(row: EntryRow): Entry {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sequenceNum: row.sequence_num,
    entryType: row.entry_type as EntryType,
    senderType: row.sender_type as SenderType | null,
    senderId: row.sender_id,
    body: row.body,
    invokeId: row.invoke_id,
    yieldTargets: row.yield_targets ? JSON.parse(row.yield_targets) as string[] : null,
    status: row.status as EntryStatus,
    source: (row.source ?? null) as EntrySource,
    metadata: row.metadata ? JSON.parse(row.metadata) as EntryMetadata : null,
    ...(row.reply_origin_target_id && row.reply_origin_kind && { replyOrigin: { entryId: row.reply_origin_target_id, kind: row.reply_origin_kind } }),
    senderName: row.sender_name ?? "",
    contextTokens: row.context_tokens,
    contextTokensMax: row.context_tokens_max,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}
