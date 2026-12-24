import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../../helpers/db';
import { createTestLogger } from '../../../helpers/logger';
import { initRepositories } from '../../../../src/bootstrap/repositories';
import { buildOtterToolClient } from '../../../../src/bootstrap/clients';
import { createTools } from '@interface-adapters/agent-runtime/tools/tool-factory';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import { SendEntry } from '@usecases/conversation/send-entry';
import type { ToolContext } from '@usecases/ports/agent-tools';

vi.setConfig({ testTimeout: 20_000 });

const handoff = { to: ['user'] };
const approvalCardWithResidual = [
  '```html-card title="PR 9001 决策"',
  '<div>无残留</div>',
  '<button onclick="grant()">授权</button>',
  "<script>function grant() { otterCard.submit({ summary: '9001合入' }); }</script>",
  '```',
].join('\n');


// eslint-disable-next-line max-lines-per-function
describe('yield：只指定收件人，等待态由待办承载', () => {
  let db: Database.Database;
  let repos: ReturnType<typeof initRepositories>;
  let sendEntry: SendEntry;
  const events: unknown[] = [];
  const dispatched: string[] = [];

  beforeEach(() => {
    events.length = 0;
    dispatched.length = 0;
    db = createTestDb();
    const logger = createTestLogger();
    repos = initRepositories(db, logger);
    const now = new Date().toISOString();
    db.prepare("INSERT INTO otters (id, name, type, status, created_at) VALUES ('big', '大獭', 'big', 'active', ?), ('small', '小獭', 'small', 'active', ?), ('night-reviewer', '夜审獭', 'night-reviewer', 'active', ?)").run(now, now, now);
    db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('conv', '一则答疑', 'active', ?, ?)").run(now, now);
    sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  });

  afterEach(() => db.close());

  async function turn(otterId = 'big', metadata?: Record<string, unknown>, externalRestricted = false) {
    const { invoke } = await sendEntry.createInvoke({ conversationId: 'conv', otterId, metadata });
    const client = buildOtterToolClient({ sendEntry } as never);
    client.otter.getById = id => repos.otter.getById(id);
    client.conversation.participant.getActive = async () => [{
      conversationId: 'conv', otterId: 'small', otterName: '小獭', status: 'active',
    }, { conversationId: 'conv', otterId: 'big', otterName: '大獭', status: 'active' }] as never;
    client.resource.list = async () => [];
    client.dispatch.markDispatched = async input => { dispatched.push(input.otterId); };
    const ctx = {
      client, otterId, otterType: otterId, conversationId: 'conv', currentInvokeId: invoke.id,
      currentMessageId: 'trigger', speakBodiesThisTurn: [], externalRestricted,
      matterRepo: repos.matter, emitEvent: (event: unknown) => events.push(event),
    } as ToolContext;
    const tools = createTools(ctx);
    return {
      invokeId: invoke.id,
      finish: () => sendEntry.completeYieldedInvoke({ conversationId: 'conv', invokeId: invoke.id, otterId }, otterId),
      ctx, yieldParameters: tools.find(t => t.name === 'yield')!.parameters as { properties?: Record<string, unknown> },
      description: tools.find(t => t.name === 'yield')!.description,
      speak: (body: string) => tools.find(t => t.name === 'speak')!.execute('s', { body }),
      end: (params: Record<string, unknown>, signal?: AbortSignal) => tools.find(t => t.name === 'yield')!.execute('y', params, signal),
    };
  }

  async function status() {
    return (await repos.conversation.listConversationsWithMeta('user')).items[0]!.activityStatus;
  }

  async function reply(body = '那另一项呢？') {
    return sendEntry.sendUserEntry({ conversationId: 'conv', senderId: 'user', body });
  }

  it('交回搭档：交棒时不写结束条目，停手才写，不标记需要动作，下一条真实消息可入账', async () => {
    await reply('这是什么格式？');
    const round = await turn();
    await round.speak('这是普通文本，不需要操作。');
    expect(await status()).toBe('processing');
    // 只保留 to：outcome 已移除，空目标没有收件人
    expect((await round.end({ to: ['user'], outcome: 'close' })).content[0].text).toContain('outcome 参数已移除');
    expect((await round.end({ to: [] })).content[0].text).toContain('獭间交棒须给实际收件人');
    expect((await round.end(handoff)).terminate).toBeUndefined();
    const entries = await sendEntry.getEntries('conv');
    expect(entries.some(e => e.entryType === 'invoke_end')).toBe(false);
    expect(entries.filter(e => e.entryType === 'yield').map(e => e.yieldTargets)).toEqual([['user']]);
    expect(events[0]).not.toHaveProperty('data.invokeEndEntryId');
    expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status: 'running', endedAt: null });
    expect(await status()).toBe('processing');
    expect(await round.finish()).toMatchObject({ invokeId: round.invokeId, yieldTargets: null, metadata: null });
    expect(await round.finish()).toBeNull();
    expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status: 'completed' });
    expect(dispatched).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ event: 'entry.yield', data: expect.objectContaining({ entryId: entries.filter(e => e.entryType === 'yield')[0]!.id, yieldTargets: ['user'] }) })]);
    expect(await status()).toBe('idle');
    await reply();
    expect((await sendEntry.getEntries('conv', { entryType: 'user' })).map(e => e.body)).toContain('那另一项呢？');
    expect(await status()).toBe('idle');
  });

  it('交回搭档不要求 reason；要人动手靠待办而非参数语义', async () => {
    const round = await turn();
    await round.speak('请确认要导出哪一个日期。');
    expect((await round.end(handoff)).terminate).toBeUndefined();
    await round.finish();
    // 未登记待办 → 列表回到 idle，这是「等待中只由待办驱动」的显式代价
    expect(await status()).toBe('idle');
    const second = await turn();
    await second.speak('请确认要导出哪一个日期。');
    expect((await second.end({ to: ['user'], expects_partner_decision: true, reason: '请给出日期' })).terminate).toBeUndefined();
    await second.finish();
    expect(await status()).toBe('awaiting_user');
    await reply('回复：今天。');
    expect(await status()).toBe('awaiting_user'); // 普通回复不解除 L2，需事项迁移
  });

  it('L2 与无关回复/答疑独立，旧卡不必重发，由事项迁移解除', async () => {
    const first = await turn();
    await first.speak('PR #9001 可以合入。\n' + approvalCardWithResidual);
    expect((await first.end({ to: ['user'], expects_partner_decision: true, reason: '决定是否授权合入' })).terminate).toBeUndefined();
    const [matter] = await repos.matter.findByConversation('conv');
    expect(matter).toMatchObject({ state: 'WAITING_PARTNER' });
    expect(await status()).toBe('processing');
    await first.finish();
    expect(await status()).toBe('awaiting_user');

    await reply();
    expect(await status()).toBe('awaiting_user');
    const answer = await turn();
    expect(await status()).toBe('processing');
    await answer.speak('PR #9001 改的是导出格式；其它列不变。');
    expect((await answer.end(handoff)).terminate).toBeUndefined();
    await answer.finish();
    expect(await status()).toBe('awaiting_user');
    expect(await repos.matter.findByConversation('conv')).toHaveLength(1);

    const transition = new TransitionMatter(repos.matter);
    await transition.execute({ matterId: matter!.id, conversationId: 'conv', actor: 'partner', to: 'DONE_PENDING_CONFIRM', resolution: '同意。' });
    expect(await status()).toBe('awaiting_user');
    await transition.execute({ matterId: matter!.id, conversationId: 'conv', actor: 'partner', to: 'CLOSED', resolution: '确认闭环。' });
    expect(await status()).toBe('idle');
  });

  it('同一 invoke 紧邻重复交同一棒只落一次；新 invoke 不开 speak 也可直接交棒', async () => {
    const round = await turn();
    await round.speak('当前步骤已处理。');
    expect((await round.end(handoff)).isError).toBeFalsy();
    // 无任何新 entry 间隔、目标相同的重复交棒被幂等拒绝
    expect((await round.end(handoff)).isError).toBe(true);
    expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status: 'running', talkingStonePassedTo: ['user'] });
    await round.finish();

    const next = await turn();
    // 新 invoke 完全不调用 speak，直接 yield 仍正常提交
    expect((await next.end(handoff)).isError).toBeFalsy();
    expect(await sendEntry.getEntries('conv', { entryType: 'yield' })).toHaveLength(2);
  });

  it('收件人已离场仍拒绝交棒', async () => {
    const round = await turn();
    round.ctx.client.conversation.participant.getActive = async () => [];
    await round.speak('尝试交给已离场者。');
    expect((await round.end({ to: ['小獭'] })).content[0].text).toContain('行动权目标不在场：小獭');
    expect(await sendEntry.getEntries('conv', { entryType: 'yield' })).toEqual([]);
  });

  it('SDK 已取消但 SQLite 尚未落中断时，交回不抢写成功终态', async () => {
    const round = await turn();
    await round.speak('刚完成一段答复。');
    expect((await round.end(handoff, AbortSignal.abort())).isError).toBe(true);
    expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status: 'running' });
    expect(await sendEntry.getEntries('conv', { entryType: 'invoke_end' })).toEqual([]);
    expect(events).toEqual([]);
  });

  it.each(['failed', 'aborted'] as const)('自然收尾后迟到的 %s 不新写也不改终态', async (status) => {
    const round = await turn();
    await round.speak('答复已经交付。');
    expect((await round.end(handoff)).terminate).toBeUndefined();
    await round.finish();
    const before = await sendEntry.getEntries('conv', { entryType: 'invoke_end' });
    expect(await sendEntry.createInvokeEndEntry({ conversationId: 'conv', invokeId: round.invokeId, otterId: 'big', status }, ['small'])).toBeNull();
    const after = await sendEntry.getEntries('conv', { entryType: 'invoke_end' });
    expect(after.map(e => e.id)).toEqual(before.map(e => e.id));
    expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status: 'completed', talkingStonePassedTo: ['user'] });
  });

  it.each(['failed', 'aborted'] as const)('旧 %s 终态不被交回覆写', async (status) => {
    const round = await turn();
    await round.speak('这一轮未正常结束。');
    await sendEntry.createInvokeEndEntry({ conversationId: 'conv', invokeId: round.invokeId, otterId: 'big', status });
    // 即使后到的发言本身尚无后继终结条目，状态仍不可改成成功。
    await round.speak('迟到的输出。');
    expect((await round.end(handoff)).isError).toBe(true);
    expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status });
    expect(await sendEntry.getEntries('conv', { entryType: 'invoke_end' })).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('跨轮旧发言 ID 不阻断交棒尝试；交棒插入失败时回滚路由，且无事件', async () => {
    const old = await turn();
    await old.speak('早先那轮的发言。');
    const round = await turn();
    round.ctx.lastSpeakMessageId = old.ctx.lastSpeakMessageId;
    db.exec(`CREATE TEMP TRIGGER reject_yield BEFORE INSERT ON entries WHEN NEW.entry_type = 'yield'
      BEGIN SELECT RAISE(ABORT, '故意拒绝交棒条目'); END;`);
    expect((await round.end(handoff)).content[0].text).toContain('故意拒绝交棒条目');
    expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status: 'running', endedAt: null });
    expect(await sendEntry.getEntries('conv', { entryType: 'invoke_end' })).toEqual([]);
    expect(events).toEqual([]);
  });

  it('小獭、已分配检视者仍须回传；受限档不暴露、不接受新协议', async () => {
    const small = await turn('small');
    const big = await turn();
    expect(big.yieldParameters.properties).not.toHaveProperty('outcome');
    expect(big.yieldParameters.properties).toHaveProperty('expects_partner_decision');
    expect(small.yieldParameters.properties).not.toHaveProperty('outcome');
    expect(small.yieldParameters.properties?.to).toMatchObject({ minItems: 1 });
    expect(small.description).not.toContain('outcome');
    await big.speak('普通问题已答。');
    expect((await big.end(handoff)).terminate).toBeUndefined();
    const reviewer = await turn('big', { assignmentRole: 'reviewer' });
    // 小獭专用 outcome 白名单消失后，交回搭档就是普通交回
    await small.speak('子任务结果。');
    expect((await small.end(handoff)).terminate).toBeUndefined();
    await reviewer.speak('检视或子任务结果。');
    expect((await reviewer.end(handoff)).terminate).toBeUndefined();
    const selfRoute = await turn('small');
    await selfRoute.speak('需要继续派给自己。');
    expect((await selfRoute.end({ to: ['小獭'] })).terminate).toBeUndefined(); // 自续仍是真路由

    const external = await turn('big', { externalProfile: 'restricted' }, true);
    const night = await turn('night-reviewer');
    for (const round of [external, night]) {
      expect(round.yieldParameters.properties).not.toHaveProperty('outcome');
      expect(round.yieldParameters.properties).not.toHaveProperty('expects_partner_decision');
      await round.speak('受限档输出。');
      expect((await round.end({ to: ['user'], expects_partner_decision: true })).content[0].text).toContain('不在本对话边界内');
      expect((await round.end({ to: ['user'], assignmentRole: 'reviewer' })).content[0].text).toContain('不在本对话边界内');
      expect((await round.end({ to: ['user'] })).terminate).toBeUndefined();
    }
    for (const round of [small, big, reviewer, selfRoute, external, night]) expect(await round.finish()).not.toBeNull();
    expect(await status()).toBe('idle');
  });

  it('F20261223ydesc：小獭档/受限档描述为直白收尾序列，完整档保持双模式语义不变', async () => {
    const small = await turn('small');
    // 小獭档：yield 只负责路由交棒、不强制先 speak；否定式「不终结回合」概念移除
    expect(small.description).toContain('只负责路由交棒，不强制先 speak');
    expect(small.description).toContain('交棒后还有事就继续做');
    expect(small.description).not.toContain('yield 不终结回合');

    const external = await turn('big', { externalProfile: 'restricted' }, true);
    expect(external.description).toContain('只负责路由交棒，不强制先 speak');
    expect(external.description).toContain('交棒后还有事就继续做');
    expect(external.description).not.toContain('yield 不终结回合');

    const big = await turn('big');
    // 完整档不动：双模式语义原样保留（旗舰模型实测可驾驭）
    expect(big.description).toContain('默认不终结回合');
  });

  it('同一 invoke 并发同目标交棒只落账一次（无 speak 亦幂等）', async () => {
    const round = await turn();
    const results = await Promise.all([round.end({ to: ['小獭'] }), round.end({ to: ['小獭'] })]);
    expect(results.filter(r => !r.isError)).toHaveLength(1);
    const entries = await sendEntry.getEntries('conv', { entryType: 'yield' });
    expect(entries).toHaveLength(1);
    expect(entries[0].yieldTargets).toEqual(['small']);
  });

  it('未 speak 的 queue 交棒把 reason 落入持久化 metadata 供接收方读取', async () => {
    const round = await turn();
    const result = await round.end({ to: ['小獭'], reason: '请接着核对结果' });
    expect(result.isError).toBeFalsy();
    const [entry] = await sendEntry.getEntries('conv', { entryType: 'yield' });
    expect(entry.metadata?.yieldReason).toBe('请接着核对结果');
  });

  it('同一目标集合仅换排列的紧邻重复交棒命中同一幂等键被拒绝', async () => {
    const round = await turn();
    expect((await round.end({ to: ['user', '小獭'] })).isError).toBeFalsy();
    expect((await round.end({ to: ['小獭', 'user'] })).isError).toBe(true);
    expect(await sendEntry.getEntries('conv', { entryType: 'yield' })).toHaveLength(1);
  });

  it('合入卡只绑定一次：同 speak 后另一件 L2 事项不串绑旧 PR 且不误报未绑定', async () => {
    const url = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
    const cardBody = `请拍板合入 ${url}\n\n` +
      '```html-card title="合入"\n<div>按钮</div><script>otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } });</script>\n```';
    const round = await turn();
    round.ctx.turnPrUrls = { strong: [url], weak: [], registered: [url] };
    await round.speak(cardBody);
    expect((await round.end({ to: ['user'], expects_partner_decision: true, reason: '2128合入' })).isError).toBeFalsy();
    // 不再 speak，就另一件完全无关的 L2 事项请求拍板
    expect((await round.end({ to: ['user'], expects_partner_decision: true, reason: '请决定报告日期' })).isError).toBeFalsy();

    const matters = await repos.matter.findByConversation('conv');
    expect(matters).toHaveLength(2);
    const mergeMatter = matters.find(m => m.title === '2128合入');
    const dateMatter = matters.find(m => m.title === '请决定报告日期');
    expect(mergeMatter?.mergeTarget).toMatchObject({ number: 2128 });
    expect(dateMatter?.mergeTarget ?? null).toBeNull();
  });

  it('合入卡并发两条 L2：仅一条绑定该卡，另一条不串绑且正常落账', async () => {
    const url = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
    const cardBody = `请拍板合入 ${url}\n\n` +
      '```html-card title="合入"\n<div>按钮</div><script>otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } });</script>\n```';
    const round = await turn();
    round.ctx.turnPrUrls = { strong: [url], weak: [], registered: [url] };
    await round.speak(cardBody);
    const results = await Promise.all([
      round.end({ to: ['user'], expects_partner_decision: true, reason: '2128合入' }),
      round.end({ to: ['user'], expects_partner_decision: true, reason: '请决定报告日期' }),
    ]);
    expect(results.every(r => !r.isError)).toBe(true);
    const matters = await repos.matter.findByConversation('conv');
    expect(matters).toHaveLength(2);
    expect(matters.filter(m => m.mergeTarget?.number === 2128)).toHaveLength(1);
    expect(matters.find(m => m.title === '请决定报告日期')?.mergeTarget ?? null).toBeNull();
  });

  it('合入卡乱序登记①：卡合入事项卡在 markDispatched 时无关 L2 先落库，无关事项不抢走卡片绑定', async () => {
    const url = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
    const cardBody = `请拍板合入 ${url}\n\n` +
      '```html-card title="合入"\n<div>按钮</div><script>otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } });</script>\n```';
    const round = await turn();
    round.ctx.turnPrUrls = { strong: [url], weak: [], registered: [url] };
    await round.speak(cardBody);
    let resume!: () => void;
    let markLedgerEntered!: () => void;
    const gate = new Promise<void>(r => { resume = r; });
    const ledgerEntered = new Promise<void>(r => { markLedgerEntered = r; });
    const origMarkDispatched = round.ctx.client.dispatch.markDispatched.bind(round.ctx.client.dispatch);
    round.ctx.client.dispatch.markDispatched = async (input) => {
      markLedgerEntered();
      await gate;
      return origMarkDispatched(input);
    };
    const merge = round.end({ to: ['user', '小獭'], expects_partner_decision: true, reason: '2128合入' });
    try {
      await ledgerEntered;
      const unrelated = await round.end({ to: ['user'], expects_partner_decision: true, reason: '请决定报告日期' });
      expect(unrelated.isError).toBeFalsy();
      expect(String(unrelated.content[0].text)).not.toContain('merge_target=未绑定');
    } finally {
      resume();
      round.ctx.client.dispatch.markDispatched = origMarkDispatched;
    }
    expect((await merge).isError).toBeFalsy();
    const matters = await repos.matter.findByConversation('conv');
    expect(matters).toHaveLength(2);
    expect(matters.find(m => m.title === '2128合入')?.mergeTarget).toMatchObject({ number: 2128 });
    expect(matters.find(m => m.title === '请决定报告日期')?.mergeTarget ?? null).toBeNull();
  });

  it('合入卡乱序登记②：两条均为 user-only 时无关事项先完成交棒与登记，仍由指向 PR 的交棒绑定卡片', async () => {
    const url = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
    const cardBody = `请拍板合入 ${url}\n\n` +
      '```html-card title="合入"\n<div>按钮</div><script>otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } });</script>\n```';
    const round = await turn();
    round.ctx.turnPrUrls = { strong: [url], weak: [], registered: [url] };
    await round.speak(cardBody);
    let resume!: () => void;
    let markActiveEntered!: () => void;
    const gate = new Promise<void>(r => { resume = r; });
    const activeEntered = new Promise<void>(r => { markActiveEntered = r; });
    const origGetActive = round.ctx.client.conversation.participant.getActive.bind(round.ctx.client.conversation.participant);
    let holdNext = false;
    round.ctx.client.conversation.participant.getActive = async (conversationId: string) => {
      if (holdNext) {
        markActiveEntered();
        await gate;
      }
      return origGetActive(conversationId);
    };
    holdNext = true;
    const merge = round.end({ to: ['user'], expects_partner_decision: true, reason: '2128合入' });
    await activeEntered;
    holdNext = false;
    try {
      const unrelated = await round.end({ to: ['user'], expects_partner_decision: true, reason: '请决定报告日期' });
      expect(unrelated.isError).toBeFalsy();
    } finally {
      resume();
      round.ctx.client.conversation.participant.getActive = origGetActive;
    }
    expect((await merge).isError).toBeFalsy();
    const matters = await repos.matter.findByConversation('conv');
    expect(matters).toHaveLength(2);
    expect(matters.find(m => m.title === '2128合入')?.mergeTarget).toMatchObject({ number: 2128 });
    expect(matters.find(m => m.title === '请决定报告日期')?.mergeTarget ?? null).toBeNull();
  });

  it('合入卡归属收紧：无关 URL 编号（21280）与非合入语义的编号事项不抢卡，即使无关事项先登记', async () => {
    const url = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
    const cardBody = `请拍板合入 ${url}\n\n` +
      '```html-card title="合入"\n<div>按钮</div><script>otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } });</script>\n```';
    for (const unrelatedReason of [
      '请拍板合入 https://github.com/chenlaicai/otter-buddy/pull/21280',
      '请决定工单 #2128 的报告日期',
    ]) {
      const round = await turn();
      round.ctx.turnPrUrls = { strong: [url], weak: [], registered: [url] };
      await round.speak(cardBody);
      const beforeCount = (await repos.matter.findByConversation('conv')).length;
      const unrelated = await round.end({ to: ['user'], expects_partner_decision: true, reason: unrelatedReason });
      expect(unrelated.isError).toBeFalsy();
      expect(String(unrelated.content[0].text)).not.toContain('merge_target=未绑定');
      expect((await round.end({ to: ['user'], expects_partner_decision: true, reason: '2128合入' })).isError).toBeFalsy();
      const created = (await repos.matter.findByConversation('conv')).slice(beforeCount);
      expect(created).toHaveLength(2);
      expect(created.find(m => m.title === unrelatedReason)?.mergeTarget ?? null).toBeNull();
      expect(created.find(m => m.title === '2128合入')?.mergeTarget).toMatchObject({ number: 2128 });
    }
  });

  it('合入卡归属支持常见合入表达：完整同号 URL、合入带编号、编号紧邻合入均绑定正确 PR', async () => {
    const url = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
    const cardBody = `请拍板合入 ${url}\n\n` +
      '```html-card title="合入"\n<div>按钮</div><script>otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } });</script>\n```';
    for (const reason of [
      `请拍板合入 ${url}`,
      '请拍板合入 #2128',
      '合入 PR #2128',
      'PR #2128 合入',
      '2128 合入',
    ]) {
      const round = await turn();
      round.ctx.turnPrUrls = { strong: [url], weak: [], registered: [url] };
      await round.speak(cardBody);
      const beforeCount = (await repos.matter.findByConversation('conv')).length;
      expect((await round.end({ to: ['user'], expects_partner_decision: true, reason })).isError).toBeFalsy();
      const created = (await repos.matter.findByConversation('conv')).slice(beforeCount);
      expect(created).toHaveLength(1);
      expect(created[0]?.mergeTarget).toMatchObject({ number: 2128 });
    }
  });

  it('合入卡无歧义归属：reason 同时引用多个不同 PR 时视为歧义不自动绑定，且不消耗卡片供后续明确合入事项绑定', async () => {
    const url = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
    const cardBody = `请拍板合入 ${url}\n\n` +
      '```html-card title="合入"\n<div>按钮</div><script>otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } });</script>\n```';
    for (const ambiguousReason of [
      '合入 https://github.com/chenlaicai/otter-buddy/pull/21280；参考 https://github.com/chenlaicai/otter-buddy/pull/2128',
      '请决定是否暂不合入 #2128，等回归结果',
      '请合入 #2128 还是 #2225',
    ]) {
      const round = await turn();
      round.ctx.turnPrUrls = { strong: [url], weak: [], registered: [url] };
      await round.speak(cardBody);
      const beforeCount = (await repos.matter.findByConversation('conv')).length;
      // 无关/歧义事项乱序先登记
      const other = await round.end({ to: ['user'], expects_partner_decision: true, reason: ambiguousReason });
      expect(other.isError).toBeFalsy();
      expect((await round.end({ to: ['user'], expects_partner_decision: true, reason: '2128合入' })).isError).toBeFalsy();
      const created = (await repos.matter.findByConversation('conv')).slice(beforeCount);
      expect(created).toHaveLength(2);
      expect(created.find(m => m.title === ambiguousReason)?.mergeTarget ?? null).toBeNull();
      expect(created.find(m => m.title === '2128合入')?.mergeTarget).toMatchObject({ number: 2128 });
    }
  });

  it('合入卡事项写库失败时释放占位：同一 speak 后续重呈仍可正常绑定', async () => {
    const url = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
    const cardBody = `请拍板合入 ${url}\n\n` +
      '```html-card title="合入"\n<div>按钮</div><script>otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } });</script>\n```';
    const round = await turn();
    round.ctx.turnPrUrls = { strong: [url], weak: [], registered: [url] };
    await round.speak(cardBody);
    const repoAny = repos.matter as unknown as { create: (...args: unknown[]) => Promise<unknown> };
    const origCreate = repoAny.create.bind(repos.matter);
    let failNext = true;
    repoAny.create = async (...args: unknown[]) => {
      if (failNext) { failNext = false; throw new Error('injected matter write failure'); }
      return origCreate(...args);
    };
    try {
      const first = await round.end({ to: ['user'], expects_partner_decision: true, reason: '2128合入-首次' });
      expect(first.isError).toBeFalsy();
      expect(String(first.content[0].text)).toContain('登记失败');
      expect(await repos.matter.findByConversation('conv')).toHaveLength(0);

      const second = await round.end({ to: ['user'], expects_partner_decision: true, reason: '2128合入-重试' });
      expect(second.isError).toBeFalsy();
      const matters = await repos.matter.findByConversation('conv');
      expect(matters).toHaveLength(1);
      expect(matters[0]?.mergeTarget).toMatchObject({ number: 2128 });
    } finally {
      repoAny.create = origCreate;
    }
  });

});
