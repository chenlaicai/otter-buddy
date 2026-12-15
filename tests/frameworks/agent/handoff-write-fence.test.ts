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
import { HandoffWriteBlocked, HandoffWriteFence } from '@frameworks/agent/handoff-write-fence';
import { PiSessionFactory } from '@frameworks/agent/pi-session-factory';
import { SqliteOtterRepository } from '@frameworks/db/otter/sqlite-otter-repository';
import { SqliteOtterConfigProvider } from '@frameworks/db/otter/sqlite-otter-config-provider';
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
  it('does not reserve with an in-flight writer and prevents real writer-open after the idle check', async () => {
    const f = fixture();
    const seed = await f.openSession(); await seed.close(ctx);
    const fence = new HandoffWriteFence(f.db);
    await fence.write(f.file, async () => { expect(await fence.tryReserve(f.file, reservation)).toBe(false); });
    let competing: Promise<unknown>[] = [];
    expect(await fence.tryReserve(f.file, reservation, async () => {
      let errors = 0;
      const observe = <T>(attempt: Promise<T>) => attempt.catch((error: unknown) => { errors++; return error; });
      competing = [observe(f.openSession(fence)), observe(f.factory(f.db,fence).resetForHandoff('otter'))];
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
});
