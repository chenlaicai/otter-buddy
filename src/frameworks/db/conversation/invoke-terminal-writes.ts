import type Database from "better-sqlite3";
import type { Entry } from "@entities/conversation/entry";
import type { YieldCommit } from "@usecases/conversation/entry-repository";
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

function routingBindings(yieldEntry: Entry, endEntry?: Entry | null) {
  const targets = yieldEntry.yieldTargets ?? [];
  const role = yieldEntry.metadata?.assignmentRole ?? null;
  return {
    targets: targets.length ? JSON.stringify(targets) : null,
    role,
    externalAllowed: targets.length === 1 && targets[0] === 'user' && !role ? 1 : 0,
    yieldReason: yieldEntry.metadata?.yieldReason ?? null,
    yieldReply: yieldEntry.metadata?.replyToYield ?? null,
    endPresent: Number(Boolean(endEntry)),
  };
}

const YIELD_WHERE = `    WHERE i.id = @invokeId AND i.conversation_id = @conversationId AND i.otter_id = @otterId
      AND i.status IN ('running', 'completed')
      AND @targets IS NOT NULL
      AND (@endPresent = 0 OR NOT EXISTS (
        SELECT 1 FROM entries ee WHERE ee.conversation_id = i.conversation_id AND ee.invoke_id = i.id AND ee.entry_type = 'invoke_end'
      ))
      AND (COALESCE(json_extract(i.metadata, '$.externalProfile'), '') <> 'restricted' OR @externalAllowed = 1)
      AND NOT EXISTS (
        SELECT 1 FROM entries prev
        WHERE prev.conversation_id = i.conversation_id AND prev.invoke_id = i.id
          AND prev.entry_type = 'yield'
          AND COALESCE(prev.yield_targets, '') = COALESCE(@targets, '')
          AND COALESCE(json_extract(prev.metadata, '$.yieldReason'), '') = COALESCE(@yieldReason, '')
          AND COALESCE(json_extract(prev.metadata, '$.replyToYield'), '') = COALESCE(@yieldReply, '')
          AND NOT EXISTS (
            SELECT 1 FROM entries later WHERE later.conversation_id = i.conversation_id AND later.invoke_id = i.id
              AND later.sequence_num > prev.sequence_num AND later.entry_type <> 'invoke_end'
          )
      )`;

/** 普通交棒只更新路由。房间交回 user 才一并终结；事务内复核模式与发言新鲜度。 */
export function claimYieldCommit(db: Database.Database, { endEntry, otterId, yieldEntry, roomUserAttempt, previousRoomUserAttempt, roomTeamAttempt }: YieldCommit) {
  const recipients = (yieldEntry.yieldTargets ?? []).filter(target => target !== "user");
  const row = db.prepare(`
    UPDATE invokes AS i SET status = CASE WHEN @now IS NULL THEN status ELSE 'completed' END,
      ended_at = COALESCE(@now, ended_at), talking_stone_passed_to = @targets,
      metadata = CASE WHEN @team IS NOT NULL AND @role IS NOT NULL THEN json_set(COALESCE(metadata, '{}'), '$.roomTeamAttempt', @team, '$.yieldAssignmentRole', @role)
        WHEN @team IS NOT NULL THEN json_set(json_remove(metadata, '$.yieldAssignmentRole'), '$.roomTeamAttempt', @team)
        WHEN @attempt IS NOT NULL THEN json_set(json_remove(metadata, '$.yieldAssignmentRole'), '$.roomUserYieldCommitted', 1, '$.roomUserAttempt', json(@attempt))
        WHEN @role IS NULL THEN json_remove(metadata, '$.yieldAssignmentRole')
        ELSE json_set(COALESCE(metadata, '{}'), '$.yieldAssignmentRole', @role) END
    ${YIELD_WHERE}
      AND (@reply IS NULL OR (@now IS NULL AND @role IS NULL AND i.status='running'
        AND json_extract(i.metadata,'$.externalProfile') IS NULL
        AND EXISTS (SELECT 1 FROM entries y JOIN invokes source ON source.id=y.invoke_id
          WHERE y.id=@reply AND y.conversation_id=i.conversation_id AND y.entry_type='yield' AND y.status='completed'
            AND source.conversation_id=i.conversation_id AND @targets=json_array(source.otter_id)
            AND json_extract(y.metadata,'$.replyToYield') IS NULL AND json_extract(y.metadata,'$.assignmentRole') IS NULL
            AND EXISTS (SELECT 1 FROM json_each(y.yield_targets) WHERE value=i.otter_id))
        AND NOT EXISTS (SELECT 1 FROM entries prior JOIN invokes receiver ON receiver.id=prior.invoke_id
          WHERE prior.conversation_id=i.conversation_id AND receiver.otter_id=i.otter_id
            AND prior.entry_type='yield' AND json_extract(prior.metadata,'$.replyToYield')=@reply)))
      AND ((@team IS NOT NULL AND @now IS NULL AND i.status='running' AND json_extract(i.metadata, '$.executionMode')=@roomMode AND json_extract(i.metadata, '$.externalProfile') IS NULL)
        OR (@reply IS NOT NULL AND @now IS NULL)
        OR (@attempt IS NULL AND @now IS NULL AND i.status = 'running' AND json_extract(i.metadata, '$.executionMode') IS NOT @roomMode)
        OR (@attempt IS NULL AND @now IS NULL AND @teamTargets=1 AND i.status='running' AND json_extract(i.metadata, '$.executionMode')=@roomMode)
        OR (@attempt IS NULL AND @now IS NOT NULL AND json_extract(i.metadata, '$.executionMode') = @roomMode)
        OR (@now IS NULL AND @attempt IS NOT NULL AND @targets='["user"]' AND @role IS NULL AND i.status='running'
          AND json_extract(i.metadata, '$.executionMode')=@roomMode
          AND (json_extract(i.metadata, '$.roomUserAttempt')=@attempt OR json_extract(i.metadata, '$.roomUserAttempt') IS @previousAttempt)
          AND json_extract(i.metadata, '$.roomAssignmentKey') IS NULL
          AND json_extract(i.metadata, '$.assignmentRole') IS NULL
          AND json_extract(i.metadata, '$.roomOrdinaryRestartEligible') IS NULL
          AND json_extract(i.metadata, '$.roomYieldFence') IS NULL
          AND json_extract(i.metadata, '$.externalProfile') IS NULL))
      AND (json_extract(i.metadata, '$.executionMode') IS NOT @roomMode OR @teamTargets=0 OR (
        EXISTS (SELECT 1 FROM conversations c WHERE c.id=i.conversation_id AND c.status='active' AND c.kind='normal')
        AND NOT EXISTS (
          SELECT 1 FROM json_each(@members) m WHERE NOT EXISTS (
            SELECT 1 FROM conversation_participants p JOIN otters o ON o.id=p.otter_id
            WHERE p.conversation_id=i.conversation_id AND p.otter_id=m.value AND p.status='active' AND o.status='active'
          )
        )
      ))
      AND (json_extract(i.metadata, '$.roomYieldFence') IS NULL OR EXISTS (
        SELECT 1 FROM entries y WHERE y.invoke_id = i.id AND y.entry_type = 'yield'
          AND json_extract(y.metadata, '$.roomAssignments') IS NOT NULL))
    RETURNING *
  `).get({
    team: roomTeamAttempt ?? null, reply: yieldEntry.metadata?.replyToYield ?? null, now: endEntry?.createdAt ?? null, attempt: roomUserAttempt ? JSON.stringify(roomUserAttempt) : null, previousAttempt: previousRoomUserAttempt ? JSON.stringify(previousRoomUserAttempt) : null, roomMode: ROOM_EXECUTION_MODE, invokeId: yieldEntry.invokeId, conversationId: yieldEntry.conversationId, otterId,
    teamTargets: recipients.length ? 1 : 0, members: JSON.stringify([otterId, ...recipients]),
    ...routingBindings(yieldEntry, endEntry),
  }) as InvokeRow | undefined;
  return row ? rowToInvoke(row) : null;
}

/** 不看末次 speak：交棒后仍可发言。running CAS 保证重复收尾或取消后不能补写成功。 */
export function claimYieldedInvokeEnd(db: Database.Database, end: Entry, otterId: string, team?: string): boolean {
  return !!db.prepare(`UPDATE invokes AS i SET status = 'completed', ended_at = @now
    WHERE i.id = @invokeId AND i.conversation_id = @conversationId AND i.otter_id = @otterId
      AND i.status = 'running' AND (json_extract(i.metadata, '$.executionMode') IS NOT @roomMode
        OR (@team IS NOT NULL AND json_extract(i.metadata, '$.roomTeamAttempt')=@team
          AND json_extract(i.metadata, '$.roomUserYieldCommitted') IS NULL
          AND json_extract(i.metadata, '$.externalProfile') IS NULL
          AND json_extract(i.metadata, '$.roomYieldFence') IS NULL))
      AND EXISTS (SELECT 1 FROM entries y WHERE y.invoke_id = i.id AND y.conversation_id = i.conversation_id
        AND y.entry_type = 'yield' AND y.status = 'completed')
  `).run({ team: team ?? null, now: end.createdAt, invokeId: end.invokeId, conversationId: end.conversationId, otterId, roomMode: ROOM_EXECUTION_MODE }).changes;
}
