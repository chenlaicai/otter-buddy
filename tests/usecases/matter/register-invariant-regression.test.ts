/**
 * 同 PR 等待软闸 + waiting_since 行为回归锚。
 *
 * 软闸（搭档 2026-12-23 设计裁定）：同 PR 多决策点并存合法，登记不拦只提醒——
 * 重复呈报的防线=登记回执知情提醒 + 展示层按 PR 分组（语义判断归獭）。
 * 本文件锁定：并存与并发双成功、终态迁移不回退、DPC 等待起点口径。
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter, findSameTargetWaiting, sameTargetWaitingNotice } from '@usecases/matter/register-matter';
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

describe('软闸回归：并发并存 / 终态迁移 / DPC 等待起点', () => {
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

  it('并发双登记（同 PR）：并存合法，双方都成功且双方都能查到对方（提醒信息完整）', async () => {
    seedEvidence('e0003006-0000-4000-8000-000000000001', 'conv-1', 3006);
    seedEvidence('e0003006-0000-4000-8000-000000000002', 'conv-1', 3006);
    const [first, second] = await Promise.allSettled([
      register.execute({ ...baseInput, title: '并发 A（架构决策点）', mergeTarget: target(3006, 'e0003006-0000-4000-8000-000000000001'), originMessageId: 'yield-a' }),
      register.execute({ ...baseInput, title: '并发 B（产品决策点）', mergeTarget: target(3006, 'e0003006-0000-4000-8000-000000000002'), originMessageId: 'yield-b' }),
    ]);
    // 多决策点并存合法：并发双成功，无一被拒
    expect(first.status).toBe('fulfilled');
    expect(second.status).toBe('fulfilled');
    const a = (first as PromiseFulfilledResult<{ id: string; mergeTarget: MatterMergeTarget }>).value;
    const b = (second as PromiseFulfilledResult<{ id: string; mergeTarget: MatterMergeTarget }>).value;
    // 双方的等待上下文都包含对方——提醒信息完整，不因并发交错遗漏
    const waitingFromA = await findSameTargetWaiting(repo, a.mergeTarget);
    const waitingFromB = await findSameTargetWaiting(repo, b.mergeTarget);
    expect(waitingFromA).toHaveLength(2);
    expect(waitingFromB).toHaveLength(2);
    const noticeForB = sameTargetWaitingNotice(waitingFromB.filter(m => m.id !== b.id));
    expect(noticeForB).toContain(`M-${a.id.slice(0, 8)}`);
  });

  it('唯一索引已拆除：schema 不再创建 idx_matters_single_waiting_per_target（软闸无库级硬拦）', () => {
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_matters_single_waiting_per_target'").all();
    expect(indexes).toHaveLength(0);
    // 存量库若残留旧索引（升级路径），initSchema 幂等 DROP 清理
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_matters_single_waiting_per_target
      ON matters(json_extract(merge_target, '$.number'))
      WHERE merge_target IS NOT NULL AND state IN ('OPEN', 'WAITING_PARTNER')
    `);
    initSchema(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_matters_single_waiting_per_target'").all()).toHaveLength(0);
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
});
