/**
 * 呈递回执议程附注行为测试。
 *
 * 边界契约：同对话其他存量等待事项可列出供参考（排除本次刚登记件）；
 * 跨对话等待事项默认不列明细（不暴露短锚/标题/PR 号），只给一行计数与边界提示，
 * 且绝不出现诱导并入当前决策卡的指令——跨对话明细只在搭档明确要求或清账场景由獭主动拉取。
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { buildPartnerDecisionAgenda } from '@interface-adapters/agent-runtime/tools/tool-factory';
import type { MatterRepository } from '@usecases/matter/matter-repository';
import type { MatterMergeTarget } from '@entities/matter/matter';

function matterShort(id: string): string {
  return `M-${id.slice(0, 8)}`;
}

describe('呈递议程附注（同对话参考 + 跨对话默认不注入明细）', () => {
  let db: InstanceType<typeof Database>;
  let repo: MatterRepository;
  let register: RegisterMatter;
  let seq = 0;

  function seedEvidence(id: string, conversationId: string, prNumber: number): void {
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
      ) VALUES (?, ?, ?, 'speak', 'otter', 'otter-owner', ?, NULL, NULL,
        'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-16T00:00:00.000Z', NULL)
    `).run(id, conversationId, seq, body);
  }

  function target(number: number, evidenceId: string): MatterMergeTarget {
    return { host: 'github.com', repository: 'chenlaicai/otter-buddy', number, sourceRef: evidenceId };
  }

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    db.prepare("INSERT INTO otters (id, name, type) VALUES ('otter-owner', '大獭', 'big')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-1', '一会话', 'active'), ('conv-other', '另一会话', 'active')").run();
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

  it('跨对话等待事项：不列短锚/标题/PR 号明细，不含并入诱导，只给计数与边界提示', async () => {
    const otherEv = 'ee000010-0000-4000-8000-000000000001';
    seedEvidence(otherEv, 'conv-other', 5001);
    const cross = await register.execute({
      ...baseInput, conversationId: 'conv-other',
      title: '别家对话的历史决策点 5001', mergeTarget: target(5001, otherEv), originMessageId: 'yield-other',
    });
    const freshEv = 'ee000010-0000-4000-8000-000000000002';
    seedEvidence(freshEv, 'conv-1', 5002);
    const fresh = await register.execute({ ...baseInput, title: '本次呈请 5002', mergeTarget: target(5002, freshEv), originMessageId: 'yield-2' });

    const agenda = await buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' });
    expect(agenda).toContain('跨对话');
    expect(agenda).toContain('1 件');
    expect(agenda).toContain('list_partner_pending_matters');
    expect(agenda).not.toContain(matterShort(cross.id));
    expect(agenda).not.toContain('别家对话的历史决策点');
    expect(agenda).not.toContain('5001');
    expect(agenda).not.toContain('并入本次决策卡');
    expect(agenda).not.toContain('多事项多按钮');
  });

  it('同对话其他存量等待事项可列出并排除刚登记新件；未传 conversationId 时保守按跨对话处理不列明细', async () => {
    const sameEv = 'ee000011-0000-4000-8000-000000000001';
    seedEvidence(sameEv, 'conv-1', 4001);
    const sameOld = await register.execute({ ...baseInput, title: '本对话旧决策点 4001', mergeTarget: target(4001, sameEv), originMessageId: 'yield-1' });
    const crossEv = 'ee000011-0000-4000-8000-000000000002';
    seedEvidence(crossEv, 'conv-other', 4003);
    await register.execute({ ...baseInput, conversationId: 'conv-other', title: '跨对话决策点 4003', mergeTarget: target(4003, crossEv), originMessageId: 'yield-cross' });
    const freshEv = 'ee000011-0000-4000-8000-000000000003';
    seedEvidence(freshEv, 'conv-1', 4002);
    const fresh = await register.execute({ ...baseInput, title: '本次呈请 4002', mergeTarget: target(4002, freshEv), originMessageId: 'yield-2' });

    const agenda = await buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' });
    expect(agenda).toContain(sameOld.id.slice(0, 8));
    expect(agenda).toContain('本对话旧决策点 4001');
    expect(agenda).not.toContain('本次呈请 4002');
    expect(agenda).not.toContain('跨对话决策点 4003');
    expect(agenda).not.toContain('4003');

    const noConvAgenda = await buildPartnerDecisionAgenda(repo, fresh.id, {});
    expect(noConvAgenda).not.toContain('本对话旧决策点 4001');
    expect(noConvAgenda).not.toContain('跨对话决策点 4003');
  });

  it('同对话超过 5 条只列前 5 条并给 list_matters 溢出入口，跨对话只计数不混入明细', async () => {
    for (let i = 0; i < 12; i += 1) {
      const n = 6100 + i;
      const ev = `ee00002${String(i).padStart(2, '0')}-0000-4000-8000-000000000001`;
      seedEvidence(ev, 'conv-1', n);
      await register.execute({ ...baseInput, title: `本对话待办标题_${i}`, mergeTarget: target(n, ev), originMessageId: `yield-same-${i}` });
    }
    for (let j = 0; j < 3; j += 1) {
      const n = 6200 + j;
      const ev = `ee00003${String(j).padStart(2, '0')}-0000-4000-8000-000000000001`;
      seedEvidence(ev, 'conv-other', n);
      await register.execute({ ...baseInput, conversationId: 'conv-other', title: `他对话待办标题_${j}`, mergeTarget: target(n, ev), originMessageId: `yield-cross-${j}` });
    }
    const freshEv = 'ee000039-0000-4000-8000-000000000001';
    seedEvidence(freshEv, 'conv-1', 6299);
    const fresh = await register.execute({ ...baseInput, title: '本次呈请 6299', mergeTarget: target(6299, freshEv), originMessageId: 'yield-fresh' });

    const agenda = await buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' });
    const listedSameTitles = Array.from({ length: 12 }, (_, i) => `本对话待办标题_${i}`).filter(t => agenda.includes(t));
    const bulletLines = agenda.split('\n').filter(line => line.startsWith('- M-'));

    expect(bulletLines).toHaveLength(5);
    expect(listedSameTitles).toHaveLength(5);
    expect(agenda).toContain('本对话另有 12 件等待事项');
    expect(agenda).toContain('本对话另有 7 件，查 list_matters');
    expect(agenda).not.toContain('「本次呈请 6299」');
    expect(agenda).not.toContain('PR #6299');
    expect(agenda).not.toContain('他对话待办标题_');
    expect(agenda).toContain('其他对话另有 3 件等待事项');
    expect(agenda).not.toContain('6200');
    expect(agenda).not.toContain('6201');
    expect(agenda).not.toContain('6202');
    expect(agenda).not.toContain('并入本次决策卡');
  });

  it('无其他等待事项：议程为空串（不产生噪音注记）', async () => {
    const ev = 'ee000012-0000-4000-8000-000000000001';
    seedEvidence(ev, 'conv-1', 4101);
    const only = await register.execute({ ...baseInput, mergeTarget: target(4101, ev), originMessageId: 'yield-1' });
    expect(await buildPartnerDecisionAgenda(repo, only.id, { conversationId: 'conv-1' })).toBe('');
  });

  it('small 型不生成跨对话计数议程（权限闸保持）', async () => {
    const ev = 'ee000013-0000-4000-8000-000000000001';
    seedEvidence(ev, 'conv-other', 4201);
    await register.execute({ ...baseInput, conversationId: 'conv-other', mergeTarget: target(4201, ev), originMessageId: 'yield-1' });
    expect(await buildPartnerDecisionAgenda(repo, 'other-id', { conversationId: 'conv-1', forOtterType: 'small' })).toBe('');
  });

  it('仓储查询异常：返回空串不抛错（best-effort 注记，不阻断登记主流程）', async () => {
    const brokenRepo = {
      findWaitingOnPartner: async () => { throw new Error('disk I/O error'); },
    } as unknown as MatterRepository;
    await expect(buildPartnerDecisionAgenda(brokenRepo, 'any-id', { conversationId: 'conv-1' })).resolves.toBe('');
  });
});
