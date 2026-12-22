import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, it, vi, expect, afterEach } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTask, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createTestDb } from '../../helpers/db';
import { createTestExecutionMachineRegistry } from '../../helpers/execution-machine';
import { createTestLogger } from '../../helpers/logger';
import { DurableSession } from '@frameworks/agent/durable-session';
import { createInvokeRegister } from '@frameworks/agent/tool-builder';
import { HandoffWriteBlocked, HandoffWriteFence, confirmLegacyRetirementIdle } from '@frameworks/agent/handoff-write-fence';
import { PiSessionFactory } from '@frameworks/agent/pi-session-factory';
import { SqliteOtterRepository } from '@frameworks/db/otter/sqlite-otter-repository';
import { SqliteOtterConfigProvider } from '@frameworks/db/otter/sqlite-otter-config-provider';
import { KeyedHandoffRegistration } from '@frameworks/agent/keyed-handoff-registration';
import { SqliteResumePendingRepository } from '@frameworks/db/conversation/sqlite-resume-pending-repository';
import { exactResumeKey } from '@entities/conversation/exact-resume-key';
import { ManageSession } from '@usecases/otter/manage-session';

vi.mock('@frameworks/config', () => ({ getConfig: () => ({ circuitBreaker: {} }) }));

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const reservation = { key: 'conv/otter/yield', source: 'source', target: 'target' };
const log = createTestLogger();
const faux = fauxProvider({});
const models = createModels();
models.setProvider(faux.provider);
function fixture() {
  const external = process.env.HANDOFF_FENCE_CRASH_DIR;
  const reopen = process.env.HANDOFF_FENCE_CRASH_PHASE === 'boot';
  const dir = external ?? mkdtempSync(join(tmpdir(), 'otter-fence-'));
  if (!external) cleanup.push(() => rmSync(dir, {recursive:true,force:true}));
  const app = join(dir, 'app.sqlite');
  const db = reopen ? new Database(app,{fileMustExist:true}) : createTestDb(app);
  cleanup.push(() => db.close());
  if (!reopen) db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES ('otter','Fixture','big',?)").run(new Date().toISOString());
  const sessionDir = join(dir, 'sessions');
  if (!reopen) mkdirSync(join(dir,'durable-sessions'));
  const file = join(dir, 'durable-sessions', 'otter.sqlite');
  const factory = (db: Database.Database, fence?: HandoffWriteFence) => new PiSessionFactory({db,sessionDir,dataDir:dir,
    handoffWriteFence:fence,executionMachines:createTestExecutionMachineRegistry(),model:faux.getModel(),otterToolClient:{} as never,
    createTools:()=>[],otterRepo:new SqliteOtterRepository(db),otterConfigProvider:new SqliteOtterConfigProvider(db)},log);
  if (!reopen) new SqliteOtterConfigProvider(db).setConfig('otter',{otterType:'big',systemPrompt:'fixture'});
  const openSession = (fence?: HandoffWriteFence) => DurableSession.open({otterId:'otter',file,models,model:faux.getModel(),cwd:dir,
    handoffWriteFence:fence,executionMachines:createTestExecutionMachineRegistry(),register:createInvokeRegister(),
    tools:{codingTools:[],customTools:[]},context:ctx,logger:log});
  return { db, dir, app, file, factory, openSession };
}

describe('prototype: Pi writer ownership', () => {
  it('only treats a missing transcript as idle for a never-invoked temporary actor', async () => {
    const f = fixture();
    expect(await confirmLegacyRetirementIdle(f.file, false)).toBe(true);
    expect(await confirmLegacyRetirementIdle(f.file, true)).toBe(false);
    const session = await f.openSession();
    await session.close(ctx);
    expect(await confirmLegacyRetirementIdle(f.file, true)).toBe(true);
  });

  it('does not reserve with an in-flight writer and prevents real writer-open after the idle check', async () => {
    const f = fixture();
    const seed = await f.openSession(); await seed.close(ctx);
    const fence = new HandoffWriteFence(f.db);
    await fence.write(f.file, async () => { expect(await fence.tryReserve(f.file, reservation)).toBe(false); });
    let competing: Promise<unknown>[] = [];
    expect(await fence.tryReserve(f.file, reservation, async () => {
      let errors = 0;
      const observe = <T>(attempt: Promise<T>) => attempt.catch((error: unknown) => { errors++; return error; });
      competing = [observe(f.openSession(fence))];
      // The writer-open may wait; a generation change may instead return a retryable conflict.
      await expect(f.factory(f.db,fence).resetForHandoff('otter')).rejects.toBeInstanceOf(HandoffWriteBlocked);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(errors).toBe(0);
    })).toBe(true);
    for (const result of await Promise.all(competing)) expect(result).toBeInstanceOf(HandoffWriteBlocked);
  });

  it('a fresh app connection and live handle both see the same reservation, without editing the Pi transcript', async () => {
    const f = fixture();
    const seed = await f.openSession(); await seed.close(ctx);
    const fence = new HandoffWriteFence(f.db);
    const hot = await f.openSession(fence);
    try {
      const before = await hot.rawContext(ctx);
      expect(await fence.tryReserve(f.file,reservation)).toBe(true);
      const fresh = new Database(f.app,{fileMustExist:true});
      try {
        const replacement = new HandoffWriteFence(fresh);
        await expect(f.openSession(replacement)).rejects.toBeInstanceOf(HandoffWriteBlocked);
        await expect(f.factory(fresh,replacement).reset('otter')).rejects.toBeInstanceOf(HandoffWriteBlocked);
        await expect(hot.followUp('must not queue',ctx)).rejects.toBeInstanceOf(HandoffWriteBlocked);
        await expect(hot.steer('must not steer',ctx)).rejects.toBeInstanceOf(HandoffWriteBlocked);
        await expect(hot.resetForGeneration(ctx)).rejects.toBeInstanceOf(HandoffWriteBlocked);
        expect(await hot.rawContext(ctx)).toEqual(before);
      } finally { fresh.close(); }
    } finally { await hot.close(ctx); }
  });

  it('a pre-existing Pi task returns without reservation or recovery writes', async () => {
    const f = fixture();
    const registry = createRegistry();
    const task = defineTask({name:'fixture.task',version:1,initial:()=>({phase:'wait'} as const),phases:{wait:async()=>{ throw Error('must not run'); }},abort:async()=>{ throw Error('must not abort'); }});
    registry.install(defineExtension({name:'fixture',tasks:[task]}));
    const h = await Harness.open(await openNodeSqliteStorage(f.file),{models,registry},ctx);
    const c = await h.root(ctx);
    await c.commit(tx=>tx.createTask(task,{},{ownership:{kind:'conversation'}}),ctx);
    const before = (await h.inspect(ctx)).tasks;
    expect(before).toHaveLength(1);
    try {
      const fence = new HandoffWriteFence(f.db);
      expect(await fence.tryReserve(f.file,reservation)).toBe(false);
      expect((await h.inspect(ctx)).tasks).toEqual(before);
      expect(f.db.prepare('SELECT COUNT(*) AS count FROM prototype_handoff_reservations').get()).toEqual({count:0});
    } finally { await h.close(ctx); }
  });

  it.skipIf(!process.env.HANDOFF_FENCE_CRASH_PHASE)('reservation remains visible across SIGKILL', async () => {
    const f = fixture();
    if (process.env.HANDOFF_FENCE_CRASH_PHASE === 'seed') {
      const session = await f.openSession(); await session.close(ctx);
      await f.factory(f.db).create("otter", {systemPrompt:"fixture"});
      expect(await new HandoffWriteFence(f.db).tryReserve(f.file,reservation)).toBe(true);
      writeFileSync(join(f.dir,'killed'),String(process.pid));
      process.kill(process.pid,'SIGKILL');
      throw new Error('SIGKILL did not terminate seed');
    }
    expect(process.pid).not.toBe(Number(readFileSync(join(f.dir,'killed'),'utf8')));
    const fence = new HandoffWriteFence(f.db);
    await expect(f.openSession(fence)).rejects.toBeInstanceOf(HandoffWriteBlocked);
    const restarted = f.factory(f.db,fence);
    await expect(restarted.invoke('otter','first ordinary invocation',{messageId:'incoming'})).rejects.toBeInstanceOf(HandoffWriteBlocked);
    await expect(restarted.reset('otter')).rejects.toBeInstanceOf(HandoffWriteBlocked);
  });

  it('old restart red control: it leaves source active and Pi unchanged while reserved', async () => {
    const f = fixture();
    const hot = await f.openSession();
    try {
      const fence = new HandoffWriteFence(f.db);
      const factory = f.factory(f.db,fence);
      const repo = new SqliteOtterRepository(f.db);
      const manage = new ManageSession(repo,factory,{getIdsByOtterId:async()=>[]} as never,{} as never,log);
      const source = await manage.createSession('otter');
      const before = await hot.rawContext(ctx);
      expect(await fence.tryReserve(f.file,{...reservation,source:source.id})).toBe(true);
      await expect(manage.restartSession('otter','ordinary restart')).rejects.toBeInstanceOf(HandoffWriteBlocked);
      expect(await repo.getActiveSession('otter')).toMatchObject({id:source.id,status:'active'});
      expect(await hot.rawContext(ctx)).toEqual(before);
    } finally { await hot.close(ctx); }
  });

  it('denies the real application backfill entry before an active generation can be inserted', async () => {
    const f = fixture();
    const seed = await f.openSession(); await seed.close(ctx);
    const fence = new HandoffWriteFence(f.db);
    const repo = new SqliteOtterRepository(f.db);
    const manage = new ManageSession(repo,f.factory(f.db,fence),{getIdsByOtterId:async()=>[]} as never,{} as never,log);
    expect(await fence.tryReserve(f.file,reservation)).toBe(true);
    await expect(manage.createSession('otter')).rejects.toBeInstanceOf(HandoffWriteBlocked);
    expect(await repo.getSessionHistory('otter')).toEqual([]);
  });

  it('ordinary restart without a reservation commits the Pi reset and completes the generation switch', async () => {
    const f = fixture();
    const seed = await f.openSession(); await seed.close(ctx);
    const fence = new HandoffWriteFence(f.db);
    const factory = f.factory(f.db,fence);
    const repo = new SqliteOtterRepository(f.db);
    const manage = new ManageSession(repo,factory,{getIdsByOtterId:async()=>[]} as never,{} as never,log);
    const source = await manage.createSession('otter');
    const reset = factory.reset.bind(factory);
    let checked = false;
    factory.reset = async (...args) => {
      expect(await repo.getActiveSession('otter')).toBeNull();
      expect(await fence.tryReserve(f.file,{...reservation,source:source.id})).toBe(false);
      checked = true;
      await reset(...args);
    };
    const restarted = await manage.restartSession('otter','normal fixture');
    expect(checked).toBe(true);
    expect(restarted).toMatchObject({previousSessionId:source.id,status:'active'});
    expect(await repo.getSessionById(source.id)).toMatchObject({status:'restarted'});
    const persisted = new Database(f.file,{readonly:true,fileMustExist:true});
    try {
      expect(persisted.prepare(`SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='pi.reset'`).get())
        .toEqual({count:1});
    } finally { persisted.close(); }
  });
  it('review: rejected reset releases the ticket but must not strand the active generation', async () => {
    const f=fixture(); const seed=await f.openSession(); await seed.close(ctx);
    const fence=new HandoffWriteFence(f.db); const factory=f.factory(f.db,fence);
    const repo=new SqliteOtterRepository(f.db);
    const manage=new ManageSession(repo,factory,{getIdsByOtterId:async()=>[]} as never,{} as never,log);
    const source=await manage.createSession('otter');
    factory.isRunning=()=>true;
    await expect(manage.restartSession('otter','busy')).rejects.toThrow('generation reset refused while session running');
    expect(await fence.tryReserve(f.file,{...reservation,source:source.id})).toBe(true);
    expect(await repo.getActiveSession('otter')).toMatchObject({id:source.id,status:'active'});
  });
  it('review: normal restart excludes independent generation backfill until reset', async () => {
    const f=fixture(); const seed=await f.openSession(); await seed.close(ctx);
    const fence=new HandoffWriteFence(f.db); const factory=f.factory(f.db,fence);
    const repo=new SqliteOtterRepository(f.db);
    const manage=new ManageSession(repo,factory,{getIdsByOtterId:async()=>[]} as never,{} as never,log);
    await manage.createSession('otter');
    const reset=factory.reset.bind(factory);
    let announce!:()=>void, unblock!:()=>void;
    const arrived=new Promise<void>(r=>{announce=r}); const allow=new Promise<void>(r=>{unblock=r});
    factory.reset=async (...args)=>{announce(); await allow; return reset(...args);};
    const main=manage.restartSession('otter','original');
    await arrived;
    const contender=manage.createSession('otter',{summary:'unrelated'});
    try { await expect(contender).rejects.toBeInstanceOf(HandoffWriteBlocked); }
    finally {unblock(); await main;}
    expect(await repo.getSessionHistory('otter')).toHaveLength(2);
    expect(await repo.getActiveSession('otter')).toMatchObject({summary:'original'});
  });

  it('Pi session lock is acquired before exclusive app ownership; wrong binding cannot reuse it', async () => {
    const f = fixture();
    const seed = await f.openSession(); await seed.close(ctx);
    const fence = new HandoffWriteFence(f.db);
    const factory = f.factory(f.db, fence);
    const repo = new SqliteOtterRepository(f.db);
    const manage = new ManageSession(repo, factory, {getIdsByOtterId:async()=>[]} as never, {} as never, log);
    const prior = await manage.createSession('otter');
    const release = await factory.acquireSessionLock('otter');
    const restart = manage.restartSession('otter','serialized');
    try {
      // While the restart waits for the session lock, a writer already under it must not be blocked.
      const underLock = await f.openSession(fence);
      await underLock.close(ctx);
      expect(await repo.getActiveSession('otter')).toMatchObject({id:prior.id});
      const other = join(f.dir, 'other.sqlite');
      const durable = await Harness.open(await openNodeSqliteStorage(other),{models,registry:createRegistry()},ctx);
      await durable.root(ctx); await durable.close(ctx);
      expect(await fence.tryReserve(other,{...reservation,key:'other-work'})).toBe(true);
      await fence.generation(f.file, async () => {
        await expect(fence.write(other, async () => { throw Error('wrong binding admitted'); })).rejects.toBeInstanceOf(HandoffWriteBlocked);
      });
    } finally { release(); }
    await expect(restart).resolves.toMatchObject({previousSessionId:prior.id});
  });

  it('known gap: a committed Pi reset has no exact receipt when legacy app insert fails', async () => {
    const f = fixture();
    const seed = await f.openSession(); await seed.close(ctx);
    const fence = new HandoffWriteFence(f.db);
    const repo = new SqliteOtterRepository(f.db);
    const manage = new ManageSession(repo, f.factory(f.db,fence), {getIdsByOtterId:async()=>[]} as never, {} as never, log);
    await manage.createSession('otter');
    const createSession = repo.createSession.bind(repo);
    repo.createSession = async () => { throw Error('fixture: write failed after Pi reset'); };
    await expect(manage.restartSession('otter','first')).rejects.toThrow('write failed after Pi reset');
    repo.createSession = createSession;
    await manage.restartSession('otter','retry');
    const persisted = new Database(f.file,{readonly:true,fileMustExist:true});
    try {
      const count = persisted.prepare(`SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='pi.reset'`).get();
      if (process.env.HANDOFF_FENCE_REQUIRE_RECEIPT === '1') expect(count).toEqual({count:1});
      else expect(count).toEqual({count:2});
    } finally { persisted.close(); }
  });
});

describe('prototype: keyed registration after durable reset', () => {

  it('recovers a reserved keyed registration from the Pi-committed crash boundary', async () => {
    const f = fixture();
    const now = new Date().toISOString();
    const phase = process.env.HANDOFF_FENCE_CRASH_PHASE;
    const fence = new HandoffWriteFence(f.db);
    const repo = new SqliteOtterRepository(f.db);
    const manage = new ManageSession(repo, f.factory(f.db,fence), {getIdsByOtterId:async()=>[]} as never, {} as never, log);
    const adapter = new KeyedHandoffRegistration(f.db,fence);
    const queue = new SqliteResumePendingRepository(f.db);
    const key=exactResumeKey('room','otter','yield');
    const assertResetCount=(expected:number)=>{
      const pi=new Database(f.file,{readonly:true,fileMustExist:true});
      try {expect(pi.prepare(`SELECT COUNT(*) AS count FROM entries WHERE json_extract(record,'$.kind')='pi.reset'`).get()).toEqual({count:expected});}
      finally {pi.close();}
    };
    if (phase !== 'boot') {
      const seed = await f.openSession(); await seed.close(ctx);
      await f.factory(f.db).create('otter',{systemPrompt:'fixture'});
      const source = await manage.createSession('otter');
      f.db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('room','Fixture','active',?,?)").run(now,now);
      f.db.prepare(`INSERT INTO invokes (id,conversation_id,otter_id,status,started_at,ended_at)
        VALUES ('source-invoke','room','otter','completed',?,?)`).run(now,now);
      f.db.prepare(`INSERT INTO entries(id,conversation_id,sequence_num,entry_type,invoke_id,yield_targets,status,created_at)
        VALUES ('yield','room',1,'yield','source-invoke','["otter"]','completed',?)`).run(now);
      const binding=f.db.prepare("SELECT pi_session_id FROM agent_sessions WHERE otter_id='otter'").get() as {pi_session_id:string};
      const harness=await Harness.open(await openNodeSqliteStorage(f.file),{models,registry:createRegistry()},ctx);
      const piConversation=(await harness.root(ctx)).id; await harness.close(ctx);
      expect(await adapter.admit({conversationId:'room',otterId:'otter',triggerEntryId:'yield',source:source.id,target:'predetermined',
        file:f.file,piSession:binding.pi_session_id,piConversation,summary:'fixture-archive'},now)).toBe(true);
      expect(await queue.claimPendingResume(key,{token:'first',pid:process.pid,bootEpoch:1})).toBe(true);
      await expect(adapter.register(key,'first',now,()=>{
        assertResetCount(1);
        if (phase==='seed') {writeFileSync(join(f.dir,'killed'),String(process.pid));process.kill(process.pid,'SIGKILL');}
        throw Error('fixture: app registration did not commit');
      })).rejects.toThrow('app registration did not commit');
    } else {
      expect(process.pid).not.toBe(Number(readFileSync(join(f.dir,'killed'),'utf8')));
    }
    const source=await repo.getActiveSession('otter');
    expect(source?.id).toBeTruthy();
    assertResetCount(1);
    // Use the repository's real conditional claim; the crashed epoch has been superseded.
    expect(await queue.claimPendingResume(key,{token:'replacement',pid:process.pid,bootEpoch:2})).toBe(true);
    await expect(adapter.register(key,'first',now)).rejects.toThrow('No exact handoff');
    await expect(adapter.register(exactResumeKey('room','otter','other-yield'),'replacement',now)).rejects.toThrow('No exact handoff');
    await expect(manage.restartSession('otter','unrelated')).rejects.toBeInstanceOf(HandoffWriteBlocked);
    expect(await repo.getActiveSession('otter')).toMatchObject({id:source!.id});
    const receipt=await adapter.register(key,'replacement',now);
    expect(await adapter.register(key,'replacement',now)).toBe(receipt);
    expect(await repo.getActiveSession('otter')).toMatchObject({id:'predetermined',previousSessionId:source!.id});
    assertResetCount(1);
  });
});
