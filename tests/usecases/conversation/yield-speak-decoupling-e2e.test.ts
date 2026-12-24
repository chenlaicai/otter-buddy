import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../helpers/db';
import { createTestLogger } from '../../helpers/logger';
import { initRepositories } from '../../../src/bootstrap/repositories';
import { buildOtterToolClient } from '../../../src/bootstrap/clients';
import { createTools } from '@interface-adapters/agent-runtime/tools/tool-factory';
import { SendEntry } from '@usecases/conversation/send-entry';
import { DispatchChainEngine } from '@usecases/conversation/dispatch-chain-engine';
import { QueryOtter } from '@usecases/otter/query-otter';
import type { ToolContext } from '@usecases/ports/agent-tools';

vi.setConfig({ testTimeout: 20_000 });

interface SpeakerRound {
  invokeId: string;
  ctx: ToolContext;
  speak: (body: string) => Promise<unknown>;
  yieldTo: (params: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
}

describe('F20261224spkyl：yield 与 speak 解耦后的接收端正文归属（真 SQLite + 真工具 + 真 DispatchChainEngine）', () => {
  let db: Database.Database;
  let repos: ReturnType<typeof initRepositories>;
  let sendEntry: SendEntry;

  beforeEach(() => {
    db = createTestDb();
    repos = initRepositories(db, createTestLogger());
    const now = new Date().toISOString();
    db.prepare("INSERT INTO otters (id, name, type, status, created_at) VALUES ('big', '大獭', 'big', 'active', ?), ('small', '小獭', 'small', 'active', ?)").run(now, now);
    db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('conv', '解耦回归', 'active', ?, ?)").run(now, now);
    sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger: createTestLogger() });
  });

  afterEach(() => db.close());

  async function makeRound(otterId = 'big'): Promise<SpeakerRound> {
    const { invoke } = await sendEntry.createInvoke({ conversationId: 'conv', otterId });
    const client = buildOtterToolClient({ sendEntry } as never);
    client.otter.getById = id => repos.otter.getById(id);
    client.conversation.participant.getActive = async () => [
      { conversationId: 'conv', otterId: 'small', otterName: '小獭', status: 'active' },
      { conversationId: 'conv', otterId: 'big', otterName: '大獭', status: 'active' },
    ] as never;
    client.resource.list = async () => [];
    client.dispatch.markDispatched = async () => undefined;
    const ctx = {
      client, otterId, otterType: otterId, conversationId: 'conv', currentInvokeId: invoke.id,
      currentMessageId: 'trigger', speakBodiesThisTurn: [], matterRepo: repos.matter,
    } as ToolContext;
    const tools = createTools(ctx);
    const speakTool = tools.find(t => t.name === 'speak')!;
    const yieldTool = tools.find(t => t.name === 'yield')!;
    return {
      invokeId: invoke.id,
      ctx,
      speak: body => speakTool.execute('s', { body }),
      yieldTo: params => yieldTool.execute('y', params) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>,
    };
  }

  async function runChain(delivered: string[], script: (round: SpeakerRound) => Promise<void>) {
    const engine = new DispatchChainEngine({
      conversationRepo: repos.conversation,
      queryOtter: new QueryOtter(repos.otter),
      logger: createTestLogger(),
      entryRepo: repos.entry,
      invokeRepo: repos.invoke,
      admitCommittedYield: async ({ text }) => {
        delivered.push(text);
        return { state: 'accepted', holderInvokeId: 'fixture' };
      },
    });
    await engine.executeChain({
      conversationId: 'conv',
      initialTargets: ['big'],
      senderId: 'user',
      userMessageContent: '开始',
      invokeFn: async ({ otterId, onYieldCommitted }) => {
        if (otterId !== 'big') return { messageId: 'fixture' };
        const round = await makeRound('big');
        round.ctx.onYieldCommitted = (id, speech) => onYieldCommitted(id, round.invokeId, speech);
        await script(round);
        return { messageId: round.invokeId };
      },
    });
  }

  it('同一次 speak 后连续两次无 speak 交棒：第一棒投递 speak 正文，第二棒只投本次 reason 不重投旧正文', async () => {
    const delivered: string[] = [];
    await runChain(delivered, async round => {
      await round.speak('第一棒：核对发票');
      expect((await round.yieldTo({ to: ['小獭'], reason: '核对发票' })).isError).toBeFalsy();
      expect((await round.yieldTo({ to: ['小獭'], reason: '请确定报告日期' })).isError).toBeFalsy();
    });

    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toContain('第一棒：核对发票');
    expect(delivered[1]).toContain('请确定报告日期');
    expect(delivered[1]).not.toContain('第一棒：核对发票');

    const yields = await sendEntry.getEntries('conv', { entryType: 'yield' });
    expect(yields).toHaveLength(2);
    for (const entry of yields) {
      expect(entry.metadata?.yieldSpeakEntryId).toBeUndefined();
    }
  });

  it('每次交棒前各自有 speak：两棒分别投递紧邻本次交棒的 speak 正文，不互相串话', async () => {
    const delivered: string[] = [];
    await runChain(delivered, async round => {
      await round.speak('第一棒正文：核对发票');
      expect((await round.yieldTo({ to: ['小獭'], reason: '第一棒完成' })).isError).toBeFalsy();
      await round.speak('第二棒正文：核对预算');
      expect((await round.yieldTo({ to: ['小獭'], reason: '第二棒完成' })).isError).toBeFalsy();
    });

    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toContain('第一棒正文：核对发票');
    expect(delivered[0]).not.toContain('第二棒正文');
    expect(delivered[1]).toContain('第二棒正文：核对预算');
    expect(delivered[1]).not.toContain('第一棒正文');
  });
});
