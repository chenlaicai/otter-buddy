/**
 * 对话区代执行确认范围能力测试（F20261222mtred M5.3）。
 *
 * 场景源自 #2212 matter-confirm-scope（面板按钮确认窗口）——面板交互移除后，
 * 「确认后不续做/不关别件」的行为验证迁移为对话区代执行形态（行为验证不降级）：
 * 代执行确认只关被锚定事项、不关闭同对话其他事项、不产生范围外授权回执。
 *
 * 真实仓储（SQLite :memory:）+ 真实 TransitionMatter usecase——复刻守卫=自我证明。
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import type { MatterRepository } from '@usecases/matter/matter-repository';

const OWNER = 'otter-owner-1111';

function evidenceBody(number: number): string {
  const url = `https://github.com/chenlaicai/otter-buddy/pull/${number}`;
  return `请拍板合入\n\n${url}\n\n`
    + '```html-card title="合入"\n<div>是否合入</div>\n'
    + '<button id="merge-action">合入</button>\n<script>'
    + `document.getElementById('merge-action').addEventListener('click', () => { otterCard.submit({ summary: '${number}合入', data: { pr: ${number} } }); })`
    + '</script>\n```\n';
}

describe('对话区代执行确认只关被锚定事项（F20261222mtred M5.3）', () => {
  let db: InstanceType<typeof Database>;
  let repo: MatterRepository;
  let register: RegisterMatter;
  let transition: TransitionMatter;
  let entrySeq = 0;

  function seedEvidence(id: string, prNumber: number): void {
    entrySeq += 1;
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, ?, ?, 'speak', 'otter', ?, ?, NULL, NULL,
        'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-16T00:00:00.000Z', NULL)
    `).run(id, 'conv-1', entrySeq, OWNER, evidenceBody(prNumber));
  }

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    db.prepare("INSERT INTO otters (id, name, type) VALUES (?, '大獭', 'big')").run(OWNER);
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-1', '一会话', 'active')").run();
    repo = new SqliteMatterRepository(db);
    register = new RegisterMatter(repo);
    transition = new TransitionMatter(repo);
  });
  afterEach(() => db.close());

  it('代执行确认（CLOSED）只关被锚定事项：同对话其他等待中事项不受影响', async () => {
    seedEvidence('e1004001-0000-4000-8000-000000000001', 4001);
    seedEvidence('e1004002-0000-4000-8000-000000000001', 4002);
    const target = await register.execute({
      conversationId: 'conv-1', title: 'PR 4001 终审', level: 'L2', initialState: 'WAITING_PARTNER',
      payload: '{"layer1":"是否合入 4001"}', originMessageId: 'y-1',
      mergeTarget: { host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 4001, sourceRef: 'e1004001-0000-4000-8000-000000000001' },
    });
    const other = await register.execute({
      conversationId: 'conv-1', title: 'PR 4002 终审（另一件独立事项）', level: 'L2', initialState: 'WAITING_PARTNER',
      payload: '{"layer1":"是否合入 4002"}', originMessageId: 'y-2',
      mergeTarget: { host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 4002, sourceRef: 'e1004002-0000-4000-8000-000000000001' },
    });
    // 搭档原话锚定 target 一件——代执行确认只关它
    const confirmed = await transition.execute({
      conversationId: 'conv-1', matterId: target.id, to: 'CLOSED',
      actor: `otter:${OWNER}`, onBehalfOf: 'partner',
      resolution: '代搭档执行：4001合入（原话「4001合入」）',
    });
    expect(confirmed.state).toBe('CLOSED');
    // 其他事项不受影响：仍 WAITING_PARTNER、无 resolution、无 closedAt
    const otherAfter = await repo.findById(other.id);
    expect(otherAfter?.state).toBe('WAITING_PARTNER');
    expect(otherAfter?.resolution).toBeNull();
    expect(otherAfter?.closedAt).toBeNull();
    // 等待清单视图：确认后只剩另一件
    const waiting = await repo.findWaitingOnPartner();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.id).toBe(other.id);
  });

  it('确认决议不含范围外授权：resolution 只承载被锚定事项的结论原文', async () => {
    seedEvidence('e1004003-0000-4000-8000-000000000001', 4003);
    const target = await register.execute({
      conversationId: 'conv-1', title: 'PR 4003 终审', level: 'L2', initialState: 'WAITING_PARTNER',
      payload: '{"layer1":"是否合入 4003"}', originMessageId: 'y-3',
      mergeTarget: { host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 4003, sourceRef: 'e1004003-0000-4000-8000-000000000001' },
    });
    const confirmed = await transition.execute({
      conversationId: 'conv-1', matterId: target.id, to: 'CLOSED',
      actor: `otter:${OWNER}`, onBehalfOf: 'partner',
      resolution: '代搭档执行：4003合入（原话「4003合入」）',
    });
    // resolution 是搭档结论的留痕，不是授权范围声明——不含「同类」「其余」「全部」等外延词
    expect(confirmed.resolution).not.toMatch(/同类|其余|全部|一并/);
    expect(confirmed.resolution).toContain('4003');
  });
});
