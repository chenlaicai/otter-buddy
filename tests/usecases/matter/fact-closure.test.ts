/**
 * closure_kind 留痕与闭环行为（2026-12-23 拆闸后）。
 *
 * 背景：触发者守卫与宣告权守卫（L2 闭环分权 + fact 机器证据分流）
 * 经搭档拍板移除（过度防御安全闸拆除）。本文件钉住拆闸后的新行为：
 * 1. owner/partner 直关 L2 无需机器证据、无 closure_kind 分权 ✅
 * 2. WAITING_PARTNER → CLOSED 一步闭环任何獭均可触发 ✅
 * 3. 迁移矩阵仍是唯一守卫（矩阵外迁移拒绝）✅
 * 4. onBehalfOf 仅留痕：resolvedBy 记实际执行獭 ✅
 * 5. closure_kind 保留为留痕标注：登记/补标 roundtrip 持久化 ✅
 */

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import type { Matter } from '@entities/matter/matter';

const OWNER = 'otter-owner-1';
const OTHER_OTTER = 'otter-other-2';

function makeMatter(overrides: Partial<Matter> = {}): Matter {
  return {
    id: '1234abcd-2222-3333-4444-555555555555',
    conversationId: 'conv-1',
    title: '闭环事项',
    originMessageId: null,
    ownerOtterId: OWNER,
    level: 'L2',
    closureKind: null,
    carrierKind: null,
    carrierRef: null,
    mergeTarget: null,
    state: 'DONE_PENDING_CONFIRM',
    waitingOn: 'partner',
    waitingFor: '闭环确认',
    payload: null,
    resolution: null,
    resolvedBy: null,
    waitingSince: null,
    createdAt: '2026-10-19T10:00:00.000Z',
    updatedAt: '2026-10-19T10:00:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

describe('拆闸后闭环行为（2026-12-23 搭档拍板移除触发者/宣告权守卫）', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;
  let transition: TransitionMatter;
  let register: RegisterMatter;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    repo = new SqliteMatterRepository(db);
    transition = new TransitionMatter(repo);
    register = new RegisterMatter(repo);
  });

  it('owner 直关 L2 无需机器证据（宣告权守卫已移除）', async () => {
    await repo.create(makeMatter());
    const updated = await transition.execute({
      conversationId: 'conv-1',
      matterId: makeMatter().id, to: 'CLOSED', actor: OWNER,
      resolution: '做完了，直接关',
    });
    expect(updated.state).toBe('CLOSED');
    expect(updated.closedAt).not.toBeNull();
    expect(updated.resolvedBy).toBe(`otter:${OWNER}`);
  });

  it('decision/null/fact 任一 closure_kind 的 owner 直关均放行（不再分权）', async () => {
    for (const closureKind of ['decision', 'fact', null] as const) {
      await repo.create(makeMatter({ id: `m-${closureKind}`, closureKind }));
      const updated = await transition.execute({
        conversationId: 'conv-1',
        matterId: `m-${closureKind}`, to: 'CLOSED', actor: OWNER,
        resolution: '无证据散文也可关',
      });
      expect(updated.state).toBe('CLOSED');
    }
  });

  it('WAITING_PARTNER → CLOSED 一步闭环放行（无证据、无两步路径强制）', async () => {
    await repo.create(makeMatter({ state: 'WAITING_PARTNER' }));
    const updated = await transition.execute({
      conversationId: 'conv-1',
      matterId: makeMatter().id, to: 'CLOSED', actor: OWNER,
      resolution: '搭档说可以关了',
    });
    expect(updated.state).toBe('CLOSED');
    expect(updated.resolvedBy).toBe(`otter:${OWNER}`);
  });

  it('非 owner 獭矩阵内迁移放行（触发者守卫已移除）；resolvedBy 记实际执行獭', async () => {
    await repo.create(makeMatter({ state: 'WAITING_PARTNER' }));
    const updated = await transition.execute({
      conversationId: 'conv-1',
      matterId: makeMatter().id, to: 'CLOSED', actor: OTHER_OTTER,
      resolution: '代执行闭环',
    });
    expect(updated.state).toBe('CLOSED');
    expect(updated.resolvedBy).toBe(`otter:${OTHER_OTTER}`);
  });

  it('partner 直关放行', async () => {
    await repo.create(makeMatter());
    const updated = await transition.execute({
      conversationId: 'conv-1',
      matterId: makeMatter().id, to: 'CLOSED', actor: 'partner',
      resolution: '搭档裁决：直接关',
    });
    expect(updated.state).toBe('CLOSED');
    expect(updated.resolvedBy).toBe('partner');
  });

  it('onBehalfOf 仅留痕：resolvedBy 记实际执行獭（被代理身份经 resolution 留痕）', async () => {
    await repo.create(makeMatter());
    const updated = await transition.execute({
      conversationId: 'conv-1',
      matterId: makeMatter().id, to: 'CLOSED', actor: OWNER, onBehalfOf: 'partner',
      resolution: '代搭档执行：确认了',
    });
    expect(updated.state).toBe('CLOSED');
    expect(updated.resolvedBy).toBe(`otter:${OWNER}`);
  });

  it('迁移矩阵仍是唯一守卫：矩阵外迁移拒绝（终态 ABANDONED 不可直转 CLOSED）', async () => {
    await repo.create(makeMatter({ state: 'ABANDONED', waitingOn: null }));
    await expect(transition.execute({
      conversationId: 'conv-1',
      matterId: makeMatter().id, to: 'CLOSED', actor: OWNER,
      resolution: '废弃事项直接改关闭',
    })).rejects.toThrow(/非法迁移/);
  });

  it('OPEN → CLOSED 直接闭环放行（事项交付不再强制经待确认态）', async () => {
    await repo.create(makeMatter({ state: 'OPEN', waitingOn: 'partner' }));
    const closed = await transition.execute({
      conversationId: 'conv-1',
      matterId: makeMatter().id, to: 'CLOSED', actor: OWNER,
      resolution: '本地验证完成并汇报，无需搭档确认',
    });
    expect(closed.state).toBe('CLOSED');
    expect(closed.waitingOn).toBeNull();
  });

  it('迁移时补标 closureKind 持久化（留痕标注保留）', async () => {
    await repo.create(makeMatter({ state: 'WAITING_PARTNER' }));
    const updated = await transition.execute({
      conversationId: 'conv-1',
      matterId: makeMatter().id, to: 'CLOSED', actor: OWNER,
      closureKind: 'fact',
      resolution: '补标闭环',
    });
    expect(updated.closureKind).toBe('fact');
  });

  it('register 登记 fact → repo roundtrip 持久化', async () => {
    const created = await register.execute({
      conversationId: 'conv-1', title: '事实型事项', ownerOtterId: OWNER,
      closureKind: 'fact', initialState: 'OPEN', carrierKind: 'issue', carrierRef: '#1457',
    });
    const read = await repo.findById(created.id);
    expect(read?.closureKind).toBe('fact');
  });

  it('register 登记 decision / 缺省 null → 原样持久化（不再视同分权依据）', async () => {
    const decision = await register.execute({
      conversationId: 'conv-1', title: '判断型事项', ownerOtterId: OWNER,
      closureKind: 'decision', initialState: 'OPEN', carrierKind: 'issue', carrierRef: '#1457',
    });
    const plain = await register.execute({
      conversationId: 'conv-1', title: '未标注事项', ownerOtterId: OWNER,
      initialState: 'OPEN', carrierKind: 'issue', carrierRef: '#1457',
    });
    expect((await repo.findById(decision.id))?.closureKind).toBe('decision');
    expect((await repo.findById(plain.id))?.closureKind).toBeNull();
  });
});
