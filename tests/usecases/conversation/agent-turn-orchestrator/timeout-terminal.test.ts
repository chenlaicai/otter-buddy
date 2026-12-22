import { expect, it, vi } from 'vitest';
import { AgentTurnOrchestrator } from '@usecases/conversation/agent-turn-orchestrator/orchestrator';
import type { AttemptDriver, HealingEventInput, TurnCallbacks, TurnInput } from '@usecases/conversation/agent-turn-orchestrator/types';
import { DEFAULT_OUTPUT_GUARD_CONFIG } from '@frameworks/agent/output-guard';
import { SqliteEntryRepository } from '@frameworks/db/conversation/sqlite-entry-repository';
import { makeInvokeEndEntry } from '@usecases/conversation/invoke-end-entry';
import { createTestDb } from '../../../helpers/db';
import { createTestLogger } from '../../../helpers/logger';

it.each(['recover', 'exhaust', 'interrupt', 'write-fails', 'emit-fails', 'l3-hangs', 'l3-rejects', 'l3-throws'] as const)('%s: one linked public terminal without waiting for a separate notice', async mode => {
  const db = createTestDb();
  vi.useFakeTimers();
  try {
    const logger = createTestLogger();
    const errors: unknown[] = [];
    logger.error = (...entry) => { errors.push(entry); };
    const start = Date.now();
    const input: TurnInput = { otterId: 'fixture', conversationId: 'room', invokeId: 'original', userMessageContent: 'work',
      originalUserMessage: 'work', senderId: 'user', retryCount: 0, manualRetry: false, attemptStartTime: start };
    db.exec(`INSERT INTO otters (id,name,type,created_at) VALUES ('fixture','fixture','small','now');
      INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('room','room','active','now','now');
      INSERT INTO invokes (id,conversation_id,otter_id,status,started_at) VALUES ('original','room','fixture','running','now');`);
    const repo = new SqliteEntryRepository(db);
    const ends: Array<{ id: string; status: string; body: string }> = [];
    const emissionAttempts: string[] = [];
    const emitted: Array<{ id: string; status: string; body?: string }> = [];
    const publicNotices: string[] = [];
    const healing: HealingEventInput[] = [];
    const attempts: TurnInput[] = [];
    const timeout = DEFAULT_OUTPUT_GUARD_CONFIG.firstByteTimeoutMs;
    const noop = async () => undefined;
    const writeEnd = async (id: string, status: string, body: string) => {
      ends.push({ id, status, body });
      return { entryId: 'end', body };
    };
    const callbacks = {
      getInvokeById: async () => ({ status: ends[0]?.status ?? 'running', toolCallCount: 0 }),
      updateInvokeStatus: noop,
      completeYieldedInvoke: async (attempt: TurnInput) => { await writeEnd(attempt.invokeId, 'completed', 'done'); return { id: 'end', body: 'done' }; },
      createInvokeEndEntry: async (invokeId: string, status: 'aborted' | 'failed', body: string) => {
        if (mode === 'write-fails') throw new Error('fixture terminal write failed');
        const end = makeInvokeEndEntry({ conversationId: input.conversationId, otterId: input.otterId, invokeId, status, body }, 'fixture', new Date().toISOString());
        const row = await repo.endInvokeAbnormallyAtomic(end, input.otterId, status);
        if (!row) return null;
        ends.push({ id: invokeId, status, body });
        return { entryId: row.id, body: row.body };
      },
      emitInvokeEnd: (id: string, status: string, _duration: number, details: { endBody?: string }) => {
        emissionAttempts.push(id);
        if (mode === 'emit-fails') throw new Error('fixture publish failed');
        emitted.push({ id, status, body: details.endBody });
      },
      sendSystem: async (_room: string, body: string) => {
        publicNotices.push(body);
        if (body.includes('自动重试后仍未恢复')) await new Promise(resolve => setTimeout(resolve, 60_000));
        return { id: 'status', body, sequenceNum: 1, createdAt: new Date().toISOString() };
      },
      recordHealingEvent: (event: HealingEventInput) => {
        healing.push(event);
        if (event.errorType === 'timeout_retry_exhausted') {
          if (mode === 'l3-hangs') return new Promise(() => {});
          if (mode === 'l3-rejects') return Promise.reject(new Error('fixture diagnosis rejected'));
          if (mode === 'l3-throws') throw new Error('fixture diagnosis threw');
        }
        return Promise.resolve();
      },
      getRecentGuardBounces: async () => 0, isSessionCircuitBreakCreated: async () => false,
      isCircuitBreakerEnabled: () => false, getOtterById: async () => null,
      getPartnerLabel: async () => '搭档', emitEvent: () => {}, getInvokeCount: async () => 1, logger,
    } as unknown as TurnCallbacks;
    const driver: AttemptDriver = {
      invoke: async attempt => {
        attempts.push(attempt);
        await new Promise(resolve => setTimeout(resolve, mode === 'interrupt' ? 1 : timeout));
        if (mode === 'interrupt') throw new Error('Request aborted');
        if (mode === 'recover' && attempts.length === 2) return { result: { text: 'done' }, toolCallCount: 0 };
        throw Object.assign(new Error('Request aborted'), { _guardAbortReason: 'first_byte_timeout' });
      },
      abort: () => {}, getInternalAbortReason: () => undefined, isUserAborted: () => mode === 'interrupt',
    };
    let settled = false;
    const promise = new AgentTurnOrchestrator(logger).executeTurn(input, driver, callbacks)
      .then(result => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(mode === 'interrupt' ? 1 : timeout * 2);
    expect(settled).toBe(true);
    await promise;
    const status = mode === 'recover' ? 'completed' : 'aborted';
    const writeFails = mode === 'write-fails';
    expect(ends).toEqual(writeFails ? [] : [{ id: input.invokeId, status, body: expect.any(String) }]);
    expect(emissionAttempts).toEqual(writeFails ? [] : [input.invokeId]);
    expect(emitted).toEqual(writeFails || mode === 'emit-fails' ? [] : [{ id: input.invokeId, status, body: ends[0].body }]);
    expect(attempts.map(a => [a.invokeId, a.retryCount, a.manualRetry])).toEqual(mode === 'interrupt'
      ? [[input.invokeId, 0, false]] : [[input.invokeId, 0, false], [input.invokeId, 1, false]]);
    expect(publicNotices.filter(body => body.includes('自动重试后仍未恢复'))).toEqual([]);
    const escalation = healing.filter(event => event.errorType === 'timeout_retry_exhausted');
    if (mode === 'recover' || mode === 'interrupt') {
      expect(escalation).toEqual([]);
      expect(ends[0].body).not.toContain('自动重试后仍未恢复');
    } else {
      expect(escalation).toMatchObject([{ invokeId: input.invokeId, conversationId: input.conversationId, otterId: input.otterId }]);
      if (!writeFails) expect(ends[0].body).toContain('自动重试后仍未恢复');
    }
    if (mode === 'l3-rejects' || mode === 'l3-throws') {
      expect(errors).toContainEqual([expect.stringContaining('timeout_retry_exhausted'), expect.any(Error),
        expect.objectContaining({ invokeId: input.invokeId })]);
    }
    if (status === 'aborted') {
      expect(db.prepare('SELECT status FROM invokes WHERE id=?').get(input.invokeId)).toEqual({ status: writeFails ? 'running' : status });
      expect(db.prepare("SELECT invoke_id, body FROM entries WHERE entry_type='invoke_end'").all())
        .toEqual(writeFails ? [] : [{ invoke_id: input.invokeId, body: ends[0].body }]);
    }
  } finally { vi.useRealTimers(); db.close(); }
});
