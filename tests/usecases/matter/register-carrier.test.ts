/**
 * 登记载体闸（OPEN 初始态强制载体声明——「无承载待办永久挂板」病灶的入口闸）。
 *
 * 锁定项：
 * - OPEN 初始态：carrier_kind 必填（三选一），拒绝文案教三选一
 * - scheduled_task/issue 必须携形态合法的 carrier_ref；partner_board 必须无 ref
 * - WAITING_PARTNER 初始态未传载体时自动 stamp partner_board（路径 1/3 调用方零破坏）
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { DomainError } from '@entities/errors';

describe('RegisterMatter 载体闸（登记即声明载体）', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    repo = new SqliteMatterRepository(db);
  });

  function register(input: Parameters<RegisterMatter['execute']>[0]): ReturnType<RegisterMatter['execute']> {
    return new RegisterMatter(repo).execute(input);
  }

  const base = { conversationId: 'conv-1', title: '观察窗事项', initialState: 'OPEN' as const };

  it('OPEN 无载体被拒：错误文案列三选一（定时任务/issue/放弃）', async () => {
    await expect(register({ ...base })).rejects.toThrow(DomainError);
    await expect(register({ ...base })).rejects.toThrow(/定时任务.*issue.*ABANDONED/s);
    expect(await repo.findByConversation('conv-1', undefined, 10)).toHaveLength(0);
  });

  it('OPEN + scheduled_task + 全 UUID：登记成功，载体落库', async () => {
    const m = await register({
      ...base, carrierKind: 'scheduled_task',
      carrierRef: 'a15eb464-a3c9-49b6-b598-fd5e47373047',
    });
    expect(m.carrierKind).toBe('scheduled_task');
    expect(m.carrierRef).toBe('a15eb464-a3c9-49b6-b598-fd5e47373047');
    const row = await repo.findById(m.id);
    expect(row!.carrierKind).toBe('scheduled_task');
    expect(row!.carrierRef).toBe('a15eb464-a3c9-49b6-b598-fd5e47373047');
  });

  it('OPEN + scheduled_task + 8 位短锚：登记成功', async () => {
    const m = await register({ ...base, carrierKind: 'scheduled_task', carrierRef: 'a15eb464' });
    expect(m.carrierRef).toBe('a15eb464');
  });

  it('OPEN + issue + #号 / 纯数字：登记成功', async () => {
    const m1 = await register({ ...base, title: 'A', carrierKind: 'issue', carrierRef: '#2157' });
    expect(m1.carrierRef).toBe('#2157');
    const m2 = await register({ ...base, title: 'B', carrierKind: 'issue', carrierRef: '2157' });
    expect(m2.carrierRef).toBe('2157');
  });

  it('OPEN + scheduled_task + 非法 ref（非 hex）：被拒', async () => {
    await expect(register({ ...base, carrierKind: 'scheduled_task', carrierRef: 'not-a-task' }))
      .rejects.toThrow(/形态非法/);
  });

  it('OPEN + issue + 非法 ref（非数字）：被拒', async () => {
    await expect(register({ ...base, carrierKind: 'issue', carrierRef: '#abc' }))
      .rejects.toThrow(/形态非法/);
  });

  it('OPEN + scheduled_task 缺 ref：被拒（种类+引用成对声明）', async () => {
    await expect(register({ ...base, carrierKind: 'scheduled_task' }))
      .rejects.toThrow(/必须携 carrier_ref/);
  });

  it('OPEN + partner_board + ref：被拒（搭档看板无引用对象）', async () => {
    await expect(register({ ...base, carrierKind: 'partner_board', carrierRef: '#1' }))
      .rejects.toThrow(/无引用对象/);
  });

  it('OPEN + partner_board 无 ref + origin=partner-manual：登记成功（搭档手动登记回执场景）', async () => {
    const m = await register({ ...base, carrierKind: 'partner_board', origin: 'partner-manual' });
    expect(m.carrierKind).toBe('partner_board');
    expect(m.carrierRef).toBeNull();
  });

  it('WAITING_PARTNER 未传载体：自动 stamp partner_board（yield 打标/夜审路径零破坏）', async () => {
    const m = await register({
      conversationId: 'conv-1', title: '拍板事项', initialState: 'WAITING_PARTNER',
      ownerOtterId: 'otter-1', level: 'L2', waitingOn: 'partner',
    });
    expect(m.carrierKind).toBe('partner_board');
    expect(m.carrierRef).toBeNull();
    expect(m.waitingOn).toBe('partner');
  });

  it('WAITING_PARTNER 显式传 partner_board：与自动 stamp 等价', async () => {
    const m = await register({
      conversationId: 'conv-1', title: '拍板事项 2', initialState: 'WAITING_PARTNER',
      carrierKind: 'partner_board',
    });
    expect(m.carrierKind).toBe('partner_board');
    expect(m.carrierRef).toBeNull();
  });

  it('origin 收窄：OPEN + partner_board 无 origin 被拒（獭主动登记强制真载体）', async () => {
    await expect(register({ ...base, carrierKind: 'partner_board' }))
      .rejects.toThrow(/仅限搭档手动登记回执/);
    expect(await repo.findByConversation('conv-1', undefined, 10)).toHaveLength(0);
  });

  it('origin 收窄：OPEN + partner_board + origin=partner-manual 过（搭档回执路径合法）', async () => {
    const m = await register({ ...base, carrierKind: 'partner_board', origin: 'partner-manual' });
    expect(m.carrierKind).toBe('partner_board');
    expect(m.carrierRef).toBeNull();
  });
});
