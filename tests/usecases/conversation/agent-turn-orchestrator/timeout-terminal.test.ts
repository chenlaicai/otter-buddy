import { expect, it, vi } from 'vitest';
import { AgentTurnOrchestrator } from '@usecases/conversation/agent-turn-orchestrator/orchestrator';
import type { AttemptDriver, HealingEventInput, TurnCallbacks, TurnInput } from '@usecases/conversation/agent-turn-orchestrator/types';
import { DEFAULT_OUTPUT_GUARD_CONFIG } from '@frameworks/agent/output-guard';
import { SqliteEntryRepository } from '@frameworks/db/conversation/sqlite-entry-repository';
import { makeInvokeEndEntry } from '@usecases/conversation/invoke-end-entry';
import { createTestDb } from '../../../helpers/db';
import { createTestLogger } from '../../../helpers/logger';

it.each(['recover', 'exhaust', 'interrupt'] as const)('%s: one linked public terminal without waiting for a separate notice', async mode => {
  const db = createTestDb();
  vi.useFakeTimers();
  try {
    const logger = createTestLogger();
    const start = Date.now();
    const input: TurnInput = { otterId: 'fixture', conversationId: 'room', invokeId: 'original', userMessageContent: 'work',
      originalUserMessage: 'work', senderId: 'user', retryCount: 0, manualRetry: false, attemptStartTime: start };
    db.exec(`INSERT INTO otters (id,name,type,created_at) VALUES ('fixture','fixture','small','now');
      INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('room','room','active','now','now');
      INSERT INTO invokes (id,conversation_id,otter_id,status,started_at) VALUES ('original','room','fixture','running','now');`);
    const repo = new SqliteEntryRepository(db);
    const ends: Array<{ id: string; status: string; body: string }> = [];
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
        const end = makeInvokeEndEntry({ conversationId: input.conversationId, otterId: input.otterId, invokeId, status, body }, 'fixture', new Date().toISOString());
        const row = await repo.endInvokeAbnormallyAtomic(end, input.otterId, status);
        if (!row) return null;
        ends.push({ id: invokeId, status, body });
        return { entryId: row.id, body: row.body };
      },
      emitInvokeEnd: (id: string, status: string, _duration: number, details: { endBody?: string }) => {
        emitted.push({ id, status, body: details.endBody });
      },
      sendSystem: async (_room: string, body: string) => {
        publicNotices.push(body);
        if (body.includes('自动重试后仍未恢复')) await new Promise(resolve => setTimeout(resolve, 60_000));
        return { id: 'status', body, sequenceNum: 1, createdAt: new Date().toISOString() };
      },
      recordHealingEvent: async (event: HealingEventInput) => { healing.push(event); },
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
    const promise = new AgentTurnOrchestrator(logger).executeTurn(input, driver, callbacks);
    await vi.advanceTimersByTimeAsync(mode === 'interrupt' ? 1 : timeout * 2);
    const status = mode === 'recover' ? 'completed' : 'aborted';
    expect(ends).toEqual([{ id: input.invokeId, status, body: expect.any(String) }]);
    expect(emitted).toEqual([{ id: input.invokeId, status, body: ends[0].body }]);
    expect(attempts.map(a => [a.invokeId, a.retryCount, a.manualRetry])).toEqual(mode === 'interrupt'
      ? [[input.invokeId, 0, false]] : [[input.invokeId, 0, false], [input.invokeId, 1, false]]);
    expect(publicNotices.filter(body => body.includes('自动重试后仍未恢复'))).toEqual([]);
    const escalation = healing.filter(event => event.errorType === 'timeout_retry_exhausted');
    if (mode === 'exhaust') {
      expect(ends[0].body).toContain('自动重试后仍未恢复');
      expect(escalation).toMatchObject([{ invokeId: input.invokeId, conversationId: input.conversationId }]);
    } else {
      expect(escalation).toEqual([]);
      expect(ends[0].body).not.toContain('自动重试后仍未恢复');
    }
    await promise;
    if (status === 'aborted') {
      expect(db.prepare('SELECT status FROM invokes WHERE id=?').get(input.invokeId)).toEqual({ status });
      expect(db.prepare("SELECT invoke_id, body FROM entries WHERE entry_type='invoke_end'").all())
        .toEqual([{ invoke_id: input.invokeId, body: ends[0].body }]);
    }
  } finally { vi.useRealTimers(); db.close(); }
});
