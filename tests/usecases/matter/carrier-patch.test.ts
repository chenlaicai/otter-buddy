/**
 * 载体补救通道（transition_matter 可选 carrier patch——祖父无载体件的唯一写通道）。
 *
 * 锁定项：
 * - 无载体 OPEN 件经 transition 补载体成功（sweep 不再点名）
 * - partner_board patch 联动清空 ref（搭档看板无引用）
 * - carrier_ref 单传不搭配 kind 报错；未传两字段存量保留
 * - 形态非法照拒（与登记闸同一校验函数）
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import { MatterSweep } from '@usecases/matter/matter-sweep';
import { DomainError } from '@entities/errors';
import type { Matter } from '@entities/matter/matter';

describe('TransitionMatter 载体补救（祖父件补登记载体）', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    repo = new SqliteMatterRepository(db);
  });

  async function seedCarrierlessOpen(id = crypto.randomUUID()): Promise<Matter> {
    // 模拟存量祖父件（carrier 列 NULL）——直接 INSERT 绕过登记闸
    const now = '2026-12-08T00:00:00.000Z';
    db.prepare(`
      INSERT INTO matters (
        id, conversation_id, title, origin_message_id, owner_otter_id,
        level, closure_kind, carrier_kind, carrier_ref, state, waiting_on, waiting_for,
        payload, resolution, resolved_by, created_at, updated_at, closed_at
      ) VALUES (?, 'conv-1', '祖父无载体事项', NULL, NULL, NULL, NULL, NULL, NULL, 'OPEN', NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)
    `).run(id, now, now);
    return (await repo.findById(id))!;
  }

  const NOW = new Date('2026-12-09T07:30:00Z');

  it('补救前：无载体祖父件被 sweep carrierlessOpen 点名；补救后：不再点名', async () => {
    const matter = await seedCarrierlessOpen();
    const sweep = new MatterSweep(repo);
    const before = await sweep.execute(NOW);
    expect(before.carrierlessOpen.map(m => m.id)).toContain(matter.id);

    const updated = await new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: matter.id, to: 'OPEN', actor: 'otter-owner',
      carrierKind: 'scheduled_task', carrierRef: 'a15eb464-a3c9-49b6-b598-fd5e47373047',
    });
    expect(updated.carrierKind).toBe('scheduled_task');
    expect(updated.carrierRef).toBe('a15eb464-a3c9-49b6-b598-fd5e47373047');

    const after = await sweep.execute(NOW);
    expect(after.carrierlessOpen.map(m => m.id)).not.toContain(matter.id);
  });

  it('partner_board patch 联动清空 ref（issue+ref → partner_board+null）', async () => {
    const seeded = await new RegisterMatter(repo).execute({
      conversationId: 'conv-1', title: '有载体事项', initialState: 'OPEN',
      carrierKind: 'issue', carrierRef: '#2157',
    });
    const updated = await new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: seeded.id, to: 'OPEN', actor: 'otter-owner',
      carrierKind: 'partner_board',
    });
    expect(updated.carrierKind).toBe('partner_board');
    expect(updated.carrierRef).toBeNull();
  });

  it('carrier_ref 单传不搭配 carrier_kind：报错', async () => {
    const matter = await seedCarrierlessOpen();
    await expect(new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: matter.id, to: 'OPEN', actor: 'otter-owner',
      carrierRef: '#2157',
    })).rejects.toThrow(DomainError);
    await expect(new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: matter.id, to: 'OPEN', actor: 'otter-owner',
      carrierRef: '#2157',
    })).rejects.toThrow(/必须搭配 carrier_kind/);
  });

  it('未传 carrier 字段：存量保留（真迁移——OPEN→WAITING_OTTER 认领不破坏载体）', async () => {
    const seeded = await new RegisterMatter(repo).execute({
      conversationId: 'conv-1', title: '有载体事项 2', initialState: 'OPEN',
      carrierKind: 'issue', carrierRef: '#2157',
    });
    const updated = await new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: seeded.id, to: 'WAITING_OTTER', actor: 'otter-owner',
    });
    expect(updated.state).toBe('WAITING_OTTER');
    expect(updated.carrierKind).toBe('issue');
    expect(updated.carrierRef).toBe('#2157');
  });

  it('补救形态非法照拒：scheduled_task 配非 hex ref', async () => {
    const matter = await seedCarrierlessOpen();
    await expect(new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: matter.id, to: 'OPEN', actor: 'otter-owner',
      carrierKind: 'scheduled_task', carrierRef: 'not-a-task',
    })).rejects.toThrow(/形态非法/);
  });

  it('补救与其他迁移同行（认领 OPEN→WAITING_OTTER 携载体 patch）', async () => {
    const matter = await seedCarrierlessOpen();
    const updated = await new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: matter.id, to: 'WAITING_OTTER', actor: 'otter-owner',
      carrierKind: 'issue', carrierRef: '#2157',
    });
    expect(updated.state).toBe('WAITING_OTTER');
    expect(updated.carrierKind).toBe('issue');
    expect(updated.carrierRef).toBe('#2157');
  });

  it('写边界收窄：同态 patch 携 payload/resolution/closureKind/waitingOn/waitingFor/onBehalfOf 一律拒绝不落库', async () => {
    const matter = await seedCarrierlessOpen();
    const transition = new TransitionMatter(repo);
    const forbidden = [
      { payload: '{"x":1}' },
      { resolution: '#9999' },
      { closureKind: 'fact' as const },
      { waitingOn: 'partner' },
      { waitingFor: '等搭档' },
      { onBehalfOf: 'partner' },
    ];
    for (const extra of forbidden) {
      await expect(transition.execute({
        conversationId: 'conv-1',
        matterId: matter.id, to: 'OPEN', actor: 'otter-other',
        carrierKind: 'issue', carrierRef: '#2157', ...extra,
      })).rejects.toThrow(/同态补救只接受/);
    }
    // 全部未落库——载体与原字段均无变化
    const after = await repo.findById(matter.id);
    expect(after!.carrierKind).toBeNull();
    expect(after!.closureKind).toBeNull();
    expect(after!.resolution).toBeNull();
    expect(after!.waitingOn).toBeNull();
  });

  it('两步绕宣告权不可能：同态预写 closureKind=fact 被拒，后续直关仍走原宣告权判定', async () => {
    // WAITING_PARTNER L2 decision 型（closure_kind=null 视同 decision）
    const seeded = await new RegisterMatter(repo).execute({
      conversationId: 'conv-1', title: '拍板事项', initialState: 'WAITING_PARTNER',
      ownerOtterId: 'otter-owner', level: 'L2', waitingOn: 'partner',
    });
    const transition = new TransitionMatter(repo);
    // 第一步：同态 patch 预写 fact（宣告权分流输入）——被白名单拒绝
    await expect(transition.execute({
      conversationId: 'conv-1',
      matterId: seeded.id, to: 'WAITING_PARTNER', actor: 'otter-owner',
      carrierKind: 'issue', carrierRef: '#2157', closureKind: 'fact',
    })).rejects.toThrow(/同态补救只接受/);
    // 预写未落库
    expect((await repo.findById(seeded.id))!.closureKind).toBeNull();
    // 第二步：真迁 CLOSED 携机器证据——decision 型 WAITING_PARTNER 直关仍被宣告权拒绝
    await expect(transition.execute({
      conversationId: 'conv-1',
      matterId: seeded.id, to: 'CLOSED', actor: 'otter-owner', resolution: '#2164',
    })).rejects.toThrow(/宣告权拒绝/);
    expect((await repo.findById(seeded.id))!.state).toBe('WAITING_PARTNER');
  });

  it('显式 carrierKind=null 被拒：清空载体不是补救', async () => {
    const seeded = await new RegisterMatter(repo).execute({
      conversationId: 'conv-1', title: '有载体事项 3', initialState: 'OPEN',
      carrierKind: 'issue', carrierRef: '#2157',
    });
    await expect(new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: seeded.id, to: 'OPEN', actor: 'otter-owner',
      carrierKind: null,
    })).rejects.toThrow(/清空载体不是补救/);
    expect((await repo.findById(seeded.id))!.carrierKind).toBe('issue');
  });

  it('同态补救后其余字段原样保留（窄 patch——只写 carrier 两列）', async () => {
    // seed 带 waitingFor/payload 的 OPEN 件，补载体后这些字段不变
    const seeded = await new RegisterMatter(repo).execute({
      conversationId: 'conv-1', title: '带上下文事项', initialState: 'OPEN',
      carrierKind: 'partner_board', origin: 'partner-manual',
      waitingFor: '等搭档看一眼',
      payload: '{"brief":"三层"}',
    });
    const updated = await new TransitionMatter(repo).execute({
      conversationId: 'conv-1',
      matterId: seeded.id, to: 'OPEN', actor: 'otter-owner',
      carrierKind: 'scheduled_task', carrierRef: 'a15eb464',
    });
    expect(updated.carrierKind).toBe('scheduled_task');
    expect(updated.carrierRef).toBe('a15eb464');
    expect(updated.waitingFor).toBe('等搭档看一眼');
    expect(updated.payload).toBe('{"brief":"三层"}');
    expect(updated.state).toBe('OPEN');
  });
});
