/**
 * 严重1：register_matter 工具单测（「+」登记入口的执行载体）。
 *
 * 死链背景：只把 RegisterMatter 接在 yield 打标路径（准入路径 1），工具面没注册
 * 登记工具——板上「+」合成登记回执让獭去登记，獭无工具可达 = 登记必丢。本文件锁
 * register_matter 工具的登记语义：title 必填、登记即 OPEN、owner 缺省=登记獭自己。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { createListMattersTool, createRegisterMatterTool } from '@interface-adapters/agent-runtime/tools/matter-tools';
import { createTools } from '@interface-adapters/agent-runtime/tools/tool-factory';
import type { ToolContext } from '@usecases/ports/agent-tools';
import type { MatterRepository } from '@usecases/matter/matter-repository';

const OTTER = 'otter-register-1';

function makeCtx(matterRepo?: MatterRepository): ToolContext {
  return {
    client: {} as never,
    otterId: OTTER,
    conversationId: 'conv-reg',
    currentMessageId: 'msg-1',
    currentInvokeId: 'invoke-1',
    lastSpeakMessageId: undefined,
    matterRepo,
  };
}

describe('register_matter 工具（F20261006mlp2 严重1——「+」登记入口）', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    repo = new SqliteMatterRepository(db);
  });

  it('登记成功：title + 载体 → matters 表新增 OPEN 行，owner 缺省=登记獭（认领）', async () => {
    const tool = createRegisterMatterTool(makeCtx(repo), repo);
    const res = await tool.execute('call-1', { title: '回头再看的重构项', carrier_kind: 'issue', carrier_ref: '#2157' });
    expect(res.isError).toBeFalsy();

    const rows = await repo.findByConversation('conv-reg', undefined, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('回头再看的重构项');
    expect(rows[0].state).toBe('OPEN'); // 准入路径 2：搭档手动登记 initialState=OPEN
    expect(rows[0].ownerOtterId).toBe(OTTER); // 登记獭认领
    expect(rows[0].waitingOn).toBeNull(); // OPEN 不挂等待方
    expect(rows[0].carrierKind).toBe('issue');
    expect(rows[0].carrierRef).toBe('#2157');
  });

  it('载体闸：缺 carrier_kind 报错（文案列三选一），无行落库', async () => {
    const tool = createRegisterMatterTool(makeCtx(repo), repo);
    const res = await tool.execute('call-1b', { title: '无载体登记' });
    expect(res.isError).toBeTruthy();
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('定时任务');
    expect(text).toContain('issue');
    expect(text).toContain('ABANDONED');
    expect(await repo.findByConversation('conv-reg', undefined, 10)).toHaveLength(0);
  });

  it('搭档手动登记场景：carrier_kind=partner_board + origin=partner-manual 登记成功，回执含载体', async () => {
    const tool = createRegisterMatterTool(makeCtx(repo), repo);
    const res = await tool.execute('call-1c', { title: '搭档记的一件事', carrier_kind: 'partner_board', origin: 'partner-manual' });
    expect(res.isError).toBeFalsy();
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('partner_board（搭档看板）');
    const rows = await repo.findByConversation('conv-reg', undefined, 10);
    expect(rows[0].carrierKind).toBe('partner_board');
    expect(rows[0].carrierRef).toBeNull();
  });

  it('獭主动登记 partner_board 无 origin 被拒：强制真载体', async () => {
    const tool = createRegisterMatterTool(makeCtx(repo), repo);
    const res = await tool.execute('call-1e', { title: '獭偷懒登记', carrier_kind: 'partner_board' });
    expect(res.isError).toBeTruthy();
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('仅限搭档手动登记回执');
    expect(await repo.findByConversation('conv-reg', undefined, 10)).toHaveLength(0);
  });

  it('载体形态非法报错：scheduled_task 配非 hex ref', async () => {
    const tool = createRegisterMatterTool(makeCtx(repo), repo);
    const res = await tool.execute('call-1d', { title: '坏载体', carrier_kind: 'scheduled_task', carrier_ref: 'not-a-task' });
    expect(res.isError).toBeTruthy();
    expect(await repo.findByConversation('conv-reg', undefined, 10)).toHaveLength(0);
  });

  it('title 必填：空/缺省报错（validation 守卫）', async () => {
    const tool = createRegisterMatterTool(makeCtx(repo), repo);
    const empty = await tool.execute('call-2', { title: '   ' });
    expect(empty.isError).toBeTruthy();
    const missing = await tool.execute('call-3', {});
    expect(missing.isError).toBeTruthy();
    expect(await repo.findByConversation('conv-reg', undefined, 10)).toHaveLength(0);
  });

  it('owner_otter_id 显式指定时覆盖缺省认领', async () => {
    const tool = createRegisterMatterTool(makeCtx(repo), repo);
    await tool.execute('call-4', { title: '指定 owner 事项', owner_otter_id: 'otter-other-9', carrier_kind: 'issue', carrier_ref: '#1' });
    const rows = await repo.findByConversation('conv-reg', undefined, 10);
    expect(rows[0].ownerOtterId).toBe('otter-other-9');
  });

  it('list_matters 达到上限时显式标截断，不能让清理流程把未读尾段当成无关联', async () => {
    const register = createRegisterMatterTool(makeCtx(repo), repo);
    await register.execute('seed-1', { title: '第一件', carrier_kind: 'issue', carrier_ref: '#1' });
    await register.execute('seed-2', { title: '第二件', carrier_kind: 'issue', carrier_ref: '#2' });
    const list = createListMattersTool(makeCtx(repo), repo);

    const truncated = await list.execute('list-1', { limit: 1 });
    expect(truncated.content[0]!.text).toContain('清单截断');
    expect(truncated.content[0]!.text).toContain('禁止据此判定无关联');
    const complete = await list.execute('list-2', { limit: 2 });
    expect(complete.content[0]!.text).not.toContain('清单截断');
  });

  it('tool-factory 装配：matterRepo 注入时 register_matter 进工具面（严重1 死链的正面锁）', () => {
    const tools = createTools(makeCtx(repo));
    const names = tools.map(t => t.name);
    expect(names).toContain('register_matter');
    expect(names).toContain('list_matters');
    expect(names).toContain('transition_matter');
  });
});
