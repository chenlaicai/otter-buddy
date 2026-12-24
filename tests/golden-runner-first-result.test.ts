import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { createTestDb } from './helpers/db';
import { createTestLogger } from './helpers/logger';
import { SqliteEntryRepository } from '@frameworks/db/conversation/sqlite-entry-repository';
import { EntryController } from '@interface-adapters/http/controllers/entry-controller';
import { type MessageDto } from './capability/helpers/assert-behavior';
import { runOneSample, type GoldenScenario } from './capability/golden/golden.runner';

vi.mock('./capability/helpers/boot', () => ({ bootCapabilityApp: () => { throw new Error('no real model or app boot'); } }));
const at = '2026-01-01T00:00:00Z';

function fixture(kind: string) {
  const db = createTestDb();
  const app = new Hono();
  const control = new EntryController(new SqliteEntryRepository(db), createTestLogger());
  db.prepare('INSERT INTO conversations (id, title,status,created_at,updated_at) VALUES (?,?,?,?,?)').run('conv','fixture','active',at,at);
  db.prepare('INSERT INTO otters (id,name,type,created_at) VALUES (?,?,?,?)').run('big','ordinary','big',at);
  const addInvoke = db.prepare('INSERT INTO invokes (id,conversation_id,otter_id,status,started_at) VALUES (?,\'conv\',?,?,?)');
  const addEntry = db.prepare('INSERT INTO entries (id,conversation_id,sequence_num,entry_type,sender_type,sender_id,body,invoke_id,status,created_at,completed_at) VALUES (?,\'conv\',?,?,?,?,?,?,\'completed\',?,?)');
  let seq = 0;
  const speak = (id: string, inv: string | null, otter = 'big') => addEntry.run(id,++seq,'speak','otter',otter,id,inv,at,at);
  const system = (id: string, type: string, inv: string) => addEntry.run(id,++seq,type,null,null,id,inv,at,at);
  const invoke = (id: string, status: string, otter='big') => addInvoke.run(id,otter,status,at);
  const complete = (id: string) => db.prepare('UPDATE invokes SET status=\'completed\', ended_at=? WHERE id=?').run(at,id);
  const route: number[] = [];
  app.post('/api/conversations', () => Response.json({ id: 'conv' }, { status: 201 }));
  app.post('/api/conversations/:id/messages', () => {
    invoke('old', 'failed');
    db.prepare("UPDATE invokes SET trigger_entry_id='sample-entry' WHERE id='old'").run();
    if (kind === 'end-only') system('old-end', 'invoke_end', 'old');
    else speak('old-speak', 'old');
    if (kind === 'late') {
      invoke('retry', 'running');
      db.prepare("UPDATE invokes SET trigger_entry_id='sample-entry' WHERE id='retry'").run();
      system('retry-start', 'invoke_start', 'retry');
      setTimeout(() => { complete('retry'); speak('retry-speak', 'retry'); }, 8_000);
    }
    return Response.json({}, { headers: { "x-otter-trigger-entry-id": "sample-entry" } });
  });
  app.get('/api/conversations/:id/entries', c => {
    route.push(Date.now());
    return control.list(c);
  });
  const ctx = { built: { app, db } } as unknown as Parameters<typeof runOneSample>[0];
  return { db, ctx, route };
}

it.each(['failed', 'end-only', 'late'] as const)('Golden sample scoring boundary: %s', async kind => {
  const f = fixture(kind);
  vi.useFakeTimers({ now: 0 });
  try {
    const golden: GoldenScenario = {
      id: kind, source: { type: 'trace', ref: 'offline' }, originTest: 'offline', input: 'offline',
      sampling: { n: 1, minSuccess: 1 }, modelTag: 'no-model', manualReview: false, settleMs: 5_000,
    };
    const score = vi.fn(async ({ messages }: { messages: MessageDto[] }) => ({
      ok: true, detail: messages.map(m => m.id).join(','),
    }));
    const outcome = runOneSample(f.ctx, golden, score).then(
      result => ({ ok: true, detail: result.detail }),
      (error: Error) => ({ ok: false, detail: error.message }),
    );
    await vi.advanceTimersByTimeAsync(300_000);
    const observed = await outcome;
    if (kind === 'late') {
      // The 5s settle interval must start after the completed retry is observed at 8s, not at the old failure at 6s.
      expect(f.route.slice(0, 6)).toEqual([0, 2000, 4000, 6000, 8000, 13000]);
      expect(observed).toMatchObject({ ok: true, detail: expect.stringContaining('retry-speak') });
      expect(score).toHaveBeenCalledOnce();
    } else {
      expect(score).not.toHaveBeenCalled();
      expect(observed).toMatchObject({ ok: false, detail: expect.stringContaining('样本未判定') });
    }
  } finally {
    vi.useRealTimers();
    f.db.close();
  }
});
