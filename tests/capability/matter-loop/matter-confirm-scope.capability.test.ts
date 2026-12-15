// Local-only replay. This proves transport/ledger for a scripted owner, not free model behavior.
import { expect, it } from 'vitest';
import { bootCapabilityApp, type CapabilityContext } from '../helpers/boot';
import { createConversation, sendUserMessage } from '../helpers/assert-behavior';
import { RecordingGateway, speakScript, yieldScript } from '../helpers/model-visible';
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

    gw.queue([speakScript('这次只告知，不需要操作。'), returns('本轮收工')]);
    await sendUserMessage(app, conv, '仅告知');
    await completed(1);
    expect(await ledger(true)).toEqual([]);

    gw.queue([speakScript('请在待办板决定是否仅准一次验证。'), returns('只准一次验证？', true)]);
    await sendUserMessage(app, conv, '登记一条真实需要裁决的事项');
    await completed(2);
    const [m] = await ledger();
    expect(m.state).toBe('WAITING_PARTNER');
    const owner = m.ownerOtterId!;
    expect(owner).toBe(invokes()[1].otter_id);

    gw.queue([speakScript('另有独立决策：请确认测试范围。'), returns('独立决策', true)]);
    await sendUserMessage(app, conv, '请登记另一项独立待办');
    await completed(3);
    const unrelated = (await ledger()).find(entry => entry.id !== m.id)!;
    expect(unrelated.state).toBe('WAITING_PARTNER');

    gw.queue([speakScript('本次无需操作。'), returns('只告知本次结果')]);
    await sendUserMessage(app, conv, '这条信息与此前事项无关');
    await completed(4);
    expect((await ledger()).map(entry => entry.id).sort()).toEqual([m.id, unrelated.id].sort());


    gw.queue([transition({ matter_id: m.id, to: 'DONE_PENDING_CONFIRM', on_behalf_of: 'partner',
      resolution: '代搭档执行：只允许一次、完成后请我确认收尾', waiting_for: '在待办板确认收尾' }),
      speakScript(`一次验证已交付；请在待办板确认 M-${m.id.slice(0,8)} 收尾，只关闭本事项，不授权续做。`), returns('只收尾')]);
    await sendUserMessage(app, conv, '只允许一次、完成后请我确认收尾', { talkingStonePassedTo: [owner] });
    await completed(5);
    const ready = (await ledger()).find(entry => entry.id === m.id)!;
    expect(ready.state).toBe('DONE_PENDING_CONFIRM');
    const receipt = buildMatterActionBody(ready, 'confirm_close');
    expect(receipt).toContain('不授权续做、另派任务');
    const beforeDispatch = dispatches();
    const beforeRequests = gw.requests.length;
    gw.queue([
      transition({ matter_id: ready.id, to: 'CLOSED', on_behalf_of: 'partner', resolution: '代搭档执行：确认闭环' }),
      speakScript('已确认闭环，本次无需操作。'), returns('仅告知闭环结果'),
      ...(mode === 'legacy' ? [{text: '回合结束。'}] : []),
    ]);
    await sendUserMessage(app, conv, receipt, { talkingStonePassedTo: [owner] });
    await completed(6);
    expect(invokes()[5].otter_id).toBe(owner);
    const postReceiptRequests = gw.requests.slice(beforeRequests);
    expect(postReceiptRequests.length).toBeGreaterThanOrEqual(3);
    expect(postReceiptRequests.length).toBeLessThanOrEqual(mode === 'legacy' ? 4 : 3);
    expect(JSON.stringify(postReceiptRequests[0])).toContain('不授权续做、另派任务');
    // Legacy can request one more reply after yield; consume it as natural stop, not another operation.
    expect(await ledger()).toEqual([expect.objectContaining({ id: unrelated.id, state: 'WAITING_PARTNER' })]);
    expect(await ledger(true)).toEqual(expect.arrayContaining([expect.objectContaining({ id: m.id, state: 'CLOSED' }), expect.objectContaining({ id: unrelated.id, state: 'WAITING_PARTNER' })]));
    expect(await ledger(true)).toHaveLength(2);
    // An independent new decision remains allowed even when this same turn sets a different item to DPC.
    gw.queue([
      transition({ matter_id: unrelated.id, to: 'DONE_PENDING_CONFIRM', on_behalf_of: 'partner',
        resolution: '代搭档执行：该独立事项已交付，需确认收尾', waiting_for: '在待办板确认旧项' }),
      speakScript(`请在待办板确认收尾 M-${unrelated.id.slice(0, 8)}；只关闭本件，不授权续做。`),
      speakScript('另有一项独立的新决定：请只决定是否采用第二套合成参数。'),
      returns('是否采用第二套合成参数', true),
    ]);
    await sendUserMessage(app, conv, '请分别处理旧项确认和独立的新决定', { talkingStonePassedTo: [owner] });
    await completed(7);
    const afterMixed = await ledger(true);
    expect(afterMixed).toHaveLength(3);
    expect(afterMixed.find(row => row.id === unrelated.id)?.state).toBe('DONE_PENDING_CONFIRM');
    expect(afterMixed.find(row => row.id === m.id)?.state).toBe('CLOSED');
    expect(afterMixed.find(row => row.id !== m.id && row.id !== unrelated.id)).toMatchObject({
      title: '是否采用第二套合成参数', state: 'WAITING_PARTNER',
    });
    console.log(JSON.stringify({ mode, completed: invokes().length, dispatchesBefore: beforeDispatch.n, dispatchesAfter: dispatches().n, ledger: (await ledger(true)).map(x=>x.state), receiptRequests: postReceiptRequests.length, modelOrigin: gw.url }));
    expect(dispatches()).toEqual(beforeDispatch);
    // Deliberately no claim that an unscripted owner is mechanically constrained; that needs its own evaluation.
  } finally { ctx?.cleanup(); await gw.stop(); }
}, 120_000);
