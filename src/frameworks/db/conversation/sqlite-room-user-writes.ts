import { ROOM_EXECUTION_MODE } from "@entities/conversation/execution-mode";
import type { Entry } from "@entities/conversation/entry";
import type { RoomUserAttempt } from "@usecases/conversation/entry-repository";
import type Database from "better-sqlite3";

export function bindRoomUserAttempt(db: Database.Database, input: { invokeId: string; conversationId: string; actorId: string; attempt: RoomUserAttempt; previous: RoomUserAttempt | null }): boolean {
  const { invokeId, conversationId, actorId, attempt, previous } = input;
  return db.prepare(`UPDATE invokes SET metadata=json_set(metadata, '$.roomUserAttempt', json(@next))
    WHERE id=@invokeId AND conversation_id=@conversationId AND otter_id=@actorId AND status='running'
    AND json_extract(metadata, '$.executionMode')=@mode AND json_extract(metadata, '$.roomUserAttempt') IS @previous
    AND json_extract(metadata, '$.roomAssignmentKey') IS NULL AND json_extract(metadata, '$.roomYieldFence') IS NULL
    AND json_extract(metadata, '$.externalProfile') IS NULL`)
    .run({invokeId,conversationId,actorId,next:JSON.stringify(attempt),previous:previous ? JSON.stringify(previous) : null,mode:ROOM_EXECUTION_MODE}).changes === 1;
}

export function markRoomUserEndUnconfirmed(db: Database.Database, notice: Entry, otterId: string, insert: (entry: Entry) => void): boolean {
  return db.transaction(() => {
    const changed=db.prepare(`UPDATE invokes SET status='failed',ended_at=@now
      WHERE id=@invokeId AND conversation_id=@conversationId AND otter_id=@otterId AND status='running'
      AND json_extract(metadata,'$.executionMode')=@mode AND json_extract(metadata,'$.roomUserYieldCommitted')=1
      AND json_extract(metadata,'$.roomYieldFence') IS NULL
      AND json_extract(metadata,'$.roomOrdinaryRestartEligible') IS NULL`)
      .run({invokeId:notice.invokeId,conversationId:notice.conversationId,otterId,now:notice.createdAt,mode:ROOM_EXECUTION_MODE});
    if (!changed.changes) return false;
    insert(notice);
    return true;
  }).immediate();
}

export function completeRoomUserAttempt(db: Database.Database, end: Entry, actorId: string, verified: RoomUserAttempt, insert: (entry: Entry) => void): boolean {
  return db.transaction(() => {
    const won = db.prepare(`UPDATE invokes AS i SET status='completed', ended_at=@now
      WHERE i.id=@invokeId AND i.conversation_id=@conversationId AND i.otter_id=@actorId AND i.status='running'
      AND json_extract(i.metadata, '$.executionMode')=@mode
      AND json_extract(i.metadata, '$.roomUserAttempt')=@attempt
      AND json_extract(i.metadata, '$.roomAssignmentKey') IS NULL AND json_extract(i.metadata, '$.roomYieldFence') IS NULL
      AND EXISTS(SELECT 1 FROM entries e WHERE e.invoke_id=i.id AND e.conversation_id=i.conversation_id
        AND e.status='completed' AND e.entry_type='yield' AND e.yield_targets='["user"]'
        AND json_extract(e.metadata, '$.roomUserAttempt')=@token)`)
      .run({invokeId:end.invokeId,conversationId:end.conversationId,actorId,now:end.createdAt,
        mode:ROOM_EXECUTION_MODE,attempt:JSON.stringify(verified),token:verified.token});
    if (!won.changes) return false;
    insert(end);
    return true;
  }).immediate();
}
