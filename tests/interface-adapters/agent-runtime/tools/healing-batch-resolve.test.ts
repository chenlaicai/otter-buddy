/**
 * manage_healing_events batch_resolve 工具层测试。
 *
 * 测试 handleBatchResolve 的参数映射、dryRun 分支、ISO 校验、truncated 标志。
 * 检视獭-454 发现 4 要求补的回归保护。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createTestDb } from '../../../helpers/db';
import { SqliteHealingEventRepository } from '@frameworks/db/healing/sqlite-healing-event-repository';
import { createManageHealingEventsTool } from '@interface-adapters/agent-runtime/tools/healing-tools';
import type { ToolContext } from '@usecases/ports/agent-tools';
import type { HealingEvent } from '@entities/healing/healing-event';

function seedEvent(overrides: Partial<HealingEvent> = {}): HealingEvent {
  return {
    id: 'he-' + Math.random().toString(36).slice(2, 8),
    messageId: 'msg-1', conversationId: 'conv-1', otterId: 'otter-1',
    errorType: 'tool_failure', severity: 'low', description: 'test event',
    suggestion: '', context: null, status: 'open', resolution: null,
    createdAt: new Date().toISOString(), resolvedAt: null,
    ...overrides,
  };
}

const mockCtx = {
  otterId: 'otter-1', conversationId: 'conv-1', currentMessageId: 'msg-1',
  client: {} as Record<string, unknown>,
} as unknown as ToolContext;

describe('manage_healing_events batch_resolve 工具层', () => {
  let db: Database.Database;
  let repo: SqliteHealingEventRepository;
  let tool: ReturnType<typeof createManageHealingEventsTool>;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteHealingEventRepository(db);
    tool = createManageHealingEventsTool(mockCtx, repo);
  });
  afterEach(() => { db.close(); });

  it('#2367 filterSeverity 单独作为范围与叠加范围均生效（dryRun 与真实执行同口径）', async () => {
    await repo.create(seedEvent({ id: 'evt-hi', severity: 'high', errorType: 'tool_failure' }));
    await repo.create(seedEvent({ id: 'evt-lo', severity: 'low', errorType: 'tool_failure' }));
    await repo.create(seedEvent({ id: 'evt-hi-other', severity: 'high', errorType: 'missing_context' }));

    const preview = await tool.execute('p', { action: 'batch_resolve', filterSeverity: 'high', dryRun: true });
    expect(preview.isError).not.toBe(true);
    expect(JSON.parse(preview.content[0].text)).toMatchObject({ dryRun: true, matched: 2 });

    const scoped = await tool.execute('s', { action: 'batch_resolve', filterSeverity: 'high', filterErrorType: 'tool_failure' });
    expect(scoped.isError).not.toBe(true);
    expect(JSON.parse(scoped.content[0].text)).toMatchObject({ resolved: 1, resolvedIds: ['evt-hi'] });
    const openIds = (await repo.findAll('open')).map(e => e.id).sort();
    expect(openIds).toEqual(['evt-hi-other', 'evt-lo']);
  });

  it('#2367 batch_resolve 收到 eventIds / severity 时给出可操作的替代参数指引', async () => {
    await repo.create(seedEvent({ id: 'evt-keep', severity: 'high' }));
    const byIds = await tool.execute('b1', { action: 'batch_resolve', eventIds: ['evt-keep'] });
    expect(byIds.isError).toBe(true);
    expect(byIds.content[0].text).toContain('action=resolve');

    const alias = await tool.execute('b2', { action: 'batch_resolve', filterErrorType: 'tool_failure', severity: 'high' });
    expect(alias.isError).toBe(true);
    expect(alias.content[0].text).toContain('filterSeverity');
    expect((await repo.findAll('open')).map(e => e.id)).toEqual(['evt-keep']);
  });

  it('dryRun 返回匹配数不执行 resolve', async () => {
    await repo.create(seedEvent({ id: 'evt-1' }));
    await repo.create(seedEvent({ id: 'evt-2' }));
    const result = await tool.execute('call-1', { action: 'batch_resolve', filterErrorType: 'tool_failure', dryRun: true });
    expect(result.isError).toBeUndefined();
    const body = JSON.parse(result.content[0].text);
    expect(body.dryRun).toBe(true);
    expect(body.matched).toBe(2);
    const open = await repo.findAll('open');
    expect(open).toHaveLength(2);
  });

  it('真实执行返回 resolved + truncated', async () => {
    for (let i = 0; i < 150; i++) await repo.create(seedEvent({ id: 'evt-' + i }));
    const result = await tool.execute('call-1', { action: 'batch_resolve', filterErrorType: 'tool_failure' });
    const body = JSON.parse(result.content[0].text);
    expect(body.matched).toBe(100);
    expect(body.resolved).toBe(100);
    expect(body.truncated).toBe(true);
    expect(body.totalMatched).toBe(150);
    const remaining = await repo.findAll('open');
    expect(remaining).toHaveLength(50);
  });

  it('未截断时 truncated=false', async () => {
    await repo.create(seedEvent({ id: 'evt-1' }));
    const result = await tool.execute('call-1', { action: 'batch_resolve', filterErrorType: 'tool_failure' });
    const body = JSON.parse(result.content[0].text);
    expect(body.matched).toBe(1);
    expect(body.truncated).toBe(false);
    expect(body.totalMatched).toBe(1);
  });

  it('filterErrorType 参数映射正确', async () => {
    await repo.create(seedEvent({ id: 'evt-1', errorType: 'tool_failure' }));
    await repo.create(seedEvent({ id: 'evt-2', errorType: 'missing_context' }));
    const result = await tool.execute('call-1', { action: 'batch_resolve', filterErrorType: 'tool_failure' });
    const body = JSON.parse(result.content[0].text);
    expect(body.resolved).toBe(1);
    expect(body.resolvedIds).toEqual(['evt-1']);
  });

  it('非法 ISO 日期返回明确错误', async () => {
    const result = await tool.execute('call-1', { action: 'batch_resolve', filterCreatedBefore: 'garbage' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ISO 8601');
    expect(result.content[0].text).toContain('garbage');
  });

  it('非法日期格式 06/01/2026 被拒绝', async () => {
    const result = await tool.execute('call-1', { action: 'batch_resolve', filterCreatedAfter: '06/01/2026' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ISO 8601');
  });

  it('空结果返回 matched=0', async () => {
    const result = await tool.execute('call-1', { action: 'batch_resolve', filterErrorType: 'tool_failure' });
    const body = JSON.parse(result.content[0].text);
    expect(body.matched).toBe(0);
    expect(body.resolved).toBe(0);
  });
});
