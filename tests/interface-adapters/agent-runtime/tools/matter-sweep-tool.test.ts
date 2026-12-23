/**
 * matter_sweep 工具测试（未闭环扫描升格的执行载体）。
 *
 * 锁定项：
 * - 注册面：matterRepo 注入时注册，tool-factory 去重
 * - 执行面：返回停滞 matter 列表 + 候选漏登记 yield 列表
 * - 权限面：small 型白名单不含 matter_sweep（跨对话查询权与编排权对齐）
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { createMatterSweepTool } from '@interface-adapters/agent-runtime/tools/matter-tools';
import { createTools } from '@interface-adapters/agent-runtime/tools/tool-factory';
import { getOtterToolNamesForType } from '@frameworks/agent/session-helpers';
import type { ToolContext } from '@usecases/ports/agent-tools';

const NOW = '2026-10-08T07:30:00Z';

function makeCtx(matterRepo?: SqliteMatterRepository): ToolContext {
  return {
    client: {} as never,
    otterId: 'otter-big-1',
    conversationId: 'conv-sweep',
    currentMessageId: 'msg-1',
    matterRepo,
  };
}

function seedMatter(
  repo: SqliteMatterRepository,
  overrides: Partial<{
    id: string;
    conversationId: string;
    title: string;
    state: string;
    carrierKind: string | null;
    carrierRef: string | null;
    updatedAt: string;
  }>,
): void {
  const db = (repo as unknown as { db: Database.Database }).db;
  db.prepare(`
    INSERT INTO matters (
      id, conversation_id, title, origin_message_id, owner_otter_id,
      level, state, waiting_on, waiting_for, payload, resolution, resolved_by,
      carrier_kind, carrier_ref,
      created_at, updated_at, closed_at
    ) VALUES (?, ?, ?, NULL, NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, NULL)
  `).run(
    overrides.id ?? crypto.randomUUID(),
    overrides.conversationId ?? 'conv-1',
    overrides.title ?? '测试事项',
    overrides.state ?? 'OPEN',
    overrides.carrierKind ?? null,
    overrides.carrierRef ?? null,
    overrides.updatedAt ?? NOW,
    overrides.updatedAt ?? NOW,
  );
}

describe('matter_sweep 工具（F20261008mlp3 P3——未闭环扫描升格）', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    db.prepare("INSERT INTO otters (id, name, type) VALUES ('otter-1', '大獭', 'big')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-1', '测试对话', 'active')").run();
    repo = new SqliteMatterRepository(db);
  });

  it('注册面：matterRepo 注入时 tool-factory 注册 matter_sweep', () => {
    const tools = createTools(makeCtx(repo), undefined, undefined, undefined, undefined);
    const names = tools.map(t => t.name);
    expect(names).toContain('matter_sweep');
    // 去重：同一工具名不重复出现
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    expect(dupes, `重复注册: ${dupes.join(', ')}`).toEqual([]);
  });

  it('注册面：matterRepo 缺省时 matter_sweep 不注册', () => {
    const tools = createTools(makeCtx(), undefined, undefined, undefined, undefined);
    expect(tools.map(t => t.name)).not.toContain('matter_sweep');
  });

  it('权限面：small 型白名单不含 matter_sweep（跨对话查询权与编排权对齐）', () => {
    const tools = createTools(makeCtx(repo), undefined, undefined, undefined, undefined);
    const allNames = tools.map(t => t.name);
    const smallNames = getOtterToolNamesForType('small', allNames, undefined, undefined);
    expect(smallNames).not.toContain('matter_sweep');
    const bigNames = getOtterToolNamesForType('big', allNames, undefined, undefined);
    expect(bigNames).toContain('matter_sweep');
  });

  it('执行面：三类停滞都按 24h 过滤，WAITING_OTTER 不显示成等搭档', async () => {
    const twoDaysAgo = new Date(Date.parse(NOW) - 2 * 24 * 3_600_000).toISOString();
    seedMatter(repo, { id: 'aaaaaaaa-0000-0000-0000-000000000001', title: '停滞事项 A', state: 'OPEN', updatedAt: twoDaysAgo });
    seedMatter(repo, { id: 'bbbbbbbb-0000-0000-0000-000000000002', title: '新事项 B', state: 'OPEN', updatedAt: NOW });
    seedMatter(repo, { id: 'cccccccc-0000-0000-0000-000000000003', title: '积压事项 C', state: 'WAITING_PARTNER', updatedAt: twoDaysAgo });
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-1', { now: NOW });
    expect(res.isError).toBeFalsy();
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    // 新 OPEN 被 24h 阈值排除，只有超时的 OPEN 与 WAITING_PARTNER 入列。
    expect(text).toContain('停滞 matter（2 件）');
    expect(text).toContain('M-aaaaaaaa');
    expect(text).toContain('停滞事项 A');
    expect(text).toContain('48h 未动');
    expect(text).not.toContain('M-bbbbbbbb');
    expect(text).toContain('M-cccccccc');
    expect(text).toContain('积压事项 C');
    expect(text).toContain('WAITING_PARTNER（等搭档）');

    db.prepare("UPDATE matters SET state='WAITING_OTTER', owner_otter_id='otter-1', waiting_on='otter:otter-1' WHERE id='aaaaaaaa-0000-0000-0000-000000000001'").run();
    const waitingOtter = await tool.execute('call-1b', { now: NOW });
    const waitingText = (waitingOtter as { content: Array<{ text: string }> }).content[0].text;
    expect(waitingText).toContain('WAITING_OTTER（等协作獭）');
    expect(waitingText).toContain('等待 otter:otter-1');
  });

  it('呈报面禁线：输出首行带獭侧维护视图横幅与呈报通路指引（#2300）', async () => {
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-banner', { now: NOW });
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    // 横幅常驻输出首行——消费獭每次读结果先看到边界
    expect(text.startsWith('⚠️ 獭侧维护视图')).toBe(true);
    expect(text).toContain('禁止呈报搭档（含改写转述）');
    expect(text).toContain('list_matters（本对话板）');
    expect(text).toContain('list_partner_pending_matters');
  });

  it('僵尸件归口引导：仅当存在超 14 天停滞件时输出归口提示（#2300 方向 2）', async () => {
    const twoDaysAgo = new Date(Date.parse(NOW) - 2 * 24 * 3_600_000).toISOString();
    const twentyDaysAgo = new Date(Date.parse(NOW) - 20 * 24 * 3_600_000).toISOString();
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    // 仅 48h 停滞：无归口提示
    seedMatter(repo, { id: 'dddddddd-0000-0000-0000-000000000004', title: '近期停滞 D', state: 'WAITING_PARTNER', updatedAt: twoDaysAgo });
    const recent = await tool.execute('call-z1', { now: NOW });
    const recentText = (recent as { content: Array<{ text: string }> }).content[0].text;
    expect(recentText).toContain('停滞 matter（1 件）');
    expect(recentText).not.toContain('僵尸件归口');
    // 补一件 20 天僵尸：出现归口提示
    seedMatter(repo, { id: 'eeeeeeee-0000-0000-0000-000000000005', title: '僵尸事项 E', state: 'WAITING_PARTNER', updatedAt: twentyDaysAgo });
    const zombie = await tool.execute('call-z2', { now: NOW });
    const zombieText = (zombie as { content: Array<{ text: string }> }).content[0].text;
    expect(zombieText).toContain('停滞 matter（2 件）');
    expect(zombieText).toContain('僵尸件归口');
    expect(zombieText).toContain('不在任何对话呈报面呈给搭档（含改写转述）');
  });

  it('执行面：返回候选漏登记 yield 列表（近 7 天）', async () => {
    const twoDaysAgo = new Date(Date.parse(NOW) - 2 * 24 * 3_600_000).toISOString();
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'e-sweep-1', 'conv-1', 1, 'yield', 'otter', 'otter-1', '→ 交给 user', null, '["user"]',
      'completed', null, null, '大獭', null, null, twoDaysAgo, null,
    );
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-2', { now: NOW });
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('候选漏登记 yield（1 条');
    expect(text).toContain('yield:e-sweep-');
    expect(text).toContain('originMessageId=e-sweep-1');
    expect(text).toContain('→ 交给 user');
    expect(text).toContain('是否需要搭档行动未知');
    expect(text).toContain('不等于正式待办');
    expect(text).toContain('不要从交棒正文猜测意图');
    expect(text).not.toContain('body/payload');

    seedMatter(repo, { id: 'aaaaaaaa-0000-0000-0000-000000000001', title: '正式待办', state: 'WAITING_PARTNER', updatedAt: twoDaysAgo });
    db.prepare('UPDATE matters SET origin_message_id = ? WHERE id = ?').run('e-sweep-1', 'aaaaaaaa-0000-0000-0000-000000000001');
    const registered = await tool.execute('call-2-registered', { now: NOW });
    const registeredText = (registered as { content: Array<{ text: string }> }).content[0].text;
    expect(registeredText).toContain('候选漏登记 yield：本次未返回候选');
    expect(registeredText).not.toContain('originMessageId=e-sweep-1');
    expect(registeredText).toContain('停滞 matter（1 件）');
    expect(registeredText).toContain('M-aaaaaaaa');
    expect(registeredText).toContain('WAITING_PARTNER（等搭档）');
    expect(registeredText).toContain('终态对账：本次覆盖 1 件 WAITING_PARTNER');
  });

  it('执行面：空候选不能据此判定没有漏登记', async () => {
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-3', { now: NOW });
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('停滞 matter：无');
    expect(text).toContain('候选漏登记 yield：本次未返回候选');
    expect(text).toContain('不能据此断定没有漏登记');
    expect(text).toContain('终态对账：本次覆盖 0 件 WAITING_PARTNER');
  });

  it('执行面：无载体 OPEN 单列点名（语义强于停滞提醒——含三选一处置口径）', async () => {
    const twoDaysAgo = new Date(Date.parse(NOW) - 2 * 24 * 3_600_000).toISOString();
    seedMatter(repo, { id: 'dddddddd-0000-0000-0000-000000000004', title: '无载体祖父债', state: 'OPEN', updatedAt: twoDaysAgo });
    seedMatter(repo, { id: 'eeeeeeee-0000-0000-0000-000000000005', title: '有载体豁免件', state: 'OPEN', carrierKind: 'issue', carrierRef: '#2157', updatedAt: twoDaysAgo });
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-5', { now: NOW });
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('无载体 OPEN 待处置（1 件');
    expect(text).toContain('M-dddddddd');
    expect(text).toContain('无载体祖父债');
    expect(text).toContain('当场三选一处置');
    // 豁免件仍命中停滞节（stalled 口径不受 carrier 影响）——只是不在无载体节
    expect(text).toContain('M-eeeeeeee');
    expect(text).toContain('有载体豁免件');
  });

  it('执行面：无载体节空时显示「无」', async () => {
    const twoDaysAgo = new Date(Date.parse(NOW) - 2 * 24 * 3_600_000).toISOString();
    seedMatter(repo, { id: 'ffffffff-0000-0000-0000-000000000006', title: '有载体件', state: 'OPEN', carrierKind: 'scheduled_task', carrierRef: 'a15eb464', updatedAt: twoDaysAgo });
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-6', { now: NOW });
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('无载体 OPEN 待处置：无');
  });

  it('执行面：终态对账段展示 MERGED 证据、原对话有权者与覆盖计数', async () => {
    seedMatter(repo, {
      id: '99999999-0000-4000-8000-000000000009', title: '合入后待关账',
      state: 'WAITING_PARTNER', updatedAt: NOW,
    });
    const mergeTarget = {
      host: 'github.com' as const, repository: 'chenlaicai/otter-buddy', number: 2128, sourceRef: 'entry-1',
    };
    db.prepare('UPDATE matters SET merge_target=? WHERE id=?').run(
      JSON.stringify(mergeTarget), '99999999-0000-4000-8000-000000000009',
    );
    const tool = createMatterSweepTool(makeCtx(repo), repo, {
      read: async () => ({ status: 'ok', evidence: {
        ...mergeTarget, state: 'MERGED', mergedAt: '2026-12-16T06:00:00.000Z',
        mergeCommit: 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456',
        url: 'https://github.com/chenlaicai/otter-buddy/pull/2128',
      } }),
    });
    const res = await tool.execute('call-terminal', { now: NOW, terminal_batch_size: 1 });
    const text = (res as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('终态对账：本次覆盖 1 件 WAITING_PARTNER');
    expect(text).toContain('全集扫描完整');
    expect(text).toContain('MERGED 且仍 WAITING_PARTNER = 1');
    expect(text).toContain('mergedAt=2026-12-16T06:00:00.000Z');
    expect(text).toContain('M-99999999');
    expect(text).toContain('原对话: conv-1');
    expect(text).toContain('跨对话不可代签');
  });

  it('参数校验：now 非法时间戳报错', async () => {
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-4', { now: 'not-a-date' });
    expect(res.isError).toBeTruthy();
  });
});
