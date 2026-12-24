import assert from 'node:assert/strict';
import console from 'node:console';
import { clearTimeout, setTimeout } from 'node:timers';
import {RoomUserAttemptObserver} from '../../dist/src/frameworks/agent/room-user-attempt-observer.js';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai';
import {fauxAssistantMessage,fauxToolCall,fauxProvider} from '@earendil-works/pi-ai/providers/faux';
import {obj} from '@earendil-works/pi-schema';
import {Harness,AssistantEntry,LiveDoc,createRegistry,defineTool,defineExtension} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
const deadline=setTimeout(()=>{throw Error('test exceeded 12s');},12000);
try {
  for(const mode of ['natural','terminate','successor','detach']) {
    const dir=await mkdtemp(join(tmpdir(),'hot-no-hook-'));
    let sdk,reader,release,exitTool,exitAnswer,observation,actualObserver;
    try {
      const file=join(dir,'sdk.sqlite'), p=fauxProvider(), models=createModels(), registry=createRegistry();
      let entered, enterAnswer, enterSuccessor, ownership;
      const successorEntered=new Promise(r=>{enterSuccessor=r;});
      const answering=new Promise(r=>{enterAnswer=r;});
      const answerRelease=new Promise(r=>{exitAnswer=r;});
      const toolEntered=new Promise(r=>{entered=r;});
      const toolRelease=new Promise(r=>{exitTool=r;});
      const successorRelease=new Promise(r=>{release=r;});
      registry.install(defineExtension({name:'synthetic-hot',tools:[defineTool({name:'synthetic_return',description:'route only',parameters:obj({}),execute:async(_args,api)=>{
        const task=await sdk.getTask(api.taskId,ctx);
        const owner=await sdk.getTask(task.owner,ctx);
        const live=await sdk.snapshot(LiveDoc,api.conversationId,ctx);
        assert.equal(owner.kind,'pi.generation');
        assert.equal(owner.conversationId,api.conversationId);
        assert.equal(owner.id,live.run.taskId);
        assert.equal(await actualObserver.identify({...api,conversationId:-1}),undefined);
        const original=await actualObserver.identify(api);
        assert.ok(original);
        assert.deepEqual(await actualObserver.identify(api),original);
        ownership={tool:api.taskId,callId:api.callId,generation:owner.id,first:live.run.first};
        entered(); await toolRelease; return {control:{terminate:mode==='terminate'}};
      }})]}));
      models.setProvider(p.provider);
      p.setResponses([fauxAssistantMessage(fauxToolCall('synthetic_return',{}, {id:'route'}),{stopReason:'toolUse'}),
        async()=>{enterAnswer(); await answerRelease; return fauxAssistantMessage('natural final');}, async()=>{enterSuccessor();await successorRelease;return fauxAssistantMessage('successor final');}]);
      sdk=await Harness.open(await openNodeSqliteStorage(file),{models,registry},ctx);
      const model=p.getModel(); const a=await sdk.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
      const observedGenerations = new Map();
      observation=await sdk.observeDoc(LiveDoc,a.id,{advance(call) {
        const run=call.value?.run;
        if (run?.first!==undefined) {
          const generations=observedGenerations.get(run.first)??new Set();
          generations.add(run.taskId); observedGenerations.set(run.first,generations);
        }
      },end(){}},ctx);
      assert.ok(observation);
      actualObserver=new RoomUserAttemptObserver('synthetic-original',sdk,a,ctx);
      await actualObserver.start();
      // Hold the adapter's delivery of the already-admitted handle until the tool has run.
      const delayed = a.submit({type:'input',content:'synthetic',requestId:actualObserver.requestId},ctx).then(async handle=>{await toolEntered;return handle;});
      await toolEntered;
      const sub=await delayed;
      const placed=await sub.status(ctx), live=await sdk.snapshot(LiveDoc,a.id,ctx);
      if(mode==='detach') actualObserver.close();
      exitTool();
      if(mode!=='terminate') await answering;
      const candidate=mode==='terminate'?ownership.generation:(await sdk.snapshot(LiveDoc,a.id,ctx)).run.taskId;
      const next=mode==='successor' ? await a.submit({type:'input',content:'queued',requestId:'next',whenBusy:'followUp'},ctx) : undefined;
      assert.equal(placed.entry,live.run.first);
      assert.equal(ownership.first,placed.entry);
      exitAnswer();
      const done=await sub.wait(ctx);
      assert.equal(done.status,'done'); assert.equal(done.entry,placed.entry);
      const read=async(actor,owner)=>{
        const one=(await actor.entries({minEntryId:done.answer,maxEntryId:done.answer},5,undefined,ctx)).items.find(e=>e.id===done.answer);
        const reason=AssistantEntry.is(one) ? one.model.find(x=>x.role==='assistant')?.stopReason : undefined;
        const run=(await owner.snapshot(LiveDoc,a.id,ctx)).run;
        return {reason,first:run?.first??null};
      };
      if(next) { await successorEntered; assert.equal((await next.status(ctx)).status,'placed'); }
      const current=await read(a,sdk);
      assert.equal(current.reason,mode==='terminate'?'toolUse':'stop');
      assert.notEqual(current.first,live.run.first);
      if(next) assert.equal(current.first,(await next.status(ctx)).entry);
      const toolOwner=await sdk.getTask(ownership.generation,ctx);
      const terminal=toolOwner.state.status==='terminal' && toolOwner.state.outcome.status==='completed';
      const toolOwnerOutcome=terminal?toolOwner.state.outcome.result:null;
      const matching=[];
      for(const id of observedGenerations.get(placed.entry)??[]) {
        const task=await sdk.getTask(id,ctx);
        if(task?.conversationId===a.id && task.kind==='pi.generation' && task.state.status==='terminal' &&
           task.state.outcome.status==='completed' && task.state.outcome.result.entryId===done.answer) matching.push(id);
      }
      assert.deepEqual(matching,[candidate]);
      const finalTask=await sdk.getTask(candidate,ctx);
      assert.equal(finalTask.state.status,'terminal');
      assert.equal(finalTask.state.outcome.status,'completed');
      assert.equal(finalTask.state.outcome.result.entryId,done.answer);
      const finalTaskInspection=(await sdk.inspect(ctx)).tasks.some(t=>t.id===candidate);
      assert.equal(finalTaskInspection,false);
      const observed=await actualObserver.natural(done);
      if(mode==='detach'||mode==='terminate') assert.equal(observed,undefined);
      else assert.equal(observed.submission,String(sub.id));
      const before=p.state.callCount;
      reader=await Harness.open(await openNodeSqliteStorage(file),{models,registry,readOnly:true},ctx);
      const original=await reader.submission(sub.id,ctx);
      assert.deepEqual(await original.status(ctx),done);
      assert.equal(p.state.callCount,before);
      console.log(JSON.stringify({mode,submission:sub.id,originalFirst:placed.entry,answer:done.answer,ownership,finalGeneration:candidate,observedForOriginal:[...observedGenerations.get(placed.entry)],finalTaskInspection,actualObserverAccepted:!!observed,toolOwnerState:toolOwner.state.status,toolOwnerOutcome,...current,readOnlyExtraCalls:p.state.callCount-before}));
      release(); await a.waitForIdle(ctx);
    } finally {actualObserver?.close();observation?.detach();release?.();exitTool?.();exitAnswer?.();await reader?.close(ctx);await sdk?.close(ctx);await rm(dir,{recursive:true,force:true});}
  }
} finally {clearTimeout(deadline);}
