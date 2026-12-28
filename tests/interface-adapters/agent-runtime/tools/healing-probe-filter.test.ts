/**
 * manage_healing_events query 默认过滤健康探针事件。
 *
 * 写入侧修复（探针写入即 resolved）保证新探针不进 open 池；
 * 本文件测消费侧兜底：历史遗留的 open/dismissed 探针事件，
 * query 默认不返回，includeProbe: true 时返回（诊断通道）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createTestDb } from '../../../helpers/db';
import { SqliteHealingEventRepository } from '@frameworks/db/healing/sqlite-healing-event-repository';
import { createManageHealingEventsTool } from '@interface-adapters/agent-runtime/tools/healing-tools';
import type { ToolContext } from '@usecases/ports/agent-tools';
import type { HealingEvent } from '@entities/healing/healing-event';
import { HEALING_PROBE_SENTINEL } from '@usecases/healing/constants';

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

/** 历史堆积探针样本：messageId/conversationId/otterId 均为哨兵 */
function seedProbeEvent(overrides: Partial<HealingEvent> = {}): HealingEvent {
  return seedEvent({
    messageId: HEALING_PROBE_SENTINEL,
    conversationId: HEALING_PROBE_SENTINEL,
    otterId: HEALING_PROBE_SENTINEL,
    errorType: 'other',
    severity: 'low',
    description: '健康探针测试记录（F20260827he2f）',
    ...overrides,
  });
}

const mockCtx = {
  otterId: 'otter-1', conversationId: 'conv-1', currentMessageId: 'msg-1',
  client: {} as Record<string, unknown>,
} as unknown as ToolContext;

describe('#751 manage_healing_events query 默认过滤探针', () => {
  let db: Database.Database;
  let repo: SqliteHealingEventRepository;
  let tool: ReturnType<typeof createManageHealingEventsTool>;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteHealingEventRepository(db);
    tool = createManageHealingEventsTool(mockCtx, repo);
  });
  afterEach(() => { db.close(); });

  it('query open 默认不含探针事件（历史 open 探针被过滤）', async () => {
    await repo.create(seedEvent({ id: 'evt-real-1' }));
    await repo.create(seedProbeEvent({ id: 'evt-probe-open', status: 'open' }));
    const result = await tool.execute('call-1', { action: 'query' });
    const events = JSON.parse(result.content[0].text);
    expect(events).toHaveLength(1);
    expect(events[0].id).toBe('evt-real-1');
  });

  it('includeProbe: true 时返回探针事件（诊断通道）', async () => {
    await repo.create(seedProbeEvent({ id: 'evt-probe-open', status: 'open' }));
    await repo.create(seedProbeEvent({ id: 'evt-probe-resolved', status: 'resolved', resolvedAt: new Date().toISOString() }));
    const result = await tool.execute('call-1', { action: 'query', status: 'open', includeProbe: true });
    const events = JSON.parse(result.content[0].text);
    expect(events).toHaveLength(1);
    expect(events[0].id).toBe('evt-probe-open');
    // resolved 池同样可诊断
    const resultResolved = await tool.execute('call-2', { action: 'query', status: 'resolved', includeProbe: true });
    const resolvedEvents = JSON.parse(resultResolved.content[0].text);
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0].id).toBe('evt-probe-resolved');
  });

  it('query resolved 默认不含探针（新探针写入即 resolved 也不刷屏展示位）', async () => {
    await repo.create(seedEvent({ id: 'evt-real-resolved', status: 'resolved', resolvedAt: new Date().toISOString() }));
    await repo.create(seedProbeEvent({ id: 'evt-probe-resolved', status: 'resolved', resolvedAt: new Date().toISOString() }));
    const result = await tool.execute('call-1', { action: 'query', status: 'resolved' });
    const events = JSON.parse(result.content[0].text);
    expect(events).toHaveLength(1);
    expect(events[0].id).toBe('evt-real-resolved');
  });

  it('探针与真实事件混合时真实事件全部保留', async () => {
    for (let i = 0; i < 3; i++) await repo.create(seedEvent({ id: 'evt-real-' + i }));
    for (let i = 0; i < 5; i++) await repo.create(seedProbeEvent({ id: 'evt-probe-' + i }));
    const result = await tool.execute('call-1', { action: 'query' });
    const events = JSON.parse(result.content[0].text) as Array<{ id: string }>;
    expect(events).toHaveLength(3);
    expect(events.every(e => e.id.startsWith('evt-real-'))).toBe(true);
  });

  it('全探针池查询返回空数组（不误报、不报错）', async () => {
    await repo.create(seedProbeEvent({ id: 'evt-probe-1' }));
    const result = await tool.execute('call-1', { action: 'query' });
    const events = JSON.parse(result.content[0].text);
    expect(events).toHaveLength(0);
    expect(result.isError).toBeUndefined();
  });

  it('errorType 过滤与探针过滤叠加不冲突', async () => {
    await repo.create(seedEvent({ id: 'evt-real-tf', errorType: 'tool_failure' }));
    await repo.create(seedEvent({ id: 'evt-real-mc', errorType: 'missing_context' }));
    // 探针 errorType 同为 other，不会命中 tool_failure
    await repo.create(seedProbeEvent({ id: 'evt-probe', errorType: 'other' }));
    const result = await tool.execute('call-1', { action: 'query', errorType: 'tool_failure' });
    const events = JSON.parse(result.content[0].text);
    expect(events).toHaveLength(1);
    expect(events[0].id).toBe('evt-real-tf');
  });
});

describe('#2367 manage_healing_events query 过滤参数面', () => {
  let db: Database.Database;
  let repo: SqliteHealingEventRepository;
  let tool: ReturnType<typeof createManageHealingEventsTool>;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteHealingEventRepository(db);
    tool = createManageHealingEventsTool(mockCtx, repo);
  });
  afterEach(() => { db.close(); });

  it('filterSeverity 真正按严重度过滤，不混入其他严重度', async () => {
    await repo.create(seedEvent({ id: 'evt-hi-1', severity: 'high' }));
    await repo.create(seedEvent({ id: 'evt-med-1', severity: 'medium' }));
    await repo.create(seedEvent({ id: 'evt-lo-1', severity: 'low' }));
    const result = await tool.execute('c1', { action: 'query', filterSeverity: 'high' });
    expect(result.isError).not.toBe(true);
    const events = JSON.parse(result.content[0].text) as Array<{ id: string }>;
    expect(events.map(e => e.id)).toEqual(['evt-hi-1']);
  });

  it.each([
    [{ filterStatus: 'resolved' }, 'status'],
    [{ filterErrorType: 'tool_failure' }, 'errorType'],
    [{ filterCreatedAfter: '2026-12-01T00:00:00Z' }, 'filterCreatedAfter'],
    [{ severity: 'high' }, 'filterSeverity'],
  ])('query 收到不对应/异动作参数 %j 显式报错指路而非静默忽略', async (extra, expectedHint) => {
    await repo.create(seedEvent({ id: 'evt-wrong-pool', severity: 'low' }));
    const result = await tool.execute('c2', { action: 'query', ...extra });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(expectedHint);
    expect(result.content[0].text).not.toContain('evt-wrong-pool');
  });

  it('query 支持 eventIds 短锚精确查询，未显式传 status 时不把已解决事件静默漏掉', async () => {
    const uuidHi = '11111111-1111-4111-8111-111111111111';
    const uuidResolved = '22222222-2222-4222-8222-222222222222';
    await repo.create(seedEvent({ id: uuidHi, severity: 'high' }));
    await repo.create(seedEvent({ id: uuidResolved, status: 'resolved', resolvedAt: new Date().toISOString() }));
    await repo.create(seedEvent({ id: 'evt-unrelated' }));

    const result = await tool.execute('c3', { action: 'query', eventIds: [uuidHi.slice(0, 8), uuidResolved.slice(0, 8)] });
    expect(result.isError).not.toBe(true);
    const events = JSON.parse(result.content[0].text) as Array<{ id: string }>;
    expect(events.map(e => e.id)).toEqual([uuidHi, uuidResolved]);

    const missing = await tool.execute('c4', { action: 'query', eventIds: ['ffffffff'] });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).not.toContain('evt-unrelated');
  });

  it('按 eventIds 查探针事件不套默认探针过滤，显式 includeProbe:false 才过滤', async () => {
    const probeUuid = '33333333-3333-4333-8333-333333333333';
    await repo.create(seedProbeEvent({ id: probeUuid, status: 'open' }));
    const res = await tool.execute('c6', { action: 'query', eventIds: [probeUuid.slice(0, 8)] });
    const events = JSON.parse(res.content[0].text) as Array<{ id: string }>;
    expect(events.map(e => e.id)).toEqual([probeUuid]);

    const excluded = await tool.execute('c7', { action: 'query', eventIds: [probeUuid], includeProbe: false });
    expect(JSON.parse(excluded.content[0].text)).toEqual([]);
  });

  it('默认无额外条件 query 保持拉取 50 条窗口，显式过滤时才放宽窗口', async () => {
    const spy = vi.spyOn(repo, 'findAll');
    await tool.execute('c8', { action: 'query' });
    expect(spy).toHaveBeenLastCalledWith('open', 50);
    await tool.execute('c9', { action: 'query', filterSeverity: 'low' });
    expect(spy).toHaveBeenLastCalledWith('open', 1000);
  });

  it('errorType 过滤不受前 50 条非匹配事件挤出窗口影响', async () => {
    const base = Date.parse('2026-12-28T00:00:00Z');
    await repo.create(seedEvent({ id: 'evt-old-target', errorType: 'tool_failure', createdAt: new Date(base).toISOString() }));
    for (let i = 1; i <= 60; i++) {
      await repo.create(seedEvent({
        id: `evt-noise-${i}`, errorType: 'missing_context',
        createdAt: new Date(base + i * 1000).toISOString(),
      }));
    }
    const result = await tool.execute('c5', { action: 'query', errorType: 'tool_failure' });
    const events = JSON.parse(result.content[0].text) as Array<{ id: string }>;
    expect(events.map(e => e.id)).toEqual(['evt-old-target']);
  });
});
