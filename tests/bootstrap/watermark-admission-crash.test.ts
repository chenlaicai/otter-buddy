import fs from 'node:fs';
import Database from 'better-sqlite3';
import { test, expect, vi } from 'vitest';
import { createTestDb } from '../helpers/db';
import { initRepositories } from '../../src/bootstrap/repositories';
import { postInitDatabase } from '../../src/bootstrap/database';
import { SendEntry } from '@usecases/conversation/send-entry';
import { ManageSession } from '@usecases/otter/manage-session';
import { SqliteHandoffSignals } from "@frameworks/db/conversation/sqlite-handoff-signals";
import { HandoffWriteBlocked, HandoffWriteFence } from '@frameworks/agent/handoff-write-fence';
import { KeyedHandoffRegistration } from '@frameworks/agent/keyed-handoff-registration';
import { exactResumeKey } from '@entities/conversation/exact-resume-key';
import { AgentInvoker } from '@interface-adapters/agent-runtime/agent-invoker';

import { createCapturingLogger } from '../helpers/logger';
import { createTestExecutionMachineRegistry } from '../helpers/execution-machine';
import { PiSessionFactory } from '@frameworks/agent/pi-session-factory';
import { SqliteOtterConfigProvider } from '@frameworks/db/otter/sqlite-otter-config-provider';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux';

import { buildApp, type BuiltApp } from '../../src/app';
import { initConfig, loadConfig } from '@frameworks/config';
import { initFauxModels } from '@frameworks/llm/models-factory';
import { ModelPool } from '@frameworks/llm/model-pool';
import { registerModelSource } from '@frameworks/agent/durable-model-runtime';

vi.mock('@frameworks/execution/hub-connector-supervisor', () => ({
  HubConnectorSupervisor: class { async start() {} async stop() {} },
}));
vi.setConfig({testTimeout: 20000});
const mode = process.env.REPRO_MODE!;
const base = process.env.REPRO_DIR!;
const t = new Date().toISOString();
function snapshot(db: Database.Database) {
  return {
    invokes: db.prepare('SELECT id, status, trigger_entry_id, tool_call_count FROM invokes ORDER BY started_at,id').all(),
    queue: db.prepare('SELECT invoke_id,status,attempts,trigger_entry_id,claim_token,claim_pid,recovery_invoke_id FROM restart_pending_resumes ORDER BY invoke_id').all(),
    entries: db.prepare('SELECT sequence_num,entry_type,body,invoke_id FROM entries ORDER BY sequence_num').all(),
    sessions: db.prepare('SELECT id,status,previous_session_id,summary FROM otter_sessions ORDER BY started_at,id').all(),
  };
}
function triggerId(db: Database.Database): string {
  return (db.prepare("SELECT id FROM entries WHERE entry_type='yield' AND invoke_id='prior'").get() as { id: string }).id;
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

test.skipIf(!process.env.REPRO_MODE || mode.endsWith('-dispatch') || mode.startsWith('web-mention-') || mode.startsWith('review-'))('watermark admission persists the exact handoff before invoke', async () => {
  const db = mode === 'boot' ? new Database(dbFile,{fileMustExist:true}) : createTestDb(dbFile);
  db.pragma('journal_mode = WAL'); db.pragma('synchronous = FULL');
  const repos = initRepositories(db, logger);
  if (mode !== 'boot') {
  db.prepare("INSERT INTO otters (id,name,type,created_at) VALUES ('otter','Fixture','big',?)").run(t);
  db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('conv','Fixture','active',?,?)").run(t,t);
  db.prepare("INSERT INTO invokes (id,conversation_id,otter_id,status,started_at,ended_at,tool_call_count) VALUES ('prior','conv','otter','running',?,?,3)").run(t,t);
  db.prepare(`INSERT INTO entries (id,conversation_id,sequence_num,entry_type,sender_type,sender_id,status,created_at)
    VALUES ('chain-origin','conv',1,'user','user','partner','completed',?)`).run(t);
  db.prepare("INSERT INTO conversation_participants (id,conversation_id,otter_id) VALUES ('participant','conv','otter')").run();
  }
  const sendEntry = new SendEntry(repos.entry,repos.invoke,repos.otter,repos.conversation,{logger});
  if (mode !== 'boot') {
    const { entry } = await sendEntry.createSpeakEntry({ conversationId: 'conv', otterId: 'otter', invokeId: 'prior', body: 'original fixture work' });
    const { yieldEntry } = await sendEntry.createYieldEntry({ conversationId: 'conv', otterId: 'otter', invokeId: 'prior', speakEntryId: entry.id, yieldTargets: ['otter'] });
    expect(yieldEntry.senderId).toBeNull();
    // An old-format yield must be committed while the source is live, before its terminal CAS.
    expect(await sendEntry.completeYieldedInvoke({conversationId:'conv',otterId:'otter',invokeId:'prior'},'Fixture')).not.toBeNull();
  }
  const trigger = triggerId(db);
  const halt = (point: string): never => {
    const reservation = db.prepare('SELECT * FROM prototype_handoff_reservations').get();
    record('crash',{mode,point,pid:process.pid,events,snapshot:snapshot(db),pi:piSnapshot(db),modelCalls,reservation});
    process.kill(process.pid,'SIGKILL');
    throw new Error('SIGKILL did not terminate child');
  };
  initConfig(fixtureConfig().config);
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
    if (mode !== 'boot' && mode !== 'progress' && mode !== 'live' && input.body.includes('前世已封存')) halt('after real generation registration, before invoke');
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
      expect(scanned.queue[0]).toMatchObject({ invoke_id: exactResumeKey('conv','otter',trigger), trigger_entry_id:trigger,status:'pending'});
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
  if (mode === 'committed-pi') {
    const register = gate.register.bind(gate);
    gate.register = (key, token, now, _afterReset, canReset) => register(key, token, now,
      () => halt('keyed Pi reset committed before application registration'), canReset);
  }
  invoker.attachWatermarkHandoffAdmission({ admit: input => gate.admitWatermark(input,1) });
  (invoker as any).handoffState.setLastCtxTokens('otter',85000);
  const run = () => invoker.invokeConversation({conversationId:'conv',otterId:'otter',senderId:'otter',
    triggerMessageId:'chain-origin', yieldEntryId:mode==='no-key'?undefined:mode==='not-self'?'chain-origin':trigger,
    userMessageContent:'fixture next hop'});
  if (mode==='live') {
    await run();
    expect(modelCalls).toHaveLength(1);
    const after = snapshot(db);
    expect(after.queue).toEqual([expect.objectContaining({ status: 'done', attempts: 1, trigger_entry_id: trigger })]);
    expect(after.invokes).toHaveLength(2);
    expect(after.invokes).toContainEqual(expect.objectContaining({ trigger_entry_id: trigger, status: 'completed' }));
    db.close(); return;
  }
  if (mode==='busy') {
    const binding=db.prepare("SELECT session_file FROM agent_sessions WHERE otter_id='otter'").get() as {session_file:string};
    await fence.write(binding.session_file,run);
  } else await run();
  throw Error('Expected to hit crash point before any new invoke');
});

function fixtureConfig() {
  const configPath = `${base}/config.yaml`;
  fs.writeFileSync(configPath, ['llm:', '  models:', '    - alias: faux', '      provider: openai',
    '      model: faux-model', '      handoffThresholdTokens: 40000', 'database:', `  path: ${dbFile}`, 'server:', '  port: 0', 'attachments:', `  storageRoot: ${base}/attachments`].join('\n'));
  return { config: loadConfig(logger, configPath), configPath };
}

async function bootRealApp(responses: Parameters<typeof initFauxModels>[0]): Promise<{ app: BuiltApp; faux: FauxProviderHandle }> {
  vi.stubEnv('OTTER_EMBEDDING', 'off');
  const { config, configPath } = fixtureConfig();
  const { model, models, faux } = await initFauxModels(responses);

  const modelPool = new ModelPool(config.llm.default, new Map(config.llm.models.map(entry => [entry.alias, { config: entry, model }])));
  registerModelSource(modelPool, models);
  const app = await buildApp({ config, configPath, models: { model, modelPool }, logger, dataDir: `${base}/data`,
    sessionDir: `${base}/session-files`, rootDir: base, startScheduler: false, startRhiWorker: false,
    startResume: true, syncAuth: false, enableDelayedReconcile: false, staticRoot: false,
    enableExactWatermarkRecovery: process.env.REPRO_DISABLE_NEW !== '1' });
  return { app, faux: faux as FauxProviderHandle };
}

async function insertUnrelatedInvoke(): Promise<void> {
  const db = new Database(dbFile, { fileMustExist: true });
  try {
    const repos = initRepositories(db, logger);
    const previous = await repos.invoke.getInvokeById('prior');
    if (!previous) throw Error('Missing prior invoke fixture');
    const trigger = triggerId(db);
    const admitted = await repos.resumePending.getByInvokeId(exactResumeKey('conv', 'otter', trigger));
    if (!admitted) throw Error('Missing exact admission fixture');
    const startedAt = new Date(Date.parse(admitted.createdAt) + 1).toISOString();
    await repos.invoke.createInvoke({ ...previous, id: 'unrelated', triggerEntryId: trigger, startedAt, endedAt: startedAt, toolCallCount: 0 });
  } finally { db.close(); }
}

function stopBeforeSdk(app: () => BuiltApp, calls: () => number, debug: typeof logger.debug): void {
  logger.debug = (message, meta) => {
    if (message !== 'Submitting exact input to durable conversation') return debug(message, meta);
    expect(calls()).toBe(0);
    const id = meta?.invokeId as string;
    const db = app().db;
    const invoke = db.prepare("SELECT status,metadata FROM invokes WHERE id=?").get(id) as { status: string; metadata: string };
    expect(invoke.status).toBe('running');
    expect(JSON.parse(invoke.metadata)).not.toHaveProperty('exactSdkEntry');
    const state = snapshot(db);
    expect(state.queue).toEqual([expect.objectContaining({ status: 'done', recovery_invoke_id: id })]);
    record('unentered', { id, pid: process.pid, modelCalls: 0, state });
    process.kill(process.pid, 'SIGKILL');
  };
}

async function assertFirstDispatch(app: BuiltApp, key: string, trigger: string, unentered: { id: string; pid: number } | undefined, first: unknown) {
  const row = await app.repos.resumePending.getByInvokeId(key);
  expect(row).toMatchObject({ status: 'done', attempts: unentered ? 3 : 2, triggerEntryId: trigger });
  expect(row?.recoveryInvokeId).toBeTruthy();
  expect(row?.recoveryInvokeId).not.toBe('unrelated');
  if (unentered) {
    expect(unentered.pid).not.toBe(process.pid);
    expect(row?.recoveryInvokeId).not.toBe(unentered.id);
    expect((await app.repos.invoke.getInvokeById(unentered.id))?.status).toBe('failed');
  }
  const beforeFirstCall = first as ReturnType<typeof snapshot>;
  expect(beforeFirstCall.queue).toEqual([expect.objectContaining({ status: 'done', recovery_invoke_id: row?.recoveryInvokeId })]);
  expect(beforeFirstCall.invokes).toContainEqual(expect.objectContaining({ id: row?.recoveryInvokeId, status: 'running', trigger_entry_id: trigger }));
  await expect.poll(async () => (await app.repos.invoke.getInvokeById(row!.recoveryInvokeId!))?.status, { timeout: 5_000 }).toBe('completed');
}

test.skipIf(!mode?.endsWith('-dispatch'))('actual startup resumes the reserved watermark once, at the faux model', async () => {
  const repeat = mode === 'repeat-dispatch';
  const crash = JSON.parse(fs.readFileSync(`${base}/crash.json`, 'utf8'));
  expect(crash.pid).not.toBe(process.pid);
  expect(crash.modelCalls).toEqual([]);
  const originalRun = repeat ? JSON.parse(fs.readFileSync(`${base}/first-dispatch.json`, 'utf8')) : null;
  const reenter = mode === 'reenter-dispatch';
  if (!repeat && !reenter) await insertUnrelatedInvoke();
  let unentered: { id: string; pid: number } | undefined;
  if (reenter) unentered = JSON.parse(fs.readFileSync(`${base}/unentered.json`, 'utf8'));
  const snapshots: unknown[] = [];
  let app: BuiltApp | undefined;
  const debug = logger.debug.bind(logger);
  if (mode === 'kill-before-sdk-dispatch') stopBeforeSdk(() => app!, () => snapshots.length, debug);
  const response: FauxResponseFactory = context => {
    expect(JSON.stringify(context.messages.at(-1))).toContain('original fixture work');
    snapshots.push(snapshot(app!.db));
    return fauxAssistantMessage(fauxToolCall('speak', { body: 'fixture recovered' }, { id: 'recovery-speak' }), { stopReason: 'toolUse' });
  };
  try {
    const booted = await bootRealApp([response,
      fauxAssistantMessage(fauxToolCall('yield', { to: ['user'] }, { id: 'recovery-yield' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('fixture done')]);
    app = booted.app;
    const trigger = triggerId(app.db);
    const key = exactResumeKey('conv', 'otter', trigger);
    if (!repeat) {
      await expect.poll(() => snapshots.length, { timeout: 8_000 }).toBe(1);
      await assertFirstDispatch(app, key, trigger, unentered, snapshots[0]);
    } else {
      // Wait beyond the real startup consumer's dispatch delay, without shortening its path.
      expect(process.pid).not.toBe(originalRun.pid);
      await new Promise(resolve => setTimeout(resolve, 3_500));
    }
    const final = snapshot(app.db);
    if (repeat) {
      expect(final.queue).toEqual(originalRun.final.queue);
      expect(final.invokes).toEqual(originalRun.final.invokes);
    }
    const reservedTarget = crash.reservation.target_generation as string;
    expect(final.sessions).toContainEqual(expect.objectContaining({ id: reservedTarget, status: 'active' }));
    expect(snapshots).toHaveLength(repeat ? 0 : 1);
    expect(booted.faux.state.callCount).toBe(repeat ? 0 : 3);
    expect(final.invokes).toHaveLength(reenter || originalRun?.final.invokes.length === 4 ? 4 : 3);
    expect(final.queue).toHaveLength(1);
    expect(final.invokes).toContainEqual(expect.objectContaining({ id: 'prior', status: 'completed', tool_call_count: 3 }));
    expect((piSnapshot(app.db).resets as unknown[])).toHaveLength(2);
    expect(app.db.prepare('SELECT count(*) n FROM prototype_handoff_reservations').get()).toEqual({ n: 0 });
    record(reenter ? 'first-dispatch' : mode, { pid: process.pid, modelCalls: booted.faux.state.callCount, atFirstModel: snapshots[0], final, events: logger.captured });
  } catch (error) {
    record(`${mode}-failure`, { final: app && snapshot(app.db), events: logger.captured });
    throw error;
  } finally {
    logger.debug = debug;
    await app?.dispose();
    vi.unstubAllEnvs();
  }
});


const webHeaders = { 'X-Otter-User-Id': 'user', 'X-Otter-User-Role': 'user' };
async function uploadMentionImage(app: BuiltApp): Promise<string> {
  const { default: sharp } = await import('sharp');
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#2266aa' } }).png().toBuffer();
  const data = new FormData();
  data.append('files', new File([new Uint8Array(png)], 'mention.png', { type: 'image/png' }));
  const response = await app.app.request('/api/conversations/conv/attachments', { method: 'POST', headers: webHeaders, body: data });
  const payload = await response.json() as { attachments: Array<{ id: string }> };
  expect(response.status, JSON.stringify(payload)).toBe(201);
  return payload.attachments[0].id;
}

function sendMention(app: BuiltApp, body: Record<string, unknown>, headers: Record<string, string> = webHeaders) {
  return app.app.request('/api/conversations/conv/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ senderId: 'user', body: '@Fixture original mention work', talkingStonePassedTo: ['otter'], ...body }),
  });
}

test.skipIf(mode !== 'web-mention-probe')('reports whether real Web ingress durably admits the reserved target before routing', async () => {
  const { app, faux } = await bootRealApp([]);
  const info = logger.info.bind(logger);
  logger.info = (message, meta) => {
    if (message !== 'User entry sent') return info(message, meta);
    const id = meta?.entryId as string;
    const state = snapshot(app.db);
    const row = app.db.prepare('SELECT * FROM entries WHERE id=?').get(id);
    const reservation = app.db.prepare('SELECT * FROM prototype_handoff_reservations').get();
    const candidate = state.queue.find(q => (q as { invoke_id: string }).invoke_id === exactResumeKey('conv', 'otter', id));
    record('web-mention-at-ingress', { id, pid: process.pid, row, reservation, candidate: candidate ?? null, modelCalls: faux.state.callCount });
    expect(candidate, 'Web user entry must commit its reserved target before routing').toBeDefined();
    expect(app.db.prepare('SELECT ready FROM prototype_handoff_signals WHERE work_key=?').get(exactResumeKey('conv','otter', id))).toEqual({ ready: 0 });
    expect(app.db.prepare('SELECT count(*) AS n FROM entry_attachments WHERE entry_id=?').get(id)).toEqual({n:1});
    expect(row).toMatchObject({sender_type:'user', sender_id:'user'});
    process.kill(process.pid, 'SIGKILL');
  };
  try {
    if (process.env.REPRO_DISABLE_NEW === '1') {
      const before = { sessions: snapshot(app.db).sessions, pi: piSnapshot(app.db) };
      await expect(app.usecases.manageSession.restartSession('otter', 'unrelated restart during drain')).rejects.toBeInstanceOf(HandoffWriteBlocked);
      expect({ sessions: snapshot(app.db).sessions, pi: piSnapshot(app.db) }).toEqual(before);
    }
    const denied = await sendMention(app, {}, {});
    expect(denied.status).toBe(401);
    const image = await uploadMentionImage(app);
    const invalid = await sendMention(app, { attachmentIds: ['wrong-attachment'] });
    expect(invalid.status).toBe(400);
    const response = await sendMention(app, { attachmentIds: [image] });
    expect(response.status, await response.text()).toBe(200);
  } finally {
    logger.info = info;
    await app.dispose();
    vi.unstubAllEnvs();
  }
});


function fakeMentionResponses(app: () => BuiltApp, first: Array<{ kind: string; view: ReturnType<typeof snapshot> }>, kinds: string[]) {
  return kinds.flatMap(kind => [
    ((context) => {
      const prompt = JSON.stringify(context.messages.at(-1));
      expect(prompt).toContain(kind === 'mention' ? 'original mention work' : 'original fixture work');
      if (kind === 'mention') {
        const message = context.messages.at(-1);
        expect(message?.content).toContainEqual(expect.objectContaining({ type: 'image', mimeType: 'image/png', data: expect.any(String) }));
      }
      first.push({ kind, view: snapshot(app().db) });
      return fauxAssistantMessage(fauxToolCall('speak', { body: `${kind} processed` }, { id: `${kind}-speak` }), { stopReason: 'toolUse' });
    }) satisfies FauxResponseFactory,
    fauxAssistantMessage(fauxToolCall('yield', { to: ['user'] }, { id: `${kind}-yield` }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(`${kind} done`),
  ]);
}

test.skipIf(!['web-mention-boot','web-mention-release','web-mention-after-release','web-mention-repeat'].includes(mode))('exact Web mention follows the original watermark and only its own target', async () => {
  const ingress = JSON.parse(fs.readFileSync(`${base}/web-mention-at-ingress.json`, 'utf8'));
  const mentionKey = exactResumeKey('conv','otter', ingress.id);
  const first: Array<{ kind: string; view: ReturnType<typeof snapshot> }> = [];
  const kinds = mode === 'web-mention-repeat' ? [] : mode === 'web-mention-after-release' ? ['mention']
    : mode === 'web-mention-release' ? ['watermark'] : ['watermark','mention'];
  let app: BuiltApp | undefined;
  const debug = logger.debug.bind(logger);
  if (mode === 'web-mention-release') logger.debug = (message, meta) => {
    if (message !== 'Waking accepted handoff signals') return debug(message, meta);
    expect(first.map(call => call.kind)).toEqual(['watermark']);
    expect(app!.db.prepare('SELECT ready FROM prototype_handoff_signals WHERE work_key=?').get(mentionKey)).toEqual({ ready: 1 });
    expect(app!.db.prepare('SELECT * FROM prototype_handoff_reservations').all()).toEqual([]);
    expect(snapshot(app!.db).invokes).not.toContainEqual(expect.objectContaining({trigger_entry_id: ingress.id}));
    record('web-release', { pid: process.pid, mentionKey, first, state: snapshot(app!.db) });
    process.kill(process.pid, 'SIGKILL');
  };
  try {
    const booted = await bootRealApp(fakeMentionResponses(() => app!, first, kinds));
    app = booted.app;
    if (mode === 'web-mention-repeat') await new Promise(resolve => setTimeout(resolve, 3_500));
    else {
      await expect.poll(() => first.length, { timeout: 8_000 }).toBe(kinds.length);
      const active = await app.repos.resumePending.getByInvokeId(mentionKey);
      expect(active).toMatchObject({ status: 'done', attempts: 1, triggerEntryId: ingress.id, otterId: 'otter', conversationId: 'conv' });
      await expect.poll(async () => (await app!.repos.invoke.getInvokeById(active!.recoveryInvokeId!))?.status, { timeout: 5_000 }).toBe('completed');
    }
    const final = snapshot(app.db);
    expect(first.map(call => call.kind)).toEqual(kinds);
    expect(booted.faux.state.callCount).toBe(kinds.length * 3);
    expect(final.invokes.filter(row => (row as { trigger_entry_id: string }).trigger_entry_id === ingress.id)).toHaveLength(1);
    expect(final.invokes).toContainEqual(expect.objectContaining({ id:'prior', tool_call_count:3 }));
    expect(final.queue).toHaveLength(2);
    record(mode, { pid: process.pid, first, final, modelCalls: booted.faux.state.callCount });
  } catch (error) {
    record(`${mode}-failure`, { state: app && snapshot(app.db), first, events: logger.captured });
    throw error;
  } finally {
    logger.debug = debug;
    await app?.dispose();
    vi.unstubAllEnvs();
  }
});


test.skipIf(!['review-admission-race','review-permission-race'].includes(mode))('only a transient pre-admission reservation returns its claim in the same boot', async () => {
  const ingress = JSON.parse(fs.readFileSync(`${base}/web-mention-at-ingress.json`, 'utf8'));
  const key = exactResumeKey('conv','otter',ingress.id);
  const first: Array<{ kind: string; view: ReturnType<typeof snapshot> }> = [];
  const permissionRace = mode === 'review-permission-race';
  let app: BuiltApp | undefined;
  try {
    const booted = await bootRealApp(fakeMentionResponses(() => app!, first, permissionRace ? [] : ['mention']));
    app = booted.app;
    const db = app.db;
    const create = app.repos.invoke.createExactRecoveryInvoke!.bind(app.repos.invoke);
    let rejected = false;
    app.repos.invoke.createExactRecoveryInvoke = async (invoke, claim) => {
      if (rejected || claim.key !== key) return create(invoke, claim);
      const state = db.prepare('SELECT work_key,admission_json FROM prototype_keyed_handoffs LIMIT 1').get() as {work_key:string;admission_json:string};
      const a = JSON.parse(state.admission_json);
      if (permissionRace) db.prepare("UPDATE conversation_participants SET status='left' WHERE conversation_id='conv' AND otter_id='otter'").run();
      else db.prepare('INSERT INTO prototype_handoff_reservations VALUES (?,?,?,?)').run(a.file,state.work_key,a.source,a.target);
      try { await create(invoke, claim); }
      catch (error) {
        rejected = true;
        record('first-rejection', { pid: process.pid, cause: String(error), row: await app!.repos.resumePending.getByInvokeId(key), modelCalls: booted.faux.state.callCount });
        throw error;
      } finally {
        if (!permissionRace) db.prepare('DELETE FROM prototype_handoff_reservations WHERE work_key=?').run(state.work_key);
      }
    };
    const terminal = permissionRace ? 'failed' : 'done';
    await expect.poll(async () => (await app!.repos.resumePending.getByInvokeId(key))?.status, { timeout: 8_000 }).toBe(terminal);
    if (permissionRace) {
      db.prepare("UPDATE conversation_participants SET status='active' WHERE conversation_id='conv' AND otter_id='otter'").run();
      await new Promise(resolve => setTimeout(resolve, 400));
    } else {
      const row = await app.repos.resumePending.getByInvokeId(key);
      await expect.poll(async () => (await app!.repos.invoke.getInvokeById(row!.recoveryInvokeId!))?.status).toBe('completed');
    }
    expect(rejected).toBe(true);
    const row = await app.repos.resumePending.getByInvokeId(key);
    expect(row).toMatchObject({ status: terminal, attempts:1 });
    expect(first).toHaveLength(permissionRace ? 0 : 1);
    expect(booted.faux.state.callCount).toBe(permissionRace ? 0 : 3);
    expect(snapshot(db).invokes).toContainEqual(expect.objectContaining({ id:'prior', tool_call_count:3 }));
    record(mode, { pid:process.pid, row, first, modelCalls: booted.faux.state.callCount });
  } finally { await app?.dispose(); vi.unstubAllEnvs(); }
});


test.skipIf(mode !== 'review-start-write')('an invoke_start storage failure wakes the already released Web mention without reboot', async () => {
  const ingress = JSON.parse(fs.readFileSync(`${base}/web-mention-at-ingress.json`, 'utf8'));
  const first: Array<{ kind: string; view: ReturnType<typeof snapshot> }> = [];
  let app: BuiltApp | undefined;
  try {
    const booted = await bootRealApp(fakeMentionResponses(() => app!, first, ['mention']));
    app = booted.app;
    const db = app.db;
    const trigger = triggerId(db);
    const key = exactResumeKey('conv', 'otter', trigger);
    db.function('fixture_fail_released_start', (invokeId: string) => {
      record('start-rejected', { invokeId, pid:process.pid, modelCalls:booted.faux.state.callCount });
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER fail_watermark_start BEFORE INSERT ON entries
      WHEN NEW.entry_type='invoke_start' AND EXISTS (SELECT 1 FROM invokes WHERE id=NEW.invoke_id
        AND json_extract(metadata,'$.exactWatermarkKey') IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM prototype_handoff_reservations)
      AND EXISTS (SELECT 1 FROM prototype_handoff_signals WHERE ready=1)
      BEGIN SELECT CASE WHEN fixture_fail_released_start(NEW.invoke_id) THEN RAISE(ABORT,'fixture invoke_start storage failure') END; END;`);
    await expect.poll(() => first.length, { timeout: 8_000 }).toBe(1);
    const failed = JSON.parse(fs.readFileSync(`${base}/start-rejected.json`, 'utf8'));
    expect(failed).toMatchObject({ pid:process.pid, modelCalls:0 });
    expect(await app.repos.invoke.getInvokeById(failed.invokeId)).toMatchObject({ status:'failed' });
    expect(await app.repos.resumePending.getByInvokeId(key)).toMatchObject({ status:'failed', recoveryInvokeId:failed.invokeId });
    const mention = await app.repos.resumePending.getByInvokeId(exactResumeKey('conv','otter',ingress.id));
    await expect.poll(async () => (await app!.repos.invoke.getInvokeById(mention!.recoveryInvokeId!))?.status).toBe('completed');
    const state = snapshot(db);
    expect(state.entries).not.toContainEqual(expect.objectContaining({ entry_type:'invoke_start', invoke_id:failed.invokeId }));
    expect(state.invokes).toContainEqual(expect.objectContaining({ id:'prior', tool_call_count:3 }));
    expect(booted.faux.state.callCount).toBe(3);
    record(mode, { pid:process.pid, first, failed, state, modelCalls:booted.faux.state.callCount });
  } finally { await app?.dispose(); vi.unstubAllEnvs(); }
});

test.skipIf(mode !== 'review-watermark-permission')('exact watermark must recheck target authorization at invoke admission', async () => {
  let app: BuiltApp | undefined;
  const seen: unknown[] = [];
  try {
    const booted = await bootRealApp([(context: Parameters<FauxResponseFactory>[0]) => { seen.push(context.messages.at(-1)); return fauxAssistantMessage('probe'); }]);
    app=booted.app;
    const key=exactResumeKey('conv','otter',triggerId(app.db));
    const repo=app.repos.invoke;
    const create=repo.createExactRecoveryInvoke!.bind(repo);
    let withdrew=false;
    repo.createExactRecoveryInvoke=async (invoke, ownership)=>{
      if(ownership.key===key) {
        const change=app!.db.prepare("UPDATE conversation_participants SET status='left' WHERE conversation_id='conv' AND otter_id='otter' AND status='active'").run();
        withdrew=change.changes===1;
      }
      return create(invoke,ownership);
    };
    await expect.poll(()=>withdrew,{timeout:8_000}).toBe(true);
    await new Promise(r=>setTimeout(r,1_000));
    const row=await app.repos.resumePending.getByInvokeId(key);
    record(mode,{withdrew,row,modelCalls:booted.faux.state.callCount,seen});
    expect(row).toMatchObject({ status:'failed', recoveryInvokeId:null });
    expect(booted.faux.state.callCount).toBe(0);
    expect(snapshot(app.db).invokes).toEqual([expect.objectContaining({id:'prior',tool_call_count:3})]);
    expect(snapshot(app.db).entries).not.toContainEqual(expect.objectContaining({entry_type:'invoke_start'}));
    expect(app.db.prepare('SELECT * FROM prototype_handoff_reservations').all()).toEqual([]);
  } finally {await app?.dispose();vi.unstubAllEnvs();}
});


test.skipIf(mode !== 'review-revoked-before-start')('revoked watermark closes by exact receipt and does not drop a valid Web target', async () => {
  const crash = JSON.parse(fs.readFileSync(`${base}/crash.json`, 'utf8'));
  const db = new Database(dbFile, {fileMustExist:true});
  const key = exactResumeKey('conv', 'otter', triggerId(db));
  const now = new Date().toISOString();
  db.exec(`INSERT INTO conversations(id,title) VALUES ('independent','independent');
    INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES ('other-participant','independent','otter');`);
  db.prepare(`INSERT INTO entries(id,conversation_id,sequence_num,entry_type,sender_type,sender_id,body,yield_targets,source,status,created_at)
    VALUES ('other-trigger','independent',1,'user','user','partner','original mention work','["otter"]','web','completed',?)`).run(now);
  const survivor = exactResumeKey('independent','otter','other-trigger');
  db.prepare(`INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,trigger_entry_id,status,created_at)
    VALUES (?,'independent','otter','other-trigger','pending',?)`).run(survivor,now);
  new SqliteHandoffSignals(db);
  db.prepare('INSERT INTO prototype_handoff_signals(work_key,handoff_key) VALUES (?,?)').run(survivor,key);
  db.prepare("UPDATE conversation_participants SET status='left' WHERE id='participant'").run();
  db.close();
  let app: BuiltApp | undefined;
  const modelSnapshots: Array<ReturnType<typeof snapshot>> = [];
  const response: FauxResponseFactory = context => {
    expect(JSON.stringify(context.messages.at(-1))).toContain('original mention work');
    modelSnapshots.push(snapshot(app!.db));
    return fauxAssistantMessage(fauxToolCall('speak', { body: 'independent processed' }, { id: 'independent-speak' }), { stopReason: 'toolUse' });
  };
  try {
    const booted = await bootRealApp([response,
      fauxAssistantMessage(fauxToolCall('yield', { to: ['user'] }, { id:'independent-yield' }), { stopReason:'toolUse' }), fauxAssistantMessage('done')]);
    app = booted.app;
    await expect.poll(() => modelSnapshots.length, {timeout:8_000}).toBe(1);
    const revoked = await app.repos.resumePending.getByInvokeId(key);
    expect(revoked).toMatchObject({ status:'failed', recoveryInvokeId:null });
    const allowed = await app.repos.resumePending.getByInvokeId(survivor);
    expect(allowed).toMatchObject({ status:'done', triggerEntryId:'other-trigger' });
    await expect.poll(async () => (await app!.repos.invoke.getInvokeById(allowed!.recoveryInvokeId!))?.status).toBe('completed');
    const final = snapshot(app.db);
    expect(final.invokes).toHaveLength(2);
    expect(final.invokes).toContainEqual(expect.objectContaining({id:'prior',tool_call_count:3}));
    expect(final.invokes).not.toContainEqual(expect.objectContaining({ trigger_entry_id:revoked!.triggerEntryId }));
    expect(final.sessions).toContainEqual(expect.objectContaining({status:'active', id:crash.mode === 'committed-pi' ? crash.reservation.target_generation : crash.reservation.source_generation }));
    expect(piSnapshot(app.db).resets).toEqual(crash.pi.resets);
    expect(app.db.prepare('SELECT * FROM prototype_handoff_reservations').all()).toEqual([]);
    const receipt = app.db.prepare('SELECT receipt FROM prototype_keyed_handoffs WHERE work_key=?').get(key) as {receipt:number|null};
    expect(receipt.receipt !== null).toBe(crash.mode === 'committed-pi');
    record(mode, { crashMode:crash.mode, revoked, allowed, firstCalls:modelSnapshots.length, final, receipt, warnings:logger.captured.warns });
  } catch (error) {
    record(`${mode}-failure`, { state:app && snapshot(app.db), events:logger.captured });
    throw error;
  } finally { await app?.dispose(); vi.unstubAllEnvs(); }
});

test.skipIf(mode !== 'review-watermark-reauthorization')('claim must not be stranded when a permission denial is followed by a grant', async () => {
  const { KeyedHandoffRegistration } = await import('../../src/frameworks/agent/keyed-handoff-registration');
  const register=KeyedHandoffRegistration.prototype.register;
  let app: BuiltApp | undefined;
  let denied=false;
  const set=(status: string)=>app!.db.prepare("UPDATE conversation_participants SET status=? WHERE conversation_id='conv' AND otter_id='otter'").run(status);
  const hook=vi.spyOn(KeyedHandoffRegistration.prototype,'register').mockImplementation(async function(this: InstanceType<typeof KeyedHandoffRegistration>, k,t,n,after,canReset){
    return register.call(this,k,t,n,after,()=>{
      set('left');
      try {const allowed=canReset!(); denied=!allowed; return allowed;}
      finally {set('active');}
    });
  });
  try {
    const crash = JSON.parse(fs.readFileSync(`${base}/crash.json`, 'utf8'));
    const ingress = JSON.parse(fs.readFileSync(`${base}/web-mention-at-ingress.json`, 'utf8'));
    const first: Array<{ kind: string; view: ReturnType<typeof snapshot> }> = [];
    let newMentionFirst = 0;
    const newResponse: FauxResponseFactory = context => {
      expect(JSON.stringify(context.messages.at(-1))).toContain('new after rejoin');
      newMentionFirst += 1;
      return fauxAssistantMessage(fauxToolCall('speak', { body: 'new response' }, { id:'new-speak' }), { stopReason:'toolUse' });
    };
    const booted = await bootRealApp([...fakeMentionResponses(() => app!, first, ['mention']), newResponse,
      fauxAssistantMessage(fauxToolCall('yield', { to:['user'] }, {id:'new-yield'}), {stopReason:'toolUse'}), fauxAssistantMessage('done')]);
    app = booted.app;
    const trigger = triggerId(app.db);
    const key = exactResumeKey('conv','otter',trigger);
    await expect.poll(() => denied, {timeout:8_000}).toBe(true);
    await expect.poll(async () => (await app!.repos.resumePending.getByInvokeId(key))?.status, {timeout:4_000}).toBe('failed');
    await expect.poll(() => first.length, {timeout:5_000}).toBe(1);
    const queued = await app.repos.resumePending.getByInvokeId(exactResumeKey('conv','otter',ingress.id));
    await expect.poll(async () => (await app!.repos.invoke.getInvokeById(queued!.recoveryInvokeId!))?.status).toBe('completed');
    expect((await app.repos.resumePending.getByInvokeId(key))?.recoveryInvokeId).toBeNull();
    const response = await sendMention(app, {body:'@Fixture new after rejoin'});
    expect(response.status).toBe(200);
    await response.text();
    await expect.poll(() => newMentionFirst, {timeout:5_000}).toBe(1);
    const final = snapshot(app.db);
    expect(final.invokes).toHaveLength(3);
    expect(final.invokes).not.toContainEqual(expect.objectContaining({trigger_entry_id:trigger}));
    expect(final.invokes).toContainEqual(expect.objectContaining({id:'prior',tool_call_count:3}));
    expect(final.sessions).toContainEqual(expect.objectContaining({id:crash.reservation.source_generation,status:'active'}));
    expect(piSnapshot(app.db).resets).toEqual(crash.pi.resets);
    expect(app.db.prepare('SELECT count(*) AS n FROM prototype_handoff_reservations').get()).toEqual({n:0});
    record(mode, {denied, pid:process.pid, old: await app.repos.resumePending.getByInvokeId(key), queued, queuedFirst:first.length, newFirst:newMentionFirst, final});
  } finally {hook.mockRestore();await app?.dispose();vi.unstubAllEnvs();}
});
