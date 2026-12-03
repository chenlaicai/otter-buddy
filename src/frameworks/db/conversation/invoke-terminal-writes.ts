import type Database from "better-sqlite3";
import type { Entry } from "@entities/conversation/entry";

// 同一 invoke 可有多轮队列工作。旧终态之后又有本獭的发言，才有新一轮可结束。
const HAS_UNTERMINATED_SPEAK = `EXISTS (
  SELECT 1 FROM entries s WHERE s.invoke_id = i.id AND s.conversation_id = i.conversation_id
    AND s.entry_type = 'speak' AND s.sender_type = 'otter' AND s.sender_id = i.otter_id AND s.status = 'completed'
    AND LENGTH(TRIM(s.body)) > 0
    AND NOT EXISTS (
      SELECT 1 FROM entries e WHERE e.invoke_id = i.id AND e.conversation_id = i.conversation_id
        AND e.entry_type = 'invoke_end' AND e.sequence_num > s.sequence_num
    )
)`;

export function hasUnterminatedSpeak(db: Database.Database, invokeId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM invokes i WHERE i.id = ? AND ${HAS_UNTERMINATED_SPEAK}`).get(invokeId);
}

/** 仅有历史终态和之后真实未结束的发言时，才算可中断的 completed 续轮。 */
export function hasOpenCompletedContinuation(db: Database.Database, invokeId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM invokes i WHERE i.id = ? AND i.status = 'completed'
    AND EXISTS (SELECT 1 FROM entries e WHERE e.invoke_id = i.id AND e.conversation_id = i.conversation_id
      AND e.entry_type = 'invoke_end')
    AND ${HAS_UNTERMINATED_SPEAK}`).get(invokeId);
}

/** 调用方在同一事务内插入结束条目；旧派工由提交条目独立处理，不能被回传覆盖。 */
export function claimAbnormalInvokeEnd(db: Database.Database, end: Entry, otterId: string, status: "aborted" | "failed", returnTargets?: string[]): boolean {
  return !!db.prepare(`
    UPDATE invokes AS i SET status = @status, ended_at = @now,
      talking_stone_passed_to = COALESCE(talking_stone_passed_to, @returnTargets)
    WHERE i.id = @invokeId AND i.conversation_id = @conversationId AND i.otter_id = @otterId
      AND (i.status = 'running' OR (i.status = 'completed' AND ${HAS_UNTERMINATED_SPEAK}))
  `).run({ status, now: end.createdAt, invokeId: end.invokeId, conversationId: end.conversationId,
    otterId, returnTargets: returnTargets ? JSON.stringify(returnTargets) : null }).changes;
}

/** 在同一事务内验证本次已复核的最后发言，保留已提交的旧派工。 */
export function claimSuccessfulClose(db: Database.Database, endEntry: Entry, otterId: string, speakEntryId: string): boolean {
  return !!db.prepare(`
    UPDATE invokes AS i SET status = 'completed', ended_at = @now
    WHERE i.id = @invokeId AND i.conversation_id = @conversationId AND i.otter_id = @otterId
      AND i.status IN ('running', 'completed')
      AND COALESCE(json_extract(i.metadata, '$.assignmentRole'), '') <> 'reviewer'
      AND COALESCE(json_extract(i.metadata, '$.externalProfile'), '') <> 'restricted'
      AND EXISTS (SELECT 1 FROM otters o WHERE o.id = i.otter_id AND o.type = 'big')
      AND EXISTS (
        SELECT 1 FROM entries s
        WHERE s.id = @speakEntryId AND s.conversation_id = i.conversation_id AND s.invoke_id = i.id
          AND s.entry_type = 'speak' AND s.sender_type = 'otter' AND s.sender_id = i.otter_id
          AND s.status = 'completed' AND LENGTH(TRIM(s.body)) > 0
          AND NOT EXISTS (
            SELECT 1 FROM entries e WHERE e.conversation_id = i.conversation_id AND e.invoke_id = i.id
              AND e.entry_type IN ('invoke_end', 'speak') AND e.sequence_num > s.sequence_num
          )
      )
  `).run({ now: endEntry.createdAt, invokeId: endEntry.invokeId, conversationId: endEntry.conversationId, otterId, speakEntryId }).changes;
}
