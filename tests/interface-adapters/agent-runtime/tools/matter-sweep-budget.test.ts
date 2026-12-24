/**
 * matter_sweep 输出预算与终态对账前置回归测试。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { createMatterSweepTool } from '@interface-adapters/agent-runtime/tools/matter-tools';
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

describe('matter_sweep 输出预算', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    repo = new SqliteMatterRepository(db);
  });

  it('空库基线检查：终态对账与计数节仍可读取', async () => {
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-base', { now: NOW });
    expect(res.isError).toBeFalsy();
  });

  it('输出预算：80 件长标题停滞事项下前 50KB 内仍含完整终态对账段且全文低于 50KB', async () => {
    const twoDaysAgo = new Date(Date.parse(NOW) - 2 * 24 * 3_600_000).toISOString();
    for (let i = 0; i < 80; i++) {
      seedMatter(repo, {
        id: `${(i + 1).toString(16).padStart(8, '0')}-0000-4000-8000-000000000001`,
        title: `STALLMARK_${i}_` + '长'.repeat(200),
        state: 'OPEN',
        carrierKind: 'issue',
        carrierRef: '#1',
        updatedAt: twoDaysAgo,
      });
    }
    const mergeTarget = { host: 'github.com' as const, repository: 'chenlaicai/otter-buddy', number: 2129, sourceRef: 'entry-budget' };
    seedMatter(repo, { id: '99999999-0000-4000-8000-000000000099', title: '预算内待关账', state: 'WAITING_PARTNER', updatedAt: NOW });
    db.prepare('UPDATE matters SET merge_target=? WHERE id=?').run(JSON.stringify(mergeTarget), '99999999-0000-4000-8000-000000000099');
    const tool = createMatterSweepTool(makeCtx(repo), repo, {
      read: async () => ({ status: 'ok', evidence: {
        ...mergeTarget, state: 'MERGED', mergedAt: '2026-12-16T06:00:00.000Z',
        mergeCommit: 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456',
        url: 'https://github.com/chenlaicai/otter-buddy/pull/2129',
      } }),
    });
    const res = await tool.execute('call-budget-80', { now: NOW, terminal_batch_size: 500 });
    const text = (res as { content: Array<{ text: string }> }).content[0].text;

    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(50 * 1024);
    const first50KB = text.slice(0, 50 * 1024);
    expect(first50KB).toContain('终态对账：本次覆盖 1 件 WAITING_PARTNER');
    expect(first50KB).toContain('全集扫描完整');
    expect(first50KB).toContain('fullCoverage=true');
    expect(first50KB).toContain('M-99999999');
    expect(text.indexOf('终态对账')).toBeLessThan(text.indexOf('停滞 matter（'));

    const stalledSection = text.slice(text.indexOf('停滞 matter（'));
    expect(stalledSection.split('\n  状态: ').length - 1).toBe(20);
    expect(stalledSection).toContain('仅展开前 20 件');
    expect(stalledSection).toContain('80 件');
  });

  it('输出预算：45 件无载体 OPEN 同时压满两节时仍截断明细并保留处置口径与终态对账', async () => {
    const twoDaysAgo = new Date(Date.parse(NOW) - 2 * 24 * 3_600_000).toISOString();
    for (let i = 0; i < 45; i++) {
      seedMatter(repo, {
        id: `${(i + 1).toString(16).padStart(8, '0')}-1111-4000-8000-000000000002`,
        title: `CARRIERLESS_${i}_` + '债'.repeat(150),
        state: 'OPEN',
        updatedAt: twoDaysAgo,
      });
    }
    const tool = createMatterSweepTool(makeCtx(repo), repo);
    const res = await tool.execute('call-budget-45', { now: NOW });
    const text = (res as { content: Array<{ text: string }> }).content[0].text;

    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(50 * 1024);
    expect(text).toContain('无载体 OPEN 待处置（45 件');
    expect(text).toContain('当场三选一处置');
    expect(text).toContain('终态对账：');
    expect(text).toContain('fullCoverage=');
    const carrierSection = text.slice(text.indexOf('无载体 OPEN 待处置'), text.indexOf('停滞 matter（'));
    expect(carrierSection.split('\n  状态: ').length - 1).toBe(20);
    expect(carrierSection).toContain('仅展开前 20 件');
  });

  afterEach(() => { db.close(); });
});
