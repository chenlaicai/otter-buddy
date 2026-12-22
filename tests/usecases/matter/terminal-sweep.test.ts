import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../helpers/db';
import type { Matter, MatterMergeTarget } from '@entities/matter/matter';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { createMatterSweepTool } from '@interface-adapters/agent-runtime/tools/matter-tools';
import {
  MatterSweep,
  type MatterTerminalEvidenceReader,
  type MatterTerminalReconciliationItem,
} from '@usecases/matter/matter-sweep';

const NOW = new Date('2026-12-16T07:30:00.000Z');

function target(number: number, repository = 'chenlaicai/otter-buddy'): MatterMergeTarget {
  return { host: 'github.com', repository, number, sourceRef: `entry-${number}` };
}

function makeMatter(overrides: Partial<Matter> = {}): Matter {
  return {
    id: crypto.randomUUID(), conversationId: 'conv-1', title: '合入后待处置', originMessageId: null,
    ownerOtterId: 'otter-owner', level: 'L2', closureKind: 'fact', carrierKind: 'partner_board', carrierRef: null,
    mergeTarget: target(2128), state: 'WAITING_PARTNER', waitingOn: 'partner', waitingFor: '确认合入并处置',
    payload: null, resolution: null, resolvedBy: null, waitingSince: null,
    createdAt: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:00:00.000Z', closedAt: null,
    ...overrides,
  };
}

function evidence(number: number, state: 'OPEN' | 'CLOSED' | 'MERGED', repository = 'chenlaicai/otter-buddy') {
  return {
    host: 'github.com' as const,
    repository,
    number,
    state,
    mergedAt: state === 'MERGED' ? '2026-12-16T06:00:00.000Z' : null,
    mergeCommit: state === 'MERGED' ? 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456' : null,
    url: `https://github.com/${repository}/pull/${number}`,
  };
}

function readerFor(
  results: Record<number, ReturnType<typeof evidence> | { unknown: string }>,
): MatterTerminalEvidenceReader {
  return {
    read: async identity => {
      const result = results[identity.number];
      if (!result) return { status: 'unknown', reason: 'not_found' };
      if ('unknown' in result) return { status: 'unknown', reason: result.unknown };
      return { status: 'ok', evidence: result };
    },
  };
}

function sortedItems(items: MatterTerminalReconciliationItem[]): MatterTerminalReconciliationItem[] {
  return [...items].sort((a, b) => a.matter.id.localeCompare(b.matter.id));
}

describe('MatterSweep 终态对账', () => {
  let db: Database.Database;
  let repo: SqliteMatterRepository;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteMatterRepository(db);
  });
  afterEach(() => db.close());

  it('MERGED/OPEN/CLOSED/未知/未绑定分流，附完整证据且两次扫描零写入', async () => {
    const matters = [
      makeMatter({ id: '00000000-0000-4000-8000-000000000001', mergeTarget: target(1) }),
      makeMatter({ id: '00000000-0000-4000-8000-000000000002', mergeTarget: target(2) }),
      makeMatter({ id: '00000000-0000-4000-8000-000000000003', mergeTarget: target(3) }),
      makeMatter({ id: '00000000-0000-4000-8000-000000000004', mergeTarget: target(4) }),
      makeMatter({ id: '00000000-0000-4000-8000-000000000005', mergeTarget: null }),
      // 同 PR 双非终态会被单等待唯一索引拒绝——DPC 用独立 PR 号，验证点不变（DPC 不进终态对账）
      makeMatter({ id: '00000000-0000-4000-8000-000000000006', state: 'DONE_PENDING_CONFIRM', mergeTarget: target(6) }),
    ];
    for (const matter of matters) await repo.create(matter);
    const before = db.prepare('SELECT * FROM matters ORDER BY id').all();
    const reader = readerFor({
      1: evidence(1, 'MERGED'), 2: evidence(2, 'OPEN'), 3: evidence(3, 'CLOSED'),
      4: { unknown: 'rate_limited' },
    });

    const first = await new MatterSweep(repo).execute(NOW, 7, { reader, batchSize: 2 });
    const second = await new MatterSweep(repo).execute(NOW, 7, { reader, batchSize: 2 });
    const byId = new Map(first.terminalReconciliation.items.map(item => [item.matter.id, item]));

    expect(first.terminalReconciliation.complete).toBe(true);
    expect(first.terminalReconciliation.scannedCount).toBe(5);
    expect(first.terminalReconciliation.pageCount).toBe(3);
    expect(byId.get(matters[0]!.id)).toMatchObject({ status: 'merged', evidence: evidence(1, 'MERGED') });
    expect(byId.get(matters[1]!.id)?.status).toBe('open');
    expect(byId.get(matters[2]!.id)?.status).toBe('closed_unmerged');
    expect(byId.get(matters[3]!.id)).toMatchObject({ status: 'unknown', reason: 'rate_limited' });
    expect(byId.get(matters[4]!.id)?.status).toBe('unbound');
    expect(byId.has(matters[5]!.id)).toBe(false);
    expect(second.terminalReconciliation.items).toEqual(first.terminalReconciliation.items);
    expect(db.prepare('SELECT * FROM matters ORDER BY id').all()).toEqual(before);
  });

  it('MERGED 但 mergedAt/mergeCommit/url 不完整时只能报未知，不能算已履行', async () => {
    const matter = makeMatter();
    await repo.create(matter);
    const incomplete = { ...evidence(2128, 'MERGED'), mergeCommit: null };
    const result = await new MatterSweep(repo).execute(NOW, 7, {
      reader: { read: async () => ({ status: 'ok', evidence: incomplete }) },
    });
    expect(result.terminalReconciliation.items[0]).toMatchObject({ status: 'unknown' });
    expect(result.terminalReconciliation.items[0]?.reason).toContain('证据不完整');
  });

  it('外部读取中途失败保留续扫游标；续扫合并去重后与全量重扫等价', async () => {
    const matters = Array.from({ length: 5 }, (_, index) => makeMatter({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      mergeTarget: target(index + 1),
      updatedAt: new Date(Date.UTC(2026, 11, 16, 0, 0, index)).toISOString(),
    }));
    for (const matter of matters) await repo.create(matter);
    let failures = 1;
    const flakyReader: MatterTerminalEvidenceReader = {
      read: async identity => {
        if (identity.number === 3 && failures-- > 0) throw new Error('network timeout');
        return { status: 'ok', evidence: evidence(identity.number, 'MERGED') };
      },
    };
    const options = { reader: flakyReader, batchSize: 2 };
    const interrupted = await new MatterSweep(repo).execute(NOW, 7, options);
    expect(interrupted.terminalReconciliation.complete).toBe(false);
    expect(interrupted.terminalReconciliation.scannedCount).toBe(2);
    expect(interrupted.terminalReconciliation.items).toHaveLength(2);
    expect(interrupted.terminalReconciliation.nextCursor).toEqual({
      updatedAt: matters[1]!.updatedAt, id: matters[1]!.id,
    });
    expect(interrupted.terminalReconciliation.error).toContain('network timeout');

    const resumed = await new MatterSweep(repo).execute(NOW, 7, {
      ...options, after: interrupted.terminalReconciliation.nextCursor!,
    });
    const combined = new Map<string, MatterTerminalReconciliationItem>();
    for (const item of [...interrupted.terminalReconciliation.items, ...resumed.terminalReconciliation.items]) {
      combined.set(item.matter.id, item);
    }
    const full = await new MatterSweep(repo).execute(NOW, 7, options);
    expect(sortedItems([...combined.values()])).toEqual(sortedItems(full.terminalReconciliation.items));
    expect(resumed.terminalReconciliation.complete).toBe(true);
    expect(resumed.terminalReconciliation.fullCoverage).toBe(false);
    expect(resumed.terminalReconciliation.startedAfter).toEqual(interrupted.terminalReconciliation.nextCursor);
  });

  it('续扫即使读到表尾也只报告尾段覆盖，空尾段不得伪装成全集清零', async () => {
    const matters = [
      makeMatter({ id: '00000000-0000-4000-8000-000000000001', mergeTarget: target(1) }),
      makeMatter({ id: '00000000-0000-4000-8000-000000000002', mergeTarget: target(2), updatedAt: '2026-12-16T01:00:00.000Z' }),
    ];
    for (const matter of matters) await repo.create(matter);
    const after = { updatedAt: matters[0]!.updatedAt, id: matters[0]!.id };
    const resumed = await new MatterSweep(repo).execute(NOW, 7, {
      reader: readerFor({ 2: evidence(2, 'OPEN') }), after,
    });
    expect(resumed.terminalReconciliation).toMatchObject({
      complete: true, fullCoverage: false, scannedCount: 1, startedAfter: after,
    });

    const tool = createMatterSweepTool({} as never, repo, readerFor({}));
    const emptyTail = await tool.execute('call-tail', {
      terminal_after: { updated_at: matters[1]!.updatedAt, id: matters[1]!.id },
    });
    const text = emptyTail.content[0]!.text;
    expect(text).toContain('续扫尾段完整（非全集');
    expect(text).toContain('不得据此清零');
    expect(text).toContain('本次覆盖 0 件');
    expect(text).not.toContain('· 扫描完整');
  });
});
