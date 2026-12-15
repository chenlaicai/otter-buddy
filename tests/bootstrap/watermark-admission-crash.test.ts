import fs from 'node:fs';
import Database from 'better-sqlite3';
import { test, expect, vi } from 'vitest';
import { createTestDb } from '../helpers/db';
import { initRepositories } from '../../src/bootstrap/repositories';
import { postInitDatabase } from '../../src/bootstrap/database';
import { SendEntry } from '@usecases/conversation/send-entry';
import { ManageSession } from '@usecases/otter/manage-session';
import { HandoffWriteFence } from '@frameworks/agent/handoff-write-fence';
import { KeyedHandoffRegistration } from '@frameworks/agent/keyed-handoff-registration';
import { exactResumeKey } from '@entities/conversation/exact-resume-key';
import { AgentInvoker } from '@interface-adapters/agent-runtime/agent-invoker';

import { createCapturingLogger } from '../helpers/logger';
import { createTestExecutionMachineRegistry } from '../helpers/execution-machine';
import { PiSessionFactory } from '@frameworks/agent/pi-session-factory';
import { SqliteOtterConfigProvider } from '@frameworks/db/otter/sqlite-otter-config-provider';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';

vi.mock('@frameworks/config', () => ({ getConfig: () => ({ circuitBreaker: {} }) }));
vi.setConfig({testTimeout: 20000});
const mode = process.env.REPRO_MODE!;
const base = process.env.REPRO_DIR!;
const t = new Date().toISOString();
function snapshot(db: Database.Database) {
  return {
    invokes: db.prepare('SELECT id, status, trigger_entry_id FROM invokes ORDER BY started_at,id').all(),
    queue: db.prepare('SELECT invoke_id,status,attempts,trigger_entry_id,claim_token,claim_pid FROM restart_pending_resumes ORDER BY invoke_id').all(),
    entries: db.prepare('SELECT sequence_num,entry_type,body,invoke_id FROM entries ORDER BY sequence_num').all(),
    sessions: db.prepare('SELECT id,status,previous_session_id,summary FROM otter_sessions ORDER BY started_at,id').all(),
  };
}
function record(name: string, value: unknown) { fs.writeFileSync(`${base}/${name}.json`, JSON.stringify(value, null, 2)+'\n'); }
const logger = createCapturingLogger();
const events = logger.captured.infos;
const modelCalls: unknown[] = [];
const dbFile = `${base}/test.sqlite`;
function piSnapshot(db: Database.Database) {
  const ledger = db.prepare('SELECT * FROM agent_sessions').all() as any[];
  if (!ledger.length) return {ledger, resets: []};
  const pi = new Database(ledger[0].session_file,{readonly:true,fileMustExist:true});
  try {
    const resets = pi.prepare("SELECT * FROM entries WHERE json_extract(record,'$.kind')='pi.reset'").all();
    return {ledger,resets};
  } finally {pi.close();}
}

test.skipIf(!process.env.REPRO_MODE)('watermark admission persists the exact handoff before invoke', async () => {
  const db = mode === 'boot' ? new Database(dbFile,{fileMustExist:true}) : createTestDb(dbFile);
  db.pragma('journal_mode = WAL'); db.pragma('synchronous = FULL');
  const repos = initRepositories(db, logger);
  if (mode !== 'boot') {
  db.prepare("INSERT INTO otters (id,name,type,created_at) VALUES ('otter','Fixture','big',?)").run(t);
  db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('conv','Fixture','active',?,?)").run(t,t);
  db.prepare("INSERT INTO invokes (id,conversation_id,otter_id,status,started_at,ended_at) VALUES ('prior','conv','otter','completed',?,?)").run(t,t);
  db.prepare(`INSERT INTO entries (id,conversation_id,sequence_num,entry_type,sender_type,sender_id,body,invoke_id,yield_targets,status,created_at,completed_at)
    VALUES ('fixture-yield','conv',2,'yield','otter','otter','fixture self-yield','prior','["otter"]','completed',?,?)`).run(t,t);
  db.prepare(`INSERT INTO entries (id,conversation_id,sequence_num,entry_type,sender_type,sender_id,status,created_at)
    VALUES ('chain-origin','conv',1,'user','user','partner','completed',?)`).run(t);
  db.prepare("INSERT INTO conversation_participants (id,conversation_id,otter_id) VALUES ('participant','conv','otter')").run();
  }
  const sendEntry = new SendEntry(repos.entry,repos.invoke,repos.otter,repos.conversation,{logger});
  const halt = (point: string): never => {
    record('crash',{mode,point,pid:process.pid,events,snapshot:snapshot(db),pi:piSnapshot(db),modelCalls});
    process.kill(process.pid,'SIGKILL');
    throw new Error('SIGKILL did not terminate child');
  };
  const otterConfigProvider = new SqliteOtterConfigProvider(db);
  if (mode !== 'boot') otterConfigProvider.setConfig('otter',{otterType:'big',systemPrompt:'fixture only'});
  const factory = new PiSessionFactory({db,sessionDir:`${base}/session-files`,dataDir:base,
    executionMachines:createTestExecutionMachineRegistry(),otterToolClient:{} as never,
    model:fauxProvider({}).getModel(),createTools:()=>[],otterConfigProvider,otterRepo:repos.otter},logger);
  const manage = new ManageSession(repos.otter,{reset:async (id:string)=>{
    if(mode==='before-reset') halt('app archived, before Pi reset');
    await factory.resetForHandoff(id);
    if(mode==='after-reset') halt('Pi reset committed, before app target generation');
  }} as any,{getIdsByOtterId:async()=>[]} as any,{} as any,logger);
  if (mode !== 'boot') {
    await manage.createSession('otter');
    // Non-pristine transcript: a previous legitimate reset already exists.
    await factory.resetForHandoff('otter');
  }
  const sdk = {
    acquireSessionLock: async () => { if(mode==='progress' || mode==='busy') halt('acquireSessionLock after committed progress'); return factory.acquireSessionLock('otter'); },
    invoke:async (_otter:string,text:string,opts:any)=>{
      modelCalls.push({id:opts.messageId,text,atCall:snapshot(db)});
      // Deterministic fake terminal tool result, not an external model request.
      await repos.invoke.updateInvokeStatus(opts.messageId,'completed',new Date().toISOString());
      return {text:'',ctxTokens:1};
    }, abort(){}, getInternalAbortReason:()=>undefined,
  };
  const system = sendEntry.createSystemEntry.bind(sendEntry);
  sendEntry.createSystemEntry = async input => {
    const entry = await system(input);
    if (mode !== 'boot' && mode !== 'progress' && input.body.includes('前世已封存')) halt('after real generation registration, before invoke');
    return entry;
  };
  const invoker = new AgentInvoker(sdk as any,{} as any,manage,
    {getById: async()=>({id:'otter',name:'Fixture',type:'big'})} as any,logger,
    undefined,undefined,undefined,undefined,undefined,repos.conversation,undefined,undefined,undefined,undefined,
    {getOtterContextWindow:()=>262144,getOtterHandoffThresholdTokens:()=>40000} as any,sendEntry,repos.invoke,undefined,
    {collectStateInventory:async()=>({}),renderStateInventory:()=>'',buildMechanicalArchive:()=> 'fixture mechanical archive'} as any);
  if (mode==='boot') {
    const crash = JSON.parse(fs.readFileSync(`${base}/crash.json`, 'utf8'));
    const before = snapshot(db);
    expect(crash.pid).not.toBe(process.pid);
    expect(before).toEqual(crash.snapshot);
    expect(crash.modelCalls).toEqual([]);
    expect(crash.events).toContain('[handoff] watermark exceeded at invoke boundary, starting unified handoff');
    await postInitDatabase(db,repos,logger);
    const expected = crash.mode === 'progress' || crash.mode === 'after-handoff';
    const scanned = snapshot(db);
    expect(scanned.queue).toHaveLength(expected ? 1 : 0);
    if (expected) {
      expect(scanned.queue[0]).toMatchObject({ invoke_id: exactResumeKey('conv','otter','fixture-yield'), trigger_entry_id:'fixture-yield',status:'pending'});
      expect(scanned.invokes).toEqual([expect.objectContaining({id:'prior',status:'completed'})]);
    }
    if (crash.mode==='progress') expect(scanned.sessions).toEqual([expect.objectContaining({status:'active'})]);
    if (crash.mode==='after-handoff') {
      expect(scanned.sessions).toHaveLength(2);
      expect(scanned.sessions).toContainEqual(expect.objectContaining({status:'active',summary:'fixture mechanical archive'}));
      expect((piSnapshot(db).resets as unknown[])).toHaveLength(2);
    }
    await postInitDatabase(db,repos,logger);
    expect(snapshot(db).queue).toEqual(scanned.queue);
    record('boot',{pid:process.pid,before,scanned,events});
    db.close(); return;
  }
  const fence = new HandoffWriteFence(db);
  const gate = new KeyedHandoffRegistration(db, fence);
  invoker.attachWatermarkHandoffAdmission({ admit: input => gate.admitWatermark(input,1) });
  (invoker as any).handoffState.setLastCtxTokens('otter',85000);
  const run = () => invoker.invokeConversation({conversationId:'conv',otterId:'otter',senderId:'otter',
    triggerMessageId:'chain-origin', yieldEntryId:mode==='no-key'?undefined:mode==='not-self'?'chain-origin':'fixture-yield',
    userMessageContent:'fixture next hop'});
  if (mode==='busy') {
    const binding=db.prepare("SELECT session_file FROM agent_sessions WHERE otter_id='otter'").get() as {session_file:string};
    await fence.write(binding.session_file,run);
  } else await run();
  throw Error('Expected to hit crash point before any new invoke');
});
