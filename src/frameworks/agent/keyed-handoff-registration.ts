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
import { applyKeyedGenerationReset, type ResetIdentity } from './keyed-generation-reset';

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

/** Isolated adapter for the keyed path; not registered in the hub until the
 * message ingress and invoke-ownership boundaries can consume its work. */
export class KeyedHandoffRegistration {
  private readonly queue: SqliteResumePendingRepository;
  constructor(private readonly db: Database.Database, private readonly fence: HandoffWriteFence) {
    this.queue = new SqliteResumePendingRepository(db);
    db.exec(`CREATE TABLE IF NOT EXISTS prototype_keyed_handoffs (
      work_key TEXT PRIMARY KEY, admission_json TEXT NOT NULL, receipt INTEGER
    )`);
  }

  /** Admission boundary for AgentInvoker's opt-in watermark lane. */
  async admitWatermark(input: { conversationId: string; otterId: string; triggerEntryId: string }, bootEpoch: number,
    clock: () => Date = () => new Date()): Promise<{ register(archive: string): Promise<OtterSession> } | null> {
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
    return { register: async archive => {
      this.owned(key, token);
      this.db.prepare(`UPDATE prototype_keyed_handoffs SET admission_json=json_set(admission_json,'$.summary',?)
        WHERE work_key=? AND receipt IS NULL`).run(archive, key);
      await this.register(key, token, clock().toISOString());
      const registered = await repo.getSessionById(target);
      if (!registered) throw Error('Missing registered target');
      return registered;
    } };
  }

  admit(input: Admission, now: string): Promise<boolean> {
    const file = realpathSync(input.file);
    const key = exactResumeKey(input.conversationId, input.otterId, input.triggerEntryId);
    return this.fence.tryReserve(file, { key, source: input.source, target: input.target }, undefined, () => {
      const selfYield = this.db.prepare(`SELECT 1 FROM entries e JOIN json_each(e.yield_targets) t ON t.value = ?
        WHERE e.id = ? AND e.conversation_id = ? AND e.entry_type = 'yield' AND e.sender_type = 'otter'
          AND e.sender_id = ? AND e.status = 'completed'`).get(input.otterId, input.triggerEntryId, input.conversationId, input.otterId);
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

  /** The production invoker must additionally hold the factory freeze lock.
   * This helper is exercised on an isolated hub, with no parallel SDK opener. */
  async register(key: string, claimToken: string, now: string, afterReset?: () => void): Promise<number> {
    const { admission } = this.owned(key, claimToken);
    const { file, source, target } = admission;
    return this.fence.withReservedGeneration(file, { key, source, target },
      () => this.registerOwned(key, claimToken, now, afterReset));
  }

  private async registerOwned(key: string, claimToken: string, now: string, afterReset?: () => void): Promise<number> {
    const { admission, receipt } = this.owned(key, claimToken);
    if (receipt !== null) {
      const target = this.db.prepare(`SELECT 1 FROM otter_sessions WHERE id=? AND otter_id=?
        AND status='active' AND previous_session_id=?`).get(admission.target, admission.otterId, admission.source);
      if (!target) throw Error('Committed handoff target is no longer current');
      return receipt;
    }
    const identity: ResetIdentity = { key, source: admission.source, target: admission.target, conversation: admission.piConversation };
    this.assertSource(admission);
    const resetEntry = await applyKeyedGenerationReset(admission.file, identity);
    afterReset?.();
    this.db.transaction(() => {
      const current = this.owned(key, claimToken);
      if (current.receipt !== null || current.admission.target !== admission.target) throw Error('Handoff already advanced');
      this.assertSource(admission);
      const archived = this.db.prepare(`UPDATE otter_sessions SET status='restarted', archived_at=?
        WHERE id=? AND otter_id=? AND status='active'`).run(now, admission.source, admission.otterId);
      if (archived.changes !== 1) throw Error('Handoff lost source generation');
      this.db.prepare(`INSERT INTO otter_sessions (id, otter_id, status, previous_session_id, started_at, summary, model_alias)
        SELECT ?,otter_id,'active',id,?,?,model_alias FROM otter_sessions WHERE id=?`)
        .run(admission.target, now, admission.summary, admission.source);
      this.db.prepare('UPDATE prototype_keyed_handoffs SET receipt=? WHERE work_key=?').run(resetEntry, key);
    }).immediate();
    return resetEntry;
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
