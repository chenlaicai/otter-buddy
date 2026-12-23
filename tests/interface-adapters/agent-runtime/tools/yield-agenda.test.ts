/**
 * 聚合呈递议程行为测试（搭档 2026-12-23 诉求：呈递时把挂在待办上的事项一并带到搭档面前，
 * 一次处理完所有决策点）。
 *
 * buildPartnerDecisionAgenda：登记成功后生成的附注——引导獭把存量决策点与本呈请一并呈上。
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { buildPartnerDecisionAgenda } from '@interface-adapters/agent-runtime/tools/tool-factory';
import type { MatterRepository } from '@usecases/matter/matter-repository';
import type { MatterMergeTarget } from '@entities/matter/matter';

describe('聚合呈递议程（yield 登记回执附注）', () => {
  let db: InstanceType<typeof Database>;
  let repo: MatterRepository;
  let register: RegisterMatter;
  let seq = 0;

  function seedEvidence(id: string, prNumber: number): void {
    seq += 1;
    const url = `https://github.com/chenlaicai/otter-buddy/pull/${prNumber}`;
    const body = `请拍板合入\n\n${url}\n\n`
      + '```html-card title="合入"\n<div>是否合入</div>\n'
      + '<button id="merge-action">合入</button>\n<script>'
      + `document.getElementById('merge-action').addEventListener('click', () => { otterCard.submit({ summary: '${prNumber}合入', data: { pr: ${prNumber} } }); })`
      + '</script>\n```\n';
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, 'conv-1', ?, 'speak', 'otter', 'otter-owner', ?, NULL, NULL,
        'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-16T00:00:00.000Z', NULL)
    `).run(id, seq, body);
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
  });
  afterEach(() => db.close());

  const baseInput = {
    conversationId: 'conv-1',
    title: 'L2 终审：请拍板是否合入',
    level: 'L2' as const,
    initialState: 'WAITING_PARTNER' as const,
  };

  it('有存量等待事项：议程含旧件短锚/标题/PR 号与聚合指引，排除刚登记的新件', async () => {
    seedEvidence('ee000001-0000-4000-8000-000000000001', 4001);
    seedEvidence('ee000001-0000-4000-8000-000000000002', 4002);
    const old = await register.execute({ ...baseInput, title: '旧决策点 4001', mergeTarget: target(4001, 'ee000001-0000-4000-8000-000000000001'), originMessageId: 'yield-1' });
    const fresh = await register.execute({ ...baseInput, title: '本次呈请 4002', mergeTarget: target(4002, 'ee000001-0000-4000-8000-000000000002'), originMessageId: 'yield-2' });

    const agenda = await buildPartnerDecisionAgenda(repo, fresh.id);
    expect(agenda).toContain('[聚合呈递]');
    expect(agenda).toContain(`M-${old.id.slice(0, 8)}`);
    expect(agenda).toContain('旧决策点 4001');
    expect(agenda).toContain('PR #4001');
    expect(agenda).not.toContain(fresh.id); // 刚登记的新件不在议程里（它就是本次呈请本身）
    expect(agenda).toContain('一次带到搭档面前处理完');
  });

  it('无其他等待事项：议程为空串（不产生噪音注记）', async () => {
    seedEvidence('ee000002-0000-4000-8000-000000000001', 4101);
    const only = await register.execute({ ...baseInput, mergeTarget: target(4101, 'ee000002-0000-4000-8000-000000000001'), originMessageId: 'yield-1' });
    expect(await buildPartnerDecisionAgenda(repo, only.id)).toBe('');
  });

  it('超 10 件：只列前 10 并提示查全量', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const ev = `ee000003-0000-4000-8000-${String(i).padStart(12, '0')}`;
      seedEvidence(ev, 4200 + i);
      ids.push((await register.execute({ ...baseInput, title: `决策点 ${i}`, mergeTarget: target(4200 + i, ev), originMessageId: `yield-${i}` })).id);
    }
    const agenda = await buildPartnerDecisionAgenda(repo, ids[0]!);
    expect(agenda).toContain('还有 11 件');
    expect((agenda.match(/^- /gm) ?? []).length).toBeLessThanOrEqual(10);
    expect(agenda).toContain('list_partner_pending_matters');
  });

  it('仓储查询异常：返回空串不抛错（best-effort 注记，不阻断登记主流程）', async () => {
    const brokenRepo = {
      findWaitingOnPartner: async () => { throw new Error('disk I/O error'); },
    } as unknown as MatterRepository;
    await expect(buildPartnerDecisionAgenda(brokenRepo, 'any-id')).resolves.toBe('');
  });
});
