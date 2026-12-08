import type Database from "better-sqlite3";
import type { Entry } from "@entities/conversation/entry";
import type { RoomYieldFence, RoomYieldProjection, RoomYieldReceipt, RoomYieldReservation, SuccessfulInvokeEnd } from "@usecases/conversation/entry-repository";
import { ROOM_EXECUTION_MODE } from "@entities/conversation/execution-mode";
import { rowToInvoke, type InvokeRow } from "./sqlite-invoke-repository";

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
      AND (json_extract(i.metadata, '$.roomYieldFence') IS NULL OR EXISTS (
        SELECT 1 FROM entries y WHERE y.invoke_id = i.id AND y.entry_type = 'yield'
          AND json_extract(y.metadata, '$.roomAssignments') IS NOT NULL))
      AND (i.status = 'running' OR (i.status = 'completed' AND ${HAS_UNTERMINATED_SPEAK}))
  `).run({ status, now: end.createdAt, invokeId: end.invokeId, conversationId: end.conversationId,
    otterId, returnTargets: returnTargets ? JSON.stringify(returnTargets) : null }).changes;
}

function routingBindings(yieldEntry?: Entry) {
  if (!yieldEntry) return { routed: 0, targets: null, role: null, externalAllowed: 0 };
  const targets = yieldEntry.yieldTargets ?? [];
  const role = yieldEntry.metadata?.assignmentRole ?? null;
  return {
    routed: 1,
    targets: targets.length ? JSON.stringify(targets) : null,
    role,
    externalAllowed: targets.length === 1 && targets[0] === 'user' && !role && !yieldEntry.metadata?.userActionRequired ? 1 : 0,
  };
}

const SUCCESSFUL_END_WHERE = `    WHERE i.id = @invokeId AND i.conversation_id = @conversationId AND i.otter_id = @otterId
      AND i.status IN ('running', 'completed')
      AND ((@routed = 0
        AND COALESCE(json_extract(i.metadata, '$.assignmentRole'), '') <> 'reviewer'
        AND COALESCE(json_extract(i.metadata, '$.externalProfile'), '') <> 'restricted'
        AND EXISTS (SELECT 1 FROM otters o WHERE o.id = i.otter_id AND o.type = 'big'))
        OR (@routed = 1 AND @targets IS NOT NULL
          AND (COALESCE(json_extract(i.metadata, '$.externalProfile'), '') <> 'restricted' OR @externalAllowed = 1)))
      AND EXISTS (
        SELECT 1 FROM entries s
        WHERE s.id = @speakEntryId AND s.conversation_id = i.conversation_id AND s.invoke_id = i.id
          AND s.entry_type = 'speak' AND s.sender_type = 'otter' AND s.sender_id = i.otter_id
          AND s.status = 'completed' AND LENGTH(TRIM(s.body)) > 0
          AND NOT EXISTS (
            SELECT 1 FROM entries e WHERE e.conversation_id = i.conversation_id AND e.invoke_id = i.id
              AND e.entry_type IN ('invoke_end', 'speak') AND e.sequence_num > s.sequence_num
          )
      )`;

/** 同一轮归属/新鲜度谓词，不因是否接棒走两套仲裁。角色条件只限各自行为。 */
export function claimSuccessfulInvokeEnd(db: Database.Database, { endEntry, otterId, speakEntryId, yieldEntry }: SuccessfulInvokeEnd) {
  const row = db.prepare(`
    UPDATE invokes AS i SET status = 'completed', ended_at = @now,
      talking_stone_passed_to = COALESCE(@targets, talking_stone_passed_to),
      metadata = CASE WHEN @routed = 0 THEN metadata
        WHEN @role IS NULL THEN json_remove(metadata, '$.yieldAssignmentRole')
        ELSE json_set(COALESCE(metadata, '{}'), '$.yieldAssignmentRole', @role) END
    ${SUCCESSFUL_END_WHERE}
      AND (json_extract(i.metadata, '$.roomYieldFence') IS NULL OR EXISTS (
        SELECT 1 FROM entries y WHERE y.invoke_id = i.id AND y.entry_type = 'yield'
          AND json_extract(y.metadata, '$.roomAssignments') IS NOT NULL))
    RETURNING *
  `).get({
    now: endEntry.createdAt, invokeId: endEntry.invokeId, conversationId: endEntry.conversationId, otterId, speakEntryId,
    ...routingBindings(yieldEntry),
  }) as InvokeRow | undefined;
  return row ? rowToInvoke(row) : null;
}

function sameTargets(left: readonly string[] | null, right: readonly string[] | null): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
}

function matchesRoomYieldReservation(fence: RoomYieldFence, input: RoomYieldReservation): boolean {
  return fence.key === input.key && fence.speakEntryId === input.speakEntryId
    && sameTargets(fence.yieldEntry.yieldTargets, input.yieldEntry.yieldTargets)
    && fence.yieldEntry.metadata?.assignmentRole === input.yieldEntry.metadata?.assignmentRole;
}

/** Reserve business authorization before the room commit; no visible yield is written yet. */
export function reserveRoomYield(db: Database.Database, input: RoomYieldReservation): RoomYieldFence | null {
  const { endEntry, otterId, speakEntryId, yieldEntry } = input;
  const targets = yieldEntry.yieldTargets?.filter(target => target !== 'user') ?? [];
  if (!targets.length) return null;
  return db.transaction(() => {
    const row = db.prepare(`SELECT json_extract(metadata, '$.roomYieldFence') AS fence FROM invokes
      WHERE id = ? AND conversation_id = ? AND otter_id = ? AND json_extract(metadata, '$.executionMode') = ?`)
      .get(endEntry.invokeId, endEntry.conversationId, otterId, ROOM_EXECUTION_MODE) as { fence: string | null } | undefined;
    if (!row) return null;
    if (row.fence) {
      const fence = JSON.parse(row.fence) as RoomYieldFence;
      if (matchesRoomYieldReservation(fence, input)) return fence;
      const projected = db.prepare("SELECT 1 FROM entries WHERE id = ? AND entry_type = 'yield' AND json_extract(metadata, '$.roomAssignments') IS NOT NULL")
        .get(fence.yieldEntry.id);
      if (!projected) return null;
    }
    const speak = db.prepare("SELECT body FROM entries WHERE id = ?").get(speakEntryId) as { body: string | null } | undefined;
    if (!speak?.body) return null;
    const fence = { ...input, instruction: speak.body };
    const participants = [...new Set([otterId, ...targets])];
    const participantBindings = Object.fromEntries(participants.map((id, index) => [`participant${index}`, id]));
    const won = db.prepare(`UPDATE invokes AS i SET metadata = json_set(metadata, '$.roomYieldFence', json(@fence))
      ${SUCCESSFUL_END_WHERE}
      AND json_extract(i.metadata, '$.externalProfile') IS NOT 'restricted'
      AND json_extract(i.metadata, '$.executionMode') = @roomMode
      AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = i.conversation_id AND c.status = 'active' AND c.kind = 'normal')
      AND (SELECT COUNT(*) FROM conversation_participants p JOIN otters o ON o.id = p.otter_id
        WHERE p.conversation_id = i.conversation_id AND p.otter_id IN (${participants.map((_, index) => `@participant${index}`).join(',')})
          AND p.status = 'active' AND o.status = 'active') = @participantCount
      RETURNING id`).get({
      invokeId: endEntry.invokeId, conversationId: endEntry.conversationId, otterId, speakEntryId,
      ...routingBindings(yieldEntry), roomMode: ROOM_EXECUTION_MODE, fence: JSON.stringify(fence),
      participantCount: participants.length, ...participantBindings,
    });
    return won ? fence : null;
  }).immediate();
}

export function projectRoomYield(db: Database.Database, fence: RoomYieldFence, receipt: RoomYieldReceipt, io: {
  read(id: string): Entry | undefined; insert(entry: Entry): void;
}): RoomYieldProjection {
  if (receipt.key !== fence.key || !receipt.assignments.length) throw new Error("Invalid room assignment receipt");
  const targets = [...new Set(fence.yieldEntry.yieldTargets?.filter(target => target !== 'user') ?? [])];
  if (receipt.assignments.length !== targets.length || receipt.assignments.some(assignment =>
    !assignment.taskId || !assignment.entryId || !targets.includes(assignment.target))) {
    throw new Error("Room assignment receipt does not cover the authorized targets");
  }
  return db.transaction(() => {
    const { yieldEntry, endEntry } = fence;
    const row = db.prepare(`SELECT * FROM invokes WHERE id = ? AND conversation_id = ? AND otter_id = ?
      AND json_extract(metadata, '$.executionMode') = ? AND json_extract(metadata, '$.roomYieldFence') = ?`)
      .get(endEntry.invokeId, endEntry.conversationId, fence.otterId, ROOM_EXECUTION_MODE, JSON.stringify(fence)) as InvokeRow | undefined;
    if (!row) throw new Error("Room assignment has no matching authorization fence");
    const previous = io.read(yieldEntry.id);
    if (previous) {
      if (JSON.stringify(previous.metadata?.roomAssignments) !== JSON.stringify(receipt.assignments)) {
        throw new Error("Room assignment projection conflicts with prior receipt");
      }
      return { invoke: rowToInvoke(row), yieldEntry: previous, invokeEndEntry: io.read(endEntry.id)! };
    }
    io.insert({ ...yieldEntry, metadata: { ...yieldEntry.metadata, roomAssignments: receipt.assignments } });
    io.insert(endEntry);
    const updated = db.prepare(`UPDATE invokes SET status = 'completed', ended_at = ?, talking_stone_passed_to = ?
      WHERE id = ? RETURNING *`).get(endEntry.createdAt, JSON.stringify(yieldEntry.yieldTargets), endEntry.invokeId) as InvokeRow;
    return { invoke: rowToInvoke(updated), yieldEntry: io.read(yieldEntry.id)!, invokeEndEntry: io.read(endEntry.id)! };
  }).immediate();
}
