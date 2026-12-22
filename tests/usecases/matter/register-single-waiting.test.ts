/**
 * 同 PR 单等待不变量硬闸（F20261222mtred M1）单测——先红后绿。
 *
 * 不变量：同一 mergeTarget（repository+number 复合键）同时最多一条非终态 matter。
 * 语义判断（同一决定的更新呈报 vs 不同决定）归獭显式处置——机械闸只保证不变量，不猜语义。
 *
 * 真实仓储（SQLite :memory:）而非 mock：拒绝路径依赖 findByConversation 的 openOnly 语义
 * 与 merge_target 证据校验，mock 复刻会自我证明（判别力归零）。
 * merge_target 证据沿 merge-target.test.ts 模式：真实 entries speak + canonical PR URL + 唯一 submit 同号。
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import type { MatterRepository } from '@usecases/matter/matter-repository';
import type { MatterMergeTarget } from '@entities/matter/matter';

function mergeEvidenceBody(number: number, repository = 'chenlaicai/otter-buddy'): string {
  const url = `https://github.com/${repository}/pull/${number}`;
  return `请拍板合入\n\n${url}\n\n`
    + '```html-card title="合入"\n<div>是否合入</div>\n'
    + '<button id="merge-action">合入</button>\n<script>'
    + `document.getElementById('merge-action').addEventListener('click', () => { otterCard.submit({ summary: '${number}合入', data: { pr: ${number} } }); })`
    + '</script>\n```\n';
}

describe('同 PR 单等待不变量硬闸（登记拒绝 + 獭显式处置）', () => {
  let db: InstanceType<typeof Database>;
  let repo: MatterRepository;
  let register: RegisterMatter;
  let transition: TransitionMatter;
  let seq = 0;

  /** 种真实同会话 speak 证据（merge_target 校验入口） */
  function seedEvidence(id: string, conversationId = 'conv-1', prNumber = 3000, repository = 'chenlaicai/otter-buddy'): void {
    seq += 1;
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, ?, ?, 'speak', 'otter', 'otter-owner', ?, NULL, NULL,
        'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-16T00:00:00.000Z', NULL)
    `).run(id, conversationId, seq, mergeEvidenceBody(prNumber, repository));
  }

  function target(number: number, evidenceId: string, repository = 'chenlaicai/otter-buddy'): MatterMergeTarget {
    return { host: 'github.com', repository, number, sourceRef: evidenceId };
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
    seedEvidence('e0003000-0000-4000-8000-000000000001', 'conv-1', 3000);
    const matter = await register.execute({
      ...baseInput, mergeTarget: target(3000, 'e0003000-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    expect(matter.state).toBe('WAITING_PARTNER');
    expect(matter.waitingSince).toBeTruthy();
    expect(matter.waitingOn).toBe('partner');
  });

  it('OPEN 登记（路径 2/3）waiting_since 为 NULL（等待起点只属等待搭档态）', async () => {
    const matter = await register.execute({
      conversationId: 'conv-1', title: '回头再说', initialState: 'OPEN',
      carrierKind: 'scheduled_task', carrierRef: '1234abcd-2222-3333-4444-555555555555',
    });
    expect(matter.waitingSince).toBeNull();
  });

  it('同 PR 第二条登记被拒（旧件 WAITING_PARTNER），回执含旧件锚点与两条处置路径', async () => {
    seedEvidence('e0003001-0000-4000-8000-000000000001', 'conv-1', 3001);
    seedEvidence('e0003001-0000-4000-8000-000000000002', 'conv-1', 3001);
    const first = await register.execute({
      ...baseInput, mergeTarget: target(3001, 'e0003001-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    await expect(register.execute({
      ...baseInput, title: '同 PR 另一个 payload 的请求', mergeTarget: target(3001, 'e0003001-0000-4000-8000-000000000002'),
      originMessageId: 'yield-2',
    })).rejects.toThrow(/同 PR 单等待不变量/);
    await expect(register.execute({
      ...baseInput, mergeTarget: target(3001, 'e0003001-0000-4000-8000-000000000002'), originMessageId: 'yield-3',
    })).rejects.toThrow(new RegExp(`M-${first.id.slice(0, 8)}`));
    await expect(register.execute({
      ...baseInput, mergeTarget: target(3001, 'e0003001-0000-4000-8000-000000000002'), originMessageId: 'yield-4',
    })).rejects.toThrow(/SUPERSEDED（reason 写明「被新呈报取代」）/);
    // 等待清单视图仍只有 1 条（不变量成立）
    expect(await repo.findWaitingOnPartner()).toHaveLength(1);
  });

  it('打回重呈报端到端：旧件终态化（SUPERSEDED）后同 PR 可重新登记，等待清单恒 1 条', async () => {
    seedEvidence('e0003002-0000-4000-8000-000000000001', 'conv-1', 3002);
    seedEvidence('e0003002-0000-4000-8000-000000000002', 'conv-1', 3002);
    const first = await register.execute({
      ...baseInput, mergeTarget: target(3002, 'e0003002-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    // 搭档打回 → 獭处置中（WAITING_OTTER）
    await transition.execute({
      conversationId: 'conv-1', matterId: first.id, to: 'WAITING_OTTER', actor: 'partner',
      waitingFor: '按打回意见修订',
    });
    // 修订完成，新一轮呈报（同 PR）——直接登记会被硬闸拒（旧件仍非终态）
    await expect(register.execute({
      ...baseInput, mergeTarget: target(3002, 'e0003002-0000-4000-8000-000000000002'), originMessageId: 'yield-2',
    })).rejects.toThrow(/同 PR 单等待不变量/);
    // 獭显式处置：旧件 SUPERSEDED（被新呈报取代）
    await transition.execute({
      conversationId: 'conv-1', matterId: first.id, to: 'SUPERSEDED', actor: `otter:${first.ownerOtterId}`,
      resolution: '代搭档流程：旧呈报被新呈报取代',
    });
    // 新件登记成功；等待清单恒 1 条（新件），旧件留痕可追溯
    const second = await register.execute({
      ...baseInput, mergeTarget: target(3002, 'e0003002-0000-4000-8000-000000000002'), originMessageId: 'yield-2',
    });
    const waiting = await repo.findWaitingOnPartner();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.id).toBe(second.id);
    expect(second.waitingSince).toBeTruthy();
    expect((await repo.findById(first.id))?.state).toBe('SUPERSEDED');
  });

  it('不同 PR 互不影响（repository+number 复合键）', async () => {
    seedEvidence('e0003003-0000-4000-8000-000000000001', 'conv-1', 3003);
    seedEvidence('e0003004-0000-4000-8000-000000000001', 'conv-1', 3004);
    seedEvidence('e0003003-0000-4000-8000-000000000002', 'conv-1', 3003, 'chenlaicai/other-repo');
    await register.execute({
      ...baseInput, mergeTarget: target(3003, 'e0003003-0000-4000-8000-000000000001'), originMessageId: 'yield-1',
    });
    const other = await register.execute({
      ...baseInput, title: '另一个 PR 的终审', mergeTarget: target(3004, 'e0003004-0000-4000-8000-000000000001'),
      originMessageId: 'yield-2',
    });
    const otherRepo = await register.execute({
      ...baseInput, title: '他仓同号 PR 的终审',
      mergeTarget: target(3003, 'e0003003-0000-4000-8000-000000000002', 'chenlaicai/other-repo'), originMessageId: 'yield-3',
    });
    expect(other.state).toBe('WAITING_PARTNER');
    expect(otherRepo.state).toBe('WAITING_PARTNER');
    expect(await repo.findWaitingOnPartner()).toHaveLength(3);
  });

  it('transition 进 WAITING_PARTNER 写 waiting_since、离开置 NULL（M2a 执行层）', async () => {
    const matter = await register.execute({
      conversationId: 'conv-1', title: '回头再说的事', initialState: 'OPEN',
      carrierKind: 'scheduled_task', carrierRef: '1234abcd-2222-3333-4444-555555555555',
    });
    expect(matter.waitingSince).toBeNull();
    // OPEN → WAITING_PARTNER（呈拍板）：写入等待起点
    const promoted = await transition.execute({
      conversationId: 'conv-1', matterId: matter.id, to: 'WAITING_PARTNER', actor: 'otter:x',
      waitingFor: '请裁决',
    });
    expect(promoted.waitingSince).toBeTruthy();
    // WAITING_PARTNER → WAITING_OTTER（打回认领）：清空
    const claimed = await transition.execute({
      conversationId: 'conv-1', matterId: matter.id, to: 'WAITING_OTTER', actor: 'partner',
    });
    expect(claimed.waitingSince).toBeNull();
  });
});
