import { randomUUID } from 'node:crypto';
import { SqliteEntryRepository } from './sqlite-entry-repository';
import { exactResumeKey, isExactResumeKey } from "@entities/conversation/exact-resume-key";
import type Database from "better-sqlite3";
import type {
  PendingResume,
  ResumePendingStatus,
} from "@entities/conversation/pending-resume";
import { ROOM_EXECUTION_MODE } from "@entities/conversation/execution-mode";
import type { ResumeClaimResult, ResumeClaim, ResumePendingRepository } from "@usecases/conversation/resume-pending-repository";

interface PendingResumeRow {
  invoke_id: string;
  conversation_id: string;
  otter_id: string;
  trigger_entry_id: string | null;
  status: string;
  attempts: number;
  created_at: string;
  settled_at: string | null;
  claim_token: string | null;
  boot_epoch: number | null;
  claim_pid: number | null;
  recovery_invoke_id: string | null;
  settle_reason: string | null;
}

function rowToPendingResume(row: PendingResumeRow): PendingResume {
  return {
    invokeId: row.invoke_id,
    conversationId: row.conversation_id,
    otterId: row.otter_id,
    triggerEntryId: row.trigger_entry_id,
    status: row.status as ResumePendingStatus,
    attempts: row.attempts,
    createdAt: row.created_at,
    settledAt: row.settled_at,
    claimToken: row.claim_token,
    bootEpoch: row.boot_epoch,
    claimPid: row.claim_pid,
    recoveryInvokeId: row.recovery_invoke_id,
    settleReason: row.settle_reason ?? null,
  };
}

// Room routing must not be replayed through the generic restart queue.
const ROOM_TEAM_REPLAY = `(json_extract(i.metadata,'$.roomAssignmentKey') IS NOT NULL
  OR json_extract(i.metadata,'$.roomYieldFence') IS NOT NULL OR json_extract(i.metadata,'$.roomTeamAttempt') IS NOT NULL
  OR EXISTS (SELECT 1 FROM entries y WHERE y.conversation_id=i.conversation_id AND y.entry_type='yield' AND y.status='completed'
    AND (y.invoke_id=i.id OR y.id=i.trigger_entry_id OR y.id=json_extract(i.metadata,'$.yieldEntryId'))))`;

/** restart_pending_resumes 表 sqlite 实现（invoke 模型重建版） */
export class SqliteResumePendingRepository implements ResumePendingRepository {
  constructor(private readonly db: Database.Database) {}

  /** Synchronous so ingress can include this in the same transaction as the entry. */
  enqueueExact(input: { conversationId: string; otterId: string; triggerEntryId: string }, now: string): string {
    const key = exactResumeKey(input.conversationId, input.otterId, input.triggerEntryId);
    const entry = this.db.prepare(`SELECT 1 FROM entries WHERE id = ? AND conversation_id = ?
      AND status = 'completed' AND entry_type IN ('user', 'yield')`).get(input.triggerEntryId, input.conversationId);
    if (!entry) throw new Error('Exact recovery needs a committed trigger in its conversation');
    this.db.prepare(`INSERT INTO restart_pending_resumes
      (invoke_id, conversation_id, otter_id, trigger_entry_id, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(invoke_id) DO NOTHING`)
      .run(key, input.conversationId, input.otterId, input.triggerEntryId, now);
    return key;
  }

  async getPendingResumes(): Promise<PendingResume[]> {
    const rows = this.db.prepare(
      "SELECT * FROM restart_pending_resumes WHERE status='pending' ORDER BY created_at ASC",
    ).all() as PendingResumeRow[];
    return rows.map(rowToPendingResume);
  }

  /** 修复（检视）：attempts 上限防跨重启无限重试——恢复中崩溃则 pending 残留，
   * 下次重启重拾再崩溃 → 无限循环（配额耗尽型 429 场景每次重启白烧 LLM 调用，实证）。
   *  上限值 5：每次重启恢复消耗 1 attempts（认领只在恢复入口一次，进程内 429 退避
   *  不重认领），允许 5 次重启窗口（旧实现 MAX=1 太激进——crash-recovery 只给一次
   *  机会不够）。
   *  链级语义由 bootstrap 入队继承保证：子恢复行从父行 attempts 起步，
   *  因此本 SQL 的逐行 attempts<5 同时约束整条恢复链；普通首闯仍从 0 开始。 */
  private static readonly MAX_RESUME_ATTEMPTS = 5;

  async settleRoomPendingReview(invokeId: string): Promise<boolean> {
    return this.db.transaction(() => this.settleRoomPendingReviewLocked(invokeId)).immediate();
  }

  private holdLocked(invokeId: string, reason: NonNullable<PendingResume['reviewReason']>, now: string): boolean {
    const moved=this.db.prepare(`INSERT INTO restart_pending_held(invoke_id,conversation_id,otter_id,trigger_entry_id,
        attempts,created_at,settled_at,claim_token,boot_epoch,claim_pid,recovery_invoke_id,review_reason,held_at)
      SELECT invoke_id,conversation_id,otter_id,trigger_entry_id,attempts,created_at,settled_at,
        claim_token,boot_epoch,claim_pid,recovery_invoke_id,?,?
      FROM restart_pending_resumes WHERE invoke_id=? AND status='pending'
      ON CONFLICT(invoke_id) DO NOTHING`).run(reason,now,invokeId).changes;
    if (!moved) return false;
    if (this.db.prepare("DELETE FROM restart_pending_resumes WHERE invoke_id=? AND status='pending'").run(invokeId).changes !== 1) {
      throw new Error('Held recovery did not leave the executable queue');
    }
    return true;
  }

  private settleBindingReview(invokeId: string): boolean | undefined {
    // Start from the queue, not an inner join: a missing source is a denial, not legacy permission.
    const binding = this.db.prepare(`SELECT p.conversation_id, r.reason AS sideband, CASE
      WHEN i.id IS NULL THEN 'source_missing'
      WHEN i.conversation_id<>p.conversation_id OR i.otter_id<>p.otter_id
        OR i.trigger_entry_id IS NOT p.trigger_entry_id THEN 'source_mismatch'
      END AS reason
      FROM restart_pending_resumes p LEFT JOIN invokes i ON i.id=p.invoke_id
      LEFT JOIN restart_pending_source_reviews r ON r.invoke_id=p.invoke_id
      WHERE p.invoke_id=? AND p.status='pending'`).get(invokeId) as
      {conversation_id:string;sideband:'source_missing'|'source_mismatch'|null;reason:'source_missing'|'source_mismatch'|null}|undefined;
    if (!binding) return false;
    if (binding.sideband) {
      this.holdLocked(invokeId,binding.sideband,new Date().toISOString());
      return true;
    }
    if (!binding.reason) return undefined;
    const now=new Date().toISOString();
    this.holdLocked(invokeId,binding.reason,now);
    if (this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(binding.conversation_id)) {
      // The source is missing or belongs elsewhere. Do not attach this entry to it or expose its details.
      new SqliteEntryRepository(this.db).insertRestartReviewNotice({id:randomUUID(),conversationId:binding.conversation_id,
        invokeId:null,sequenceNum:0,entryType:'system',senderType:'system',senderId:'system',senderName:'system',
        body:'旧恢复项待核：找不到与记录匹配的原执行。没有自动重跑；请核对原回合及已产生的效果，不要直接重放。',
        yieldTargets:null,status:'completed',source:null,metadata:{restartSourceReviewReason:binding.reason},contextTokens:null,
        contextTokensMax:null,createdAt:now,completedAt:now});
    }
    return true;
  }

  private settleRoomSourceReview(invokeId: string): boolean {
    const source=this.db.prepare(`SELECT i.status,i.conversation_id,i.otter_id,
      json_extract(i.metadata,'$.roomOrdinaryRestartEligible') AS eligible,
      json_extract(i.metadata,'$.roomRestartReviewReason') AS held,
      (COALESCE(json_extract(i.metadata,'$.roomUserYieldCommitted'),0)=1 OR ${ROOM_TEAM_REPLAY}) AS routed
      FROM invokes i JOIN restart_pending_resumes p ON p.invoke_id=i.id
      WHERE i.id=? AND p.status='pending' AND i.conversation_id=p.conversation_id AND i.otter_id=p.otter_id
        AND json_extract(i.metadata,'$.executionMode')=?`).get(invokeId,ROOM_EXECUTION_MODE) as
      {status:string;conversation_id:string;otter_id:string;eligible:number|null;held:string|null;routed:number|null}|undefined;
    if (!source) return false;
    const now=new Date().toISOString();
    if (source.status==='completed'||source.status==='aborted') {
      // The original outcome is authoritative. Settle only the queue; do not write another invoke end.
      this.db.prepare("UPDATE restart_pending_resumes SET status='done',settled_at=? WHERE invoke_id=? AND status='pending'").run(now,invokeId);
      return true;
    }
    if (source.held || source.routed===1) {
      this.holdLocked(invokeId,source.held?'restart_provenance_missing':'route_already_committed',now);
      return true;
    }
    if (source.status!=='failed' || source.eligible===1) return false;
    const reason='restart_provenance_missing';
    this.holdLocked(invokeId,reason,now);
    this.db.prepare(`UPDATE invokes SET metadata=json_set(metadata,'$.roomRestartReviewReason',?) WHERE id=?`).run(reason,invokeId);
    new SqliteEntryRepository(this.db).insertRestartReviewNotice({id:randomUUID(),conversationId:source.conversation_id,
      invokeId,sequenceNum:0,entryType:'system',senderType:'system',senderId:'system',senderName:'system',
      body:'旧房间恢复项待核：无法证实原执行可安全续接。没有自动重跑；请查看原回合与已产生的效果，不要直接重放。',
      yieldTargets:null,status:'completed',source:null,metadata:{roomRestartReviewReason:reason},contextTokens:null,
      contextTokensMax:null,createdAt:now,completedAt:now});
    return true;
  }

  private settleRoomPendingReviewLocked(invokeId: string): boolean {
    if (isExactResumeKey(invokeId)) return false;
    if (this.db.prepare('SELECT 1 FROM restart_pending_held WHERE invoke_id=?').get(invokeId)) return true;
    const binding = this.settleBindingReview(invokeId);
    return binding ?? this.settleRoomSourceReview(invokeId);
  }

  /** room 围栏行判定（与 claimPendingResumeResult 内联谓词同一真相，勿两份漂移）：
   *  房间模式且不可普通恢复 / 已提交路由的行。scheduler 绑定守卫用它跳过——
   *  room 行不可能是 scheduler 绑定运行，且守卫的 invoke 读会越过 stale-read 闸门。 */
  private roomFenceBlocksLocked(invokeId: string): boolean {
    if (isExactResumeKey(invokeId)) return false;
    return !!this.db.prepare(`SELECT 1 FROM invokes i
        JOIN restart_pending_resumes p ON p.invoke_id=i.id
        WHERE i.id=? AND (json_extract(i.metadata,'$.roomUserYieldCommitted')=1 OR
          (json_extract(i.metadata,'$.executionMode')=? AND NOT (
            NOT ${ROOM_TEAM_REPLAY} AND i.status='failed' AND COALESCE(json_extract(i.metadata,'$.roomOrdinaryRestartEligible'),0)=1
            AND i.conversation_id=p.conversation_id AND i.otter_id=p.otter_id)))`).get(invokeId,ROOM_EXECUTION_MODE);
  }

  /** 守卫探测：room 围栏行（claim 必拒）——守卫放行走既有 claim 拒绝路径。 */
  async isRoomFencedPending(invokeId: string): Promise<boolean> {
    return this.roomFenceBlocksLocked(invokeId);
  }

  async claimPendingResume(invokeId: string, claim: ResumeClaim): Promise<boolean> {
    return (await this.claimPendingResumeResult(invokeId,claim)) === 'claimed';
  }

  async claimPendingResumeResult(invokeId: string, claim: ResumeClaim): Promise<ResumeClaimResult> {
    return this.db.transaction((): ResumeClaimResult => {
      if (this.settleRoomPendingReviewLocked(invokeId)) return 'source-not-eligible';
      // Under the same write lock as the CAS. An ordinary room source yields only while running;
      // restart reconciliation consumes running and alone stamps eligibility on the failed row.
      if (this.roomFenceBlocksLocked(invokeId)) {
        return 'source-not-eligible';
      }
    // 认领绑定 token+epoch（补 pid）——同 boot 内已认领
    // 拒重认领（boot_epoch = 本次纪元且已有 token = 本 boot 已有持有者）；旧纪元残留可重认领
    // （恢复者自身崩溃不留死锁，服务层预检旧持有者 pid 死活）；attempts 每次认领（含重认领）
    // 自增，上限守卫不放松。
    const result = this.db.prepare(
      "UPDATE restart_pending_resumes SET attempts = attempts + 1, claim_token = ?, boot_epoch = ?, claim_pid = ? "
      + "WHERE invoke_id = ? AND status = 'pending' AND attempts < ? "
      + "AND (claim_token IS NULL OR boot_epoch IS NULL OR boot_epoch != ?)",
    ).run(claim.token, claim.bootEpoch, claim.pid, invokeId, SqliteResumePendingRepository.MAX_RESUME_ATTEMPTS, claim.bootEpoch);
    return result.changes > 0 ? 'claimed' : 'not-claimed';
    }).immediate();
  }

  async finishUnenteredSignalClaim(key: string, token: string, outcome: "retry" | "failed"): Promise<boolean> {
    const clause = outcome === "retry"
      ? "claim_token=NULL, boot_epoch=NULL, claim_pid=NULL, attempts=MAX(0,attempts-1)"
      : "status='failed', settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')";
    const result = this.db.prepare(`UPDATE restart_pending_resumes SET ${clause}
      WHERE invoke_id=? AND status='pending' AND claim_token=? AND recovery_invoke_id IS NULL`).run(key, token);
    return result.changes === 1;
  }

  async appendRecoveryInvoke(invokeId: string, recoveryInvokeId: string): Promise<void> {
    // 追加式审计链——多次恢复全历史不丢（单槽覆盖改逗号追加，
    // attempts 上限钳住链长 ≤5）；首次写入为单值，兼容既有单次恢复断言。
    this.db.prepare(
      "UPDATE restart_pending_resumes SET recovery_invoke_id = "
      + "CASE WHEN recovery_invoke_id IS NULL OR recovery_invoke_id = '' THEN ? "
      + "ELSE recovery_invoke_id || ',' || ? END WHERE invoke_id = ?",
    ).run(recoveryInvokeId, recoveryInvokeId, invokeId);
  }

  async getByInvokeId(invokeId: string): Promise<PendingResume | null> {
    const row = this.db.prepare(
      "SELECT * FROM restart_pending_resumes WHERE invoke_id = ?",
    ).get(invokeId) as PendingResumeRow | undefined;
    if (row) return rowToPendingResume(row);
    const held=this.db.prepare("SELECT *, 'pending' AS status FROM restart_pending_held WHERE invoke_id=?").get(invokeId) as (PendingResumeRow & {review_reason: NonNullable<PendingResume['reviewReason']>})|undefined;
    return held ? {...rowToPendingResume(held),status:'held',reviewReason:held.review_reason} : null;
  }

  async settleResume(
    invokeId: string,
    status: ResumePendingStatus,
    settledAt: string,
  ): Promise<void> {
    this.db.prepare(
      "UPDATE restart_pending_resumes SET status = ?, settled_at = ? WHERE invoke_id = ?",
    ).run(status, settledAt, invokeId);
  }

  async settleResumeHeld(
    invokeId: string,
    token: string,
    status: ResumePendingStatus,
    settledAt: string,
    settleReason: string | null = null,
  ): Promise<boolean> {
    // 收紧（恢复终态合同）：①未持有认领 token 不得结算——
    //   claim_token IS NULL 兼容路径退役（无主行按现行流程先认领再结算）；
    //   ②status='pending' 原子前置——已终态行不可再流转（赢得方才发提示的机械基础）。
    const result = this.db.prepare(
      "UPDATE restart_pending_resumes SET status = ?, settled_at = ?, settle_reason = COALESCE(?, settle_reason) "
      + "WHERE invoke_id = ? AND status = 'pending' AND claim_token = ?",
    ).run(status, settledAt, settleReason, invokeId, token);
    return result.changes > 0;
  }

  /** 挂起（拍板④：绑定 scheduler 运行不自动续跑）——既有 failed 终态
   *  + settle_reason 原子同写 + 原子认领（status='pending' 且未被认领）：仅赢得方返回 true
   *  （由赢得方发提示——幂等防重，提示尽力、原因可查、终态可靠）。 */
  async suspendResumeItem(invokeId: string, reason: string, settledAt: string): Promise<boolean> {
    const result = this.db.prepare(
      "UPDATE restart_pending_resumes SET status = 'failed', settled_at = ?, settle_reason = ? "
      + "WHERE invoke_id = ? AND status = 'pending' AND claim_token IS NULL",
    ).run(settledAt, reason, invokeId);
    return result.changes > 0;
  }
}
