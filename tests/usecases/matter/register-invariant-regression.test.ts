/**
 * 同 PR 单等待不变量硬闸——审视修复回归锚（先红后绿）。
 *
 * 复现自独立检视的四个真实路径缺口，修复后全部锁定：
 * - 查重不再受默认列表 LIMIT 50 截断影响（旧冲突在截断区外仍被拒）
 * - 并发双登记由部分唯一索引兜底，恰一成功一拒
 * - 绕过应用层直插同 PR 双非终态被库级部分唯一索引拒绝
 * - WP → DPC 保留本轮等待起点（决定已做等确认收尾，仍属等待搭档清单）
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import type { MatterRepository } from '@usecases/matter/matter-repository';
import type { MatterMergeTarget } from '@entities/matter/matter';

function mergeEvidenceBody(number: number): string {
  const url = `https://github.com/chenlaicai/otter-buddy/pull/${number}`;
  return `请拍板合入\n\n${url}\n\n`
    + '```html-card title="合入"\n<div>是否合入</div>\n'
    + '<button id="merge-action">合入</button>\n<script>'
    + `document.getElementById('merge-action').addEventListener('click', () => { otterCard.submit({ summary: '${number}合入', data: { pr: ${number} } }); })`
    + '</script>\n```\n';
}

describe('单等待硬闸回归：截断绕闸 / 并发 / 库级索引 / DPC 等待起点', () => {
  let db: InstanceType<typeof Database>;
  let repo: MatterRepository;
  let register: RegisterMatter;
  let transition: TransitionMatter;
  let seq = 0;

  function seedEvidence(id: string, conversationId = 'conv-1', prNumber = 3000): void {
    seq += 1;
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, ?, ?, 'speak', 'otter', 'otter-owner', ?, NULL, NULL,
        'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-16T00:00:00.000Z', NULL)
    `).run(id, conversationId, seq, mergeEvidenceBody(prNumber));
  }

  function target(number: number, evidenceId: string): MatterMergeTarget {
    return { host: 'github.com', repository: 'chenlaicai/otter-buddy', number, sourceRef: evidenceId };
  }

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    db.prepare("INSERT INTO otters (id, name, type) VALUES ('otter-owner', '大獭', 'big')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-1', '一会话', 'active')").run();
    repo = new SqliteMatterRepository(db);
    register = new RegisterMatter(repo);
    transition = new TransitionMatter(repo);
  });
  afterEach(() => db.close());

  const baseInput = {
    conversationId: 'conv-1',
    title: 'L2 终审：请拍板是否合入',
    level: 'L2' as const,
    initialState: 'WAITING_PARTNER' as const,
  };

  it('查重不受默认列表截断影响：旧冲突落在 LIMIT 50 之外仍被拒（回归）', async () => {
    seedEvidence('e0003005-0000-4000-8000-000000000001', 'conv-1', 3005);
    seedEvidence('e0003005-0000-4000-8000-000000000002', 'conv-1', 3005);
    const old = await register.execute({
      ...baseInput, mergeTarget: target(3005, 'e0003005-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    // 塞 60 条更新事项（created_at 比旧冲突晚）——列表查询默认只取最新 50 条
    const insertFiller = db.prepare(`
      INSERT INTO matters (
        id, conversation_id, title, origin_message_id, owner_otter_id, level, closure_kind,
        carrier_kind, carrier_ref, merge_target, state, waiting_on, waiting_for, payload,
        resolution, resolved_by, waiting_since, created_at, updated_at, closed_at
      ) VALUES (?, 'conv-1', '填充事项', NULL, NULL, 'L2', NULL, 'partner_board', NULL, NULL,
        'WAITING_PARTNER', 'partner', '待拍板', NULL, NULL, NULL, ?, ?, ?, NULL)
    `);
    for (let i = 0; i < 60; i++) {
      const t = `2027-01-01T00:00:${String(i).padStart(2, '0')}.000Z`;
      insertFiller.run(`ff${String(i).padStart(8, '0')}-0000-4000-8000-000000000001`, t, t, t);
    }
    // 旧冲突在 created_at 倒序下排第 61 位——旧实现靠 findByConversation 默认截断会漏放
    await expect(register.execute({
      ...baseInput, title: '同 PR 重复呈报', mergeTarget: target(3005, 'e0003005-0000-4000-8000-000000000002'),
      originMessageId: 'yield-2',
    })).rejects.toThrow(new RegExp(`M-${old.id.slice(0, 8)}`));
  });

  it('并发双登记：唯一索引兜底，恰一成功一拒，等待清单恒 1 条（回归）', async () => {
    seedEvidence('e0003006-0000-4000-8000-000000000001', 'conv-1', 3006);
    seedEvidence('e0003006-0000-4000-8000-000000000002', 'conv-1', 3006);
    const [first, second] = await Promise.allSettled([
      register.execute({ ...baseInput, title: '并发 A', mergeTarget: target(3006, 'e0003006-0000-4000-8000-000000000001'), originMessageId: 'yield-a' }),
      register.execute({ ...baseInput, title: '并发 B', mergeTarget: target(3006, 'e0003006-0000-4000-8000-000000000002'), originMessageId: 'yield-b' }),
    ]);
    const fulfilled = [first, second].filter(r => r.status === 'fulfilled');
    const rejected = [first, second].filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringMatching(/同 PR 单等待不变量/) });
    expect(await repo.findWaitingOnPartner()).toHaveLength(1);
  });

  it('库级部分唯一索引存在：绕过应用层直插同 PR 双非终态被库拒绝', async () => {
    const base = {
      id: 'ii000000-0000-4000-8000-00000000000A',
      conversationId: 'conv-1', title: '直插 A', originMessageId: null, ownerOtterId: null,
      level: 'L2' as const, closureKind: null,
      carrierKind: 'partner_board' as const, carrierRef: null,
      mergeTarget: target(3007, 'e0003007-0000-4000-8000-000000000001'),
      state: 'WAITING_PARTNER' as const, waitingOn: 'partner', waitingFor: null, payload: null,
      resolution: null, resolvedBy: null, waitingSince: '2026-12-22T00:00:00.000Z',
      createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', closedAt: null,
    };
    await repo.create(base);
    const insertB = db.prepare(`
      INSERT INTO matters (
        id, conversation_id, title, origin_message_id, owner_otter_id, level, closure_kind,
        carrier_kind, carrier_ref, merge_target, state, waiting_on, waiting_for, payload,
        resolution, resolved_by, waiting_since, created_at, updated_at, closed_at
      ) VALUES (?, 'conv-1', '直插 B', NULL, NULL, 'L2', NULL, 'partner_board', NULL, ?,
        'WAITING_PARTNER', 'partner', NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)
    `);
    expect(() => insertB.run(
      'ii000000-0000-4000-8000-00000000000B',
      JSON.stringify(base.mergeTarget),
      base.createdAt, base.updatedAt,
    )).toThrow(/UNIQUE constraint failed: index 'idx_matters_single_waiting_per_target'/);
  });

  it('WP → DPC 保留本轮等待起点（决定已做等确认收尾，仍属等待搭档）；DPC → CLOSED 清空', async () => {
    seedEvidence('e0003008-0000-4000-8000-000000000001', 'conv-1', 3008);
    const matter = await register.execute({
      ...baseInput, mergeTarget: target(3008, 'e0003008-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    const originalSince = matter.waitingSince!;
    // partner 裁决（可代执行声明）：WP → DPC——等待起点不清（日报与工具把 DPC 继续列为等待搭档）
    const done = await transition.execute({
      conversationId: 'conv-1', matterId: matter.id, to: 'DONE_PENDING_CONFIRM', actor: 'partner',
      onBehalfOf: 'partner', resolution: '代搭档执行：4008合入（原话「4008合入」）',
    });
    expect(done.state).toBe('DONE_PENDING_CONFIRM');
    expect(done.waitingSince).toBe(originalSince);
    // partner 确认闭环：DPC → CLOSED——等待起点清空
    const closed = await transition.execute({
      conversationId: 'conv-1', matterId: matter.id, to: 'CLOSED', actor: 'partner',
      resolution: '代搭档执行：确认收尾',
    });
    expect(closed.state).toBe('CLOSED');
    expect(closed.waitingSince).toBeNull();
  });

  it('WAITING_OTTER → DPC（owner 宣称完成）写新一轮等待起点（原值为 NULL 不回退）', async () => {
    const matter = await register.execute({
      conversationId: 'conv-1', title: '回头再说的事', initialState: 'OPEN',
      carrierKind: 'scheduled_task', carrierRef: '1234abcd-2222-3333-4444-555555555555',
      ownerOtterId: 'otter-owner',
    });
    db.prepare('UPDATE matters SET owner_otter_id=? WHERE id=?').run('otter-owner', matter.id);
    expect(matter.waitingSince).toBeNull();
    const claimed = await transition.execute({
      conversationId: 'conv-1', matterId: matter.id, to: 'WAITING_OTTER', actor: 'otter-owner',
    });
    expect(claimed.waitingSince).toBeNull();
    const done = await transition.execute({
      conversationId: 'conv-1', matterId: matter.id, to: 'DONE_PENDING_CONFIRM', actor: 'otter-owner',
      resolution: '已核完残余义务',
    });
    expect(done.waitingSince).toBeTruthy();
  });

  it('索引创建失败退化形态：无索引时事务化守卫插入仍原子（并发恰一成功 + 直插拦截）', async () => {
    seedEvidence('e0003009-0000-4000-8000-000000000001', 'conv-1', 3009);
    seedEvidence('e0003009-0000-4000-8000-000000000002', 'conv-1', 3009);
    // 模拟存量脏数据形态：索引不可用（如建索引前已有重复行导致创建失败）
    db.prepare('DROP INDEX IF EXISTS idx_matters_single_waiting_per_target').run();
    // 守卫插入本身原子：第二条同 PR 非终态被事务内查重拦截
    await expect(repo.createWithSingleWaitingGuard({
      id: 'gg000000-0000-4000-8000-00000000000A', conversationId: 'conv-1', title: '守卫 A',
      originMessageId: null, ownerOtterId: null, level: 'L2', closureKind: null,
      carrierKind: 'partner_board', carrierRef: null,
      mergeTarget: target(3009, 'e0003009-0000-4000-8000-000000000001'),
      state: 'WAITING_PARTNER', waitingOn: 'partner', waitingFor: null, payload: null,
      resolution: null, resolvedBy: null, waitingSince: '2026-12-22T00:00:00.000Z',
      createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', closedAt: null,
    } as never)).resolves.toBeUndefined();
    await expect(repo.createWithSingleWaitingGuard({
      id: 'gg000000-0000-4000-8000-00000000000B', conversationId: 'conv-1', title: '守卫 B',
      originMessageId: null, ownerOtterId: null, level: 'L2', closureKind: null,
      carrierKind: 'partner_board', carrierRef: null,
      mergeTarget: target(3009, 'e0003009-0000-4000-8000-000000000002'),
      state: 'WAITING_PARTNER', waitingOn: 'partner', waitingFor: null, payload: null,
      resolution: null, resolvedBy: null, waitingSince: '2026-12-22T00:00:00.000Z',
      createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', closedAt: null,
    } as never)).rejects.toMatchObject({ message: expect.stringMatching(/同 PR 单等待不变量/) });
    expect(await repo.findWaitingOnPartner()).toHaveLength(1);
    // 索引缺失不影响正常路径：SUPERSEDED 后同 PR 可重登
    await transition.execute({ conversationId: 'conv-1', matterId: 'gg000000-0000-4000-8000-00000000000A', to: 'SUPERSEDED', actor: 'otter-owner', resolution: '被新呈报取代' });
    const again = await register.execute({ ...baseInput, title: '守卫 C', mergeTarget: target(3009, 'e0003009-0000-4000-8000-000000000002'), originMessageId: 'yield-c' });
    expect(again.state).toBe('WAITING_PARTNER');
  });

  it('存量重复行导致索引创建失败时：initSchema 幂等不担启动且显式告警（退化不静默）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // 造出同 PR 双非终态的「存量脏库」：先绕过索引直插两条
      db.prepare('DROP INDEX IF EXISTS idx_matters_single_waiting_per_target').run();
      const dup = db.prepare(`
        INSERT INTO matters (
          id, conversation_id, title, origin_message_id, owner_otter_id, level, closure_kind,
          carrier_kind, carrier_ref, merge_target, state, waiting_on, waiting_for, payload,
          resolution, resolved_by, waiting_since, created_at, updated_at, closed_at
        ) VALUES (?, 'conv-1', '脏数据', NULL, NULL, 'L2', NULL, 'partner_board', NULL, ?,
          'WAITING_PARTNER', 'partner', NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)
      `);
      const dupTarget = JSON.stringify(target(3010, 'e0003010-0000-4000-8000-000000000001'));
      dup.run('dd000000-0000-4000-8000-00000000000A', dupTarget, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z');
      dup.run('dd000000-0000-4000-8000-00000000000B', dupTarget, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z');
      // 重复 initSchema：索引创建失败但启动不担、告警发出
      expect(() => initSchema(db)).not.toThrow();
      const warned = warnSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n');
      expect(warned).toContain('idx_matters_single_waiting_per_target 创建失败');
      expect(warned).toContain('UNIQUE');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
