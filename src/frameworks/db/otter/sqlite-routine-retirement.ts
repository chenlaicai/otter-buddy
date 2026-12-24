import type Database from "better-sqlite3";
import {
  preserveOtter, type RetirementSnapshot, type RoutineRetirementScope, type RoutineRetirementStore,
} from "@usecases/otter/routine-retirement";
import { hasDurableCompletionProof } from "./routine-retirement-durable-proof";

interface Binding {
  name: string;
  generation: string;
  mode: string | null;
  epoch: number | null;
}

type Witness = { id: string };

/** This retires only the host binding of a uniquely owned, ordinary temporary otter.
 * All unfinished or unclassifiable work is a veto, not an instruction to cancel it. */
export class SqliteRoutineRetirement implements RoutineRetirementStore {
  constructor(private readonly db: Database.Database, private readonly durableSessionsDir?: string) {}

  inspect(scope: RoutineRetirementScope): RetirementSnapshot {
    return this.db.transaction(() => this.read(scope))();
  }

  commit(scope: RoutineRetirementScope, read: RetirementSnapshot, at: string): void {
    this.db.transaction(() => {
      const current = this.read(scope);
      if (current.generation !== read.generation || current.roomEpoch !== read.roomEpoch
        || current.lastInvoke !== read.lastInvoke || current.deliveryEntryId !== read.deliveryEntryId
        || current.roomDeliveryKey !== read.roomDeliveryKey
        || JSON.stringify(current.roomKeys) !== JSON.stringify(read.roomKeys)) {
        preserveOtter(scope.otterId, "读回以后收到新任务或换了会话");
      }
      this.archiveAndLeave(scope, read.generation, at);
    }).immediate();
  }

  private archiveAndLeave({ otterId, conversationId }: RoutineRetirementScope, generation: string, at: string) {
    const archive = this.db.prepare(`UPDATE otter_sessions SET status='archived', archived_at=?,
      archive_reason='dissolve', is_negative_case=0 WHERE id=? AND otter_id=? AND status='active'`).run(at, generation, otterId);
    const leave = this.db.prepare(`UPDATE conversation_participants SET status='left', left_at=?
      WHERE conversation_id=? AND otter_id=? AND status='active'`).run(at, conversationId, otterId);
    const retired = this.db.prepare(`UPDATE otters SET status='dissolved', dissolved_at=?
      WHERE id=? AND type='small' AND status='active'`).run(at, otterId);
    if (archive.changes !== 1 || leave.changes !== 1 || retired.changes !== 1) {
      preserveOtter(otterId, "会话、名册和执行体不能在同一事务提交");
    }
  }

  private read(scope: RoutineRetirementScope): RetirementSnapshot {
    const { otterId, conversationId } = scope;
    const binding = this.binding(scope);
    this.assertNoOtherWork(scope, binding.name);
    const running = this.db.prepare(`SELECT id FROM invokes WHERE otter_id=? AND status='running' LIMIT 1`).get(otterId) as Witness | undefined;
    if (running) preserveOtter(otterId, `运行 ${running.id} 未结束`);
    const fence = this.unprojectedRoomWork(conversationId, otterId);
    if (fence) preserveOtter(otterId, `房间派工 ${fence.id} 未投影`);
    const roomKeys: string[] = [];
    const directed = this.directedEntries(scope);
    for (const entry of directed) {
      if (entry.formal !== null) {
        if (binding.epoch === null || !entry.formal) preserveOtter(otterId, `房间派工 ${entry.id} 的受理凭证不明`);
        roomKeys.push(entry.formal);
      } else if (!this.isDirectedFinished({ conversationId, otterId }, entry)) {
        preserveOtter(otterId, `定向工作 ${entry.id} 未见精确终态`);
      }
    }
    const latest = directed.at(-1);
    const { lastInvoke } = this.db.prepare("SELECT CAST(MAX(rowid) AS TEXT) AS lastInvoke FROM invokes WHERE otter_id=?")
      .get(otterId) as { lastInvoke: string | null };
    return { generation: binding.generation, roomEpoch: binding.epoch, roomKeys: [...new Set(roomKeys)].sort(),
      deliveryEntryId: latest?.id ?? "", roomDeliveryKey: latest?.formal ?? null, lastInvoke };
  }

  private isDirectedFinished(scope: Pick<RoutineRetirementScope, "conversationId" | "otterId">, entry: { id: string; finished: 0 | 1 }): boolean {
    return Boolean(entry.finished) || hasDurableCompletionProof(this.db, this.durableSessionsDir, {
      conversationId: scope.conversationId, otterId: scope.otterId, entryId: entry.id,
    });
  }

  private binding({ otterId, callerOtterId, conversationId }: RoutineRetirementScope): Binding {
    const result = this.db.prepare(`SELECT o.name, s.id AS generation, r.mode, r.epoch
      FROM otters o JOIN otters caller ON caller.id=o.parent_otter_id AND caller.status='active'
      JOIN otter_sessions s ON s.otter_id=o.id AND s.status='active'
      JOIN conversation_participants p ON p.otter_id=o.id AND p.status='active'
      JOIN conversations c ON c.id=p.conversation_id AND c.status='active' AND c.kind='normal'
      LEFT JOIN conversation_runtime_routes r ON r.conversation_id=c.id
      WHERE o.id=@otterId AND p.conversation_id=@conversationId AND caller.id=@callerOtterId
        AND o.type='small' AND o.status='active' AND o.id<>caller.id
        AND NOT EXISTS (SELECT 1 FROM conversation_participants other WHERE other.otter_id=o.id AND other.conversation_id<>p.conversation_id)
        AND NOT EXISTS (SELECT 1 FROM conversation_otters old WHERE old.otter_id=o.id AND old.conversation_id<>p.conversation_id)
        AND EXISTS (SELECT 1 FROM conversation_participants owner WHERE owner.otter_id=caller.id AND owner.conversation_id=c.id AND owner.status='active')`)
      .all({ otterId, callerOtterId, conversationId }) as Binding[];
    const row = result[0];
    if (!row || result.length !== 1 || (row.mode !== null && row.mode !== "room")) {
      preserveOtter(otterId, "调用者、当前会话代际或唯一的临时绑定未核实");
    }
    return row;
  }

  private assertNoOtherWork({ otterId, conversationId }: RoutineRetirementScope, name: string) {
    const recovery = this.db.prepare(`SELECT invoke_id AS id FROM restart_pending_resumes WHERE otter_id=? AND status='pending'
      UNION ALL SELECT invoke_id FROM restart_pending_held WHERE otter_id=? LIMIT 1`).get(otterId, otterId) as Witness | undefined;
    if (recovery) preserveOtter(otterId, `换世工作 ${recovery.id} 仍待恢复/处置`);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prototype_handoff_reservations'").get()) {
      const reserved = this.db.prepare(`SELECT r.work_key AS id FROM prototype_handoff_reservations r
        JOIN prototype_keyed_handoffs h ON h.work_key=r.work_key
        WHERE json_extract(h.admission_json,'$.otterId')=? LIMIT 1`).get(otterId) as Witness | undefined;
      if (reserved) preserveOtter(otterId, `换世预留 ${reserved.id} 尚未完成`);
    }
    const matter = this.db.prepare(`SELECT id FROM matters WHERE (owner_otter_id=? OR waiting_on=?)
      AND state IN ('OPEN','WAITING_OTTER','WAITING_PARTNER','DONE_PENDING_CONFIRM') LIMIT 1`)
      .get(otterId, `otter:${otterId}`) as Witness | undefined;
    if (matter) preserveOtter(otterId, `待办 ${matter.id} 未闭环`);
    const job = this.db.prepare(`SELECT j.id FROM scheduled_tasks j WHERE j.conversation_id=@conversationId
      AND (j.executor_role IN (@otterId,@name) OR EXISTS (
        SELECT 1 FROM json_each(j.talking_stone_passed_to) WHERE value IN (@otterId,@name)))
      AND (j.status='active' OR EXISTS (SELECT 1 FROM scheduled_task_pending_items p WHERE p.task_id=j.id AND p.status='pending')
        OR EXISTS (SELECT 1 FROM scheduled_task_executions x WHERE x.task_id=j.id AND x.status='running')) LIMIT 1`)
      .get({ conversationId, otterId, name }) as Witness | undefined;
    if (job) preserveOtter(otterId, `定时工作 ${job.id} 尚未结束`);
  }

  private unprojectedRoomWork(conversationId: string, otterId: string) {
    return this.db.prepare(`SELECT i.id FROM invokes i
      WHERE i.conversation_id=? AND EXISTS (SELECT 1 FROM json_each(i.metadata,'$.roomYieldFence.yieldEntry.yieldTargets') WHERE value=?)
        AND NOT EXISTS (SELECT 1 FROM entries p WHERE p.id=json_extract(i.metadata,'$.roomYieldFence.yieldEntry.id')
          AND p.entry_type='yield' AND p.status='completed' AND json_type(p.metadata,'$.roomAssignments')='array')
      LIMIT 1`).get(conversationId, otterId) as Witness | undefined;
  }

  private directedEntries({ conversationId, otterId }: RoutineRetirementScope) {
    return this.db.prepare(`SELECT e.id,
      CASE WHEN json_type(e.metadata,'$.roomAssignments') IS NULL THEN NULL ELSE COALESCE((
        SELECT json_extract(value,'$.key') FROM json_each(e.metadata,'$.roomAssignments')
          WHERE json_extract(value,'$.target')=@otterId LIMIT 1), '') END AS formal,
      EXISTS (SELECT 1 FROM invokes i WHERE i.conversation_id=e.conversation_id AND i.otter_id=@otterId
        AND (i.trigger_entry_id=e.id OR json_extract(i.metadata,'$.yieldEntryId')=e.id
          -- 显式投递清单：冷 invoke 起跑时写入实际注入 prompt 的定向条目 ID（含合并/恢复未读携带）
          OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_type(i.metadata,'$.deliveredEntryIds')='array'
              THEN json_extract(i.metadata,'$.deliveredEntryIds') ELSE NULL END) delivered
            WHERE delivered.value=e.id
              OR (e.entry_type='yield' AND json_type(e.metadata,'$.yieldSpeakEntryId')='text'
                AND delivered.value=json_extract(e.metadata,'$.yieldSpeakEntryId')))
          -- 按目标隔离的热池投递回执：只认本目标回执，禁止共享条目级 signalMeta 跨目标消账
          OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_type(e.metadata,'$.signalReceipts')='object'
              THEN json_extract(e.metadata,'$.signalReceipts') ELSE NULL END) receipt
            WHERE receipt.key=@otterId AND json_extract(receipt.value,'$.action') IN ('steered','followed_up')
              AND json_type(receipt.value,'$.consumedAt')='text'
              AND ((json_type(receipt.value,'$.holderInvokeId')='text'
                    AND i.id=json_extract(receipt.value,'$.holderInvokeId'))
                OR (json_type(receipt.value,'$.holderInvokeId') IS NULL
                    AND i.started_at <= json_extract(receipt.value,'$.consumedAt')
                    AND i.ended_at IS NOT NULL AND i.ended_at >= json_extract(receipt.value,'$.consumedAt'))))
          -- 存量单目标回执：单目标条目的 signalMeta 不可能写给别的目标；consumedAt 须有覆盖它的终态宿主 invoke
          OR (json_array_length(e.yield_targets)=1 AND json_extract(e.yield_targets,'$[0]')=@otterId
            AND json_extract(CASE WHEN json_valid(json_extract(e.metadata,'$.signalMeta'))
              THEN json_extract(e.metadata,'$.signalMeta') ELSE NULL END,'$.consumed') IN ('steered','followed_up')
            AND json_type(CASE WHEN json_valid(json_extract(e.metadata,'$.signalMeta'))
              THEN json_extract(e.metadata,'$.signalMeta') ELSE NULL END,'$.consumedAt')='text'
            AND i.started_at <= json_extract(CASE WHEN json_valid(json_extract(e.metadata,'$.signalMeta'))
              THEN json_extract(e.metadata,'$.signalMeta') ELSE NULL END,'$.consumedAt')
            AND i.ended_at IS NOT NULL
            AND i.ended_at >= json_extract(CASE WHEN json_valid(json_extract(e.metadata,'$.signalMeta'))
              THEN json_extract(e.metadata,'$.signalMeta') ELSE NULL END,'$.consumedAt'))
          OR EXISTS (
            SELECT 1 FROM entries reply JOIN invokes source ON source.id=e.invoke_id AND source.conversation_id=e.conversation_id
            WHERE e.entry_type='yield' AND reply.invoke_id=i.id AND reply.conversation_id=e.conversation_id
              AND reply.entry_type='yield' AND reply.status='completed' AND json_extract(reply.metadata,'$.replyToYield')=e.id
              AND reply.yield_targets=json_array(source.otter_id)))
        AND i.status IN ('completed','aborted','failed')) AS finished
      FROM entries e WHERE e.conversation_id=@conversationId AND e.entry_type IN ('user','system','yield')
      AND e.status='completed' AND EXISTS (SELECT 1 FROM json_each(e.yield_targets) WHERE value=@otterId)
      ORDER BY e.sequence_num`)
      .all({ conversationId, otterId }) as Array<{ id: string; formal: string | null; finished: 0 | 1 }>;
  }
}
