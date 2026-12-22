import {RoomUserAttemptObserver} from '../../../src/frameworks/agent/room-user-attempt-observer';
import {AgentTurnOrchestrator} from '../../../src/usecases/conversation/agent-turn-orchestrator/orchestrator';
import { ResumeInterruptedService } from '../../../src/usecases/conversation/resume-interrupted-service';
import type { DispatchChainEngine } from '../../../src/usecases/conversation/dispatch-chain-engine';
import { expect, it, vi } from 'vitest';
import { bootCapabilityApp } from '../helpers/boot';
import { createConversation, sendUserMessage } from '../helpers/assert-behavior';
import { RecordingGateway, speakScript, yieldScript } from '../helpers/model-visible';

it.each(['legacy','room','restricted'] as const)('%s: ordinary yield allows more work in the same invoke', async mode => {
  const gw = await RecordingGateway.start();
  let ctx: Awaited<ReturnType<typeof bootCapabilityApp>> | undefined;
  try {
    ctx = await bootCapabilityApp({ recordingGatewayUrl: gw.url, startRhiWorker:false });
    const { built } = ctx;
    const conv = await createConversation(ctx, 'Synthetic yield boundary');
    if (mode !== 'room') built.db.prepare('DELETE FROM conversation_runtime_routes WHERE conversation_id=?').run(conv);
    if (mode === 'restricted') built.db.prepare("UPDATE conversations SET kind='external' WHERE id=?").run(conv);
    gw.queue([speakScript('Synthetic before yield'), yieldScript(), speakScript('Synthetic after yield'), {text:'Synthetic natural end'}]);
    await sendUserMessage(ctx, conv, 'Synthetic turn: verify yield does not terminate.');
    const entries = () => built.db.prepare('SELECT entry_type, body, invoke_id FROM entries WHERE conversation_id=? ORDER BY sequence_num').all(conv) as Array<{entry_type:string;body:string;invoke_id:string}>;
    const invokes = () => built.db.prepare('SELECT id,otter_id,status FROM invokes WHERE conversation_id=?').all(conv) as Array<{id:string;otter_id:string;status:string}>;
    await expect.poll(() => invokes().map(r => [r.status,built.agentGateway.isRunning(r.otter_id)]),{timeout:15_000}).toEqual([['completed',false]]);
    const first = gw.requests[0] as {tools:Array<{ name:string;input_schema:{properties:Record<string,unknown>}}>};
    const fields = Object.keys(first.tools.find(t=>t.name==='yield')!.input_schema.properties).sort();
    expect(fields).not.toContain('close'); expect(fields).not.toContain('outcome');
    if(mode==='restricted') expect(fields).toEqual(['reason','to']);
    const turn = entries().filter(e=>e.invoke_id===invokes()[0].id && ['speak','yield','invoke_end'].includes(e.entry_type));
    console.log(JSON.stringify({mode,fields,requests:gw.requests.length,turn:turn.map(e=>e.entry_type),postYield:turn.some(e=>e.body==='Synthetic after yield')}));
    expect(turn.map(e=>e.entry_type)).toEqual(['speak','yield','speak','invoke_end']);
    expect(turn[2].body).toBe('Synthetic after yield');
    expect(gw.requests).toHaveLength(4);
    expect(built.db.prepare('SELECT COUNT(*) n FROM matters WHERE conversation_id=?').get(conv)).toEqual({ n:0 });
  } finally {ctx?.cleanup();await gw.stop();}
},60000);

it.each([false,true])('two room user yields, force real terminal INSERT failure=%s', async fail => {
  const gw = await RecordingGateway.start();
  let ctx: Awaited<ReturnType<typeof bootCapabilityApp>> | undefined;
  try {
    ctx = await bootCapabilityApp({ recordingGatewayUrl:gw.url, startRhiWorker:false });
    const {built}=ctx;
    const conv=await createConversation(ctx,'Synthetic multiple room yields');
    const entries=()=> built.db.prepare("SELECT entry_type,invoke_id FROM entries WHERE conversation_id=? AND entry_type IN ('speak','yield','invoke_end') ORDER BY sequence_num").all(conv) as Array<{entry_type:string;invoke_id:string}>;
    const invokes=()=>built.db.prepare('SELECT id,status,otter_id FROM invokes WHERE conversation_id=?').all(conv) as Array<{id:string;status:string;otter_id:string}>;
    const history: unknown[]=[];
    gw.beforeReply=n=> {
      if (n===3||n===6) history.push([n,invokes().map(x=>x.status),entries().map(x=>x.entry_type)]);
      if(fail && n===6) built.db.exec("CREATE TRIGGER test_refuse_end BEFORE INSERT ON entries WHEN new.entry_type='invoke_end' BEGIN SELECT RAISE(ABORT,'synthetic terminal insert failure'); END");
    };
    gw.queue([speakScript('Synthetic first'),yieldScript(),speakScript('Synthetic approval'),
      yieldScript({to:['user'],expects_partner_decision:true,reason:'Synthetic L2 approval'}),speakScript('Synthetic after second'),{text:'Synthetic natural answer'}]);
    await sendUserMessage(ctx,conv,'Synthetic multi-yield');
    await expect.poll(()=> invokes().map(x=>[x.status,built.agentGateway.isRunning(x.otter_id)]),{timeout:15_000})
      .toEqual([[fail?'failed':'completed',false]]);
    expect(history).toEqual([[3,['running'],['speak','yield']],[6,['running'],['speak','yield','speak','yield','speak']]]);
    expect(entries().map(e=>e.entry_type)).toEqual(['speak','yield','speak','yield','speak',...(fail?[]:['invoke_end'])]);
    expect([...new Set(entries().map(e=>e.invoke_id))]).toEqual([invokes()[0].id]);
    expect(gw.requests).toHaveLength(6);
    expect(built.db.prepare('SELECT state FROM matters WHERE conversation_id=?').all(conv)).toEqual([{state:'WAITING_PARTNER'}]);
    if(fail) {
      const row=invokes()[0];
      built.db.prepare(`INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,trigger_entry_id,status,attempts,created_at)
        SELECT id,conversation_id,otter_id,trigger_entry_id,'pending',0,started_at FROM invokes WHERE id=?`).run(row.id);
      let attempts=0;
      const resume=new ResumeInterruptedService({conversationRepo:built.repos.conversation,entryRepo:built.repos.entry,
        invokeRepo:built.repos.invoke,resumePendingRepo:built.repos.resumePending,delayMs:0,logger:built.logger,
        dispatchChainEngine:{executeChain:async()=>{attempts++;}} as unknown as DispatchChainEngine,
        invokeFn:async()=>{attempts++;throw Error('unexpected resume');},sendSystemEntry:async()=>{}});
      await resume.resume();
      expect(attempts).toBe(0);
      expect(await built.repos.resumePending.getByInvokeId(row.id)).toMatchObject({status:'held',attempts:0,claimToken:null,reviewReason:'route_already_committed'});
      expect(invokes()).toHaveLength(1);
      expect(gw.requests).toHaveLength(6);
      const activity=(await built.repos.conversation.listConversationsWithMeta('user')).items.find(item=>item.id===conv)?.activityStatus;
      expect(activity).not.toBe('processing');
      const notice=built.db.prepare("SELECT body FROM entries WHERE conversation_id=? AND entry_type='system' AND json_extract(metadata,'$.roomUserEndUnconfirmed')=1").get(conv);
      expect(notice).toEqual({body:expect.stringContaining('未确认结束；没有自动重跑')});
      const visible=await built.app.request(`/api/invokes/${row.id}/events`);
      expect(visible.status).toBe(200);
      expect(await visible.json()).toMatchObject({invoke:{id:row.id,status:'failed'}});
      const timeline=await built.app.request(`/api/conversations/${conv}/entries`);
      expect(timeline.status).toBe(200);
      expect(await timeline.text()).toContain('未确认结束；没有自动重跑');
      for(const retry of [`/api/invokes/${row.id}/retry`,`/api/otters/${row.otter_id}/retry?conversationId=${conv}`]) {
        const response=await built.app.request(retry,{method:'POST'});
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({code:'room_yield_replay_blocked'});
      }
      expect(invokes()).toHaveLength(1);
      expect(gw.requests).toHaveLength(6);
      console.log(JSON.stringify({recoveryConsumer:attempts,requests:gw.requests.length,activityAfterTerminalWriteFailure:activity,notice}));
    }
    console.log(JSON.stringify({fail,history,status:invokes()[0].status,requests:gw.requests.length,endCount:entries().filter(e=>e.entry_type==='invoke_end').length}));
  } finally {ctx?.cleanup(); await gw.stop();}
},60000);


it.each(['sdk-error','cancel','observer-detach','guard'] as const)('a committed route stops without replay when %s reaches the live SDK',async mode=> {
  const gw=await RecordingGateway.start();
  let ctx: Awaited<ReturnType<typeof bootCapabilityApp>> | undefined;
  try {
    ctx=await bootCapabilityApp({recordingGatewayUrl:gw.url,startRhiWorker:false});
    const {built}=ctx;
    const conv=await createConversation(ctx,'Synthetic visible failure boundary');
    const source=()=>built.db.prepare("SELECT id,status,otter_id FROM invokes WHERE conversation_id=?").all(conv) as Array<{id:string;status:string;otter_id:string}>;
    const natural=RoomUserAttemptObserver.prototype.natural;
    if(mode==='observer-detach') vi.spyOn(RoomUserAttemptObserver.prototype,'natural').mockImplementationOnce(function(this: RoomUserAttemptObserver,record) {
      this.close();
      return natural.call(this,record);
    });
    const executeTurn=AgentTurnOrchestrator.prototype.executeTurn;
    if(mode==='guard') vi.spyOn(AgentTurnOrchestrator.prototype,'executeTurn').mockImplementationOnce(function(this: AgentTurnOrchestrator,input,driver,callbacks) {
      let injected=false;
      return executeTurn.call(this,input,{...driver,invoke:async (...args)=>{
        const value=await driver.invoke(...args); injected=true; return value;
      },getInternalAbortReason:(key)=>injected?'degenerate_output':driver.getInternalAbortReason(key)},callbacks);
    });
    gw.queue([speakScript('Synthetic before route'),yieldScript(),
      ...(['observer-detach','guard'].includes(mode)?[{text:'Synthetic SDK normal answer'}]:[])]);
    let abortStatus:number|undefined;
    if(mode==='cancel') gw.beforeReply=async n=> {
      if(n!==3) return;
      const [invoke]=source();
      expect(invoke.status).toBe('running');
      const res=await built.app.request(`/api/invokes/${invoke.id}/abort`,{method:'POST'});
      abortStatus=res.status;
    };
    await sendUserMessage(ctx,conv,'Synthetic route');
    const expected=mode==='cancel'?'aborted':'failed';
    await expect.poll(()=>source().map(x=>[x.status,built.agentGateway.isRunning(x.otter_id)]),{timeout:15000}).toEqual([[expected,false]]);
    if(mode==='cancel') expect(abortStatus).toBe(202);
    const [row]=source();
    const visible=await built.app.request(`/api/invokes/${row.id}/events`);
    expect(await visible.json()).toMatchObject({invoke:{status:expected}});
    const ends=built.db.prepare("SELECT body,metadata FROM entries WHERE conversation_id=? AND entry_type='invoke_end'").all(conv) as Array<{body:string;metadata:string}>;
    expect(ends).toHaveLength(1);
    expect(JSON.parse(ends[0].metadata).invokeStatus).toBe(expected);
    if(mode!=='cancel') expect(ends[0].body).toContain('未确认结束；没有自动重跑');
    expect(gw.requests).toHaveLength(3);
    console.log(JSON.stringify({mode,status:row.status,requests:gw.requests.length,ends:ends.length,abortStatus}));
  } finally {vi.restoreAllMocks();ctx?.cleanup();await gw.stop();}
},60000);

it.each([false,true])('shows a held pre-upgrade recovery through real timeline; missing source=%s',async missing => {
  const gw=await RecordingGateway.start();
  let ctx: Awaited<ReturnType<typeof bootCapabilityApp>> | undefined;
  try {
    ctx=await bootCapabilityApp({recordingGatewayUrl:gw.url,startRhiWorker:false});
    const {built}=ctx;
    const conv=await createConversation(ctx,'Synthetic historical recovery');
    const row=built.db.prepare('SELECT otter_id FROM conversation_participants WHERE conversation_id=? LIMIT 1').get(conv) as {otter_id:string};
    const id='historical-room-invoke';
    if (!missing) {
      const {ROOM_EXECUTION_MODE}=await import('../../../src/entities/conversation/execution-mode');
      built.db.prepare(`INSERT INTO invokes(id,conversation_id,otter_id,status,started_at,ended_at,metadata)
        VALUES (?,?,?,'failed','2000-01-01T00:00:00.000Z','2000-01-01T00:00:00.000Z',?)`)
        .run(id,conv,row.otter_id,JSON.stringify({executionMode:ROOM_EXECUTION_MODE}));
    }
    built.db.prepare(`INSERT INTO restart_pending_resumes(invoke_id,conversation_id,otter_id,status,attempts,created_at)
      VALUES (?,?,?,'pending',0,'2000-01-01T00:00:00.000Z')`).run(id,conv,row.otter_id);
    let dispatched=0;
    const consumer=()=>new ResumeInterruptedService({conversationRepo:built.repos.conversation,entryRepo:built.repos.entry,
      invokeRepo:built.repos.invoke,resumePendingRepo:built.repos.resumePending,delayMs:0,logger:built.logger,
      dispatchChainEngine:{executeChain:async()=>{dispatched++;}} as unknown as DispatchChainEngine,
      invokeFn:async()=>{dispatched++;throw Error('unexpected resume');},sendSystemEntry:async()=>{}});
    await Promise.all([consumer().resume(),consumer().resume()]);
    await consumer().resume();
    const invoke=await built.app.request(`/api/invokes/${id}/events`);
    if (missing) expect(invoke.status).toBe(404);
    else expect(await invoke.json()).toMatchObject({invoke:{status:'failed',recoveryReviewReason:'restart_provenance_missing'}});
    const timeline=await built.app.request(`/api/conversations/${conv}/entries`);
    const expectedNotice=missing?/旧恢复项待核/g:/旧房间恢复项待核/g;
    expect((await timeline.text()).match(expectedNotice)).toHaveLength(1);
    if (!missing) for (const url of [`/api/invokes/${id}/retry`,`/api/otters/${row.otter_id}/retry?conversationId=${conv}`]) {
      const resp=await built.app.request(url,{method:'POST'});
      expect(await resp.json()).toMatchObject({code:'room_yield_replay_blocked'});
      expect(resp.status).toBe(409);
    }
    expect(dispatched).toBe(0);
    expect(gw.requests).toHaveLength(0);
    console.log(JSON.stringify({upgradeHeld:true,missing,dispatched,requests:gw.requests.length}));
  } finally {ctx?.cleanup();await gw.stop();}
},60000);

it('a committed team route cannot be retried or made restart eligible', async () => {
  const gw = await RecordingGateway.start();
  let ctx: Awaited<ReturnType<typeof bootCapabilityApp>> | undefined;
  try {
    ctx = await bootCapabilityApp({ recordingGatewayUrl: gw.url, startRhiWorker: false });
    const { built } = ctx;
    const conv = await createConversation(ctx, 'Synthetic committed team recovery');
    const { ROOM_EXECUTION_MODE } = await import('../../../src/entities/conversation/execution-mode');
    const { reconcileRunningInvokes } = await import('../../../src/bootstrap/database');
    const otterId = built.db.prepare('SELECT otter_id FROM conversation_participants WHERE conversation_id=? LIMIT 1').get(conv) as { otter_id: string };
    built.db.prepare(`INSERT INTO invokes(id,conversation_id,otter_id,status,started_at,metadata)
      VALUES ('committed-team',?,?,'running','2000-01-01T00:00:00.000Z',?)`)
      .run(conv, otterId.otter_id, JSON.stringify({ executionMode: ROOM_EXECUTION_MODE, roomTeamAttempt: 'attempt-1' }));
    await reconcileRunningInvokes(built.db, built.repos, built.logger);
    const source = await built.repos.invoke.getInvokeById('committed-team');
    expect(source?.metadata?.roomOrdinaryRestartEligible).toBeUndefined();
    expect(await built.repos.resumePending.getPendingResumes()).toEqual([]);
    for (const url of ['/api/invokes/committed-team/retry', `/api/otters/${otterId.otter_id}/retry?conversationId=${conv}`]) {
      const response = await built.app.request(url, { method: 'POST' });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'room_yield_replay_blocked' });
    }
    expect(gw.requests).toHaveLength(0);
  } finally { ctx?.cleanup(); await gw.stop(); }
}, 60000);
