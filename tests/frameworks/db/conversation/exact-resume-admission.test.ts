import { describe, expect, it } from 'vitest';
import { SqliteInvokeRepository, rowToInvoke } from '@frameworks/db/conversation/sqlite-invoke-repository';
import { SqliteResumePendingRepository } from '@frameworks/db/conversation/sqlite-resume-pending-repository';
import { createTestDb } from '../../../helpers/db';

const now = '2026-12-15T03:23:45.691Z';
const address = { conversationId:'room', otterId:'otter', triggerEntryId:'trigger' };

function checkFixture() {
  const db = createTestDb();
  db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES ('otter','Fixture','big',?)").run(now);
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('room','Fixture','active',?,?)").run(now,now);
  const insertTrigger = () => db.prepare(`INSERT INTO entries (id,conversation_id,sequence_num,entry_type,sender_type,sender_id,status,created_at)
    VALUES ('trigger','room',1,'user','user','partner','completed',?)`).run(now);
  const invoke = (id: string) => rowToInvoke({ id, conversation_id:'room', otter_id:'otter', status:'running', trigger_entry_id:'trigger',
    started_at:now, ended_at:null, tool_call_count:0, talking_stone_passed_to:null, token_usage_input:null, token_usage_output:null,
    token_usage_cache_read:null, token_usage_cache_write:null, ctx_window_used:null,pid:process.pid,metadata:null });
  return {db, insertTrigger, invoke, queue:new SqliteResumePendingRepository(db), invokes:new SqliteInvokeRepository(db)};
}

describe('exact recovery admission transaction', () => {
  it('commits the message and exact work together; retries do not create another queue row', async () => {
    const f = checkFixture();
    try {
      expect(() => f.db.transaction(() => {
        f.insertTrigger(); f.queue.enqueueExact(address,now);
        throw Error('before commit');
      })()).toThrow('before commit');
      expect(f.db.prepare("SELECT id FROM entries WHERE id='trigger'").get()).toBeUndefined();
      expect(await f.queue.getPendingResumes()).toEqual([]);
      const key = f.db.transaction(() => { f.insertTrigger(); return f.queue.enqueueExact(address,now); })();
      expect(f.queue.enqueueExact(address,now)).toBe(key);
      expect(await f.queue.getPendingResumes()).toEqual([expect.objectContaining({invokeId:key,triggerEntryId:'trigger'})]);
    } finally { f.db.close(); }
  });

  it('only the actual matching holder registers an invoke; failed insertion rolls the link back', async () => {
    const f = checkFixture();
    try {
      f.insertTrigger();
      const key = f.queue.enqueueExact(address,now);
      expect(await f.queue.claimPendingResume(key,{token:'first',bootEpoch:1,pid:10})).toBe(true);
      expect(await f.queue.claimPendingResume(key,{token:'replacement',bootEpoch:2,pid:20})).toBe(true);
      await expect(f.invokes.createExactRecoveryInvoke(f.invoke('stale'),{key,token:'first'})).rejects.toThrow('owner lost');
      await expect(f.invokes.createExactRecoveryInvoke({...f.invoke('wrong'),triggerEntryId:'new-at'}, {key,token:'replacement'})).rejects.toThrow('does not match');
      await f.invokes.createInvoke(f.invoke('existing'));
      await expect(f.invokes.createExactRecoveryInvoke(f.invoke('existing'),{key,token:'replacement'})).rejects.toThrow('UNIQUE');
      expect(await f.queue.getByInvokeId(key)).toMatchObject({status:"pending",recoveryInvokeId:null,settledAt:null});
      await f.invokes.createExactRecoveryInvoke(f.invoke('bound'),{key,token:'replacement'});
      expect(await f.invokes.getInvokeById('bound')).toMatchObject({status:'running',triggerEntryId:'trigger'});
      expect(await f.queue.getByInvokeId(key)).toMatchObject({status:'done',claimToken:'replacement',recoveryInvokeId:'bound',settledAt:now});
      await expect(f.invokes.createExactRecoveryInvoke(f.invoke('duplicate'),{key,token:'replacement'})).rejects.toThrow('already dispatched');
      expect(await f.invokes.getInvokeById('duplicate')).toBeNull();
    } finally { f.db.close(); }
  });
  it('returns only the current unentered claim without charging another boot attempt', async () => {
    const f = checkFixture();
    try {
      f.insertTrigger();
      const key = f.queue.enqueueExact(address, now);
      expect(await f.queue.claimPendingResume(key, { token:'owner', bootEpoch:1, pid:10 })).toBe(true);
      expect(await f.queue.finishUnenteredSignalClaim(key, 'stale', 'retry')).toBe(false);
      expect(await f.queue.getByInvokeId(key)).toMatchObject({ claimToken:'owner', attempts:1 });
      expect(await f.queue.finishUnenteredSignalClaim(key, 'owner', 'retry')).toBe(true);
      expect(await f.queue.getByInvokeId(key)).toMatchObject({ claimToken:null, attempts:0 });
      expect(await f.queue.claimPendingResume(key, { token:'next', bootEpoch:1, pid:10 })).toBe(true);
      await f.invokes.createExactRecoveryInvoke(f.invoke('bound'), { key, token:'next' });
      expect(await f.queue.finishUnenteredSignalClaim(key, 'next', 'retry')).toBe(false);
      expect(await f.queue.finishUnenteredSignalClaim(key, 'next', 'failed')).toBe(false);
      expect(await f.queue.getByInvokeId(key)).toMatchObject({ status:'done', recoveryInvokeId:'bound', attempts:1 });
    } finally { f.db.close(); }
  });
});
