/**
 * manage_healing_events 短锚支持：resolve/dismiss 的 eventIds 唯一前缀匹配。
 *
 * 背景：处置简报样本行只展示事件 id 前 8 位（短锚），并承诺工具接受短锚；
 * 工具层此前把输入原样透传仓库层做精确匹配，短锚必然「不存在」，处置被迫
 * 绕道 SQLite 查完整 UUID。本测试钉住验证断言三类 fixture：
 * 唯一 → 展开处置成功；歧义 → 报错列候选、库无变更；不存在 → 报错。
 * 另钉：已终态事件的唯一短锚 dismiss 由仓库层 open 闸拦截（fail-closed）、
 * 完整 UUID 直传路径不回归、解析失败与执行失败合并列明（部分失败语义不变）、
 * LIKE 通配符输入不改写匹配语义。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../../helpers/db';
import { SqliteHealingEventRepository } from '@frameworks/db/healing/sqlite-healing-event-repository';
import { createManageHealingEventsTool } from '@interface-adapters/agent-runtime/tools/healing-tools';
import type { ToolContext } from '@usecases/ports/agent-tools';
import type { HealingEvent } from '@entities/healing/healing-event';

// 固定测试 UUID（短锚 = 前 8 位）：A 与 B 前 7 位相同、第 8 位分叉——
// 前 7 位前缀命中 2 条（歧义 fixture），各自完整 8 位前缀唯一命中
const EVT_A = 'a1b2c3d4-1111-4222-8333-444444444444';
const EVT_B = 'a1b2c3d5-1111-4222-8333-444444444444';
const EVT_C = 'e5f6a7b8-1111-4222-8333-444444444444';

function seedEvent(overrides: Partial<HealingEvent> = {}): HealingEvent {
  return {
    id: 'he-' + Math.random().toString(36).slice(2, 8),
    messageId: 'msg-1', conversationId: 'conv-1', otterId: 'otter-1',
    errorType: 'guard_intercept', severity: 'low', description: 'test event',
    suggestion: '', context: null, status: 'open', resolution: null,
    createdAt: new Date().toISOString(), resolvedAt: null,
    ...overrides,
  };
}

const mockCtx = {
  otterId: 'otter-1', conversationId: 'conv-1', currentMessageId: 'msg-1',
  client: {} as Record<string, unknown>,
} as unknown as ToolContext;

describe('manage_healing_events 短锚支持（eventIds 唯一前缀匹配）', () => {
  let db: Database.Database;
  let repo: SqliteHealingEventRepository;
  let tool: ReturnType<typeof createManageHealingEventsTool>;

  beforeEach(() => {
    db = createTestDb();
    repo = new SqliteHealingEventRepository(db);
    tool = createManageHealingEventsTool(mockCtx, repo);
  });
  afterEach(() => { db.close(); });

  describe('repo 层 findByIdPrefix', () => {
    it('唯一命中：8 位前缀返回单条', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      const rows = await repo.findByIdPrefix(EVT_A.slice(0, 8));
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(EVT_A);
    });

    it('多条命中：公共短前缀返回全部候选', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      await repo.create(seedEvent({ id: EVT_B }));
      const rows = await repo.findByIdPrefix(EVT_A.slice(0, 7));
      expect(rows).toHaveLength(2);
    });

    it('零命中：不存在的前缀返回空数组', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      expect(await repo.findByIdPrefix('00000000')).toHaveLength(0);
    });

    it('通配符转义：%/_ 输入按字面匹配，不做全表展开', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      expect(await repo.findByIdPrefix('%')).toHaveLength(0);
      expect(await repo.findByIdPrefix('_')).toHaveLength(0);
    });
  });

  describe('工具层 resolve/dismiss 短锚展开', () => {
    it('唯一短锚 resolve：展开处置成功，库状态落 resolved', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      const result = await tool.execute('call-1', {
        action: 'resolve',
        eventIds: [EVT_A.slice(0, 8)],
        resolutionNotes: '短锚处置',
      });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('1/1 成功');
      expect(await repo.findAll('resolved')).toHaveLength(1);
      expect(await repo.findAll('open')).toHaveLength(0);
    });

    it('唯一短锚 dismiss：展开处置成功，resolution 同构落痕', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      const result = await tool.execute('call-1', {
        action: 'dismiss',
        eventIds: [EVT_A.slice(0, 8)],
        resolutionNotes: '误报忽略',
      });
      expect(result.isError).toBeFalsy();
      const [dismissed] = await repo.findAll('dismissed');
      expect(dismissed.id).toBe(EVT_A);
      expect((dismissed.resolution as { notes?: string } | null)?.notes).toBe('误报忽略');
    });

    it('歧义短锚：isError 列候选完整 id + 库无变更（fail-closed）', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      await repo.create(seedEvent({ id: EVT_B }));
      const result = await tool.execute('call-1', {
        action: 'resolve',
        eventIds: [EVT_A.slice(0, 7)],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('0/1 成功');
      expect(result.content[0].text).toContain('短锚歧义，匹配 2 条');
      // 候选列完整 id：短前缀命中多条时，前 8 位可能相同（如 8 位输入命中更长同前缀），
      // 截短显示会重复无区分度
      expect(result.content[0].text).toContain(EVT_A);
      expect(result.content[0].text).toContain(EVT_B);
      expect(await repo.findAll('open')).toHaveLength(2);
      expect(await repo.findAll('resolved')).toHaveLength(0);
    });

    it('歧义候选超限截断：超 20 条时报错列前 20 并标注总量超限 + 库无变更', async () => {
      // 22 条同 2 位前缀事件；createdAt 递增保证 ORDER BY DESC 稳定（最新在前），
      // 前 20 条为 i=21..2，被截掉的为 i=1、i=0
      const ids: string[] = [];
      for (let i = 0; i < 22; i++) {
        const id = `f${String(i).padStart(4, '0')}-aaa-bbb`;
        ids.push(id);
        await repo.create(seedEvent({ id, createdAt: new Date(Date.now() + i).toISOString() }));
      }
      const result = await tool.execute('call-1', {
        action: 'resolve',
        eventIds: ['f'],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('0/1 成功');
      expect(result.content[0].text).toContain('匹配超过 20 条');
      expect(result.content[0].text).toContain(ids[21]);
      expect(result.content[0].text).not.toContain(ids[1]);
      expect(await repo.findAll('open')).toHaveLength(22);
      expect(await repo.findAll('resolved')).toHaveLength(0);
    });

    it('空白条目：isError fail-closed + 库无变更（空模式绝不能进匹配路径）', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      const result = await tool.execute('call-1', {
        action: 'resolve',
        eventIds: [''],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('0/1 成功');
      expect(result.content[0].text).toContain('空白条目');
      expect(await repo.findAll('open')).toHaveLength(1);
      expect(await repo.findAll('resolved')).toHaveLength(0);
    });

    it('精确 id 优先：存在更长同前缀兄弟时不误判歧义', async () => {
      await repo.create(seedEvent({ id: 'evt-real' }));
      await repo.create(seedEvent({ id: 'evt-real-x' }));
      const result = await tool.execute('call-1', {
        action: 'resolve',
        eventIds: ['evt-real'],
      });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('1/1 成功');
      const [resolved] = await repo.findAll('resolved');
      expect(resolved.id).toBe('evt-real');
      expect(await repo.findAll('open')).toHaveLength(1);
    });

    it('不存在短锚：isError 报不存在 + 库无变更（原 fail-closed 行为钉住）', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      const result = await tool.execute('call-1', {
        action: 'resolve',
        eventIds: ['deadbeef'],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('healing event 不存在: deadbeef');
      expect(await repo.findAll('open')).toHaveLength(1);
    });

    it('已终态事件唯一短锚 dismiss：展开到完整 id 后由仓库层 open 闸拦截', async () => {
      await repo.create(seedEvent({ id: EVT_C, status: 'resolved', resolvedAt: new Date().toISOString() }));
      const result = await tool.execute('call-1', {
        action: 'dismiss',
        eventIds: [EVT_C.slice(0, 8)],
      });
      expect(result.isError).toBe(true);
      // 错误信息含完整 id：证明短锚已展开（解析层通过），拦截发生在仓库层 open 闸
      expect(result.content[0].text).toContain(EVT_C);
      expect(await repo.findAll('resolved')).toHaveLength(1);
      expect(await repo.findAll('dismissed')).toHaveLength(0);
    });

    it('混合输入：完整 UUID + 唯一短锚 → 全部成功', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      await repo.create(seedEvent({ id: EVT_C }));
      const result = await tool.execute('call-1', {
        action: 'resolve',
        eventIds: [EVT_A, EVT_C.slice(0, 8)],
      });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('2/2 成功');
      expect(await repo.findAll('resolved')).toHaveLength(2);
    });

    it('混合部分失败：唯一短锚已处置 + 不存在短锚列明（部分失败语义不变）', async () => {
      await repo.create(seedEvent({ id: EVT_A }));
      const result = await tool.execute('call-1', {
        action: 'resolve',
        eventIds: [EVT_A.slice(0, 8), 'deadbeef'],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('1/2 成功');
      expect(result.content[0].text).toContain('healing event 不存在: deadbeef');
      expect(await repo.findAll('resolved')).toHaveLength(1);
      expect(await repo.findAll('open')).toHaveLength(0);
    });
  });
});
