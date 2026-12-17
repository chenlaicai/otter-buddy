import { expect, it, vi } from 'vitest';
import { AgentTurnOrchestrator } from '@usecases/conversation/agent-turn-orchestrator/orchestrator';
import type { TurnInput, TurnCallbacks, AttemptDriver } from '@usecases/conversation/agent-turn-orchestrator/types';
import { createTestLogger } from '../../../helpers/logger';

const input={otterId:'a',conversationId:'room',invokeId:'i',userMessageContent:'synthetic', originalUserMessage:'synthetic',senderId:'user',retryCount:0,manualRetry:false,attemptStartTime:1} satisfies TurnInput;

it.each(['missing-witness','guard','sdk-error','all-writes-refused'] as const)('committed route never retries on %s',async mode => {
  const logger=createTestLogger(), emitInvokeEnd=vi.fn(), emitEvent=vi.fn();
  const abort=mode==='guard'?'degenerate_output':undefined;
  const invoke=vi.fn(async()=>{
    if(mode==='sdk-error') throw Error('temporary SDK error');
    return {result:{text:'',tokenUsageDelta:{input:1,output:1}},toolCallCount:2};
  });
  const fail=vi.fn(async()=>{if(mode==='all-writes-refused') throw Error('SQLITE_READONLY'); return {entryId:'failed',body:'未确认结束；没有自动重跑'};});
  const fallback=vi.fn(()=>{throw Error('SQLITE_READONLY');});
  const callbacks={getInvokeById:async()=>({status:'running',toolCallCount:2,roomUserYieldCommitted:true}),
    getOtterById:async()=>null,createInvokeEndEntry:fail,markRoomUserEndUnconfirmed:fallback,
    emitInvokeEnd,emitEvent,logger} as unknown as TurnCallbacks;
  const driver: AttemptDriver = {
    invoke,
    abort: vi.fn<AttemptDriver['abort']>(),
    getInternalAbortReason: () => abort,
    isUserAborted: () => false,
  };
  const result=await new AgentTurnOrchestrator(logger).executeTurn(input,driver,callbacks);
  expect(result).toMatchObject({invokeId:'i'});
  expect(result.endUnconfirmed).toEqual({persisted:mode!=='all-writes-refused',message:expect.stringContaining('没有自动重跑')});
  const events=emitEvent.mock.calls.map(([event])=>event);
  const endings=emitInvokeEnd.mock.calls.map(([id,status])=>[id,status]);
  if(mode==='all-writes-refused') { expect(endings).toEqual([]); expect(events).toContainEqual(expect.objectContaining({event:'turn.error'})); }
  else expect(endings).toEqual([['i','failed']]);
  expect(events).not.toContainEqual(expect.objectContaining({event:'turn.complete'}));
});
