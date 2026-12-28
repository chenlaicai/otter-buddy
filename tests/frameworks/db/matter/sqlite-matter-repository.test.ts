/**
 * matters 仓库 CRUD + open 查询单测。
 *
 * 覆盖：create/findById、findByConversation（openOnly/state/owner/waitingOn 过滤）、
 * 跨对话隔离（每对话一块板——搭档约束）。索引存在性由 schema.test.ts 全表扫描覆盖。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import type { Matter } from '@entities/matter/matter';

function makeMatter(overrides: Partial<Matter> = {}): Matter {
  return {
    id: crypto.randomUUID(),
    conversationId: 'conv-1',
    title: '事项',
    originMessageId: null,
    ownerOtterId: null,
    level: null,
    closureKind: null,
    carrierKind: null,
    carrierRef: null,
    mergeTarget: null,
    state: 'OPEN',
    waitingOn: null,
    waitingFor: null,
    payload: null,
    resolution: null,
    resolvedBy: null,
    waitingSince: null,
    createdAt: '2026-10-05T10:00:00.000Z',
    updatedAt: '2026-10-05T10:00:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

describe('SqliteMatterRepository', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    repo = new SqliteMatterRepository(db);
  });

  it('create + findById roundtrip（字段全集）', async () => {
    const matter = makeMatter({
      title: 'healing 信号处置方式拍板',
      originMessageId: 'entry-yield-1',
      ownerOtterId: 'otter-1',
      level: 'L2',
      state: 'WAITING_PARTNER',
      waitingOn: 'partner',
      waitingFor: '选 A 还是 B',
      payload: '{"brief":"三层简报"}',
    });
    await repo.create(matter);
    const found = await repo.findById(matter.id);
    expect(found).toEqual(matter);
  });

  it('openOnly 过滤：只含四存续态，终态（CLOSED/SUPERSEDED/ABANDONED）排除', async () => {
    await repo.create(makeMatter({ state: 'OPEN' }));
    await repo.create(makeMatter({ state: 'WAITING_OTTER' }));
    await repo.create(makeMatter({ state: 'WAITING_PARTNER' }));
    await repo.create(makeMatter({ state: 'DONE_PENDING_CONFIRM' }));
    await repo.create(makeMatter({ state: 'CLOSED', closedAt: '2026-10-05T11:00:00.000Z' }));
    await repo.create(makeMatter({ state: 'SUPERSEDED', resolution: '被取代' }));
    await repo.create(makeMatter({ state: 'ABANDONED', resolution: '不做' }));

    const open = await repo.findByConversation('conv-1', { openOnly: true });
    expect(open.map(m => m.state).sort()).toEqual(
      ['DONE_PENDING_CONFIRM', 'OPEN', 'WAITING_OTTER', 'WAITING_PARTNER'].sort(),
    );
  });

  it('state/owner/waitingOn 过滤组合', async () => {
    await repo.create(makeMatter({ state: 'WAITING_PARTNER', waitingOn: 'partner', ownerOtterId: 'o1' }));
    await repo.create(makeMatter({ state: 'WAITING_PARTNER', waitingOn: 'partner', ownerOtterId: 'o2' }));
    await repo.create(makeMatter({ state: 'WAITING_OTTER', waitingOn: 'otter:o1', ownerOtterId: 'o1' }));

    const byOwner = await repo.findByConversation('conv-1', { ownerOtterId: 'o1' });
    expect(byOwner).toHaveLength(2);

    const byWaiting = await repo.findByConversation('conv-1', { waitingOn: 'partner' });
    expect(byWaiting).toHaveLength(2);

    const byState = await repo.findByConversation('conv-1', { state: 'WAITING_OTTER' });
    expect(byState).toHaveLength(1);
  });

  it('跨对话隔离（每对话一块板）', async () => {
    await repo.create(makeMatter({ conversationId: 'conv-1', title: 'A 对话事项' }));
    await repo.create(makeMatter({ conversationId: 'conv-2', title: 'B 对话事项' }));

    const conv1 = await repo.findByConversation('conv-1');
    expect(conv1).toHaveLength(1);
    expect(conv1[0].title).toBe('A 对话事项');
  });

  it('findWaitingOnPartner：默认跨对话全量，传 conversationId 时 SQL 下推只读本对话', async () => {
    await repo.create(makeMatter({ conversationId: 'conv-1', state: 'WAITING_PARTNER', title: '本对话等待', waitingSince: '2026-10-05T09:00:00.000Z' }));
    await repo.create(makeMatter({ conversationId: 'conv-1', state: 'DONE_PENDING_CONFIRM', title: '本对话待确认', waitingSince: '2026-10-05T08:00:00.000Z' }));
    await repo.create(makeMatter({ conversationId: 'conv-1', state: 'OPEN', title: '本对话未等待' }));
    await repo.create(makeMatter({ conversationId: 'conv-other', state: 'WAITING_PARTNER', title: '他对话等待', waitingSince: '2026-10-05T07:00:00.000Z' }));

    const all = await repo.findWaitingOnPartner();
    expect(all.map(m => m.title)).toEqual(['他对话等待', '本对话待确认', '本对话等待']);

    // 观察 Statement#all() 交给 JS 的原始行：下推生效时此处不含他对话行；
    // 若退化为「SQL 全量读取 + 仓储内 JS 过滤」，返回值不变但这里会捕捉到 conv-other。
    const rawPrepare = db.prepare.bind(db);
    const matterSelectSql: string[] = [];
    const rowsHandedToNode: Array<{ conversation_id: string }> = [];
    db.prepare = ((sql: string) => {
      const stmt = rawPrepare(sql);
      if (sql.startsWith('SELECT') && sql.includes('FROM matters')) {
        matterSelectSql.push(sql);
        const origAll = stmt.all.bind(stmt);
        stmt.all = (...args: unknown[]) => {
          const rows = origAll(...args) as Array<{ conversation_id: string }>;
          rowsHandedToNode.push(...rows);
          return rows;
        };
      }
      return stmt;
    }) as typeof db.prepare;

    let scoped: Awaited<ReturnType<typeof repo.findWaitingOnPartner>>;
    try {
      scoped = await repo.findWaitingOnPartner('conv-1');
    } finally {
      db.prepare = rawPrepare;
    }

    expect(matterSelectSql).toHaveLength(1);
    expect(matterSelectSql[0]).toContain('conversation_id =');
    expect(rowsHandedToNode.map(r => r.conversation_id)).toEqual(['conv-1', 'conv-1']);
    expect(scoped.map(m => m.title)).toEqual(['本对话待确认', '本对话等待']);
    expect(scoped.every(m => m.conversationId === 'conv-1')).toBe(true);
  });

  it('created_at 倒序（最新在前——板上先看到新事项）', async () => {
    await repo.create(makeMatter({ createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z' }));
    await repo.create(makeMatter({ createdAt: '2026-10-05T10:00:00.000Z', updatedAt: '2026-10-05T10:00:00.000Z' }));
    const all = await repo.findByConversation('conv-1');
    expect(all[0].createdAt).toBe('2026-10-05T10:00:00.000Z');
  });
});
