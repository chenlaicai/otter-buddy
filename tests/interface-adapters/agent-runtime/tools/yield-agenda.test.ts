/**
 * 呈递回执议程附注行为测试。
 *
 * 边界契约（对话隔离第一性原则，2026-12-24 搭档裁定）：
 * - 本对话待办是要提出来的：默认议程主动列出本对话其他待拍板事项（排除本次刚登记件，全部列出），提示一并呈递给搭档；
 * - 其他对话的待办正常完全不应该出现：不列明细、不给计数行、不提跨对话工具（连「其他对话另有 N 件」也不出现）；
 * - 未传 conversationId 无法确认会话边界时保守返回空串。
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { buildPartnerDecisionAgenda } from '@interface-adapters/agent-runtime/tools/tool-factory';
import { parseMergeConfirmationTarget, parseMergePresentationTarget } from '@usecases/matter/merge-target';
import type { MatterRepository } from '@usecases/matter/matter-repository';
import type { MatterMergeTarget } from '@entities/matter/matter';

function matterShort(id: string): string {
  return `M-${id.slice(0, 8)}`;
}

describe('呈递议程附注（对话隔离：本对话待办主动提出 + 跨对话零出现）', () => {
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

  it('仅有跨对话等待事项：议程为空串，其他对话待办连计数提示都零出现', async () => {
    for (let j = 0; j < 7; j += 1) {
      const n = 5001 + j;
      const ev = `ee00001${String(j).padStart(2, '0')}-0000-4000-8000-000000000001`;
      seedEvidence(ev, 'conv-other', n);
      await register.execute({ ...baseInput, conversationId: 'conv-other', title: `别家对话历史决策点_${n}`, mergeTarget: target(n, ev), originMessageId: `yield-other-${j}` });
    }
    const freshEv = 'ee000019-0000-4000-8000-000000000001';
    seedEvidence(freshEv, 'conv-1', 5099);
    const fresh = await register.execute({ ...baseInput, title: '本次呈请 5099', mergeTarget: target(5099, freshEv), originMessageId: 'yield-2' });

    const agenda = await buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' });
    expect(agenda).toBe('');
  });

  it('本对话与跨对话并存：主动提出全部本对话待办（排除刚登记件），回执不含任何跨对话明细/计数/工具指引', async () => {
    const crossIds: string[] = [];
    for (let j = 0; j < 5; j += 1) {
      const n = 6200 + j;
      const ev = `ee00002${String(j).padStart(2, '0')}-0000-4000-8000-000000000001`;
      seedEvidence(ev, 'conv-other', n);
      const cross = await register.execute({ ...baseInput, conversationId: 'conv-other', title: `他对话待办_${n}`, mergeTarget: target(n, ev), originMessageId: `yield-cross-${j}` });
      crossIds.push(matterShort(cross.id));
    }
    for (let i = 0; i < 8; i += 1) {
      const n = 6100 + i;
      const ev = `ee00003${String(i).padStart(2, '0')}-0000-4000-8000-000000000001`;
      seedEvidence(ev, 'conv-1', n);
      await register.execute({ ...baseInput, title: `本对话待办标题_${i}`, mergeTarget: target(n, ev), originMessageId: `yield-same-${i}` });
    }
    const freshEv = 'ee000039-0000-4000-8000-000000000001';
    seedEvidence(freshEv, 'conv-1', 6299);
    const fresh = await register.execute({ ...baseInput, title: '本次呈请 6299', mergeTarget: target(6299, freshEv), originMessageId: 'yield-fresh' });

    const agenda = await buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' });
    const bulletLines = agenda.split('\n').filter(line => line.startsWith('- M-'));

    // 本对话 8 条存量全部提出（不设 5 条截断、不写「无关不强行并入」），排除本次刚登记件
    expect(bulletLines).toHaveLength(8);
    for (let i = 0; i < 8; i += 1) expect(agenda).toContain(`本对话待办标题_${i}`);
    expect(agenda).toContain('一并提出');
    expect(agenda).not.toContain('「本次呈请 6299」');
    expect(agenda).not.toContain('PR #6299');

    // 跨对话零出现：明细、计数（5 件 / 跨对话 / 其他对话）、跨对话拉取工具提示均不得出现
    for (const cid of crossIds) expect(agenda).not.toContain(cid);
    expect(agenda).not.toContain('他对话待办_');
    expect(agenda).not.toContain('6200');
    expect(agenda).not.toContain('6204');
    expect(agenda).not.toContain('5 件');
    expect(agenda).not.toContain('跨对话');
    expect(agenda).not.toContain('其他对话');
    expect(agenda).not.toContain('list_partner_pending_matters');
    expect(agenda).not.toContain('并入本次决策卡');

    // 未传 conversationId 无法确认隔离边界：保守返回空串
    expect(await buildPartnerDecisionAgenda(repo, fresh.id, {})).toBe('');
  });

  it('无本对话其他等待事项（即使跨对话有存量）：议程为空串（不产生噪音注记）', async () => {
    const crossEv = 'ee000040-0000-4000-8000-000000000001';
    seedEvidence(crossEv, 'conv-other', 4300);
    await register.execute({ ...baseInput, conversationId: 'conv-other', mergeTarget: target(4300, crossEv), originMessageId: 'yield-cross' });
    const ev = 'ee000041-0000-4000-8000-000000000001';
    seedEvidence(ev, 'conv-1', 4101);
    const only = await register.execute({ ...baseInput, mergeTarget: target(4101, ev), originMessageId: 'yield-1' });
    expect(await buildPartnerDecisionAgenda(repo, only.id, { conversationId: 'conv-1' })).toBe('');
  });

  it('多件待授权 PR 并存：议程全列议题且明确要求各 PR 独立消息授权（不破坏唯一 PR 合入证据绑定）', async () => {
    const evA = 'ee000051-0000-4000-8000-000000000001';
    const evB = 'ee000052-0000-4000-8000-000000000001';
    const urlA = 'https://github.com/chenlaicai/otter-buddy/pull/7001';
    const urlB = 'https://github.com/chenlaicai/otter-buddy/pull/7002';
    seedEvidence(evA, 'conv-1', 7001);
    seedEvidence(evB, 'conv-1', 7002);
    await register.execute({ ...baseInput, title: '授权合入 7001', mergeTarget: target(7001, evA), originMessageId: 'yield-a' });
    await register.execute({ ...baseInput, title: '授权合入 7002', mergeTarget: target(7002, evB), originMessageId: 'yield-b' });

    const agenda = await buildPartnerDecisionAgenda(repo, 'not-this-turn', { conversationId: 'conv-1' });
    expect(agenda).toContain('授权合入 7001');
    expect(agenda).toContain('授权合入 7002');
    expect(agenda).toContain('各自单独一条消息呈递');
    expect(agenda).toContain('一条消息只含一个 PR 链接');

    // 生产授权证据解析器实证：两条独立消息各自可绑定；塞进同一条消息后即便点其中一张卡也无法绑定
    const bodyA = (db.prepare('SELECT body FROM entries WHERE id = ?').get(evA) as { body: string }).body;
    const bodyB = (db.prepare('SELECT body FROM entries WHERE id = ?').get(evB) as { body: string }).body;
    expect(parseMergePresentationTarget(bodyA)?.number).toBe(7001);
    expect(parseMergePresentationTarget(bodyB)?.number).toBe(7002);

    const combined = `${urlA}\n${urlB}\n\n` + bodyA.slice(bodyA.indexOf('```html-card')) + '\n\n' + bodyB.slice(bodyB.indexOf('```html-card'));
    expect(parseMergePresentationTarget(combined)).toBeNull();
    expect(parseMergeConfirmationTarget(combined, 0)).toBeNull();
    expect(parseMergeConfirmationTarget(combined, 1)).toBeNull();
  });

  it('small 型不生成议程（权限闸保持）', async () => {
    const ev = 'ee000013-0000-4000-8000-000000000001';
    seedEvidence(ev, 'conv-1', 4201);
    await register.execute({ ...baseInput, mergeTarget: target(4201, ev), originMessageId: 'yield-1' });
    expect(await buildPartnerDecisionAgenda(repo, 'other-id', { conversationId: 'conv-1', forOtterType: 'small' })).toBe('');
  });

  it('议程查询下推 conversationId：仓储仅在收到本对话 ID 时返回数据（否则抛错触发降级）', async () => {
    const ev = 'ee000061-0000-4000-8000-000000000001';
    seedEvidence(ev, 'conv-1', 6101);
    const old = await register.execute({ ...baseInput, title: '本对话旧决策', mergeTarget: target(6101, ev), originMessageId: 'yield-old' });
    // 模拟 SQL 已按 conversationId 过滤的仓储契约：未传或传错会话 ID 即抛错，议程降级返回空串；
    // 因此返回非空议程等价于仓储收到正确的 conversationId 并返回了该会话数据。
    const scopedRepo = {
      findWaitingOnPartner: async (conversationId?: string) => {
        if (conversationId !== 'conv-1') throw new Error('missing conversation scope');
        return [old];
      },
    } as unknown as MatterRepository;

    const agenda = await buildPartnerDecisionAgenda(scopedRepo, 'not-this-turn', { conversationId: 'conv-1' });
    expect(agenda).toContain('本对话旧决策');
    expect(agenda).not.toContain('其他会话');
  });

  it('S3（F20261224yvisx）：只有 DPC 存量时议程为空串——确认收尾不进拍板议程', async () => {
    seedEvidence('ee000004-0000-4000-8000-000000000001', 'conv-1', 4301);
    const dpc = await register.execute({ ...baseInput, title: '交付收尾确认', mergeTarget: target(4301, 'ee000004-0000-4000-8000-000000000001'), originMessageId: 'yield-1' });
    db.prepare("UPDATE matters SET state = 'DONE_PENDING_CONFIRM' WHERE id = ?").run(dpc.id);
    seedEvidence('ee000004-0000-4000-8000-000000000002', 'conv-1', 4302);
    const fresh = await register.execute({ ...baseInput, title: '本次呈请 4302', mergeTarget: target(4302, 'ee000004-0000-4000-8000-000000000002'), originMessageId: 'yield-2' });
    expect(await buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' })).toBe('');
  });

  it('S3：DPC 与 WAITING_PARTNER 并存时只列 WAITING_PARTNER', async () => {
    seedEvidence('ee000005-0000-4000-8000-000000000001', 'conv-1', 4401);
    const dpc = await register.execute({ ...baseInput, title: '交付收尾确认', mergeTarget: target(4401, 'ee000005-0000-4000-8000-000000000001'), originMessageId: 'yield-1' });
    db.prepare("UPDATE matters SET state = 'DONE_PENDING_CONFIRM' WHERE id = ?").run(dpc.id);
    seedEvidence('ee000005-0000-4000-8000-000000000002', 'conv-1', 4402);
    const wp = await register.execute({ ...baseInput, title: '真拍板项', mergeTarget: target(4402, 'ee000005-0000-4000-8000-000000000002'), originMessageId: 'yield-2' });
    seedEvidence('ee000005-0000-4000-8000-000000000003', 'conv-1', 4403);
    const fresh = await register.execute({ ...baseInput, title: '本次呈请 4403', mergeTarget: target(4403, 'ee000005-0000-4000-8000-000000000003'), originMessageId: 'yield-3' });
    const agenda = await buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' });
    expect(agenda).toContain('真拍板项');
    expect(agenda).not.toContain('交付收尾确认');
    expect(agenda).not.toContain(wp.id);
  });

  it('仓储查询异常：返回空串不抛错（best-effort 注记，不阻断登记主流程）', async () => {
    const brokenRepo = {
      findWaitingOnPartner: async () => { throw new Error('disk I/O error'); },
    } as unknown as MatterRepository;
    await expect(buildPartnerDecisionAgenda(brokenRepo, 'any-id', { conversationId: 'conv-1' })).resolves.toBe('');
  });
});
