import type Database from "better-sqlite3";
import {
  retirementConflict, type RetirementSnapshot, type RoutineRetirementScope, type RoutineRetirementStore,
} from "@usecases/otter/routine-retirement";

/** This retires only the host binding of a uniquely owned, ordinary temporary otter.
 * Mechanical bottom lines kept here: the target must be a small otter whose active
 * caller owns it in this conversation and nowhere else — anything else is a real
 * verification failure, not a business veto. Unfinished work never blocks dissolution. */
export class SqliteRoutineRetirement implements RoutineRetirementStore {
  /** wipe：解散事务内的宿主绑定删除（agent_sessions 映射 + otter 配置行）。可选——
   *  未注入时仅归档/退场/状态三表（测试桩用法）。删除动作与三表更新同事务原子提交，
   *  回滚时配置不丢——这是三审发现的「配置已删、事务回滚」半态的根治。 */
  constructor(private readonly db: Database.Database, private readonly wipe?: (otterId: string) => void) {}

  inspect(scope: RoutineRetirementScope): RetirementSnapshot {
    return this.db.transaction(() => this.read(scope))();
  }

  commit(scope: RoutineRetirementScope, read: RetirementSnapshot, at: string): void {
    this.db.transaction(() => {
      const current = this.read(scope);
      // Optimistic concurrency on the generation row: if the session changed between
      // the snapshot and this write, someone else is actively rewriting state — report
      // the conflict instead of clobbering it.
      if (current.generation !== read.generation) {
        retirementConflict(scope.otterId, "会话在读回后发生变化（乐观并发冲突），未执行解散");
      }
      this.archiveAndLeave(scope, read.generation, at);
      this.wipe?.(scope.otterId);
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
      retirementConflict(otterId, "会话归档、名册退场与执行体状态更新未全部生效（同一事务内已整体回滚）");
    }
  }

  private read(scope: RoutineRetirementScope): RetirementSnapshot {
    return { generation: this.binding(scope).generation };
  }

  /** 三禁的机械底线：仅本对话、本人召唤、非自己的临时小獭，且没有跨对话绑定。
   *  查不到或命中多条都说明目标归属核实失败，如实报错。 */
  private binding({ otterId, callerOtterId, conversationId }: RoutineRetirementScope): { generation: string } {
    const rows = this.db.prepare(`SELECT s.id AS generation
      FROM otters o JOIN otters caller ON caller.id=o.parent_otter_id AND caller.status='active'
      JOIN otter_sessions s ON s.otter_id=o.id AND s.status='active'
      JOIN conversation_participants p ON p.otter_id=o.id AND p.status='active'
      JOIN conversations c ON c.id=p.conversation_id AND c.status='active' AND c.kind='normal'
      WHERE o.id=@otterId AND p.conversation_id=@conversationId AND caller.id=@callerOtterId
        AND o.type='small' AND o.status='active' AND o.id<>caller.id
        AND NOT EXISTS (SELECT 1 FROM conversation_participants other WHERE other.otter_id=o.id AND other.conversation_id<>p.conversation_id)
        AND NOT EXISTS (SELECT 1 FROM conversation_otters old WHERE old.otter_id=o.id AND old.conversation_id<>p.conversation_id)
        AND EXISTS (SELECT 1 FROM conversation_participants owner WHERE owner.otter_id=caller.id AND owner.conversation_id=c.id AND owner.status='active')`)
      .all({ otterId, callerOtterId, conversationId }) as Array<{ generation: string }>;
    if (rows.length !== 1) {
      retirementConflict(otterId, rows.length === 0
        ? "目标归属核实失败：不是本对话内由调用者持有且无跨对话绑定的 active 临时小獭（跨对话目标一律拒绝）"
        : "目标命中多条临时绑定记录，归属不唯一");
    }
    return rows[0];
  }
}
