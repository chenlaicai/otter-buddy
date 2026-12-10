/**
 * MatterSweep usecase + SqliteMatterRepository 停滞扫描扩展测试。
 *
 * 验证节锁定项「未闭环扫描升格」：
 * - stalledOpen：OPEN 无人认领 / WAITING_PARTNER 积压——跨日未收尾（24h 基准）
 * - unregisteredYieldsToUser：漏登记的 L2 待裁决项兜底（anti-join 排除已登记 matter + 输出去重键）
 * - MatterSweep.execute：组合查询，返回停滞 matter + 候选漏登记 yield
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '@frameworks/db/schema';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { MatterSweep } from '@usecases/matter/matter-sweep';

const NOW = new Date('2026-10-08T07:30:00Z');

function isoDaysAgo(days: number): string {
  return new Date(NOW.getTime() - days * 24 * 3_600_000).toISOString();
}

function seedMatter(
  repo: SqliteMatterRepository,
  overrides: Partial<{
    id: string;
    conversationId: string;
    title: string;
    state: string;
    ownerOtterId: string | null;
    level: string | null;
    waitingOn: string | null;
    waitingFor: string | null;
    /** 去重键：matter 登记时 origin_message_id = yield entry id（准入路径 1 锁定） */
    originMessageId: string | null;
    /** 载体声明——null = 无载体祖父债（carrierlessOpen 口径点名对象） */
    carrierKind: string | null;
    carrierRef: string | null;
    createdAt: string;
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
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, NULL)
  `).run(
    overrides.id ?? crypto.randomUUID(),
    overrides.conversationId ?? 'conv-1',
    overrides.title ?? '测试事项',
    overrides.originMessageId ?? null,
    overrides.ownerOtterId ?? null,
    overrides.level ?? null,
    overrides.state ?? 'OPEN',
    overrides.waitingOn ?? null,
    overrides.waitingFor ?? null,
    overrides.carrierKind ?? null,
    overrides.carrierRef ?? null,
    overrides.createdAt ?? isoDaysAgo(2),
    overrides.updatedAt ?? isoDaysAgo(2),
  );
}

describe('MatterSweep（F20261008mlp3 P3——未闭环扫描升格）', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  /** seed yield entry（entries 表外键依赖 conversations/otters——beforeEach 已种） */
  function seedYieldEntry(id: string, body: string, targets: string, createdAt: string): void {
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, 'conv-1', 1, 'yield', 'otter', 'otter-1', ?, NULL, ?, 'completed', NULL, NULL, '大獭', NULL, NULL, ?, NULL)
    `).run(id, body, targets, createdAt);
  }

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    // 外键约束：entries 表依赖 conversations / otters
    db.prepare("INSERT INTO otters (id, name, type) VALUES ('otter-1', '大獭', 'big')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-1', '测试对话', 'active')").run();
    repo = new SqliteMatterRepository(db);
  });

  it('停滞扫描：OPEN 无人认领（>24h）命中', async () => {
    seedMatter(repo, {
      id: 'm-1',
      title: '回头再看的重构项',
      state: 'OPEN',
      updatedAt: isoDaysAgo(2),
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(1);
    expect(result.stalled[0].id).toBe('m-1');
    expect(result.stalled[0].state).toBe('OPEN');
    expect(result.stalled[0].stalledHours).toBe(48);
  });

  it('停滞扫描：已有认领者的 OPEN 即使超过 24h 也不冒充无人认领', async () => {
    seedMatter(repo, {
      id: 'm-owned-open',
      title: '已认领但尚未迁移状态',
      state: 'OPEN',
      ownerOtterId: 'otter-1',
      updatedAt: isoDaysAgo(2),
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(0);
  });

  it('停滞扫描：WAITING_PARTNER 积压（>24h）命中', async () => {
    seedMatter(repo, {
      id: 'm-2',
      title: '等拍板的方案',
      state: 'WAITING_PARTNER',
      waitingOn: 'partner',
      waitingFor: '拍板',
      updatedAt: isoDaysAgo(3),
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(1);
    expect(result.stalled[0].state).toBe('WAITING_PARTNER');
    expect(result.stalled[0].stalledHours).toBe(72);
  });

  it('停滞扫描：新登记的 OPEN（<24h）不命中——与提示词的 24h 口径一致', async () => {
    seedMatter(repo, {
      id: 'm-3',
      title: '刚登记的事',
      state: 'OPEN',
      updatedAt: new Date(NOW.getTime() - 2 * 3_600_000).toISOString(), // 2h 前
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(0);
  });

  it('停滞扫描：新 WAITING_PARTNER（<24h）不命中', async () => {
    seedMatter(repo, {
      id: 'm-4',
      title: '刚呈拍板',
      state: 'WAITING_PARTNER',
      waitingOn: 'partner',
      updatedAt: new Date(NOW.getTime() - 1 * 3_600_000).toISOString(), // 1h 前
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(0);
  });

  it('停滞扫描：终态 matter 不命中', async () => {
    seedMatter(repo, {
      id: 'm-5',
      title: '已闭环',
      state: 'CLOSED',
      updatedAt: isoDaysAgo(5),
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(0);
  });

  // （M-12b165a7）：接单≠落位——WAITING_OTTER 跨日未动也入停滞扫描（与搭档侧同 24h 基准）
  it('停滞扫描：WAITING_OTTER 接单未落位（>24h）命中', async () => {
    seedMatter(repo, {
      id: 'm-6',
      title: '固化獭补注记（悬置实证类）',
      state: 'WAITING_OTTER',
      ownerOtterId: 'otter-1',
      waitingOn: 'otter:otter-1',
      waitingFor: '补注记落位',
      updatedAt: isoDaysAgo(6),
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(1);
    expect(result.stalled[0].state).toBe('WAITING_OTTER');
    expect(result.stalled[0].waitingOn).toBe('otter:otter-1');
    expect(result.stalled[0].stalledHours).toBe(144);
  });

  it('停滞扫描：新 WAITING_OTTER（<24h）不命中——认领后当日干活不算停滞', async () => {
    seedMatter(repo, {
      id: 'm-7',
      title: '刚认领的事',
      state: 'WAITING_OTTER',
      ownerOtterId: 'otter-1',
      waitingOn: 'otter:otter-1',
      updatedAt: new Date(NOW.getTime() - 3 * 3_600_000).toISOString(), // 3h 前
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(0);
  });

  it('漏登记 yield 兜底：近 7 天超阈 yield 条目命中', async () => {
    seedYieldEntry('e-1', '呈拍板：方案 A vs B', '["user"]', isoDaysAgo(2));
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.unregisteredYields).toHaveLength(1);
    expect(result.unregisteredYields[0].id).toBe('e-1');
    expect(result.unregisteredYields[0].body).toContain('方案 A vs B');
  });

  it('漏登记 yield 兜底：超窗（>7 天）不命中', async () => {
    seedYieldEntry('e-2', '旧 yield', '["user"]', isoDaysAgo(10));
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.unregisteredYields).toHaveLength(0);
  });

  it('漏登记 yield 兜底：yield_targets 不含 user 不命中', async () => {
    seedYieldEntry('e-3', '交棒给协作獭', '["otter-2"]', isoDaysAgo(2));
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.unregisteredYields).toHaveLength(0);
  });

  it('anti-join 排除语义：已登记 matter 的 yield 条目不命中（去重键=origin_message_id）', async () => {
    // seed yield entry
    seedYieldEntry('e-5', '已登记的拍板', '["user"]', isoDaysAgo(2));
    // seed 已登记 matter（origin_message_id = yield entry id——准入路径 1 锁定）
    seedMatter(repo, {
      id: 'm-7',
      title: '已登记的拍板事项',
      state: 'WAITING_PARTNER',
      originMessageId: 'e-5',
      updatedAt: isoDaysAgo(2),
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    // anti-join：LEFT JOIN matters ON origin_message_id = e.id，WHERE m.id IS NULL——已登记的 yield 被排除
    expect(result.unregisteredYields).toHaveLength(0);
  });

  it('anti-join 排除语义：未登记 matter 的 yield 条目命中', async () => {
    seedYieldEntry('e-6', '未登记的拍板', '["user"]', isoDaysAgo(2));
    // seed 无关 matter（origin_message_id 不同——不影响 anti-join）
    seedMatter(repo, {
      id: 'm-8',
      title: '无关事项',
      state: 'OPEN',
      originMessageId: 'e-other',
      updatedAt: isoDaysAgo(2),
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.unregisteredYields).toHaveLength(1);
    expect(result.unregisteredYields[0].originMessageId).toBe('e-6');
  });

  it('组合扫描：停滞 matter + 漏登记 yield 同时返回', async () => {
    seedMatter(repo, { id: 'm-6', title: '停滞 A', state: 'OPEN', updatedAt: isoDaysAgo(2) });
    seedYieldEntry('e-4', 'yield body', '["user"]', isoDaysAgo(1));
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.stalled).toHaveLength(1);
    expect(result.unregisteredYields).toHaveLength(1);
    expect(result.scannedAt).toBe(NOW.toISOString());
  });

  it('无载体 OPEN：OPEN + NULL carrier + >24h 命中', async () => {
    seedMatter(repo, { id: 'm-cl-1', title: '无载体祖父件', state: 'OPEN', updatedAt: isoDaysAgo(2) });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.carrierlessOpen.map(m => m.id)).toContain('m-cl-1');
    expect(result.carrierlessOpen[0].stalledHours).toBe(48);
  });

  it('无载体 OPEN：OPEN + 有载体不命中（scheduled_task / issue / partner_board 均豁免）', async () => {
    seedMatter(repo, { id: 'm-cl-2', title: '任务载体件', state: 'OPEN', carrierKind: 'scheduled_task', carrierRef: 'a15eb464', updatedAt: isoDaysAgo(2) });
    seedMatter(repo, { id: 'm-cl-3', title: 'issue 载体件', state: 'OPEN', carrierKind: 'issue', carrierRef: '#2157', updatedAt: isoDaysAgo(2) });
    seedMatter(repo, { id: 'm-cl-4', title: '搭档看板件', state: 'OPEN', carrierKind: 'partner_board', carrierRef: null, updatedAt: isoDaysAgo(2) });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.carrierlessOpen).toHaveLength(0);
  });

  it('无载体 OPEN：OPEN + NULL carrier + <24h 不命中（与停滞同 24h 基准）', async () => {
    seedMatter(repo, {
      id: 'm-cl-5', title: '刚登记的无载体件', state: 'OPEN',
      updatedAt: new Date(NOW.getTime() - 2 * 3_600_000).toISOString(), // 2h 前
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.carrierlessOpen).toHaveLength(0);
  });

  it('无载体 OPEN：只扫 OPEN——WAITING_PARTNER + NULL carrier（存量老数据）不命中', async () => {
    seedMatter(repo, {
      id: 'm-cl-6', title: '老 WAITING_PARTNER 件', state: 'WAITING_PARTNER',
      waitingOn: 'partner', updatedAt: isoDaysAgo(3),
    });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.carrierlessOpen).toHaveLength(0);
    // 存量口径：stalled 仍按原规则命中（不受 carrier 扩展影响）
    expect(result.stalled.map(m => m.id)).toContain('m-cl-6');
  });

});

/** 截断探测（独立 describe 控行数——201 件 seed 验证 LIMIT limit+1 溢出标记，不静默漏件） */
describe('MatterSweep 截断探测', () => {
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    const db = new Database(':memory:');
    initSchema(db);
    repo = new SqliteMatterRepository(db);
  });

  it('截断探测：201 件无载体 OPEN 截到 200 并置 truncated 标记（不静默漏件）', async () => {
    for (let i = 0; i < 201; i++) {
      seedMatter(repo, { id: `m-tr-${i}`, title: `无载体批量件 ${i}`, state: 'OPEN', updatedAt: isoDaysAgo(2) });
    }
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.carrierlessOpen).toHaveLength(200);
    expect(result.truncated.carrierlessOpen).toBe(true);
  });

  it('未超限：truncated 标记为假', async () => {
    seedMatter(repo, { id: 'm-tr-small', title: '单件无载体', state: 'OPEN', updatedAt: isoDaysAgo(2) });
    const sweep = new MatterSweep(repo);
    const result = await sweep.execute(NOW);
    expect(result.truncated.carrierlessOpen).toBe(false);
    expect(result.truncated.stalled).toBe(false);
  });
});
