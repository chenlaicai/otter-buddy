import type Database from 'better-sqlite3';
import { DomainError } from '@entities/errors';
import { matterShortAnchor } from '@usecases/matter/register-matter';
import type { Matter, MatterMergeTarget, MatterQueryFilter } from '@entities/matter/matter';
import type { MatterEvidenceEntry, MatterMergeTargetIdentity, MatterPage, MatterPageCursor, MatterRepository } from '@usecases/matter/matter-repository';
import type { MatterSweepStall, MatterSweepStalledRow } from '@usecases/matter/matter-sweep';

/**
 * Matters 的 SQLite 实现（扫描升格扩展）。
 * 表结构在 schema.ts createMattersTable 创建（幂等 CREATE IF NOT EXISTS）。
 */

export interface MatterRow {
  id: string;
  conversation_id: string;
  title: string;
  origin_message_id: string | null;
  owner_otter_id: string | null;
  level: string | null;
  closure_kind: string | null;
  carrier_kind: string | null;
  carrier_ref: string | null;
  merge_target: string | null;
  state: string;
  waiting_on: string | null;
  waiting_for: string | null;
  payload: string | null;
  resolution: string | null;
  resolved_by: string | null;
  waiting_since: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

function parseMergeTarget(raw: string | null): MatterMergeTarget | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as MatterMergeTarget;
  } catch {
    // Why: 单行坏 JSON 不应让整个只读台账崩溃；坏关联按未绑定进入人工核验，不能参与自动对账。
    return null;
  }
}

/** DB Row -> Entity */
export function rowToMatter(row: MatterRow): Matter {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    title: row.title,
    originMessageId: row.origin_message_id,
    ownerOtterId: row.owner_otter_id,
    level: (row.level as Matter['level']) ?? null,
    closureKind: (row.closure_kind as Matter['closureKind']) ?? null,
    carrierKind: (row.carrier_kind as Matter['carrierKind']) ?? null,
    carrierRef: row.carrier_ref ?? null,
    mergeTarget: parseMergeTarget(row.merge_target),
    state: row.state as Matter['state'],
    waitingOn: row.waiting_on,
    waitingFor: row.waiting_for,
    payload: row.payload,
    resolution: row.resolution,
    resolvedBy: row.resolved_by,
    waitingSince: row.waiting_since ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

/** nullable patch 值归一（拆出控 transition 复杂度——patch 由 usecase 兑底最终值，undefined 仅防御） */
function optionalNull<T>(v: T | null | undefined): T | null | undefined {
  return v === undefined ? undefined : v ?? null;
}

/** 查询过滤 WHERE 片段（AND 拼接，参数数组同步返回） */
export function buildMatterFilterClause(filter: MatterQueryFilter | undefined): { clause: string; params: unknown[] } {
  if (!filter) return { clause: '', params: [] };
  const parts: string[] = [];
  const params: unknown[] = [];
  if (filter.openOnly) {
    parts.push("state IN ('OPEN','WAITING_OTTER','WAITING_PARTNER','DONE_PENDING_CONFIRM')");
  } else if (filter.state) {
    parts.push('state = ?');
    params.push(filter.state);
  }
  if (filter.ownerOtterId) { parts.push('owner_otter_id = ?'); params.push(filter.ownerOtterId); }
  if (filter.waitingOn) { parts.push('waiting_on = ?'); params.push(filter.waitingOn); }
  return { clause: parts.length ? ` AND ${parts.join(' AND ')}` : '', params };
}

export class SqliteMatterRepository implements MatterRepository {
  constructor(private readonly db: Database.Database) {}

  async create(matter: Matter): Promise<void> {
    this.db.prepare(`
      INSERT INTO matters (
        id, conversation_id, title, origin_message_id, owner_otter_id,
        level, closure_kind, carrier_kind, carrier_ref, merge_target, state, waiting_on, waiting_for, payload, resolution, resolved_by,
        waiting_since, created_at, updated_at, closed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      matter.id,
      matter.conversationId,
      matter.title,
      matter.originMessageId,
      matter.ownerOtterId,
      matter.level,
      matter.closureKind,
      matter.carrierKind,
      matter.carrierRef,
      matter.mergeTarget ? JSON.stringify(matter.mergeTarget) : null,
      matter.state,
      matter.waitingOn,
      matter.waitingFor,
      matter.payload,
      matter.resolution,
      matter.resolvedBy,
      matter.waitingSince ?? null,
      matter.createdAt,
      matter.updatedAt,
      matter.closedAt,
    );
  }

  /** 带「同 PR 单等待守卫」的原子插入：查重与写入在同一同步事务内完成
   *  （better-sqlite3 同步事务内无 async 微任务交错点），不依赖唯一索引存在——
   *  存量库有同 PR 重复行导致索引创建失败时，本方法仍是并发原子闸（fail-closed），
   *  「退化但不失效」因此成立；索引在时则同时充当跨进程最终防线（撞索引发同款错）。 */
  async createWithSingleWaitingGuard(matter: Matter): Promise<void> {
    const guarded = this.db.transaction(() => {
      if (matter.mergeTarget) {
        const conflict = this.findOpenByMergeTargetInTx(matter.mergeTarget);
        if (conflict) {
          throw new DomainError(
            `登记拒绝（同 PR 单等待不变量）：并发窗口内另一请求已登记同一 PR 的等待事项（${matterShortAnchor(conflict.id)}，对话 ${conflict.conversationId.slice(0, 8)}）。`
            + `请先 list_matters 核对该 PR 现有事项，按显式处置路径处理后再登记。`,
            'validation',
          );
        }
      }
      this.db.prepare(`
        INSERT INTO matters (
          id, conversation_id, title, origin_message_id, owner_otter_id,
          level, closure_kind, carrier_kind, carrier_ref, merge_target, state, waiting_on, waiting_for, payload, resolution, resolved_by,
          waiting_since, created_at, updated_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        matter.id,
        matter.conversationId,
        matter.title,
        matter.originMessageId,
        matter.ownerOtterId,
        matter.level,
        matter.closureKind,
        matter.carrierKind,
        matter.carrierRef,
        matter.mergeTarget ? JSON.stringify(matter.mergeTarget) : null,
        matter.state,
        matter.waitingOn,
        matter.waitingFor,
        matter.payload,
        matter.resolution,
        matter.resolvedBy,
        matter.waitingSince ?? null,
        matter.createdAt,
        matter.updatedAt,
        matter.closedAt,
      );
    });
    try {
      guarded();
    } catch (err) {
      // 部分唯一索引在时，直插路径撞索引也转成同款拒绝语义（fail-closed，不漏放裸 SQLITE_CONSTRAINT）
      if (err instanceof Error && err.message.includes('idx_matters_single_waiting_per_target')) {
        throw new DomainError(
          `登记拒绝（同 PR 单等待不变量）：库级唯一索引拦截——并发窗口内另一请求已登记同一 PR 的等待事项。`
          + `请先 list_matters 核对该 PR 现有事项，按显式处置路径处理后再登记。`,
          'validation',
        );
      }
      throw err;
    }
  }

  /** 事务内守卫查重（同步）：merge_target 精确匹配非终态行，返回冲突事项摘要 */
  private findOpenByMergeTargetInTx(target: Matter['mergeTarget']): { id: string; conversationId: string } | null {
    if (!target) return null;
    const row = this.db.prepare(`
      SELECT id, conversation_id FROM matters
      WHERE merge_target IS NOT NULL
        AND state IN ('OPEN', 'WAITING_OTTER', 'WAITING_PARTNER', 'DONE_PENDING_CONFIRM')
        AND json_extract(merge_target, '$.host') = ?
        AND json_extract(merge_target, '$.repository') = ?
        AND json_extract(merge_target, '$.number') = ?
      LIMIT 1
    `).get(target.host, target.repository, target.number) as { id: string; conversation_id: string } | undefined;
    return row ? { id: row.id, conversationId: row.conversation_id } : null;
  }

  async findById(id: string): Promise<Matter | null> {
    const row = this.db.prepare('SELECT * FROM matters WHERE id = ?').get(id) as MatterRow | undefined;
    return row ? rowToMatter(row) : null;
  }

  async findEntryEvidence(id: string): Promise<MatterEvidenceEntry | null> {
    const row = this.db.prepare('SELECT id, conversation_id, entry_type, body FROM entries WHERE id = ?').get(id) as {
      id: string; conversation_id: string; entry_type: string; body: string | null;
    } | undefined;
    return row ? { id: row.id, conversationId: row.conversation_id, entryType: row.entry_type, body: row.body } : null;
  }

  async findByMergeTarget(target: MatterMergeTargetIdentity): Promise<Matter[]> {
    const rows = this.db.prepare(`
      SELECT * FROM matters WHERE merge_target IS NOT NULL ORDER BY updated_at ASC, id ASC
    `).all() as MatterRow[];
    const repository = target.repository.toLowerCase();
    return rows.map(rowToMatter).filter(matter => matter.mergeTarget
      && matter.mergeTarget.host === target.host
      && matter.mergeTarget.repository.toLowerCase() === repository
      && matter.mergeTarget.number === target.number);
  }

  async waitingPartnerPage(after?: MatterPageCursor, limit = 100): Promise<MatterPage> {
    const pageSize = Math.max(1, Math.min(500, Math.trunc(limit)));
    const cursorClause = after ? 'AND (updated_at, id) > (?, ?)' : '';
    const params = after ? [after.updatedAt, after.id, pageSize + 1] : [pageSize + 1];
    const rows = this.db.prepare(`
      SELECT * FROM matters
      WHERE state = 'WAITING_PARTNER' ${cursorClause}
      ORDER BY updated_at ASC, id ASC
      LIMIT ?
    `).all(...params) as MatterRow[];
    const pageRows = rows.slice(0, pageSize).map(rowToMatter);
    const last = pageRows.at(-1);
    return {
      rows: pageRows,
      hasMore: rows.length > pageSize,
      nextCursor: last ? { updatedAt: last.updatedAt, id: last.id } : null,
    };
  }

  async findByConversation(conversationId: string, filter?: MatterQueryFilter, limit = 50): Promise<Matter[]> {
    const { clause, params } = buildMatterFilterClause(filter);
    const rows = this.db.prepare(
      `SELECT * FROM matters WHERE conversation_id = ?${clause} ORDER BY created_at DESC LIMIT ?`,
    ).all(conversationId, ...params, limit) as MatterRow[];
    return rows.map(rowToMatter);
  }

  /** 跨对话全量等待搭档清单（日报獭数据源；绕开 per-conversation 边界与 50 件截断）。
   *  排序按有效等待起点升序（COALESCE(waiting_since, created_at)——存量 NULL 行回退登记时间，等最久的在前）。 */
  async findWaitingOnPartner(): Promise<Matter[]> {
    const rows = this.db.prepare(
      `SELECT * FROM matters
       WHERE state IN ('WAITING_PARTNER', 'DONE_PENDING_CONFIRM')
       ORDER BY COALESCE(waiting_since, created_at) ASC`,
    ).all() as MatterRow[];
    return rows.map(rowToMatter);
  }

  /** 条件更新同时锁定状态和关联快照，防止同态补证被基于旧值的迁移覆盖。 */
  async transition(
    id: string,
    fromState: Matter['state'],
    patch: Partial<Pick<Matter, 'state' | 'waitingOn' | 'waitingFor' | 'payload' | 'resolution' | 'resolvedBy' | 'ownerOtterId' | 'level' | 'closureKind' | 'carrierKind' | 'carrierRef' | 'mergeTarget' | 'waitingSince'>> & { updatedAt: string; closedAt?: string | null },
    expectedMergeTarget: Matter['mergeTarget'],
  ): Promise<Matter | null> {
    const columns = [
      ['state', patch.state],
      ['waiting_on', optionalNull(patch.waitingOn)],
      ['waiting_for', optionalNull(patch.waitingFor)],
      ['payload', optionalNull(patch.payload)],
      ['resolution', optionalNull(patch.resolution)],
      ['resolved_by', optionalNull(patch.resolvedBy)],
      ['closure_kind', optionalNull(patch.closureKind)],
      ['carrier_kind', optionalNull(patch.carrierKind)],
      ['carrier_ref', optionalNull(patch.carrierRef)],
      ['merge_target', patch.mergeTarget === undefined ? undefined : patch.mergeTarget ? JSON.stringify(patch.mergeTarget) : null],
      ['waiting_since', optionalNull(patch.waitingSince)],
      ['closed_at', patch.closedAt],
      ['updated_at', patch.updatedAt],
    ] as const;
    const assignments: string[] = [];
    const values: Array<string | null> = [];
    for (const [column, value] of columns) {
      if (value === undefined) continue;
      assignments.push(`${column} = ?`);
      values.push(value);
    }
    const result = this.db.prepare(`
      UPDATE matters SET ${assignments.join(', ')}
      WHERE id = ? AND state = ? AND merge_target IS ?
    `).run(
      ...values,
      id,
      fromState,
      expectedMergeTarget ? JSON.stringify(expectedMergeTarget) : null,
    );
    if (result.changes === 0) {
      const row = await this.findById(id);
      return row && row.state !== fromState ? row : null;
    }
    return this.findById(id);
  }

  /**
   * 等待方生命周期规则①（审视修订：判定键 = waiting_on 指向的獭，
   * 补 owner 键双扫——消灭悬挂优先）：**waiting_on 指向的獭**（或 owner）被解散 →
   * 其名下 WAITING_OTTER 的 matter 自动转回 OPEN 待重派（每日扫描兜底发现）。
   * 返回受影响行数（0 = 无悬挂事项，正常态）。
   */
  async reopenForDissolvedOwner(otterId: string, now: string): Promise<number> {
    // 判定优先级：waiting_on 显式指向 > owner 兜底（仅 waiting_on 为 NULL 时）。
    // waiting_on=otter:<B>（B 健在）时 owner 消亡不误重开——等待方还在干活；
    // waiting_on 为 NULL 的老数据/认领路径由 owner 键兜底。
    const result = this.db.prepare(`
      UPDATE matters SET
        state = 'OPEN', waiting_on = NULL, updated_at = ?
      WHERE state = 'WAITING_OTTER'
        AND (waiting_on = ? OR (waiting_on IS NULL AND owner_otter_id = ?))
    `).run(now, `otter:${otterId}`, otterId);
    return result.changes;
  }

  /**
   * 跨对话停滞扫描（未闭环扫描升格——确定性数据源）。
   * 停滞定义（+ 升格）：OPEN 无人认领 / WAITING_PARTNER 积压 /
   * WAITING_OTTER 接单未落位——跨日未收尾（24h 基准）。
   * 只读；调用方（三省吾身大獭）负责提醒，不做自动处置。
   */
  async stalledOpen(nowIso: string, stallThresholdIso: string, limit = 200): Promise<MatterSweepStall[]> {
    const rows = this.db.prepare(`
      SELECT id, conversation_id, title, owner_otter_id, level, state,
             waiting_on, waiting_for, created_at, updated_at
      FROM matters
      WHERE (state = 'OPEN' AND owner_otter_id IS NULL AND updated_at <= ?)
         OR (state = 'WAITING_PARTNER' AND updated_at <= ?)
         OR (state = 'WAITING_OTTER' AND updated_at <= ?)
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(stallThresholdIso, stallThresholdIso, stallThresholdIso, limit + 1) as Array<Pick<MatterRow,
      'id' | 'conversation_id' | 'title' | 'owner_otter_id' | 'level' | 'state' | 'waiting_on' | 'waiting_for' | 'created_at' | 'updated_at'>>;
    return rows.map(r => ({
      id: r.id,
      conversationId: r.conversation_id,
      title: r.title,
      ownerOtterId: r.owner_otter_id,
      level: (r.level as Matter['level']) ?? null,
      state: r.state as Matter['state'],
      waitingOn: r.waiting_on,
      waitingFor: r.waiting_for,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      stalledHours: Math.max(0, Math.round((Date.parse(nowIso) - Date.parse(r.updated_at)) / 3_600_000)),
    }));
  }

  /**
   * 无载体 OPEN 扫描（登记载体闸的配套兜底——确定性查询）。
   * 口径：state=OPEN 且 carrier_kind IS NULL 且超阈（24h 基准）——「登记时就没写载体」的祖父债务。
   * 只读；调用方（三省吾身大獭）负责点名要求当场三选一处置（补载体/转 issue/放弃），不做自动处置。
   * 语义区别于 stalledOpen：那边是「停滞提醒」（有载体但没人动），这边是「无载体待处置」（机制闸漏网/存量债）。
   */
  async carrierlessOpen(nowIso: string, stallThresholdIso: string, limit = 200): Promise<MatterSweepStall[]> {
    const rows = this.db.prepare(`
      SELECT id, conversation_id, title, owner_otter_id, level, state,
             waiting_on, waiting_for, created_at, updated_at
      FROM matters
      WHERE state = 'OPEN' AND carrier_kind IS NULL AND updated_at <= ?
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(stallThresholdIso, limit + 1) as Array<Pick<MatterRow,
      'id' | 'conversation_id' | 'title' | 'owner_otter_id' | 'level' | 'state' | 'waiting_on' | 'waiting_for' | 'created_at' | 'updated_at'>>;
    return rows.map(r => ({
      id: r.id,
      conversationId: r.conversation_id,
      title: r.title,
      ownerOtterId: r.owner_otter_id,
      level: (r.level as Matter['level']) ?? null,
      state: r.state as Matter['state'],
      waitingOn: r.waiting_on,
      waitingFor: r.waiting_for,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      stalledHours: Math.max(0, Math.round((Date.parse(nowIso) - Date.parse(r.updated_at)) / 3_600_000)),
    }));
  }

  /**
   * 漏登记的 L2 待裁决项发现（准入路径 3 兜底——可执行化）。
   * ①SQL 排除已登记 matter（LEFT JOIN origin_message_id——"漏登记"语义落进查询）；
   * ②输出带 originMessageId + registeredMatterId，调用方按去重键判定（不用肉眼甄别）；
   * ③expects_partner_decision 未持久化（schema 无此列），SQL 层面无法区分 L2 拍板与
   * 例行交棒——兜底半径如实声明为「yield-to-user 未登记增量」，L2 甄别留给调用方
   * （payload 含 brief 或 reason 含拍板语义时权重更高）。只读；调用方决定是否补登记。
   */
  async unregisteredYieldsToUser(sinceIso: string, limit = 100): Promise<MatterSweepStalledRow[]> {
    const rows = this.db.prepare(`
      SELECT e.id, e.conversation_id, e.created_at, e.sender_id, e.sender_name, e.yield_targets, e.body,
             m.id AS registered_matter_id, m.origin_message_id AS matter_origin
      FROM entries e
      LEFT JOIN matters m ON m.origin_message_id = e.id
      WHERE e.entry_type = 'yield'
        AND e.created_at >= ?
        AND e.yield_targets LIKE '%"user"%'
        AND m.id IS NULL
      ORDER BY e.created_at DESC
      LIMIT ?
    `).all(sinceIso, limit) as Array<{
      id: string; conversation_id: string; created_at: string;
      sender_id: string | null; sender_name: string; yield_targets: string | null; body: string | null;
      registered_matter_id: string | null; matter_origin: string | null;
    }>;
    return rows.map(r => ({
      id: r.id,
      conversationId: r.conversation_id,
      createdAt: r.created_at,
      senderId: r.sender_id,
      senderName: r.sender_name,
      yieldTargets: r.yield_targets,
      body: r.body,
      // 去重键：matter 登记时 origin_message_id = yield entry id（准入路径 1 锁定）
      originMessageId: r.id,
      registeredMatterId: r.registered_matter_id,
    }));
  }
}
