/**
 * 同 PR 等待软闸行为测试（多角色多决策点合法并存）。
 *
 * 设计裁定（搭档 2026-12-23）：「是否同一决定的重复呈报」语义判断归獭——
 * 登记不再硬拦（硬拦会误伤同一 PR 的架构/UX/产品各自决策点），改为登记成功后
 * 附知情提醒（旧件锚点 + 处置指引）。历史重复打扰问题在展示层按 PR 分组解决。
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

describe('同 PR 等待软闸：并存合法 + 知情提醒', () => {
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

  it('分支 C：无旧件正常登记，WAITING_PARTNER 建行写 waiting_since', async () => {
    seedEvidence('e0003005-0000-4000-8000-000000000001', 'conv-1', 3005);
    const matter = await register.execute({
      ...baseInput, mergeTarget: target(3005, 'e0003005-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    expect(matter.state).toBe('WAITING_PARTNER');
    expect(matter.waitingSince).toBeTruthy();
    expect(await findSameTargetWaiting(repo, matter.mergeTarget!)).toHaveLength(1);
    expect(sameTargetWaitingNotice([])).toBe(''); // 无旧件则无提醒（调用方排除新件后组装）
  });

  it('OPEN 登记（路径 2/3）waiting_since 为 NULL（等待起点只属等待搭档态）', async () => {
    const matter = await register.execute({
      conversationId: 'conv-1', title: '回头再说的事', initialState: 'OPEN',
      carrierKind: 'scheduled_task', carrierRef: '1234abcd-2222-3333-4444-555555555555',
    });
    expect(matter.waitingSince).toBeNull();
  });

  it('同 PR 第二条登记成功并存（多决策点合法），findSameTargetWaiting 返回双条，提醒含旧件锚点', async () => {
    seedEvidence('e0003005-0000-4000-8000-000000000001', 'conv-1', 3005);
    seedEvidence('e0003005-0000-4000-8000-000000000002', 'conv-1', 3005);
    const first = await register.execute({
      ...baseInput, title: '架构决策点', mergeTarget: target(3005, 'e0003005-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    const second = await register.execute({
      ...baseInput, title: '产品决策点', mergeTarget: target(3005, 'e0003005-0000-4000-8000-000000000002'), originMessageId: 'yield-2',
    });
    // 并存合法：两条都在等待
    const waiting = await findSameTargetWaiting(repo, second.mergeTarget!);
    expect(waiting).toHaveLength(2);
    // 提醒含旧件锚点与处置指引，不含「登记拒绝」
    const notice = sameTargetWaitingNotice(waiting.filter(m => m.id !== second.id));
    expect(notice).toContain(`M-${first.id.slice(0, 8)}`);
    expect(notice).toContain('SUPERSEDED');
    expect(notice).toContain('不同决策点');
    expect(notice).not.toContain('登记拒绝');
  });

  it('提醒不遗漏列表截断区外的旧件（查重走 merge_target 精确索引，无 LIMIT）', async () => {
    seedEvidence('e0003006-0000-4000-8000-000000000001', 'conv-1', 3006);
    seedEvidence('e0003006-0000-4000-8000-000000000002', 'conv-1', 3006);
    const old = await register.execute({
      ...baseInput, title: '旧决策点', mergeTarget: target(3006, 'e0003006-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    // 塞 60 条更新事项（created_at 比旧件晚）——列表查询默认只取最新 50 条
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
    // 旧件在 created_at 倒序第 61 位——提醒仍能找到它（不漏放知情信息）
    const second = await register.execute({
      ...baseInput, title: '新决策点', mergeTarget: target(3006, 'e0003006-0000-4000-8000-000000000002'), originMessageId: 'yield-2',
    });
    const waiting = await findSameTargetWaiting(repo, second.mergeTarget!);
    expect(waiting.map(m => m.id)).toContain(old.id);
    expect(sameTargetWaitingNotice([old])).toContain(`M-${old.id.slice(0, 8)}`);
  });

  it('打回重呈报端到端：旧件终态化（SUPERSEDED）后不再出现在等待上下文里', async () => {
    seedEvidence('e0003007-0000-4000-8000-000000000001', 'conv-1', 3007);
    seedEvidence('e0003007-0000-4000-8000-000000000002', 'conv-1', 3007);
    const old = await register.execute({
      ...baseInput, mergeTarget: target(3007, 'e0003007-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    await transition.execute({
      conversationId: 'conv-1', matterId: old.id, to: 'SUPERSEDED', actor: `otter:${old.ownerOtterId}`,
      resolution: '被新呈报取代',
    });
    const fresh = await register.execute({
      ...baseInput, title: '更新呈报', mergeTarget: target(3007, 'e0003007-0000-4000-8000-000000000002'), originMessageId: 'yield-2',
    });
    const waiting = await findSameTargetWaiting(repo, fresh.mergeTarget!);
    expect(waiting.map(m => m.id)).not.toContain(old.id);
    expect(sameTargetWaitingNotice(waiting.filter(m => m.id !== fresh.id))).toBe('');
  });

  it('不同 PR 互不影响（repository+number 复合键）', async () => {
    seedEvidence('e0003008-0000-4000-8000-000000000001', 'conv-1', 3008);
    seedEvidence('e0003009-0000-4000-8000-000000000001', 'conv-1', 3009);
    const a = await register.execute({ ...baseInput, mergeTarget: target(3008, 'e0003008-0000-4000-8000-000000000001'), originMessageId: 'yield-a' });
    const b = await register.execute({ ...baseInput, mergeTarget: target(3009, 'e0003009-0000-4000-8000-000000000001'), originMessageId: 'yield-b' });
    expect(await findSameTargetWaiting(repo, a.mergeTarget!)).toHaveLength(1);
    expect(await findSameTargetWaiting(repo, b.mergeTarget!)).toHaveLength(1);
  });

  it('transition 进 WAITING_PARTNER 写 waiting_since、离开置 NULL（执行层）', async () => {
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
