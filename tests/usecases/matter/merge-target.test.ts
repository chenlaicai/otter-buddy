import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../helpers/db';
import type { Matter, MatterMergeTarget } from '@entities/matter/matter';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';

const PR_URL = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
const SOURCE_ID = '11111111-1111-4111-8111-111111111111';

function target(overrides: Partial<MatterMergeTarget> = {}): MatterMergeTarget {
  return {
    host: 'github.com',
    repository: 'chenlaicai/otter-buddy',
    number: 2128,
    sourceRef: SOURCE_ID,
    ...overrides,
  };
}

function makeMatter(overrides: Partial<Matter> = {}): Matter {
  return {
    id: crypto.randomUUID(),
    conversationId: 'conv-1',
    title: '待合入后处置',
    originMessageId: null,
    ownerOtterId: 'otter-owner',
    level: 'L2',
    closureKind: 'fact',
    carrierKind: 'partner_board',
    carrierRef: null,
    mergeTarget: null,
    state: 'WAITING_PARTNER',
    waitingOn: 'partner',
    waitingFor: '确认 PR 合入后闭环',
    payload: null,
    resolution: null,
    resolvedBy: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

describe('Matter merge_target 证据与写路径', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  function seedEvidence(id = SOURCE_ID, conversationId = 'conv-1', body = `请拍板合入\n\n${PR_URL}`): void {
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, ?, 1, 'speak', 'otter', 'otter-owner', ?, NULL, NULL,
        'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-16T00:00:00.000Z', NULL)
    `).run(id, conversationId, body);
  }

  beforeEach(() => {
    db = createTestDb();
    db.prepare("INSERT INTO otters (id, name, type) VALUES ('otter-owner', '大獭', 'big')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-1', '一会话', 'active')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-2', '二会话', 'active')").run();
    repo = new SqliteMatterRepository(db);
  });

  afterEach(() => db.close());

  it('登记绑定：真实同会话 sourceRef 与 PR 身份一致时持久化结构化目标', async () => {
    seedEvidence();
    const created = await new RegisterMatter(repo).execute({
      conversationId: 'conv-1',
      title: '合入后关账',
      initialState: 'WAITING_PARTNER',
      ownerOtterId: 'otter-owner',
      level: 'L2',
      mergeTarget: target(),
    });

    expect(created.mergeTarget).toEqual(target());
    expect((await repo.findById(created.id))!.mergeTarget).toEqual(target());
  });

  it('登记负向：缺 sourceRef、非法 host/repo、伪造或跨会话证据均拒绝', async () => {
    seedEvidence();
    seedEvidence('22222222-2222-4222-8222-222222222222', 'conv-2');
    const register = new RegisterMatter(repo);
    const base = {
      conversationId: 'conv-1', title: '合入后关账', initialState: 'WAITING_PARTNER' as const,
      ownerOtterId: 'otter-owner', level: 'L2' as const,
    };
    const invalidTargets = [
      target({ sourceRef: '' }),
      target({ host: 'gitlab.com' as 'github.com' }),
      target({ repository: 'not-a-repository' }),
      target({ sourceRef: '33333333-3333-4333-8333-333333333333' }),
      target({ sourceRef: '22222222-2222-4222-8222-222222222222' }),
    ];
    for (const mergeTarget of invalidTargets) {
      await expect(register.execute({ ...base, mergeTarget })).rejects.toThrow(/merge_target/);
    }
    expect(await repo.findByConversation('conv-1')).toHaveLength(0);
  });

  it('sourceRef 指向 issue、其他 PR 或其他仓库均算证据错配', async () => {
    const register = new RegisterMatter(repo);
    const bodies = [
      'https://github.com/chenlaicai/otter-buddy/issues/2128',
      'https://github.com/chenlaicai/otter-buddy/pull/9999',
      'https://github.com/other/repository/pull/2128',
    ];
    for (const body of bodies) {
      seedEvidence(SOURCE_ID, 'conv-1', body);
      await expect(register.execute({
        conversationId: 'conv-1', title: '合入后关账', initialState: 'WAITING_PARTNER',
        mergeTarget: target(),
      })).rejects.toThrow(/一致/);
      db.prepare('DELETE FROM entries WHERE id = ?').run(SOURCE_ID);
    }
  });

  it('同会话同态补证成功；真实状态迁移保留既有目标', async () => {
    seedEvidence();
    const original = makeMatter();
    await repo.create(original);
    const transition = new TransitionMatter(repo);
    const patched = await transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: 'WAITING_PARTNER',
      actor: 'otter-owner', mergeTarget: target(),
    });
    expect(patched.mergeTarget).toEqual(target());

    const decided = await transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: 'DONE_PENDING_CONFIRM',
      actor: 'partner', resolution: '批准交付',
    });
    expect(decided.mergeTarget).toEqual(target());
  });

  it('补证仍执行归属和 actor 守卫，跨会话或无关獭不能写', async () => {
    seedEvidence();
    const original = makeMatter();
    await repo.create(original);
    const transition = new TransitionMatter(repo);
    for (const input of [
      { conversationId: 'conv-2', actor: 'otter-owner' },
      { conversationId: 'conv-1', actor: 'otter-other' },
    ]) {
      await expect(transition.execute({
        matterId: original.id, to: 'WAITING_PARTNER', mergeTarget: target(), ...input,
      })).rejects.toThrow(/不存在|补证/);
    }
    expect((await repo.findById(original.id))!.mergeTarget).toBeNull();
  });

  it('同态 merge_target 补丁夹带 closureKind 或其他禁列一律拒绝', async () => {
    seedEvidence();
    const original = makeMatter();
    await repo.create(original);
    const transition = new TransitionMatter(repo);
    const forbidden = [
      { closureKind: 'decision' as const },
      { resolution: '#2128' },
      { payload: '{}' },
      { waitingOn: 'partner' },
      { waitingFor: '改写等待' },
      { onBehalfOf: 'partner' },
    ];
    for (const extra of forbidden) {
      await expect(transition.execute({
        matterId: original.id, conversationId: 'conv-1', to: 'WAITING_PARTNER',
        actor: 'otter-owner', mergeTarget: target(), ...extra,
      })).rejects.toThrow(/同态补救/);
    }
    expect((await repo.findById(original.id))!.mergeTarget).toBeNull();
  });

  it('显式清空 merge_target 不是补证，拒绝且保留旧关联', async () => {
    const original = makeMatter({ mergeTarget: target() });
    await repo.create(original);
    await expect(new TransitionMatter(repo).execute({
      matterId: original.id, conversationId: 'conv-1', to: 'WAITING_PARTNER',
      actor: 'otter-owner', mergeTarget: null,
    })).rejects.toThrow(/清空/);
    expect((await repo.findById(original.id))!.mergeTarget).toEqual(target());
  });
});
