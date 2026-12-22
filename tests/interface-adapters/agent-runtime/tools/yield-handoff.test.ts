import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../../helpers/db';
import { createTestLogger } from '../../../helpers/logger';
import { initRepositories } from '../../../../src/bootstrap/repositories';
import { buildOtterToolClient } from '../../../../src/bootstrap/clients';
import { createTools } from '@interface-adapters/agent-runtime/tools/tool-factory';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import { DispatchChainEngine } from '@usecases/conversation/dispatch-chain-engine';
import { checkOrchestrationGuard } from '@usecases/conversation/dispatch-guard';
import { QueryOtter } from '@usecases/otter/query-otter';
import { SendEntry } from '@usecases/conversation/send-entry';
import type { ToolContext } from '@usecases/ports/agent-tools';

vi.setConfig({ testTimeout: 20_000 });

const handoff = { to: ['user'] };
const approvalCard = [
  '```html-card title="PR 9001 决策"',
  '<button onclick="grant()">授权</button>',
  "<script>function grant() { otterCard.submit({ summary: '9001合入' }); }</script>",
  '```',
].join('\n');
const approvalCardWithResidual = approvalCard.replace('<button', '<div>无残留</div>\n<button');

// eslint-disable-next-line max-lines-per-function -- 一个 describe 覆盖交回/派工/L2/闸/竞态全链路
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
      matterRepo: repos.matter, emitEvent: (event: unknown) => events.push(event), reviewClosureChecker: async () => null,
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

  it('新呈递：缺卡被拒、缺残留被拒、卡齐但未打 L2 标被拒', async () => {
    const round = await turn();
    await round.speak('PR #9001 检视完成。');
    await round.speak('可以合入了。');
    expect((await round.end(handoff)).content[0].text).toContain('缺少带授权按钮');
    await round.speak(approvalCard);
    expect((await round.end(handoff)).content[0].text).toContain('没有交代');
    await round.speak(approvalCardWithResidual);
    expect((await round.end(handoff)).content[0].text).toContain('必须打 L2 标');
    expect(events).toEqual([]);
    expect(await status()).toBe('processing');
    expect((await round.end({ to: ['user'], expects_partner_decision: true, reason: '请按卡授权合入。' })).terminate).toBeUndefined();
    await round.finish();
    expect(await status()).toBe('awaiting_user');
  });

  it('交回搭档仍检查当前回合 PR URL 与产物登记', async () => {
    const round = await turn();
    await round.speak('提交供核对：\n\nhttps://github.com/example/project/pull/9001');
    expect((await round.end(handoff)).content[0].text).toContain('产物台账无对应 pr 登记');
    expect(await status()).toBe('processing');
    round.ctx.client.resource.list = async () => [{ url: 'https://github.com/example/project/pull/9001' }] as never;
    expect((await round.end(handoff)).terminate).toBeUndefined();
  });

  it('接纳复用同一 invoke 时，新的发言可收尾，已提交的真实链路仍只派一次', async () => {
    const logger = createTestLogger();
    const engine = new DispatchChainEngine({ conversationRepo: repos.conversation, queryOtter: new QueryOtter(repos.otter), logger, entryRepo: repos.entry, invokeRepo: repos.invoke });
    const hops: string[] = [];
    await engine.executeChain({ conversationId: 'conv', initialTargets: ['big'], senderId: 'user', userMessageContent: '先把检查派出去。', invokeFn: async ({ otterId, onYieldCommitted }) => {
      hops.push(otterId);
      if (otterId !== 'big') return { messageId: 'fixture-recipient' };
      const round = await turn(otterId);
      round.ctx.onYieldCommitted = entryId => onYieldCommitted(entryId, round.invokeId);
      await round.speak('当前步骤已处理。');
      const oldSpeak = round.ctx.lastSpeakMessageId;
      expect((await round.end({ to: ['小獭'], assignmentRole: 'reviewer' })).terminate).toBeUndefined();
      round.ctx.lastSpeakMessageId = oldSpeak;
      expect((await round.end(handoff)).isError).toBe(true);
      await round.speak('续轮答疑已结束。');
      const results = await Promise.all([round.end(handoff), round.end(handoff)]);
      expect(results.filter(r => !r.isError)).toHaveLength(1);
      expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status: 'running', talkingStonePassedTo: ['user'] });
      await round.finish();
      return { messageId: round.invokeId };
    } });
    expect(hops).toEqual(['big', 'small']);
    expect(dispatched).toEqual(['small']);
    expect((await sendEntry.getEntries('conv', { entryType: 'yield' })).map(e => e.yieldTargets)).toEqual([['user'], ['small']]);
    expect(events.map(e => (e as { event: string }).event)).toEqual(['entry.yield', 'entry.yield']);
    expect(await status()).toBe('idle');
  });

  it('按持久交棒目标 ID 清票，已提交但接收方未开工时不再误报', async () => {
    const round = await turn();
    round.ctx.pendingDispatches = new Map([['small', '小獭']]);
    await round.speak('请小獭处理。');
    expect((await round.end({ to: ['小獭'] })).isError).not.toBe(true);
    expect(await sendEntry.getEntries('conv', { entryType: 'yield' })).toEqual([
      expect.objectContaining({ invokeId: round.invokeId, yieldTargets: ['small'] }),
    ]);
    expect((await sendEntry.getEntries('conv', { entryType: 'invoke_start' })).map(e => e.invokeId)).toEqual([round.invokeId]);
    expect(checkOrchestrationGuard(round.ctx, 'bash')).toBeNull();
  });

  it('部分交棒只清已提交对象，编排守卫仍点名真正漏派者', async () => {
    const round = await turn();
    round.ctx.pendingDispatches = new Map([['small', '小獭'], ['night-reviewer', '夜审獭']]);
    await round.speak('先派小獭。');
    expect((await round.end({ to: ['小獭'] })).isError).not.toBe(true);
    expect(checkOrchestrationGuard(round.ctx, 'bash')).toContain('还有 1 只小獭未获行动权：夜审獭。');
  });

  it.each(['invoke', 'conversation'] as const)('已提交的迟到回执不清不同 %s 的票（复用同一 Map）', async scope => {
    const round = await turn();
    const pending = new Map([['small', '小獭']]);
    round.ctx.pendingDispatches = pending;
    await round.speak('原轮先交棒。');
    const entries = round.ctx.client.conversation.entry;
    const createYieldEntry = entries.createYieldEntry;
    let markCommitted!: () => void;
    let release!: () => void;
    const committed = new Promise<void>(resolve => { markCommitted = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    entries.createYieldEntry = async (...args) => {
      const result = await createYieldEntry(...args);
      markCommitted();
      await released;
      return result;
    };
    const late = round.end({ to: ['小獭'] });
    await Promise.race([committed, late.then(() => { throw new Error('回执未在提交后挂起'); })]);
    Object.assign(round.ctx, scope === 'invoke' ? { currentInvokeId: 'new-turn' } : { conversationId: 'other-conv' });
    pending.clear();
    pending.set('small', '小獭');
    release();
    expect((await late).isError).not.toBe(true);
    expect(checkOrchestrationGuard(round.ctx, 'bash')).toContain('还有 1 只小獭未获行动权：小獭。');
  });

  it('提交被明确拒绝时保留待派提醒；既未写交棒也未触发附属动作', async () => {
    const round = await turn();
    round.ctx.pendingDispatches = new Map([['small', '小獭']]);
    await round.speak('尝试交棒。');
    expect((await round.end({ to: ['小獭'] }, AbortSignal.abort())).content[0].text).toContain('交棒未提交');
    expect(await sendEntry.getEntries('conv', { entryType: 'yield' })).toEqual([]);
    expect(dispatched).toEqual([]);
    expect(events).toEqual([]);
    expect(checkOrchestrationGuard(round.ctx, 'bash')).toContain('还有 1 只小獭未获行动权：小獭。');
  });

  it('收件人已离场仍拒绝交棒，并保留原待派票', async () => {
    const round = await turn();
    round.ctx.pendingDispatches = new Map([['small', '小獭']]);
    round.ctx.client.conversation.participant.getActive = async () => [];
    await round.speak('尝试交给已离场者。');
    expect((await round.end({ to: ['小獭'] })).content[0].text).toContain('行动权目标不在场：小獭');
    expect(await sendEntry.getEntries('conv', { entryType: 'yield' })).toEqual([]);
    expect(checkOrchestrationGuard(round.ctx, 'bash')).toContain('还有 1 只小獭未获行动权：小獭。');
  });

  it('在附属回调前清票，回调抛错仍认可已提交交棒', async () => {
    const round = await turn();
    round.ctx.pendingDispatches = new Map([['small', '小獭']]);
    const warnings: Array<string | null> = [];
    round.ctx.onYieldCommitted = () => {
      warnings.push(checkOrchestrationGuard(round.ctx, 'bash'));
      throw new Error('附属回调故意失败');
    };
    await round.speak('交棒已提交才尝试回调。');
    expect((await round.end({ to: ['小獭'] })).content[0].text).toContain('交棒成功');
    expect(await sendEntry.getEntries('conv', { entryType: 'yield' })).toEqual([
      expect.objectContaining({ invokeId: round.invokeId, yieldTargets: ['small'] }),
    ]);
    expect(warnings).toEqual([null]);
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

  it('无本轮发言或发言归属不符拒绝；交棒插入失败时回滚路由，且无事件', async () => {
    const old = await turn();
    await old.speak('早先那轮的发言。');
    const round = await turn();
    expect((await round.end(handoff)).isError).toBe(true);
    round.ctx.lastSpeakMessageId = old.ctx.lastSpeakMessageId;
    expect((await round.end(handoff)).isError).toBe(true);
    await round.speak('当前轮次已发言。');
    db.exec(`CREATE TEMP TRIGGER reject_yield BEFORE INSERT ON entries WHEN NEW.entry_type = 'yield'
      BEGIN SELECT RAISE(ABORT, '故意拒绝交棒条目'); END;`);
    expect((await round.end(handoff)).content[0].text).toContain('故意拒绝交棒条目');
    expect(await repos.invoke.getInvokeById(round.invokeId)).toMatchObject({ status: 'running', endedAt: null });
    expect(await sendEntry.getEntries('conv', { entryType: 'invoke_end' })).toEqual([]);
    expect(events).toEqual([]);
  });

  it('受限档呈递 PR：跳过「必须打 L2 标」（档位没有该参数，防死锁），卡与残留仍必须齐', async () => {
    const external = await turn('big', { externalProfile: 'restricted' }, true);
    external.ctx.client.resource.list = async () => [{ url: 'https://github.com/example/project/pull/9002' }] as never;
    await external.speak('PR #9002 检视完成，可以合入了。\n' + approvalCardWithResidual);
    expect((await external.end(handoff)).terminate).toBeUndefined();
    // 受限档不暴露 expects_partner_decision，因此也不会登记待办——列表状态由未读层负责
    expect(await repos.matter.findByConversation('conv')).toHaveLength(0);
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

  it('F20261222ydesc：小獭档/受限档描述为直白收尾序列，完整档保持双模式语义不变', async () => {
    const small = await turn('small');
    // 小獭档：指令序列直白呈现（speak→yield→停），否定式「不终结回合」概念移除，双模式能力以正向表述保留
    expect(small.description).toContain('先 speak 说结论，再 yield 指定接球方，然后停止调用任何工具即结束');
    expect(small.description).toContain('交棒后还有事就继续做');
    expect(small.description).not.toContain('yield 不终结回合');

    const external = await turn('big', { externalProfile: 'restricted' }, true);
    // 受限档同样直白化；双模式能力（交棒后继续）与小獭档同口径保留——运行时普通 yield 不终结回合
    expect(external.description).toContain('先 speak，再 yield，然后停止调用任何工具即结束');
    expect(external.description).toContain('交棒后还有事就继续做');
    expect(external.description).not.toContain('yield 不终结回合');

    const big = await turn('big');
    // 完整档不动：双模式语义原样保留（旗舰模型实测可驾驭）
    expect(big.description).toContain('默认不终结回合');
  });

});
