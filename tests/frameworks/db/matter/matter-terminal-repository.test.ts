import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { createTestDb } from '../../../helpers/db';
import type { Matter, MatterMergeTarget } from '@entities/matter/matter';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';

function makeMatter(overrides: Partial<Matter> = {}): Matter {
  const now = '2026-12-16T00:00:00.000Z';
  return {
    id: crypto.randomUUID(), conversationId: 'conv-1', title: '待拍板', originMessageId: null,
    ownerOtterId: 'otter-owner', level: 'L2', closureKind: 'fact', carrierKind: 'partner_board', carrierRef: null,
    mergeTarget: null, state: 'WAITING_PARTNER', waitingOn: 'partner', waitingFor: '拍板', payload: null,
    resolution: null, resolvedBy: null, waitingSince: null, createdAt: now, updatedAt: now, closedAt: null, ...overrides,
  };
}

function mergeTarget(number: number): MatterMergeTarget {
  return { host: 'github.com', repository: 'chenlaicai/otter-buddy', number, sourceRef: `entry-${number}` };
}

describe('SqliteMatterRepository 终态对账端口', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteMatterRepository(db);
  });
  afterEach(() => db.close());

  it('键集分页完整枚举超过 20 条，翻页不重复不遗漏', async () => {
    const expected: string[] = [];
    for (let i = 0; i < 25; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      expected.push(id);
      await repo.create(makeMatter({ id, updatedAt: new Date(Date.UTC(2026, 11, 16, 0, 0, i)).toISOString() }));
    }
    await repo.create(makeMatter({ state: 'DONE_PENDING_CONFIRM' }));
    await repo.create(makeMatter({ state: 'CLOSED' }));

    const actual: string[] = [];
    let cursor: { updatedAt: string; id: string } | undefined;
    let pages = 0;
    let hasMore: boolean;
    do {
      const page = await repo.waitingPartnerPage(cursor, 10);
      actual.push(...page.rows.map(row => row.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
      hasMore = page.hasMore;
      expect(page.rows.length).toBeLessThanOrEqual(10);
    } while (hasMore);

    expect(pages).toBe(3);
    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(25);
  });

  it('相同 updated_at 由 id 决定稳定次序', async () => {
    const ids = [
      'bbbbbbbb-0000-4000-8000-000000000000',
      'aaaaaaaa-0000-4000-8000-000000000000',
      'cccccccc-0000-4000-8000-000000000000',
    ];
    for (const id of ids) await repo.create(makeMatter({ id }));
    const first = await repo.waitingPartnerPage(undefined, 2);
    const second = await repo.waitingPartnerPage(first.nextCursor!, 2);
    expect([...first.rows, ...second.rows].map(row => row.id)).toEqual([...ids].sort());
    expect(second.hasMore).toBe(false);
  });

  it('翻页中合法关闭的行自然出集，其他未改行不漏、已读行不重复', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    for (const id of ids) await repo.create(makeMatter({ id }));
    const first = await repo.waitingPartnerPage(undefined, 2);
    db.prepare("UPDATE matters SET state='CLOSED', closed_at=? WHERE id=?").run(new Date().toISOString(), ids[3]);
    const second = await repo.waitingPartnerPage(first.nextCursor!, 10);
    expect([...first.rows, ...second.rows].map(row => row.id)).toEqual(ids.filter(id => id !== ids[3]));
  });

  it('merge_target 查询按 host/repository/number 精确匹配，同号异仓不混入', async () => {
    const hit = makeMatter({ mergeTarget: mergeTarget(2128) });
    const otherRepo = makeMatter({
      mergeTarget: { ...mergeTarget(2128), repository: 'other/repository' },
    });
    const otherPr = makeMatter({ mergeTarget: mergeTarget(9999) });
    await repo.create(hit);
    await repo.create(otherRepo);
    await repo.create(otherPr);
    await repo.create(makeMatter());

    const rows = await repo.findByMergeTarget({ host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 2128 });
    expect(rows.map(row => row.id)).toEqual([hit.id]);
  });

  it('可空列幂等补建保留数据、表结构与真实读写能力', async () => {
    const existing = makeMatter();
    await repo.create(existing);
    // 模拟存量旧库：既无列也无依赖该列的表达式索引（DROP COLUMN 会被索引挡住）
    db.prepare('DROP INDEX IF EXISTS idx_matters_single_waiting_per_target').run();
    db.prepare('ALTER TABLE matters DROP COLUMN merge_target').run();

    initSchema(db);
    initSchema(db);

    const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='matters'").get() as { sql: string };
    expect(ddl.sql).toContain('merge_target TEXT');
    expect(ddl.sql).toContain('id TEXT PRIMARY KEY');
    expect((await repo.findById(existing.id))!.mergeTarget).toBeNull();
    const withTarget = makeMatter({ mergeTarget: mergeTarget(2128) });
    await repo.create(withTarget);
    expect((await repo.findById(withTarget.id))!.mergeTarget).toEqual(mergeTarget(2128));
  });
});
