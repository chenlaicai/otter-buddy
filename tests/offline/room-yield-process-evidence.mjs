// Offline, artificial current-format SDK stores only. Build before running this standalone probe.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';
import { clearTimeout, setInterval, setTimeout } from 'node:timers';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj } from '@earendil-works/pi-schema';
import { Harness, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { openExistingDurableStorageReadOnly } from '../../dist/src/frameworks/agent/durable-slice-source.js';
import { RoomWorkflowTask, RoomWorkflows } from '../../dist/src/frameworks/agent/room-task-commit.js';
import { acceptRoomAssignment, claimRoomAssignment, admitHotRoomAssignment } from '../../dist/tests/helpers/legacy-room-ledger.js';

const [phase, dir, mode = "room"] = process.argv.slice(2);
const source = (key, actor) => ({ key, actor, yieldEntryId: `yield-${key}`, invokeId: `holder-${actor}`, mode: 'queue', text: `work-${key}` });

async function runChild() {
  const room = join(dir, 'synthetic.sqlite');
  const dbPath = join(dir, 'source.sqlite');
  const models = createModels(), registry = createRegistry();
  const provider = fauxProvider({provider:'work-key-process-probe'});
  models.setProvider(provider.provider);
  const entered = Promise.withResolvers();
  const barrier = defineTool({name:'hold', description:'synthetic barrier',parameters:obj({}),execute:async () => {
    entered.resolve();
    return new Promise(() => {});
  }});
  const extension = defineExtension({name:'synthetic-process-probe', tools:[barrier],tasks:[RoomWorkflowTask]});
  registry.install(extension);
  const {provider: providerName, id:modelId} = provider.getModel();
  const agent = {model:{provider:providerName,modelId}, extensions:[extension]};
  const readOnly = phase === 'inspect';
  const storage = readOnly ? await openExistingDurableStorageReadOnly(room) : await openNodeSqliteStorage(room);
  const h = await Harness.open(storage, {registry, models, readOnly}, ctx);
  if (phase === 'write') {
    const db = new Database(dbPath);
    db.exec('CREATE TABLE synthetic_source (key TEXT PRIMARY KEY, actor INTEGER NOT NULL, source TEXT NOT NULL)');
    const root = await h.root(ctx);
    const from = await h.createConversation({ownership:{kind:'ownerless'},agent},ctx);
    const target = await h.createConversation({ownership:{kind:'ownerless'},agent},ctx);
    provider.setResponses([fauxAssistantMessage(fauxToolCall('hold', {}, {id:'barrier'}), {stopReason:'toolUse'})]);
    await target.submit({type:'input',content:'block original run'},ctx);
    await entered.promise;
    for (const key of ['notification-lost', 'commit-response-lost', 'ambiguous-binding']) {
      const work = source(key, target.id);
      db.prepare('INSERT INTO synthetic_source VALUES(?,?,?)').run(key,target.id,work.yieldEntryId);
      if (key === 'ambiguous-binding') continue;
      if (mode === 'legacy') {
        if (key === 'commit-response-lost') await h.commit(tx => target.admit(tx, {type:'input',content:work.text,
          requestId:`otter.team:${work.yieldEntryId}:${target.id}`,whenBusy:'followUp',whenIdle:'reject'}), ctx);
        continue;
      }
      await h.commit(tx=>acceptRoomAssignment(tx, root.id, { ...work, from:from.id, assignee:target.id, instruction:work.text }),ctx);
      if (key === 'commit-response-lost') {
        // Do not pass the original admission return or submission ID to the takeover worker.
        await h.commit(tx=>admitHotRoomAssignment(tx,target,work,()=>true),ctx);
      }
    }
    db.close();
    process.send({pid:process.pid, modelCalls:provider.state.callCount}, () => setInterval(()=>{},1000));
    return;
  }
  const root = await h.root(ctx);
  if (readOnly) {
    const db = new Database(dbPath,{readonly:true,fileMustExist:true});
    const inventory = await h.inspect(ctx);
    assert.equal(inventory.scheduling, 'paused');
    const results = {};
    for (const {key, actor, source:yieldEntryId} of db.prepare('SELECT * FROM synthetic_source').all()) {
      if (mode === 'legacy') {
        const keyed = inventory.submissions.filter(row=>row.conversationId===actor && row.requestId===`otter.team:${yieldEntryId}:${actor}`);
        results[key] = { decision:keyed.length ? 'submission-visible-owner-unconfirmed' : 'missing-active-row-is-not-proof',
          submit:keyed.map(row=>({id:row.id,status:row.status})) };
        continue;
      }
      const state = await h.snapshot(RoomWorkflows,key,ctx);
      const keyed = inventory.submissions.filter(row=>row.requestId===`otter.formal:${key}`);
      const bound = state?.accepted?.assignee===actor && state?.accepted?.yieldEntryId===yieldEntryId;

      const compatible = keyed.length===1 && keyed[0].conversationId===actor && keyed[0].id===state?.attempt?.submissionId;
      const otherWork = inventory.tasks.some(t => t.record.conversationId !== root.id);
      results[key] = {
        decision: !bound ? 'needs-review-missing-binding' : state.attempt && compatible ? 'already-admitted'
          : !state.attempt && !state.hold && !state.result && !keyed.length ? (otherWork ? 'not-admitted-but-wake-unsafe' : 'not-admitted')
          : 'needs-review-unconfirmed',
        submit: keyed.map(row=>({id:row.id,status:row.status})),
      };
    }
    db.close();
    await h.close(ctx);
    process.send({pid:process.pid, results, modelCalls:provider.state.callCount, newAdmissions:0, newInvokes:0},()=>process.disconnect());
    return;
  }
  assert.equal(phase, 'fresh-control');
  // A virgin room is a positive control for the keyed write, not an old-room takeover.
  const from = await h.createConversation({ownership:{kind:'ownerless'},agent},ctx);
  const target = await h.createConversation({ownership:{kind:'ownerless'},agent},ctx);
  const work = source('notification-lost',target.id);
  await h.commit(tx=>acceptRoomAssignment(tx,root.id,{...work,from:from.id,assignee:target.id,instruction:work.text}),ctx);
  provider.setResponses([fauxAssistantMessage('synthetic natural end')]);
  const before = await h.snapshot(RoomWorkflows,work.key,ctx);
  assert.equal(before.attempt,null);
  const first = await h.commit(tx=>claimRoomAssignment(tx,target,work.key,{current:()=>true,content:work.text,freshYieldId:work.yieldEntryId}),ctx);
  await assert.rejects(h.commit(tx=>claimRoomAssignment(tx,target,work.key,{current:()=>true,content:work.text,freshYieldId:work.yieldEntryId}),ctx),/already claimed/);
  const settled = await (await h.submission(first.submissionId,ctx)).wait(ctx);
  assert.equal(settled.status,'done');
  assert.equal(provider.state.callCount,1);
  await h.close(ctx);
  process.send({pid:process.pid, newAdmissions:1, modelCalls:provider.state.callCount, duplicate:'rejected', status:settled.status},()=>process.disconnect());
}

if (phase) {
  await runChild();
} else {
  const path = await mkdtemp(join(tmpdir(),'otter-team-probe-'));
  const children = new Set();
  const launch = (role, root, lane = "room") => {
    const child = fork(fileURLToPath(import.meta.url),[role,root,lane],{stdio:['ignore','inherit','inherit','ipc']});
    children.add(child);
    child.once('exit',()=>children.delete(child));
    return {
      child, exit:once(child,'exit'),
      reply:Promise.race([once(child,'message').then(([result])=>result),once(child,'exit').then(([code,signal])=>{throw new Error(`probe exited without result: ${code}/${signal}`);})]),
    };
  };
  const timer = setTimeout(()=>{for(const p of children) p.kill('SIGKILL');},15000);
  try {
    const write = launch('write',path);
    const publisher = await write.reply;
    write.child.kill('SIGKILL');
    assert.deepEqual(await write.exit,[null,'SIGKILL']);
    const inspect = launch('inspect',path);
    const takeover = await inspect.reply;
    assert.deepEqual(await inspect.exit,[0,null]);
    assert.notEqual(publisher.pid,takeover.pid);
    assert.equal(takeover.results['notification-lost'].decision,'not-admitted-but-wake-unsafe');
    assert.deepEqual(takeover.results['notification-lost'].submit,[]);
    assert.equal(takeover.results['commit-response-lost'].decision,'already-admitted');
    assert.equal(takeover.results['commit-response-lost'].submit.length,1);
    assert.equal(takeover.results['ambiguous-binding'].decision,'needs-review-missing-binding');
    assert.equal(takeover.modelCalls,0);
    const freshPath = await mkdtemp(join(path,'fresh-'));
    const control = launch('fresh-control',freshPath);
    const fresh = await control.reply;
    assert.deepEqual(await control.exit,[0,null]);
    const legacyPath = await mkdtemp(join(path,'legacy-'));
    const legacyWriter = launch('write',legacyPath,'legacy');
    const legacyPublisher = await legacyWriter.reply;
    legacyWriter.child.kill('SIGKILL');
    assert.deepEqual(await legacyWriter.exit,[null,'SIGKILL']);
    const legacyInspect = launch('inspect',legacyPath,'legacy');
    const legacyTakeover = await legacyInspect.reply;
    assert.deepEqual(await legacyInspect.exit,[0,null]);
    assert.notEqual(legacyPublisher.pid,legacyTakeover.pid);
    assert.equal(legacyTakeover.results['notification-lost'].decision,'missing-active-row-is-not-proof');
    assert.equal(legacyTakeover.results['commit-response-lost'].decision,'submission-visible-owner-unconfirmed');
    assert.equal(legacyTakeover.results['commit-response-lost'].submit.length,1);
    assert.equal(legacyTakeover.modelCalls,0);
    console.log(JSON.stringify({room:{publisher,takeover,fresh},legacy:{publisher:legacyPublisher,takeover:legacyTakeover}},null,2));
  } finally {
    clearTimeout(timer);
    await Promise.all([...children].map(child=>{const exited=once(child,'exit'); child.kill('SIGKILL'); return exited;}));
    await rm(path,{force:true,recursive:true});
  }
}
