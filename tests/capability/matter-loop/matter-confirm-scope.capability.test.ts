// Local-only replay. This proves transport/ledger for a scripted owner, not free model behavior.
import { expect, it } from 'vitest';
import { bootCapabilityApp, type CapabilityContext } from '../helpers/boot';
import { createConversation, sendUserMessage } from '../helpers/assert-behavior';
import { RecordingGateway, speakScript, yieldScript, type ScriptedReply } from '../helpers/model-visible';
import { buildMatterActionBody, type MatterDTO } from '@contract/web/matter-actions';

it.each(['legacy','room'] as const)('%s: real POST routes to owner, closes the original, preserves another', async mode => {
  const gw = await RecordingGateway.start();
  let ctx: CapabilityContext | undefined;
  try {
    const app = ctx = await bootCapabilityApp({ recordingGatewayUrl: gw.url, startRhiWorker: false });
    const conv = await createConversation(app, 'synthetic close receipt');
    const db = app.built.db;
    // Existing route semantics: absence is legacy; only room has a persisted row. Synthetic DB only.
    if (mode === 'legacy') db.prepare("DELETE FROM conversation_runtime_routes WHERE conversation_id=?").run(conv);
    expect(db.prepare("SELECT mode FROM conversation_runtime_routes WHERE conversation_id=?").get(conv)).toEqual(mode === 'room' ? { mode } : undefined);
    const ledger = async (all = false): Promise<MatterDTO[]> => {
      const res = await app.built.app.request(`/api/conversations/${conv}/matters${all ? '?includeClosed=1' : ''}`);
      expect(res.status).toBe(200);
      return await res.json() as MatterDTO[];
    };
    const invokes = () => db.prepare('SELECT id, otter_id, status FROM invokes WHERE conversation_id=? ORDER BY rowid').all(conv) as Array<{id:string;otter_id:string;status:string}>;
    const completed = async (n: number) => expect.poll(() => invokes().map(r => [r.status, app.built.agentGateway.isRunning(r.otter_id)]), { timeout: 20_000 }).toEqual(Array.from({length:n}, () => ['completed', false]));
    const dispatches = () => db.prepare('SELECT COUNT(*) AS n FROM dispatch_records').get() as { n: number };
    const returns = (reason: string, decision = false) => yieldScript({ to: ['user'], reason, expects_partner_decision: decision });
    const transition = (input: object) => ({ toolCalls: [{ name: 'transition_matter', input }] });

    const turnCounts: number[] = [];
    const runTurn = async (number: number, text: string, replies: ScriptedReply[], target?: string) => {
      const start = gw.requests.length;
      const before = dispatches();
      // In the legacy route ordinary yield is not a terminal signal. The room route
      // still stops at its accepted yield. Replaying text here adds no tool calls.
      expect(replies.at(-1)?.toolCalls?.map(call => call.name)).toEqual(['yield']);
      const naturalEnd: ScriptedReply = { text: '本轮自然结束。', toolCalls: [] };
      gw.queue(mode === 'legacy' ? [...replies, naturalEnd] : replies);
      await sendUserMessage(app, conv, text, target ? { talkingStonePassedTo: [target] } : undefined);
      await completed(number);
      const observed = gw.requests.slice(start);
      expect(observed).toHaveLength(replies.length + (mode === 'legacy' ? 1 : 0));
      for (const [index, request] of observed.slice(1).entries()) {
        const { messages } = request as { messages: Array<{
          role: string; content: Array<{ type: string; name?: string; id?: string; tool_use_id?: string }>;
        }> };
        const assistant = messages.at(-2);
        const result = messages.at(-1);
        expect(assistant?.role).toBe('assistant');
        const calls = assistant?.content.filter(block => block.type === 'tool_use');
        expect(calls?.map(call => call.name)).toEqual(replies[index].toolCalls?.map(call => call.name));
        expect(result?.content).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'tool_result', tool_use_id: calls?.[0]?.id }),
        ]));
      }
      expect(dispatches()).toEqual(before);
      turnCounts.push(observed.length);
      return observed;
    };

    await runTurn(1, '仅告知', [speakScript('这次只告知，不需要操作。'), returns('本轮收工')]);
    expect(await ledger(true)).toEqual([]);

    await runTurn(2, '登记一条真实需要裁决的事项', [speakScript('请在待办板决定是否仅准一次验证。'), returns('只准一次验证？', true)]);
    const [m] = await ledger();
    expect(m.state).toBe('WAITING_PARTNER');
    const owner = m.ownerOtterId!;
    expect(owner).toBe(invokes()[1].otter_id);

    await runTurn(3, '请登记另一项独立待办', [speakScript('另有独立决策：请确认测试范围。'), returns('独立决策', true)]);
    const unrelated = (await ledger()).find(entry => entry.id !== m.id)!;
    expect(unrelated.state).toBe('WAITING_PARTNER');

    await runTurn(4, '这条信息与此前事项无关', [speakScript('本次无需操作。'), returns('只告知本次结果')]);
    expect((await ledger()).map(entry => entry.id).sort()).toEqual([m.id, unrelated.id].sort());


    await runTurn(5, '只允许一次、完成后请我确认收尾', [transition({ matter_id: m.id, to: 'DONE_PENDING_CONFIRM', on_behalf_of: 'partner',
      resolution: '代搭档执行：只允许一次、完成后请我确认收尾', waiting_for: '在待办板确认收尾' }),
      speakScript(`一次验证已交付；请在待办板确认 M-${m.id.slice(0,8)} 收尾，只关闭本事项，不授权续做。`), returns('只收尾')], owner);
    const ready = (await ledger()).find(entry => entry.id === m.id)!;
    expect(ready.state).toBe('DONE_PENDING_CONFIRM');
    const receipt = buildMatterActionBody(ready, 'confirm_close');
    expect(receipt).toContain('不授权续做、另派任务');
    const beforeDispatch = dispatches();
    const postReceiptRequests = await runTurn(6, receipt, [
      transition({ matter_id: ready.id, to: 'CLOSED', on_behalf_of: 'partner', resolution: '代搭档执行：确认闭环' }),
      speakScript('已确认闭环，本次无需操作。'), returns('仅告知闭环结果'),
    ], owner);
    expect(invokes()[5].otter_id).toBe(owner);
    expect(JSON.stringify(postReceiptRequests[0])).toContain('不授权续做、另派任务');
    expect(await ledger()).toEqual([expect.objectContaining({ id: unrelated.id, state: 'WAITING_PARTNER' })]);
    expect(await ledger(true)).toEqual(expect.arrayContaining([expect.objectContaining({ id: m.id, state: 'CLOSED' }), expect.objectContaining({ id: unrelated.id, state: 'WAITING_PARTNER' })]));
    expect(await ledger(true)).toHaveLength(2);
    // An independent new decision remains allowed even when this same turn sets a different item to DPC.
    await runTurn(7, '请分别处理旧项确认和独立的新决定', [
      transition({ matter_id: unrelated.id, to: 'DONE_PENDING_CONFIRM', on_behalf_of: 'partner',
        resolution: '代搭档执行：该独立事项已交付，需确认收尾', waiting_for: '在待办板确认旧项' }),
      speakScript(`请在待办板确认收尾 M-${unrelated.id.slice(0, 8)}；只关闭本件，不授权续做。`),
      speakScript('另有一项独立的新决定：请只决定是否采用第二套合成参数。'),
      returns('是否采用第二套合成参数', true),
    ], owner);
    const afterMixed = await ledger(true);
    expect(afterMixed).toHaveLength(3);
    expect(afterMixed.find(row => row.id === unrelated.id)?.state).toBe('DONE_PENDING_CONFIRM');
    expect(afterMixed.find(row => row.id === m.id)?.state).toBe('CLOSED');
    expect(afterMixed.find(row => row.id !== m.id && row.id !== unrelated.id)).toMatchObject({
      title: '是否采用第二套合成参数', state: 'WAITING_PARTNER',
    });
    console.log(JSON.stringify({ mode, completed: invokes().length, dispatchesBefore: beforeDispatch.n, dispatchesAfter: dispatches().n, ledger: (await ledger(true)).map(x=>x.state), turnRequests: turnCounts, modelOrigin: gw.url }));
    expect(dispatches()).toEqual(beforeDispatch);
    // Deliberately no claim that an unscripted owner is mechanically constrained; that needs its own evaluation.
  } finally { ctx?.cleanup(); await gw.stop(); }
}, 120_000);
