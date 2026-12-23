/**
 * 登记与迁移的等待起点口径（waiting_since）回归锚。
 *
 * 背景（搭档 2026-12-23 裁定「待办不做 PR 关联机制、不要各种闸」）：同 PR 等待
 * 软闸链路已拆除——登记不检测、不提醒、不去重。本文件只钉住等待起点口径：
 * 进 WAITING_PARTNER 写 waiting_since；OPEN 及离开等待态置 NULL；
 * 存量 NULL 行回退 createdAt（展示层口径）。
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import type { MatterRepository } from '@usecases/matter/matter-repository';

describe('等待起点口径（waiting_since）', () => {
  let db: InstanceType<typeof Database>;
  let repo: MatterRepository;
  let register: RegisterMatter;
  let transition: TransitionMatter;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    repo = new SqliteMatterRepository(db);
    register = new RegisterMatter(repo);
    transition = new TransitionMatter(repo);
  });
  afterEach(() => db.close());

  it('WAITING_PARTNER 登记写 waiting_since；OPEN 登记（路径 2/3）为 NULL', async () => {
    const waiting = await register.execute({
      conversationId: 'conv-1', title: '请拍板', level: 'L2', initialState: 'WAITING_PARTNER',
      originMessageId: 'yield-1',
    });
    expect(waiting.state).toBe('WAITING_PARTNER');
    expect(waiting.waitingSince).toBeTruthy();

    const open = await register.execute({
      conversationId: 'conv-1', title: '回头再说的事', initialState: 'OPEN',
      carrierKind: 'scheduled_task', carrierRef: '1234abcd-2222-3333-4444-555555555555',
    });
    expect(open.waitingSince).toBeNull();
  });

  it('transition 进 WAITING_PARTNER 写 waiting_since、离开等待态置 NULL（执行层）', async () => {
    const matter = await register.execute({
      conversationId: 'conv-1', title: '回头再说的事', initialState: 'OPEN',
      carrierKind: 'scheduled_task', carrierRef: '1234abcd-2222-3333-4444-555555555555',
    });
    expect(matter.waitingSince).toBeNull();
    const promoted = await transition.execute({
      conversationId: 'conv-1', matterId: matter.id, to: 'WAITING_PARTNER', actor: 'otter:x',
      waitingFor: '请裁决',
    });
    expect(promoted.waitingSince).toBeTruthy();
    const claimed = await transition.execute({
      conversationId: 'conv-1', matterId: matter.id, to: 'WAITING_OTTER', actor: 'partner',
    });
    expect(claimed.waitingSince).toBeNull();
  });
});
