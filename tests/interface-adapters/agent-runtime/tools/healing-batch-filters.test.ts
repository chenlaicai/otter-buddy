import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '../../../helpers/db';
import { SqliteHealingEventRepository } from '@frameworks/db/healing/sqlite-healing-event-repository';
import { createManageHealingEventsTool } from '@interface-adapters/agent-runtime/tools/healing-tools';
import type { ToolContext } from '@usecases/ports/agent-tools';

const ctx = { otterId: 'fixture-otter', conversationId: 'fixture-conv' } as ToolContext;

describe('自愈批量入口拒绝不明确的筛选范围', () => {
  let db: ReturnType<typeof createTestDb>;
  let repo: SqliteHealingEventRepository;
  const issueLookup = vi.fn(async () => ({ ok: true as const }));

  beforeEach(async () => {
    issueLookup.mockClear();
    db = createTestDb();
    repo = new SqliteHealingEventRepository(db);
    for (const errorType of ['tool_failure', 'missing_context'] as const) {
      await repo.create({
        id: errorType, messageId: 'fixture-msg', otterId: ctx.otterId, conversationId: ctx.conversationId,
        errorType, severity: 'low', description: 'fixture', suggestion: '', context: { ruleId: 'shared-rule' },
        status: 'open', resolution: null, createdAt: '2026-12-01T00:00:00.000Z', resolvedAt: null,
      });
    }
  });
  afterEach(() => db.close());

  function snapshot() {
    return db.prepare('SELECT * FROM healing_events ORDER BY id').all();
  }

  it.each(['batch_resolve', 'batch_bind'] as const)('%s 拒绝 query 的字段，即使有另一项合法筛选', async action => {
    const before = snapshot();
    const resolve = vi.spyOn(repo, 'batchResolveByFilter');
    const bind = vi.spyOn(repo, 'batchBindIssue');
    const result = await createManageHealingEventsTool(ctx, repo, issueLookup).execute('fixture', {
      action, ...(action === 'batch_bind' ? { issueNumber: 1 } : {}),
      filterRuleId: 'shared-rule', errorType: 'tool_failure',
    });
    expect.soft(result.isError).toBe(true);
    expect.soft(result.content[0].text).toContain('filterErrorType');
    expect.soft(resolve).not.toHaveBeenCalled();
    expect.soft(bind).not.toHaveBeenCalled();
    expect.soft(issueLookup).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it.each([
    ['batch_resolve', {}, '至少一个过滤条件'],
    ['batch_resolve', { filterStatus: 'open', dryRun: true }, '至少一个过滤条件'],
    ['batch_resolve', { filterBoundIssue: null }, 'filterBoundIssue'],
    ['batch_resolve', { filterBoundIssue: 1.5 }, 'filterBoundIssue'],
    ['batch_resolve', { filterRuleId: '  ' }, 'filterRuleId'],
    ['batch_resolve', { filterErrorType: [] }, 'filterErrorType'],
    ['batch_resolve', { filterErrorType: 'tool failure' }, 'filterErrorType'],
    ['batch_resolve', { filterErrorType: 'tool_failure', filterStatus: '' }, 'filterStatus'],
    ['batch_resolve', { filterErrorType: 'tool_failure', issueNumber: 1 }, 'issueNumber'],
    ['batch_resolve', { filterErrorType: 'tool_failure', dryRun: 'false' }, 'dryRun'],
    ['batch_resolve', { filterCreatedBefore: '2026-02-30T00:00:00Z' }, 'filterCreatedBefore'],
    ['batch_resolve', { filterCreatedBefore: '2026-12-01T00:00:00' }, 'filterCreatedBefore'],
    ['batch_resolve', { filterCreatedBefore: '2026-12-01T00:00:00-00:00' }, 'filterCreatedBefore'],
    ['batch_bind', { issueNumber: 1 }, '至少一个过滤条件'],
    ['batch_bind', { issueNumber: 1, filterSeverity: 'low', filterCreatedAfter: '2026-12-01T00:00:00.0001Z' }, 'filterCreatedAfter'],
    ['batch_bind', { issueNumber: 1, filterCreatedBefore: '2026-12-30T00:00:00Z', dryRun: true }, '至少一个过滤条件'],
    ['batch_bind', { issueNumber: 1, filterSeverity: 'HIGH' }, 'filterSeverity'],
    ['batch_bind', { issueNumber: 1, filterSeverity: 'low', filterStatus: 'open' }, 'filterStatus'],
    ['batch_bind', { issueNumber: 1, filterSeverity: 'low', filterRuleID: 'shared-rule' }, 'filterRuleID'],
    ['batch_bind', { issueNumber: 1, filterSeverity: 'low', dryRun: true, errorType: 'tool_failure' }, 'filterErrorType'],
  ])('%s 拒绝非法批量参数 %j', async (action, params, hint) => {
    const before = snapshot();
    const resolve = vi.spyOn(repo, 'batchResolveByFilter');
    const bind = vi.spyOn(repo, 'batchBindIssue');
    const result = await createManageHealingEventsTool(ctx, repo, issueLookup).execute('fixture', { action, ...params });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(hint);
    expect(resolve).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
    expect(issueLookup).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it.each(['batch_resolve', 'batch_bind'] as const)('%s 合法类型只预览/写目标族', async action => {
    const before = snapshot();
    const tool = createManageHealingEventsTool(ctx, repo, issueLookup);
    const params = { action, ...(action === 'batch_bind' ? { issueNumber: 1 } : {}), filterErrorType: 'tool_failure' };
    const preview = await tool.execute('fixture', { ...params, dryRun: true });
    expect(JSON.parse(preview.content[0].text)).toMatchObject({ dryRun: true, matched: 1 });
    expect(issueLookup).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);

    const write = await tool.execute('fixture', params);
    const keys = action === 'batch_bind' ? 'boundIds' : 'resolvedIds';
    expect(JSON.parse(write.content[0].text)).toMatchObject({ [keys]: ['tool_failure'] });
    expect(snapshot()[0]).toEqual(before[0]);
  });

  function seedTimeBoundary() {
    const update = db.prepare('UPDATE healing_events SET created_at = ?, error_type = ? WHERE id = ?');
    const copy = db.prepare(`INSERT INTO healing_events
      (id, message_id, conversation_id, otter_id, error_type, severity, description, context, status, created_at)
      SELECT ?, message_id, conversation_id, otter_id, error_type, ?, description, context, status, ?
      FROM healing_events WHERE id = 'tool_failure'`);
    update.run('2026-11-30T23:59:59.999Z', 'tool_failure', 'tool_failure');
    update.run('2026-12-01T00:00:00.001Z', 'tool_failure', 'missing_context');
    copy.run('equal-ms', 'high', '2026-12-01T00:00:00.000Z');
    copy.run('equal-offset', 'high', '2026-12-01T08:00:00+08:00');
    copy.run('equal-default', 'high', '2026-12-01 00:00:00');
    copy.run('equal-no-ms', 'high', '2026-12-01T00:00:00Z');
    copy.run('invalid', 'high', 'not-a-time');
    copy.run('no-zone', 'high', '2026-12-01T00:00:01');
    copy.run('invalid-day', 'high', '2026-11-31T23:59:59Z');
    copy.run('sub-ms', 'high', '2026-12-01T00:00:00.0005Z');
  }

  it.each([
    ['batch_resolve', 'filterCreatedBefore', 'tool_failure'],
    ['batch_resolve', 'filterCreatedAfter', 'missing_context'],
    ['batch_bind', 'filterCreatedBefore', 'tool_failure'],
    ['batch_bind', 'filterCreatedAfter', 'missing_context'],
  ])('%s %s 严格比较毫秒，混合表示的等值与无效行排除', async (action, field, id) => {
    seedTimeBoundary();
    const before = snapshot();
    const tool = createManageHealingEventsTool(ctx, repo, issueLookup);
    const params = {
      action, filterErrorType: 'tool_failure', [field]: '2026-12-01T00:00:00Z',
      ...(action === 'batch_bind' ? { issueNumber: 1 } : {}),
    };
    const preview = await tool.execute('fixture', { ...params, dryRun: true });
    expect(JSON.parse(preview.content[0].text)).toMatchObject({ matched: 1 });
    expect(issueLookup).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);

    const write = await tool.execute('fixture', params);
    expect(write.isError).not.toBe(true);
    const key = action === 'batch_bind' ? 'boundIds' : 'resolvedIds';
    expect(JSON.parse(write.content[0].text)).toMatchObject({ [key]: [id] });
    const untouched = (rows: unknown[]) => rows.filter(row => (row as { id: string }).id !== id);
    expect(untouched(snapshot())).toEqual(untouched(before));
  });

  it.each([
    ['filterCreatedBefore', '2026-12-01T08:00:00.001+08:00'],
    ['filterCreatedAfter', '2026-11-30T23:59:59.999Z'],
  ])('高危预检 %s 命中范围内的 high 时全批拒绝', async (field, cutoff) => {
    seedTimeBoundary();
    const before = snapshot();
    const result = await createManageHealingEventsTool(ctx, repo, issueLookup).execute('fixture', {
      action: 'batch_resolve', filterErrorType: 'tool_failure', [field]: cutoff,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('含 4 条 high severity');
    expect(snapshot()).toEqual(before);
  });
});
