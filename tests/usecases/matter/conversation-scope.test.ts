import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../helpers/db';
import type { Matter } from '@entities/matter/matter';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { createTransitionMatterTool } from '@interface-adapters/agent-runtime/tools/matter-tools';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import type { ToolContext } from '@usecases/ports/agent-tools';

const MATTER_ID = '1234abcd-2222-3333-4444-555555555555';

function waitingMatter(): Matter {
  return {
    id: MATTER_ID,
    conversationId: 'conv-owner',
    title: '原对话的闭环事项',
    originMessageId: null,
    ownerOtterId: 'otter-owner',
    level: 'L1',
    closureKind: null,
    carrierKind: null,
    carrierRef: null,
    mergeTarget: null,
    state: 'DONE_PENDING_CONFIRM',
    waitingOn: 'partner',
    waitingFor: '确认闭环',
    payload: null,
    resolution: null,
    resolvedBy: null,
    waitingSince: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    closedAt: null,
  };
}

describe('TransitionMatter 会话归属', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(async () => {
    db = createTestDb();
    repo = new SqliteMatterRepository(db);
    await repo.create(waitingMatter());
  });

  afterEach(() => db.close());

  it('同会话完整 UUID 保留正常迁移', async () => {
    const updated = await new TransitionMatter(repo).execute({
      matterId: MATTER_ID,
      conversationId: 'conv-owner',
      to: 'CLOSED',
      actor: 'otter-owner',
      resolution: '完成并闭环',
    } as Parameters<TransitionMatter['execute']>[0]);

    expect(updated.state).toBe('CLOSED');
  });

  it('跨会话完整 UUID 在 usecase 拒绝，且不泄露目标详情或产生写入', async () => {
    const error = await new TransitionMatter(repo).execute({
      matterId: MATTER_ID,
      conversationId: 'conv-attacker',
      to: 'CLOSED',
      actor: 'otter-owner',
      resolution: '跨对话关账',
    } as Parameters<TransitionMatter['execute']>[0]).then(
      () => { throw new Error('跨会话迁移意外成功'); },
      (reason: unknown) => reason as Error,
    );

    expect(error.message).toContain('不存在');
    expect(error.message).not.toContain('原对话的闭环事项');
    expect((await repo.findById(MATTER_ID))!.state).toBe('DONE_PENDING_CONFIRM');
  });

  it('跨会话同态幂等也不能读回目标', async () => {
    await expect(new TransitionMatter(repo).execute({
      matterId: MATTER_ID,
      conversationId: 'conv-attacker',
      to: 'DONE_PENDING_CONFIRM',
      actor: 'otter-owner',
    } as Parameters<TransitionMatter['execute']>[0])).rejects.toThrow(/不存在/);
  });

  it('缺失可信会话上下文按未知目标拒绝', async () => {
    await expect(new TransitionMatter(repo).execute({
      matterId: MATTER_ID,
      to: 'CLOSED',
      actor: 'otter-owner',
      resolution: '缺会话关账',
    } as unknown as Parameters<TransitionMatter['execute']>[0])).rejects.toThrow(/不存在/);
  });

  it('工具层完整 UUID 不再直通跨会话写入', async () => {
    const ctx = {
      client: {},
      otterId: 'otter-owner',
      conversationId: 'conv-attacker',
      currentMessageId: 'msg-1',
      matterRepo: repo,
    } as unknown as ToolContext;
    const tool = createTransitionMatterTool(ctx, repo);

    const result = await tool.execute('call-1', {
      matter_id: MATTER_ID,
      to: 'CLOSED',
      resolution: '跨对话关账',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('不存在');
    expect((await repo.findById(MATTER_ID))!.state).toBe('DONE_PENDING_CONFIRM');
  });
});
