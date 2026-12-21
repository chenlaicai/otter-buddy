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
  const route: number[] = [];
  app.post('/api/conversations', () => Response.json({ id: 'conv' }, { status: 201 }));
  const [, scenario] = kind.split('/');
  const result = (id:string, stage:string|null, otter='big') => {
    invoke(id,'completed',otter);
    db.prepare('UPDATE invokes SET trigger_entry_id=? WHERE id=?').run(stage,id);
    speak(id+'-speak',id);
  };
  const fail = (stage:string|null) => {
    invoke('sample-invoke','failed');
    db.prepare('UPDATE invokes SET trigger_entry_id=? WHERE id=?').run(stage,'sample-invoke');
    system('sample-end','invoke_end','sample-invoke');
  };
  app.post('/api/conversations/:id/messages', () => {
    addEntry.run('sample-entry',++seq,'user','user','capability-tester','sample',null,at,at);
    fail('sample-entry');
    if (scenario === 'unrelated' || scenario === 'late') result('unrelated',null);
    if (scenario === 'direct' || scenario === 'missing-id') result('success','sample-entry');
    if (scenario === 'late') setTimeout(() => result('success','sample-entry'), 8_000);
    if (scenario === 'other-conversation') {
      db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('other','other','active',?,?)").run(at,at);
      result('other','sample-entry');
      db.prepare("UPDATE invokes SET conversation_id='other' WHERE id='other'").run();
    }
    if (scenario === 'async-unproven') result('reopened','sample-invoke');
    if (scenario === 'orphan') speak('orphan',null);
    const reply = new Response(new ReadableStream({start(c){ c.close(); }}), {headers:{'Content-Type':'text/event-stream'}});
    if (scenario !== 'missing-id') reply.headers.set('x-otter-trigger-entry-id','sample-entry');
    return reply;
  });
  app.get('/api/conversations/:id/entries', c => {
    route.push(Date.now());
    if (scenario === 'read-fault') return c.text('synthetic read fault',503);
    return control.list(c);
  });
  const setup = async () => { result('setup',null); return 'fixture'; };
  const ctx = { built: { app, db, agentInvoker: { invokeConversation: vi.fn(async () => {
    fail(null);
    if (scenario === 'returned-success' || scenario === 'missing-id') result('success',null);
    if (scenario === 'wrong-otter') {
      db.prepare("INSERT INTO otters (id,name,type,created_at) VALUES ('other','other','small',?)").run(at);
      result('success',null,'other');
    }
    return { invokeId: scenario==='missing-id' ? undefined : ['returned-success','wrong-otter'].includes(scenario) ? 'success' : 'sample-invoke', messageId: 'not-a-fallback', duration: 1 };
  }) }, usecases: { createOtter:{execute:async()=>({id:'big'})}, dissolveOtter:{execute:async()=>undefined} } } } as unknown as Parameters<typeof runOneSample>[0];
  return { db, ctx, route, setup };
}

it.each([
 ['ordinary/unrelated',false], ['ordinary/late',true], ['ordinary/direct',true],
 ['ordinary/missing-id',false], ['ordinary/old-failure',false], ['ordinary/orphan',false], ['ordinary/read-fault',false],
 ['ordinary/other-conversation',false], ['ordinary/async-unproven',false],
 ['restricted/setup-unrelated',false], ['restricted/returned-success',true], ['restricted/missing-id',false], ['restricted/wrong-otter',false],
] as const)('attribution: %s', async (kind,success)=>{
  vi.useFakeTimers({now:0}); const {ctx,db,route,setup}=fixture(kind);
  try {
    const golden = { id:kind, input:'offline', settleMs:5000, ...(kind.startsWith('restricted') ? { restricted:{otterType:'big',systemPrompt:'offline',setup} } : {}) } as GoldenScenario;
    const score = vi.fn(async ({messages}:{messages:MessageDto[]})=>({ok:true,detail:messages.map(m=>m.id).join(',')}));
    const pending = runOneSample(ctx,golden,score).then(r=>({ok:true,detail:r.detail}), (e:Error)=>({ok:false,detail:e.message}));
    await vi.advanceTimersByTimeAsync(310000);
    const observed=await pending;
    console.log(JSON.stringify({kind,observed,scored:score.mock.calls.length,polls:route.length,firstReads:route.slice(0,6)}));
    if (success) {
      expect(observed).toMatchObject({ok:true,detail:expect.stringContaining('success-speak')});
      expect(score).toHaveBeenCalledOnce();
      if (kind==='ordinary/late') expect(route.slice(0,6)).toEqual([0,2000,4000,6000,8000,13000]);
    } else {
      expect(score).not.toHaveBeenCalled();
      expect(observed).toMatchObject({ok:false,detail:expect.stringContaining(kind.endsWith('read-fault')?'HTTP 503':'未判定')});
    }
  } finally {vi.useRealTimers();db.close();}
});
