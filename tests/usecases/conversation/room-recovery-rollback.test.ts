import { expect, it, vi } from 'vitest';
import { createTestDb } from '../../helpers/db';
import { createTestLogger } from '../../helpers/logger';
import { initRepositories } from '../../../src/bootstrap/repositories';
import { reconcileRunningInvokes } from '../../../src/bootstrap/database';
import { ROOM_EXECUTION_MODE } from '../../../src/entities/conversation/execution-mode';
import { ResumeInterruptedService } from '../../../src/usecases/conversation/resume-interrupted-service';
import type { DispatchChainEngine } from '../../../src/usecases/conversation/dispatch-chain-engine';

// Runs unchanged under all three code snapshots. A separate process opens the same file in each phase.
it.skipIf(!process.env.ROOM_ROLLBACK_DB)('keeps a held recovery outside the executable queue across binary rollback', async () => {
  const db=createTestDb(process.env.ROOM_ROLLBACK_DB!);
  const logger=createTestLogger();
  const repos=initRepositories(db,logger);
  const phase=process.env.ROOM_ROLLBACK_PHASE;
  const invokeFn=vi.fn();
  const dispatch=vi.fn();
  const run=()=>new ResumeInterruptedService({conversationRepo:repos.conversation,entryRepo:repos.entry,
    invokeRepo:repos.invoke,resumePendingRepo:repos.resumePending,dispatchChainEngine:{executeChain:dispatch} as unknown as DispatchChainEngine,
    invokeFn,sendSystemEntry:vi.fn(),logger,delayMs:0}).resume();
  const rows=()=>db.prepare('SELECT * FROM restart_pending_resumes ORDER BY invoke_id').all() as Array<{invoke_id:string;status:string;attempts:number}>;
  const held=()=>db.prepare('SELECT invoke_id,otter_id,attempts,claim_token,review_reason FROM restart_pending_held ORDER BY invoke_id').all();
  const notices=()=>db.prepare("SELECT count(*) n FROM entries WHERE entry_type='system'").get();
  try {
    if (phase==='old-create') {
      db.exec(`INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('room','room','active','now','now');
        INSERT INTO otters(id,name,type,status,created_at) VALUES ('source','Source','big','active','now');
        INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES ('p','room','source');`);
      for (const id of ['held-room','sideband-room']) {
        db.prepare(`INSERT INTO invokes(id,conversation_id,otter_id,status,started_at,ended_at,metadata)
          VALUES (?,'room','source','failed','2000-01-01T00:00:00.000Z','2000-01-01T00:00:00.000Z',?)`).run(id,JSON.stringify({executionMode:ROOM_EXECUTION_MODE}));
      }
      for(const id of ['held-room','sideband-room','sideband-orphan']) {
        db.prepare(`INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at,claim_token,boot_epoch)
          VALUES (?,'room','source','pending',2,'now','legacy-owner',1)`).run(id);
      }
      return;
    }
    if(phase==='previous-sideband') {
      // Previous candidate really persists both sideband formats and their notices.
      // Temporarily move the held-room fixture out of this consumer's enumerated status.
      db.prepare("UPDATE restart_pending_resumes SET status='failed' WHERE invoke_id='held-room'").run();
      await run();
      db.prepare("UPDATE restart_pending_resumes SET status='pending' WHERE invoke_id='held-room'").run();
      expect(dispatch).not.toHaveBeenCalled();
      expect(rows().map(row=>row.status)).toEqual(['pending','pending','pending']);
      expect(notices()).toEqual({n:2});
      return;
    }
    const claim={token:'old-direct-claim',bootEpoch:2,pid:process.pid};
    const expected=['held-room','sideband-orphan','sideband-room'];
    if(phase==='new-hold') {
      // The new schema init has already moved both sideband rows, with no duplicate notice.
      expect(held().map(x=>(x as {invoke_id:string}).invoke_id)).toEqual(expected.slice(1));
      await Promise.all([run(),run()]);
      expect(dispatch).not.toHaveBeenCalled();
      expect(rows()).toEqual([]);
      expect(notices()).toEqual({n:3});
      console.log(JSON.stringify({phase,held:held(),queued:rows(),notices:notices()}));
      return;
    }
    expect(phase).toBe('old-rollback');
    const snapshot=held();
    expect(snapshot.map(x=>(x as {invoke_id:string}).invoke_id)).toEqual(expected);
    for(const id of expected) {
      expect(await repos.resumePending.getByInvokeId(id)).toBeNull();
      expect(await repos.resumePending.claimPendingResume(id,claim)).toBe(false);
      // Test the exact old INSERT shape for a cached source/enqueue intent.
      expect(db.prepare(`INSERT OR IGNORE INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,created_at)
         VALUES (?,'room','source','now')`).run(id).changes).toBe(0);
    }
    // Run the actual old startup reconciliation over a source the old version would re-enqueue.
    await repos.invoke.updateInvokeStatus('held-room','running');
    await reconcileRunningInvokes(db,repos,logger);
    expect(rows()).toEqual([]);
    expect(await repos.resumePending.getPendingResumes()).toEqual([]);
    await run();
    expect(dispatch).not.toHaveBeenCalled();
    expect(invokeFn).not.toHaveBeenCalled();
    expect(held()).toEqual(snapshot);
    expect(notices()).toEqual({n:3});
    // Adjacent valid legacy source must still be enqueued and consumed under the same old binary.
    db.prepare(`INSERT INTO invokes(id,conversation_id,otter_id,status,started_at)
      VALUES ('legacy-control','room','source','running','2000-01-01T00:00:00.000Z')`).run();
    await reconcileRunningInvokes(db,repos,logger);
    expect(rows()).toMatchObject([{invoke_id:'legacy-control',status:'pending',attempts:0}]);
    await run();
    expect(invokeFn).not.toHaveBeenCalled();
    expect(dispatch.mock.calls).toHaveLength(1);
    expect(rows()).toMatchObject([{invoke_id:'legacy-control',status:'done',attempts:1}]);
    expect(held()).toEqual(snapshot);
    console.log(JSON.stringify({phase,held:held(),ordinaryControl:rows(),oldHeldDispatches:0,oldControlDispatches:1,notices:notices()}));
  } finally {db.close();}
});
