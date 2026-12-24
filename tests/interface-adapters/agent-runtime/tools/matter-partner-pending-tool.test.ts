/**
 * list_partner_pending_matters 工具行为测试——输出契约与超期边界（先红后绿）。
 *
 * 覆盖审视实证缺口：
 * - 超期判定按经过时长直判（>72h 即标 ⚠️）——先取整天数再比较会把 3 天 1 小时错判成「3 天未超期」
 * - 输出契约：payload 原文 / originMessageId / mergeTarget.sourceRef / fallback 标注
 * - 重发口径分级：PR 事项经 sourceRef 下钻重放；非 PR 事项据实复述，不伪造按钮
 */
import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { createListPartnerPendingMattersTool } from '@interface-adapters/agent-runtime/tools/matter-partner-pending-tool';
import type { AgentTool, ToolContext } from '@usecases/ports/agent-tools';
import type { MatterRepository } from '@usecases/matter/matter-repository';

const NOW = Date.parse('2026-12-25T12:00:00.000Z');

function hoursAgo(hours: number): string {
  return new Date(NOW - hours * 3_600_000).toISOString();
}

describe('list_partner_pending_matters 工具行为', () => {
  let db: InstanceType<typeof Database>;
  let repo: MatterRepository;
  let tool: AgentTool;
  let seq = 0;

  function seedEvidence(id: string, prNumber: number): void {
    seq += 1;
    const url = `https://github.com/chenlaicai/otter-buddy/pull/${prNumber}`;
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, 'conv-1', ?, 'speak', 'otter', 'otter-owner', ?, NULL, NULL,
        'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-16T00:00:00.000Z', NULL)
    `).run(id, seq, `请拍板合入\n\n${url}\n\nhttps://github.com/chenlaicai/otter-buddy/pull/${prNumber}`);
  }

  beforeEach(() => {
    // 工具内部用真实时钟计算等待时长——固定到基准时刻，超期边界才有确定性
    vi.useFakeTimers({ now: NOW });
    db = new Database(':memory:');
    initSchema(db);
    db.prepare("INSERT INTO otters (id, name, type) VALUES ('otter-owner', '大獭', 'big')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-1', '一会话', 'active')").run();
    repo = new SqliteMatterRepository(db);
    const ctx = { conversationId: 'conv-1', otterId: 'otter-owner', otterType: 'big' } as ToolContext;
    tool = createListPartnerPendingMattersTool(ctx, repo);
  });
  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  /** 直插（工具只读等待清单，登记时间由测试控制 waiting_since 即可） */
  function insertWaiting(matter: {
    id: string; title: string; state?: string; waitingSince: string | null; createdAt: string;
    mergeTarget?: { host: string; repository: string; number: number; sourceRef: string } | null;
    payload?: string | null; originMessageId?: string | null; level?: string | null;
  }): void {
    db.prepare(`
      INSERT INTO matters (
        id, conversation_id, title, origin_message_id, owner_otter_id, level, closure_kind,
        carrier_kind, carrier_ref, merge_target, state, waiting_on, waiting_for, payload,
        resolution, resolved_by, waiting_since, created_at, updated_at, closed_at
      ) VALUES (?, 'conv-1', ?, ?, 'otter-owner', ?, NULL, 'partner_board', NULL, ?, ?,
        'partner', '请拍板', ?, NULL, NULL, ?, ?, ?, NULL)
    `).run(
      matter.id, matter.title, matter.originMessageId ?? null, matter.level ?? 'L2',
      matter.mergeTarget ? JSON.stringify(matter.mergeTarget) : null,
      matter.state ?? 'WAITING_PARTNER', matter.payload ?? null,
      matter.waitingSince, matter.createdAt, matter.createdAt,
    );
  }

  async function run(): Promise<string> {
    const res = await tool.execute!('tool-1', {});
    const text = Array.isArray(res.content) ? res.content.map(c => ('text' in c ? c.text : '')).join('') : String(res);
    return text;
  }

  it('等待 3 天 1 小时即标超期（>72h 直判，不受取整影响）', async () => {
    insertWaiting({
      id: 'oo000000-0000-4000-8000-000000000001', title: '73 小时前开始等的事项',
      waitingSince: hoursAgo(73), createdAt: hoursAgo(73),
    });
    const text = await run();
    expect(text).toContain('⚠️超3天建议重发决策卡');
    expect(text).toContain('已等 3 天');
  });

  it('等待 2 天 23 小时不标超期（72h 内）', async () => {
    insertWaiting({
      id: 'oo000000-0000-4000-8000-000000000002', title: '71 小时前开始等的事项-无标',
      waitingSince: hoursAgo(71), createdAt: hoursAgo(71),
    });
    const text = await run();
    expect(text).not.toContain('⚠️超3天建议重发决策卡');
    expect(text).toContain('已等 2 天');
  });

  it('存量 NULL 行回退 createdAt 并标注 fallback；输出契约全字段在列', async () => {
    seedEvidence('ee000000-0000-4000-8000-000000000001', 4001);
    insertWaiting({
      id: 'oo000000-0000-4000-8000-000000000003', title: '存量行事项',
      waitingSince: null, createdAt: hoursAgo(100),
      mergeTarget: { host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 4001, sourceRef: 'ee000000-0000-4000-8000-000000000001' },
      payload: '{"brief":"请拍板合入 4001"}', originMessageId: 'yield-entry-1',
    });
    const text = await run();
    // fallback 标注（waitingSince NULL → createdAt）
    expect(text).toContain('waitingSinceFallback=true');
    // 输出契约：重放所需字段在列
    expect(text).toContain('payload 原文');
    expect(text).toContain('{"brief":"请拍板合入 4001"}');
    expect(text).toContain('sourceRef=ee000000-0000-4000-8000-000000000001');
    expect(text).toContain('https://github.com/chenlaicai/otter-buddy/pull/4001');
    expect(text).toContain('originMessageId: yield-entry-1');
    // PR 事项的重发口径：经 sourceRef 下钻重放
    expect(text).toContain('下钻原 speak 重放决策卡');
  });

  it('非 PR 事项：无 mergeTarget，重发口径为据实复述（不伪造按钮）', async () => {
    insertWaiting({
      id: 'oo000000-0000-4000-8000-000000000004', title: '非 PR 事项',
      waitingSince: hoursAgo(2), createdAt: hoursAgo(3),
      mergeTarget: null, payload: '{"brief":"回头再说：主题配色"}', originMessageId: 'yield-entry-2',
    });
    const text = await run();
    expect(text).toContain('合入目标: 无');
    expect(text).toContain('据实复述决策内容请搭档拍板');
    expect(text).not.toContain('重放决策卡');
    expect(text).toContain('已等 2 小时');
  });

  it('DPC 仍在等待搭档清单内（工具描述要求与拍板区分呈现）；空清单输出提示文案', async () => {
    insertWaiting({
      id: 'oo000000-0000-4000-8000-000000000005', title: '等确认收尾的事项',
      state: 'DONE_PENDING_CONFIRM', waitingSince: hoursAgo(4), createdAt: hoursAgo(5),
    });
    let text = await run();
    expect(text).toContain('等确认收尾的事项');
    expect(text).toContain('DONE_PENDING_CONFIRM');

    db.prepare("DELETE FROM matters WHERE id='oo000000-0000-4000-8000-000000000005'").run();
    text = await run();
    expect(text).toContain('无等待搭档的事项');
  });

  it('排序按有效等待起点升序（等最久的在前）', async () => {
    insertWaiting({ id: 'oo000000-0000-4000-8000-000000000006', title: '乙-等2天', waitingSince: hoursAgo(48), createdAt: hoursAgo(48) });
    insertWaiting({ id: 'oo000000-0000-4000-8000-000000000007', title: '甲-等5天', waitingSince: hoursAgo(120), createdAt: hoursAgo(120) });
    const text = await run();
    expect(text.indexOf('甲-等5天')).toBeLessThan(text.indexOf('乙-等2天'));
  });
});
