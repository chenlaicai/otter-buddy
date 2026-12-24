import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reconcileRunningInvokes } from '../../../src/bootstrap/database';
import { SqliteEntryRepository } from '../../../src/frameworks/db/conversation/sqlite-entry-repository';
import { SqliteResumePendingRepository } from '../../../src/frameworks/db/conversation/sqlite-resume-pending-repository';
import { ResumeInterruptedService } from '../../../src/usecases/conversation/resume-interrupted-service';
import { expect, it, vi } from "vitest";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { ROOM_EXECUTION_MODE } from "../../../src/entities/conversation/execution-mode";
import { SendEntry } from "../../../src/usecases/conversation/send-entry";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

function fixture(path?: string) {
  const db = createTestDb(path);
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('room','room','active','now','now')").run();
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('room','room',1)").run();
  for (const [id, type] of [["source", "big"], ["target", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(id, id, type);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?, 'room', ?)").run(`p-${id}`, id);
  }
  db.prepare("INSERT INTO invokes(id,conversation_id,otter_id,status,started_at,metadata) VALUES ('invoke','room','source','running','now',?)")
    .run(JSON.stringify({ executionMode: ROOM_EXECUTION_MODE, roomEpoch: 1 }));
  const send = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  return { db, send, repos, logger };
}

it("commits a room handoff atomically without a receipt or forced end", async () => {
  const f = fixture();
  try {
    const speak = await f.send.createSpeakEntry({ ...src, body: "inspect this" });
    const input = { ...src, speakEntryId: speak.entry.id, yieldTargets: ["target"] };
    const committed = await f.send.createYieldEntry(input);
    expect(committed).toMatchObject({ roomHandover: false, invoke: { status: "running" } });
    expect(committed.invokeEndEntry).toBeUndefined();
    expect(committed.invoke.metadata?.roomYieldFence).toBeUndefined();
    expect(committed.yieldEntry.metadata).toEqual({ yieldSpeakEntryId: speak.entry.id });
    await expect(f.send.createYieldEntry(input)).rejects.toThrow("当前回合不能交棒");
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_type = 'yield'").get()).toEqual({ n: 1 });
  } finally { f.db.close(); }
});

it("anchors multiple room handoffs to separate fresh speeches in the same invoke", async () => {
  const f = fixture();
  try {
    for (const body of ["first assignment", "second assignment"]) {
      const speak = await f.send.createSpeakEntry({ ...src, body });
      const projected = await f.send.createYieldEntry({ ...src, speakEntryId: speak.entry.id, yieldTargets: ["target"] });
      expect(projected.yieldEntry.metadata).toEqual({ yieldSpeakEntryId: speak.entry.id });
    }
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_type = 'yield'").get()).toEqual({ n: 2 });
    const final = await f.send.createSpeakEntry({ ...src, body: "close" });
    await f.send.createYieldEntry({ ...src, speakEntryId: final.entry.id, yieldTargets: ["user"] });
  } finally { f.db.close(); }
});

it("retries of a user-only room yield with no intervening progress stay idempotent despite terminal invoke_end", async () => {
  const f = fixture();
  try {
    await f.send.createYieldEntry({ ...src, yieldTargets: ["user"], yieldReason: "结束确认" });
    await expect(f.send.createYieldEntry({ ...src, yieldTargets: ["user"], yieldReason: "结束确认" })).rejects.toThrow("重复提交已拦截");
    // 改 reason 也不能重复终结同一已结束 invoke
    await expect(f.send.createYieldEntry({ ...src, yieldTargets: ["user"], yieldReason: "另一个原因" })).rejects.toThrow();
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_type = 'yield'").get()).toEqual({ n: 1 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_type = 'invoke_end'").get()).toEqual({ n: 1 });
  } finally { f.db.close(); }
});

it("keeps user-only room yields on the ordinary terminal path without requiring a latest or fresh speak", async () => {
  const f = fixture();
  try {
    const first = await f.send.createSpeakEntry({ ...src, body: "first" });
    await f.send.createSpeakEntry({ ...src, body: "second" });
    // 不绑 speak 新鲜度：旧 speak 引用与无 speakEntryId 均允许交棒
    await f.send.createYieldEntry({ ...src, speakEntryId: first.entry.id, yieldTargets: ["target"] });
    const result = await f.send.createYieldEntry({ ...src, yieldTargets: ["user"] });
    expect(result).toMatchObject({ roomHandover: true, invokeEndEntry: { entryType: "invoke_end" } });
    expect(f.db.prepare("SELECT id FROM entries WHERE entry_type = 'invoke_end'").all()).toEqual([{ id: result.invokeEndEntry!.id }]);
    expect(f.db.prepare("SELECT status FROM invokes WHERE id = 'invoke'").get()).toEqual({ status: "completed" });
  } finally { f.db.close(); }
});

it("rolls back the routing write if app entry insertion fails and never creates a formal reservation", async () => {
  const f = fixture();
  try {
    const speak = await f.send.createSpeakEntry({ ...src, body: "inspect" });
    f.db.exec(`CREATE TRIGGER reject_handoff BEFORE INSERT ON entries WHEN NEW.entry_type='yield'
      BEGIN SELECT RAISE(ABORT, 'injected application commit failure'); END`);
    const input = { ...src, speakEntryId: speak.entry.id, yieldTargets: ["target"] };
    await expect(f.send.createYieldEntry(input)).rejects.toThrow("injected application commit failure");
    expect(f.db.prepare("SELECT status, talking_stone_passed_to FROM invokes WHERE id='invoke'").get())
      .toEqual({ status: "running", talking_stone_passed_to: null });
    f.db.exec("DROP TRIGGER reject_handoff");
    expect((await f.send.createYieldEntry(input)).yieldEntry.metadata).toEqual({ yieldSpeakEntryId: speak.entry.id });
  } finally { f.db.close(); }
});

it("restart reconciliation never enqueues committed room handoffs or their recipients", async () => {
  const f = fixture();
  try {
    const trigger = await f.send.sendUserEntry({ conversationId: "room", senderId: "user", body: "start" });
    f.db.prepare("UPDATE invokes SET trigger_entry_id=? WHERE id='invoke'").run(trigger.entry.id);
    const speak = await f.send.createSpeakEntry({ ...src, body: "handoff" });
    const handoff = await f.send.createYieldEntry({ ...src, speakEntryId: speak.entry.id, yieldTargets: ["target"] });
    const insert = f.db.prepare(`INSERT INTO invokes(id,conversation_id,otter_id,status,started_at,trigger_entry_id,metadata)
      VALUES (?,'room','target','running','now',?,?)`);
    const meta = { executionMode: ROOM_EXECUTION_MODE, roomEpoch: 1 };
    insert.run("room-recipient", trigger.entry.id, JSON.stringify({ ...meta, yieldEntryId: handoff.yieldEntry.id }));
    insert.run("old-recipient", trigger.entry.id, JSON.stringify({ ...meta, roomAssignmentKey: "old-stored-key" }));
    insert.run("ordinary", trigger.entry.id, JSON.stringify(meta));
    await reconcileRunningInvokes(f.db, f.repos, f.logger);
    expect(f.db.prepare("SELECT invoke_id FROM restart_pending_resumes").all()).toEqual([{ invoke_id: "ordinary" }]);
    expect(f.db.prepare("SELECT id FROM invokes WHERE status='failed' ORDER BY id").all())
      .toEqual(["invoke", "old-recipient", "ordinary", "room-recipient"].map(id => ({ id })));
  } finally { f.db.close(); }
});

it("holds an inherited room pending row for a historical assignment even when formerly marked eligible", async () => {
  const f = fixture();
  try {
    f.db.exec(`UPDATE invokes SET status='failed', metadata=json_set(metadata,
      '$.roomOrdinaryRestartEligible',1,'$.roomAssignmentKey','old-stored-key') WHERE id='invoke';
      INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,created_at) VALUES ('invoke','room','source','now')`);
    const pending = new SqliteResumePendingRepository(f.db);
    expect(await pending.isRoomFencedPending("invoke")).toBe(true);
    expect(await pending.claimPendingResumeResult("invoke", { token: "new", bootEpoch: 2, pid: process.pid })).toBe("source-not-eligible");
    expect(f.db.prepare("SELECT invoke_id FROM restart_pending_held").all()).toEqual([{ invoke_id: "invoke" }]);
  } finally { f.db.close(); }
});

const src = {conversationId:'room',invokeId:'invoke',otterId:'source'};
const one = {token:'a',sdkActor:'actor',submission:'8',run:'7'};
const two = {...one,token:'b',submission:'18',run:'17'};
async function yieldBound(f: ReturnType<typeof fixture>, repo: SqliteEntryRepository, attempt: typeof one) {
  const s = await f.send.createSpeakEntry({...src,body:'synthetic test'});
  return repo.commitYieldAtomic({otterId:src.otterId,speakEntryId:s.entry.id,roomUserAttempt:attempt,yieldEntry:{
    ...s.entry, id:randomUUID(),entryType:'yield',senderType:null,senderId:null,body:'→ 交给 user',yieldTargets:['user'],metadata:null,
  }});
}

it('only closes a bound attempt that actually yielded; projection rollback, retry and duplicate', async () => {
  const f = fixture(); const r = new SqliteEntryRepository(f.db);
  try {
    expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
    const first = await yieldBound(f,r,one);
    expect(first?.invoke.status).toBe('running');
    const again = await yieldBound(f,r,one);
    expect(again?.invoke.status).toBe('running');
    expect(f.db.prepare("SELECT count(*) n FROM entries WHERE entry_type='invoke_end'").get()).toEqual({n:0});
    expect(r.bindRoomUserAttempt('invoke','room','source',two,one)).toBe(true);
    const end = {...first!.yieldEntry,id:randomUUID(),entryType:'invoke_end' as const,yieldTargets:null,metadata:null};
    expect(r.completeRoomUserAttempt(end,'source',one)).toBe(false);
    expect(r.completeRoomUserAttempt(end,'source',two)).toBe(false);
    expect(await yieldBound(f,r,one)).toBeNull();
    expect(await yieldBound(f,r,two)).not.toBeNull();
    f.db.exec("CREATE TRIGGER refuse_end BEFORE INSERT ON entries WHEN new.entry_type='invoke_end' BEGIN SELECT RAISE(ABORT, 'cannot write end'); END");
    expect(()=>r.completeRoomUserAttempt(end,'source',two)).toThrow('cannot write end');
    expect((await f.repos.invoke.getInvokeById('invoke'))?.status).toBe('running');
    f.db.exec('DROP TRIGGER refuse_end');
    expect(r.completeRoomUserAttempt(end,'source',two)).toBe(true);
    expect(r.completeRoomUserAttempt(end,'source',two)).toBe(false);
    expect(f.db.prepare("SELECT count(*) n FROM entries WHERE entry_type='invoke_end'").get()).toEqual({n:1});
  } finally { f.db.close(); }
});

it.each([false,true])('reopen with yield=%s skips new recovery and denies a pre-existing pending claim only when marked', async marked => {
  const dir=mkdtempSync(join(tmpdir(),'room-hot-sql-')); const path=join(dir,'fresh.sqlite');
  const f=fixture(path);
  try {
    const r = new SqliteEntryRepository(f.db);
    expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
    if(marked) expect(await yieldBound(f,r,one)).not.toBeNull();
    f.db.close();
    const db=createTestDb(path);
    try {
      await reconcileRunningInvokes(db,initRepositories(db,f.logger),f.logger);
      expect(db.prepare('SELECT count(*) n FROM restart_pending_resumes').get()).toEqual({n:marked?0:1});
      db.prepare("INSERT OR IGNORE INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at) VALUES ('invoke','room','source','pending',0,'now')").run();
      expect(await new SqliteResumePendingRepository(db).claimPendingResume('invoke',{token:'test',bootEpoch:1,pid:1})).toBe(!marked);
    } finally {db.close();}
  } finally { if(f.db.open) f.db.close(); rmSync(dir,{recursive:true,force:true}); }
});

it.each([false,true])('serializes abort and natural end; cancellation first=%s',async cancelFirst => {
  const f=fixture(); const r=new SqliteEntryRepository(f.db);
  try {
    expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
    const {yieldEntry}= (await yieldBound(f,r,one))!;
    const end={...yieldEntry,id:randomUUID(),entryType:'invoke_end' as const,yieldTargets:null,metadata:null};
    const abort=()=>r.endInvokeAbnormallyAtomic({...end,id:randomUUID()},'source','aborted');
    if(cancelFirst) {expect(await abort()).not.toBeNull();expect(r.completeRoomUserAttempt(end,'source',one)).toBe(false);}
    else {expect(r.completeRoomUserAttempt(end,'source',one)).toBe(true);expect(await abort()).toBeNull();}
    expect(f.db.prepare("SELECT count(*) n FROM entries WHERE entry_type='invoke_end'").get()).toEqual({n:1});
  } finally { f.db.close(); }
});

it.each(["aborted", "failed"] as const)("%s committed before verified end keeps the abnormal terminal", async status => {
  const f = fixture(); const r = new SqliteEntryRepository(f.db);
  try {
    expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
    const {yieldEntry} = (await yieldBound(f,r,one))!;
    const end = {...yieldEntry,id:randomUUID(),entryType:'invoke_end' as const,yieldTargets:null,metadata:null};
    expect(await r.endInvokeAbnormallyAtomic(end,'source',status)).not.toBeNull();
    expect(r.completeRoomUserAttempt({...end,id:randomUUID()},'source',one)).toBe(false);
    expect(f.db.prepare("SELECT status FROM invokes WHERE id='invoke'").get()).toEqual({status});
    expect(f.db.prepare("SELECT count(*) n FROM entries WHERE entry_type='invoke_end'").get()).toEqual({n:1});
  } finally { f.db.close(); }
});

it.each([{roomAssignmentKey:'existing'},{externalProfile:'restricted'},{roomYieldFence:{key:'existing'}}])('does not bind protected persisted shape %o', shape => {
  const f=fixture(); const r=new SqliteEntryRepository(f.db);
  try {
    f.db.prepare("UPDATE invokes SET metadata=? WHERE id='invoke'").run(JSON.stringify({executionMode:ROOM_EXECUTION_MODE,...shape}));
    expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(false);
  } finally { f.db.close(); }
});

it('review fence: a room-user attempt must not mark a legacy invoke', async () => {
  const f=fixture(); const r=new SqliteEntryRepository(f.db);
  try {
    f.db.prepare("UPDATE invokes SET metadata='{}' WHERE id='invoke'").run();
    const result=await yieldBound(f,r,one);
    expect(result).toBeNull();
  } finally { f.db.close(); }
});

it('review fence: a pending claimant cannot dispatch after a stale pre-marker read', async () => {
  const f=fixture(); const r=new SqliteEntryRepository(f.db);
  const pending=new SqliteResumePendingRepository(f.db);
  try {
    expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
    f.db.prepare("INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at) VALUES ('invoke','room','source','pending',0,'2000-01-01T00:00:00.000Z')").run();
    const original=f.repos.invoke.getInvokeById.bind(f.repos.invoke);
    let entered!:()=>void, release!:()=>void;
    const enteredRead=new Promise<void>(resolve=>{entered=resolve;});
    const releaseRead=new Promise<void>(resolve=>{release=resolve;});
    let gated=false;
    f.repos.invoke.getInvokeById=async id=>{
      const row=await original(id);
      if(id==='invoke'&&!gated) {gated=true;entered();await releaseRead;}
      return row;
    };
    let dispatches=0;
    const service=new ResumeInterruptedService({
      conversationRepo:f.repos.conversation,entryRepo:f.repos.entry,invokeRepo:f.repos.invoke,resumePendingRepo:pending,
      dispatchChainEngine:{executeChain:async()=>{dispatches++;}},invokeFn:vi.fn(),sendSystemEntry:vi.fn(),logger:f.logger,delayMs:0,
    } as any);
    const resumed=service.resume();
    // Old code reaches the stale source read and blocks here. With the stronger claim the
    // real consumer returns without reaching it, but the live source can still yield.
    const first=await Promise.race([enteredRead.then(()=> 'stale-read'),resumed.then(()=> 'claim-refused')]);
    f.repos.invoke.getInvokeById=original;

    try { expect(await yieldBound(f,r,one)).not.toBeNull(); }
    finally { release(); }
    await resumed;
    expect(first).toBe('claim-refused');
    expect(dispatches).toBe(0);
  } finally { f.db.close(); }
});

it.each([
  ['compat with end', ['user'], true, {}],
  ['wrong recipient', ['target'], false, {}],
  ['mixed recipients', ['user','target'], false, {}],
  ['assignment key', ['user'], false, {roomAssignmentKey:'other'}],
  ['review assignment', ['user'], false, {assignmentRole:'reviewer'}],
] as const)('attempt-only commit rejects %s without writing marker or route',async (_case,targets,end,extra)=> {
  const f=fixture(); const r=new SqliteEntryRepository(f.db);
  try {
    expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
    f.db.prepare("UPDATE invokes SET metadata=json_patch(metadata,?) WHERE id='invoke'").run(JSON.stringify(extra));
    const {entry}=await f.send.createSpeakEntry({...src,body:'synthetic'});
    expect(await r.commitYieldAtomic({otterId:'source',speakEntryId:entry.id,roomUserAttempt:one,
      yieldEntry:{...entry,id:randomUUID(),entryType:'yield',yieldTargets:[...targets]},
      ...(end && {endEntry:{...entry,id:randomUUID(),entryType:'invoke_end'}})})).toBeNull();
    expect(f.db.prepare("SELECT entry_type FROM entries ORDER BY sequence_num").all()).toEqual([{entry_type:'speak'}]);
    expect((await f.repos.invoke.getInvokeById('invoke'))?.metadata?.roomUserYieldCommitted).toBeUndefined();
  } finally { f.db.close(); }
});

it.each(['before-claim','after-claim-before-consumer','completed-source-without-reconcile'] as const)(
  'ordinary restart cannot dispatch a live or unproven room source: %s',async window=> {
    const f=fixture(); const r=new SqliteEntryRepository(f.db), pending=new SqliteResumePendingRepository(f.db);
    try {
      expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
      f.db.exec("INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at) VALUES ('invoke','room','source','pending',0,'now')");
      if(window==='completed-source-without-reconcile') await f.repos.invoke.updateInvokeStatus('invoke','failed','now');
      const original=pending.claimPendingResumeResult.bind(pending);
      const outcomes:string[]=[];
      pending.claimPendingResumeResult=async (id,claim)=> {
        if(window==='before-claim') expect(await yieldBound(f,r,one)).not.toBeNull();
        const result=await original(id,claim); outcomes.push(result);
        if(window==='after-claim-before-consumer') expect(await yieldBound(f,r,one)).not.toBeNull();
        return result;
      };
      const dispatch=vi.fn();
      const service=new ResumeInterruptedService({conversationRepo:f.repos.conversation,entryRepo:f.repos.entry,
        invokeRepo:f.repos.invoke,resumePendingRepo:pending,dispatchChainEngine:{executeChain:dispatch},
        invokeFn:vi.fn(),sendSystemEntry:vi.fn(),logger:f.logger,delayMs:0} as unknown as ConstructorParameters<typeof ResumeInterruptedService>[0]);
      await service.resume();
      expect(outcomes).toEqual(window==='completed-source-without-reconcile'?[]:['source-not-eligible']);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await pending.getByInvokeId('invoke')).toMatchObject({status:window==='after-claim-before-consumer'?'pending':'held',attempts:0,claimToken:null});
    } finally { f.db.close(); }
  });

it.each([false,true])('genuine interrupted source may dispatch; legacy=%s',async legacy=> {
  const f=fixture(); const r=new SqliteEntryRepository(f.db), pending=new SqliteResumePendingRepository(f.db);
  try {
    if(legacy) f.db.exec("UPDATE invokes SET metadata='{}' WHERE id='invoke'");
    else expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
    await reconcileRunningInvokes(f.db,f.repos,f.logger);
    const original=pending.claimPendingResumeResult.bind(pending);
    pending.claimPendingResumeResult=async (id,claim)=> {
      const result=await original(id,claim);
      expect(result).toBe('claimed');
      if(!legacy) {
        await f.repos.invoke.updateInvokeStatus('invoke','running');
        expect((await f.repos.invoke.getInvokeById('invoke'))?.status).toBe('failed');
        expect(r.bindRoomUserAttempt('invoke','room','source',two,one)).toBe(false);
      }
      return result;
    };
    const dispatch=vi.fn();
    await new ResumeInterruptedService({conversationRepo:f.repos.conversation,entryRepo:f.repos.entry,
      invokeRepo:f.repos.invoke,resumePendingRepo:pending,dispatchChainEngine:{executeChain:dispatch},
      invokeFn:vi.fn(),sendSystemEntry:vi.fn(),logger:f.logger,delayMs:0} as unknown as ConstructorParameters<typeof ResumeInterruptedService>[0]).resume();
    expect(dispatch.mock.calls).toHaveLength(1);
  } finally { f.db.close(); }
});

it('stale invoke metadata updates cannot erase or manufacture the room restart cut',async()=> {
  const f=fixture(); const r=new SqliteEntryRepository(f.db), pending=new SqliteResumePendingRepository(f.db);
  try {
    expect(r.bindRoomUserAttempt('invoke','room','source',one,null)).toBe(true);
    await f.repos.invoke.updateInvokeMetadata('invoke',{model:'stale',roomOrdinaryRestartEligible:1});
    expect((await f.repos.invoke.getInvokeById('invoke'))?.metadata).toMatchObject({executionMode:ROOM_EXECUTION_MODE,roomUserAttempt:one});
    expect((await f.repos.invoke.getInvokeById('invoke'))?.metadata?.roomOrdinaryRestartEligible).toBeUndefined();
    expect(await yieldBound(f,r,one)).not.toBeNull();
    await f.repos.invoke.updateInvokeMetadata('invoke',{model:'old'});
    expect((await f.repos.invoke.getInvokeById('invoke'))?.metadata?.roomUserYieldCommitted).toBe(1);
    await reconcileRunningInvokes(f.db,f.repos,f.logger);
    f.db.exec("INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at) VALUES ('invoke','room','source','pending',0,'now')");
    expect(await pending.claimPendingResumeResult('invoke',{token:'test',bootEpoch:1,pid:1})).toBe('source-not-eligible');
  } finally { f.db.close(); }
});
it('review compatibility: a pre-upgrade room pending must have an explicit nonexecuting review outcome',async()=>{
  const f=fixture(); const pending=new SqliteResumePendingRepository(f.db);
  try {
    await f.repos.invoke.updateInvokeStatus('invoke','failed','2000-01-01T00:00:00.000Z');
    f.db.exec("INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at) VALUES ('invoke','room','source','pending',0,'2000-01-01T00:00:00.000Z')");
    const dispatch=vi.fn(),sendSystemEntry=vi.fn();
    const result=await new ResumeInterruptedService({conversationRepo:f.repos.conversation,entryRepo:f.repos.entry,
      invokeRepo:f.repos.invoke,resumePendingRepo:pending,dispatchChainEngine:{executeChain:dispatch},
      invokeFn:vi.fn(),sendSystemEntry,logger:f.logger,delayMs:0} as any).resume();
    const queue=await pending.getByInvokeId('invoke');
    console.log(JSON.stringify({result,queue,dispatches:dispatch.mock.calls.length}));
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_type='system' AND invoke_id='invoke'").all()).toEqual([
      {body:expect.stringContaining('旧房间恢复项待核')},
    ]);
    expect((await f.repos.invoke.getInvokeById('invoke'))?.metadata?.roomRestartReviewReason).toBe('restart_provenance_missing');
    expect(await pending.getPendingResumes()).toEqual([]);
    expect(await pending.getByInvokeId('invoke')).toMatchObject({status:'held',attempts:0,otterId:'source',reviewReason:'restart_provenance_missing'});
  } finally { f.db.close(); }
});

it.each(['failed','completed','aborted'] as const)('pre-upgrade durable outcome across two consumers and reopen: %s',async status => {
  const dir=mkdtempSync(join(tmpdir(),'room-upgrade-old-')); const path=join(dir,'pre-upgrade.sqlite');
  const f=fixture(path);
  const dispatch=vi.fn();
  const run=async (db: typeof f.db)=>{
    const repos=initRepositories(db,f.logger);
    const pending=new SqliteResumePendingRepository(db);
    await new ResumeInterruptedService({conversationRepo:repos.conversation,entryRepo:repos.entry,
      invokeRepo:repos.invoke,resumePendingRepo:pending,dispatchChainEngine:{executeChain:dispatch},
      invokeFn:vi.fn(),sendSystemEntry:vi.fn(),logger:f.logger,delayMs:0} as unknown as ConstructorParameters<typeof ResumeInterruptedService>[0]).resume();
  };
  try {
    await f.repos.invoke.updateInvokeStatus('invoke',status,'2000-01-01T00:00:00.000Z');
    f.db.exec("INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at,claim_token,boot_epoch) VALUES ('invoke','room','source','pending',2,'2000-01-01T00:00:00.000Z','old-owner',1)");
    const other=createTestDb(path);
    try { await Promise.all([run(f.db),run(other)]); } finally { other.close(); f.db.close(); }
    const reopened=createTestDb(path);
    try {
      await run(reopened); await run(reopened);
      const pending=new SqliteResumePendingRepository(reopened);
      expect(await pending.getPendingResumes()).toEqual([]);
      const retained=await pending.getByInvokeId('invoke');
      expect(retained).toMatchObject({otterId:'source',status:status==='failed'?'held':'done',attempts:2,claimToken:'old-owner'});
      expect((await initRepositories(reopened,f.logger).invoke.getInvokeById('invoke'))?.status).toBe(status);
      expect(reopened.prepare("SELECT count(*) n FROM entries WHERE entry_type='system' AND invoke_id='invoke'").get()).toEqual({n:status==='failed'?1:0});
      expect(dispatch).not.toHaveBeenCalled();
    } finally {reopened.close();}
  } finally { if(f.db.open) f.db.close(); rmSync(dir,{recursive:true,force:true}); }
});

it('reconcile will not turn a pre-existing ordinary row into a fresh authorization',async()=> {
  const f=fixture();
  try {
    f.db.exec("INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at) VALUES ('invoke','room','source','pending',0,'now')");
    await reconcileRunningInvokes(f.db,f.repos,f.logger);
    const p=new SqliteResumePendingRepository(f.db);
    expect(await p.claimPendingResumeResult('invoke',{token:'probe',bootEpoch:1,pid:1})).toBe('source-not-eligible');
    expect((await f.repos.invoke.getInvokeById('invoke'))?.metadata?.roomRestartReviewReason).toBe('restart_provenance_missing');
  } finally {f.db.close();}
});
it('review fence: pending without its source invoke must not dispatch',async()=>{
  const f=fixture(); const pending=new SqliteResumePendingRepository(f.db);
  try {
    f.db.exec("INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at) VALUES ('invoke','room','source','pending',0,'2000-01-01T00:00:00.000Z')");
    f.db.exec("DELETE FROM invokes WHERE id='invoke'");
    const dispatch=vi.fn(),sendSystemEntry=vi.fn();
    const result=await new ResumeInterruptedService({conversationRepo:f.repos.conversation,entryRepo:f.repos.entry,
      invokeRepo:f.repos.invoke,resumePendingRepo:pending,dispatchChainEngine:{executeChain:dispatch},
      invokeFn:vi.fn(),sendSystemEntry,logger:f.logger,delayMs:0} as any).resume();
    const queue=await pending.getByInvokeId('invoke');
    console.log(JSON.stringify({result,queue,dispatches:dispatch.mock.calls.length,visibleSystemEntries:sendSystemEntry.mock.calls.length}));
    expect(dispatch).not.toHaveBeenCalled();
  } finally { f.db.close(); }
});

it.each(['missing','owner','conversation','trigger'] as const)('unbound ordinary pending remains held across two consumers and reopen: %s', async shape=> {
  const dir=mkdtempSync(join(tmpdir(),'resume-source-proof-')); const path=join(dir,'old.sqlite');
  const f=fixture(path); const dispatch=vi.fn();
  const enqueueOwner=shape==='owner'?'target':'source';
  const consume=async(db: typeof f.db)=>{
    const repos=initRepositories(db,f.logger);
    await new ResumeInterruptedService({conversationRepo:repos.conversation,entryRepo:repos.entry,
      invokeRepo:repos.invoke,resumePendingRepo:repos.resumePending,dispatchChainEngine:{executeChain:dispatch},
      invokeFn:vi.fn(),sendSystemEntry:vi.fn(),logger:f.logger,delayMs:0} as unknown as ConstructorParameters<typeof ResumeInterruptedService>[0]).resume();
  };
  try {
    if(shape==='missing') f.db.exec("DELETE FROM invokes WHERE id='invoke'");
    else {
      // Even a completed but mismatching legacy source cannot settle another item's queue as done.
      f.db.exec("UPDATE invokes SET status='completed',metadata='{}' WHERE id='invoke'");
      if(shape==='conversation') f.db.exec("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('other','other','active','now','now'); UPDATE invokes SET conversation_id='other' WHERE id='invoke'");
      if(shape==='trigger') f.db.exec("UPDATE invokes SET trigger_entry_id='different-trigger' WHERE id='invoke'");
    }
    f.db.prepare(`INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at,claim_token,boot_epoch)
      VALUES ('invoke','room',?,'pending',2,'now','prior-holder',1)`).run(enqueueOwner);
    const other=createTestDb(path);
    try { await Promise.all([consume(f.db),consume(other)]); } finally {other.close(); f.db.close();}
    const reopened=createTestDb(path);
    try {
      await consume(reopened); await consume(reopened);
      const pending=new SqliteResumePendingRepository(reopened);
      expect(await pending.getByInvokeId('invoke')).toMatchObject({status:'held',attempts:2,otterId:enqueueOwner,claimToken:'prior-holder'});
      expect(await pending.getPendingResumes()).toEqual([]);
      expect(await pending.claimPendingResumeResult('invoke',{token:'probe',bootEpoch:2,pid:1})).toBe('source-not-eligible');
      expect(reopened.prepare('SELECT review_reason AS reason FROM restart_pending_held').all()).toEqual([{reason:shape==='missing'?'source_missing':'source_mismatch'}]);
      expect(reopened.prepare("SELECT body,invoke_id FROM entries WHERE entry_type='system'").all()).toEqual([
        {body:expect.stringContaining('旧恢复项待核'),invoke_id:null},
      ]);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {reopened.close();}
  } finally {if(f.db.open) f.db.close(); rmSync(dir,{recursive:true,force:true});}
});

it('an unsuccessful notice does not commit half of a recovery hold',async()=> {
  const f=fixture(); const pending=new SqliteResumePendingRepository(f.db);
  try {
    f.db.exec(`DELETE FROM invokes WHERE id='invoke';
      INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,created_at) VALUES ('invoke','room','source','now');
      CREATE TRIGGER fail_review_insert BEFORE INSERT ON entries WHEN NEW.entry_type='system'
        BEGIN SELECT RAISE(ABORT,'fixture notice write refused'); END;`);
    await expect(pending.claimPendingResumeResult('invoke',{token:'new',bootEpoch:2,pid:1})).rejects.toThrow('fixture notice write refused');
    expect(await pending.getByInvokeId('invoke')).toMatchObject({status:'pending',attempts:0,claimToken:null});
    expect(f.db.prepare('SELECT count(*) n FROM restart_pending_held').get()).toEqual({n:0});
    f.db.exec('DROP TRIGGER fail_review_insert');
    expect(await pending.claimPendingResumeResult('invoke',{token:'new',bootEpoch:2,pid:1})).toBe('source-not-eligible');
    expect(await pending.getByInvokeId('invoke')).toMatchObject({status:'held',attempts:0,claimToken:null});
  } finally { f.db.close(); }
});
