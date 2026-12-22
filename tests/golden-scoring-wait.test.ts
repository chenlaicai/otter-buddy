import { createTestDb } from './helpers/db';
import { expect, it, vi } from 'vitest';
import { waitForOtterMessage } from './capability/helpers/assert-behavior';

it.each(['successor', 'no-success', 'direct', 'http-error'] as const)('golden first hop: %s', async (scenario) => {
  const db = createTestDb();
  const at = '2026-01-01T00:00:00Z';
  db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('synthetic','fixture','active',?,?)").run(at, at);
  db.prepare("INSERT INTO otters (id, name, type, created_at) VALUES ('sample-otter','fixture','big',?)").run(at);
  const insert = db.prepare("INSERT INTO invokes (id, conversation_id, otter_id, status, started_at) VALUES (?, 'synthetic', 'sample-otter', ?, ?)");
  insert.run('old', 'failed', at);
  insert.run('retry', 'running', at);
  const speak = (invokeId: string, sequenceNum: number) => ({
    id: `speak-${invokeId}`, entryType: 'speak', senderType: 'otter', senderId: 'sample-otter',
    invokeId, sequenceNum, body: 'synthetic', status: 'completed',
  });
  let polls = 0;
  const ctx = { built: { db, app: { request: async () => {
    polls++;
    if (scenario === 'http-error') return new Response('fixture unavailable', { status: 503 });
    const entries = [speak('old', 1)];
    if (scenario !== 'successor') entries.push(speak('missing-invoke', 2));
    if (scenario === 'direct' || (scenario === 'successor' && polls >= 5)) {
      db.exec("UPDATE invokes SET status = 'completed' WHERE id = 'retry'");
      entries.push(speak('retry', 4));
    } else if (scenario === 'successor') {
      entries.push({ ...speak('retry', 3), entryType: 'invoke_start', senderType: 'system' });
    }
    return Response.json({ entries, hasMore: false });
  } } } } as unknown as Parameters<typeof waitForOtterMessage>[0];
  vi.useFakeTimers({ now: 0 });
  try {
    const options = { timeoutMs: 10_000, requireCompletedInvoke: true };
    const score = vi.fn((id: string) => id);
    const outcome = waitForOtterMessage(ctx, 'synthetic', options).then(m => score(m.id), (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(10_000);
    if (scenario === 'direct' || scenario === 'successor') {
      expect(await outcome).toBe('speak-retry');
      expect(polls).toBe(scenario === 'direct' ? 1 : 5);
      expect(score).toHaveBeenCalledExactlyOnceWith('speak-retry');
    } else {
      expect(await outcome).toContain(scenario === 'http-error' ? 'HTTP 503' : '未判定');
      expect(score).not.toHaveBeenCalled();
    }
  } finally {
    vi.useRealTimers();
    db.close();
  }
});
