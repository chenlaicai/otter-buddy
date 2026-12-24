import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import type { OtterSession } from '@entities/otter/otter-session';
import { SqliteOtterRepository } from '../db/otter/sqlite-otter-repository';
import { openExistingDurableStorageReadOnly } from './durable-slice-source';
import type Database from 'better-sqlite3';
import { realpathSync } from 'node:fs';
import { exactResumeKey } from '@entities/conversation/exact-resume-key';
import { SqliteResumePendingRepository } from '../db/conversation/sqlite-resume-pending-repository';
import type { HandoffWriteFence } from './handoff-write-fence';
import { ExactWatermarkPermissionDenied } from '@usecases/conversation/invoke-repository';
import { canDispatchExact, readyHandoffSignals } from "../db/conversation/sqlite-exact-permission";
import { applyKeyedGenerationReset, findKeyedGenerationReset, KeyedResetPermissionLost, type ResetIdentity } from './keyed-generation-reset';

interface Admission {
  conversationId: string;
  otterId: string;
  triggerEntryId: string;
  source: string;
  target: string;
  piConversation: number;
  piSession: string;
  file: string;
  summary: string;
}

/** Bridges the exact queue claim and the reserved Pi/app generation. */
export class KeyedHandoffRegistration {
  private readonly queue: SqliteResumePendingRepository;
  constructor(private readonly db: Database.Database, private readonly fence: HandoffWriteFence,
    private readonly invalidateSession?: (otterId: string) => void) {
    this.queue = new SqliteResumePendingRepository(db);
    db.exec(`CREATE TABLE IF NOT EXISTS prototype_keyed_handoffs (
      work_key TEXT PRIMARY KEY, admission_json TEXT NOT NULL, receipt INTEGER
    )`);
  }

  /** Admission boundary for AgentInvoker's opt-in watermark lane. */
  async admitWatermark(input: { conversationId: string; otterId: string; triggerEntryId: string }, bootEpoch: number,
    clock: () => Date = () => new Date()): Promise<ReturnType<KeyedHandoffRegistration['restoreWatermark']> | null> {
    const binding = this.db.prepare('SELECT session_file, pi_session_id FROM agent_sessions WHERE otter_id=?')
      .get(input.otterId) as { session_file: string | null; pi_session_id: string } | undefined;
    const repo = new SqliteOtterRepository(this.db);
    const source = await repo.getActiveSession(input.otterId);
    if (!binding?.session_file || !source) return null;
    let file: string;
    try { file = realpathSync(binding.session_file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const harness = await Harness.open(await openExistingDurableStorageReadOnly(file),
      { models: createModels(), registry: createRegistry(), readOnly: true }, ctx);
    let piConversation: number;
    try { piConversation = (await harness.root(ctx)).id; } finally { await harness.close(ctx); }
    const key = exactResumeKey(input.conversationId, input.otterId, input.triggerEntryId);
    const target = randomUUID();
    if (!await this.admit({ ...input, file, source: source.id, target, piConversation,
      piSession: binding.pi_session_id, summary: '' }, clock().toISOString())) {
      if (await this.queue.getByInvokeId(key)) throw Error('Exact handoff is already admitted');
      return null;
    }
    const token = randomUUID();
    if (!await this.queue.claimPendingResume(key, { token, pid: process.pid, bootEpoch })) {
      throw Error('Accepted handoff already held by another owner');
    }
    return this.restoreWatermark({ key, token }, clock);
  }

  hasWatermark(key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM prototype_keyed_handoffs WHERE work_key=?').get(key);
  }

  restoreWatermark({ key, token }: { key: string; token: string }, clock: () => Date = () => new Date()) {
    const { admission, receipt } = this.owned(key, token);
    return { ownership: { key, token, generationId: admission.target }, triggerEntryId: admission.triggerEntryId,
      otterId: admission.otterId, conversationId: admission.conversationId,
      registered: receipt !== null, register: async (archive: string): Promise<OtterSession> => {
      this.owned(key, token);
      this.db.prepare(`UPDATE prototype_keyed_handoffs SET admission_json=json_set(admission_json,'$.summary',?)
        WHERE work_key=? AND receipt IS NULL`).run(archive, key);
      await this.register(key, token, clock().toISOString(), undefined,
        () => canDispatchExact(this.db, admission.conversationId, admission.otterId));
      const registered = await new SqliteOtterRepository(this.db).getSessionById(admission.target);
      if (!registered) throw Error('Missing registered target');
      return registered;
    } };
  }

  admit(input: Admission, now: string): Promise<boolean> {
    const file = realpathSync(input.file);
    const key = exactResumeKey(input.conversationId, input.otterId, input.triggerEntryId);
    return this.fence.tryReserve(file, { key, source: input.source, target: input.target }, undefined, () => {
      const selfYield = this.db.prepare(`SELECT 1 FROM entries e JOIN json_each(e.yield_targets) t ON t.value = ?
        JOIN invokes i ON i.id=e.invoke_id AND i.conversation_id=e.conversation_id
        WHERE e.id=? AND e.conversation_id=? AND e.entry_type='yield' AND e.status='completed'
          AND i.otter_id=? AND i.status='completed' AND json_extract(i.metadata,'$.externalProfile') IS NOT 'restricted'`)
        .get(input.otterId, input.triggerEntryId, input.conversationId, input.otterId);
      if (!selfYield) throw Error('Only a committed self-yield can reserve a generation');
      this.assertSource(input);
      this.queue.enqueueExact(input, now);
      this.db.prepare('INSERT INTO prototype_keyed_handoffs(work_key, admission_json) VALUES (?, ?)')
        .run(key, JSON.stringify({ ...input, file }));
    });
  }

  private assertSource(a: Admission): void {
    const binding = this.db.prepare('SELECT session_file, pi_session_id FROM agent_sessions WHERE otter_id = ?')
      .get(a.otterId) as { session_file: string; pi_session_id: string } | undefined;
    if (!binding || binding.pi_session_id !== a.piSession || realpathSync(binding.session_file) !== realpathSync(a.file)) {
      throw Error('Handoff lost exact Pi binding');
    }
    if (!this.db.prepare("SELECT 1 FROM otter_sessions WHERE id=? AND otter_id=? AND status='active'").get(a.source, a.otterId)) {
      throw Error('Handoff lost source generation');
    }
  }

  /** The hub invoker holds the factory freeze lock before entering this method. */
  async register(key: string, claimToken: string, now: string, afterReset?: () => void, canReset?: () => boolean): Promise<number> {
    const { admission } = this.owned(key, claimToken);
    const { file, source, target } = admission;
    return this.fence.withReservedGeneration(file, { key, source, target },
      () => this.registerOwned(key, claimToken, now, { afterReset, canReset }));
  }

  private async registerOwned(key: string, claimToken: string, now: string, options: { afterReset?: () => void; canReset?: () => boolean }): Promise<number> {
    const { admission, receipt } = this.owned(key, claimToken);
    if (receipt !== null) {
      this.assertRegisteredTarget(admission);
      return receipt;
    }
    this.assertSource(admission);
    this.invalidateSession?.(admission.otterId);
    const resetEntry = await applyKeyedGenerationReset(admission.file, this.resetIdentity(key, admission), options.canReset)
      .catch(error => this.cancelRejectedReset(key, claimToken, now, error));
    options.afterReset?.();
    this.db.transaction(() => {
      const current = this.owned(key, claimToken);
      if (current.receipt !== null || current.admission.target !== admission.target) throw Error('Handoff already advanced');
      this.commitGeneration(key, admission, resetEntry, now);
    }).immediate();
    return resetEntry;
  }

  private cancelRejectedReset(key: string, token: string, now: string, error: unknown): never {
    if (!(error instanceof KeyedResetPermissionLost)) throw error;
    // The Pi transaction rejected this key before admission. A later grant is for future work.
    this.db.transaction(() => {
      const { admission, receipt } = this.owned(key, token);
      if (receipt !== null) throw Error('Permission rejection unexpectedly has a reset receipt');
      this.assertSource(admission);
      this.closeOwnedWatermark(key, token, now);
    }).immediate();
    throw new ExactWatermarkPermissionDenied('Watermark reset rejected and original claim closed', { cause: error });
  }

  private closeOwnedWatermark(key: string, token: string, now: string): void {
    const queue = this.db.prepare(`UPDATE restart_pending_resumes SET status='failed',settled_at=?
      WHERE invoke_id=? AND status='pending' AND claim_token=? AND recovery_invoke_id IS NULL`).run(now, key, token);
    const reservation = this.db.prepare('DELETE FROM prototype_handoff_reservations WHERE work_key=?').run(key);
    if (queue.changes !== 1 || reservation.changes !== 1) throw Error('Watermark cancellation lost its exact claim');
    readyHandoffSignals(this.db, key);
  }

  private resetIdentity(key: string, a: Admission): ResetIdentity {
    return { key, source: a.source, target: a.target, conversation: a.piConversation };
  }

  needsUnauthorizedSettlement({ key, token }: { key: string; token: string }): boolean {
    const { admission } = this.owned(key, token);
    return !canDispatchExact(this.db, admission.conversationId, admission.otterId);
  }

  /** No synthesis or fresh Pi reset: cancel or finish bookkeeping for the exact committed reset. */
  async settleUnauthorized({ key, token }: { key: string; token: string }, now: string): Promise<boolean> {
    const { admission } = this.owned(key, token);
    const allowed = () => canDispatchExact(this.db, admission.conversationId, admission.otterId);
    if (allowed()) return false;
    const { file, source, target } = admission;
    return this.fence.withReservedGeneration(file, { key, source, target }, async () => {
      const { receipt } = this.owned(key, token);
      const reset = receipt ?? await findKeyedGenerationReset(file, this.resetIdentity(key, admission));
      return this.db.transaction(() => {
        this.owned(key, token);
        if (allowed()) return false;
        if (receipt === null && reset !== null) this.commitGeneration(key, admission, reset, now);
        else if (reset === null) this.assertSource(admission);
        else this.assertRegisteredTarget(admission);
        this.closeOwnedWatermark(key, token, now);
        return true;
      }).immediate();
    });
  }

  private assertRegisteredTarget(a: Admission): void {
    const target = this.db.prepare(`SELECT 1 FROM otter_sessions s JOIN agent_sessions p ON p.otter_id=s.otter_id
      WHERE s.id=? AND s.otter_id=? AND s.status='active' AND s.previous_session_id=? AND p.pi_session_id=?`)
      .get(a.target, a.otterId, a.source, a.piSession);
    if (!target) throw Error('Committed handoff target is no longer current');
  }

  private commitGeneration(key: string, admission: Admission, resetEntry: number, now: string): void {
    this.assertSource(admission);
    const archived = this.db.prepare(`UPDATE otter_sessions SET status='restarted', archived_at=?
      WHERE id=? AND otter_id=? AND status='active'`).run(now, admission.source, admission.otterId);
    if (archived.changes !== 1) throw Error('Handoff lost source generation');
    this.db.prepare(`INSERT INTO otter_sessions (id, otter_id, status, previous_session_id, started_at, summary, model_alias)
      SELECT ?,otter_id,'active',id,?,?,model_alias FROM otter_sessions WHERE id=?`)
      .run(admission.target, now, admission.summary, admission.source);
    this.db.prepare('UPDATE prototype_keyed_handoffs SET receipt=? WHERE work_key=?').run(resetEntry, key);
  }

  private owned(key: string, token: string): { admission: Admission; receipt: number | null } {
    const row = this.db.prepare(`SELECT h.admission_json, h.receipt FROM prototype_keyed_handoffs h
      JOIN restart_pending_resumes q ON q.invoke_id=h.work_key
      JOIN prototype_handoff_reservations r ON r.work_key=h.work_key
      WHERE h.work_key=? AND q.claim_token=? AND q.status='pending'
       AND r.file=json_extract(h.admission_json,'$.file')
       AND r.source_generation=json_extract(h.admission_json,'$.source')
       AND r.target_generation=json_extract(h.admission_json,'$.target')`).get(key, token) as
      { admission_json: string; receipt: number | null } | undefined;
    if (!row) throw Error('No exact handoff reservation owned by claim');
    return { admission: JSON.parse(row.admission_json) as Admission, receipt: row.receipt };
  }
}
