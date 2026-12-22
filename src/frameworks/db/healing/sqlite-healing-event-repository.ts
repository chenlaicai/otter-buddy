import { parseHealingTimestamp } from '@entities/healing/healing-timestamp';
import type Database from 'better-sqlite3';
import type { HealingEvent, HealingEventStats, HealingEventStatus, HealingResolution } from '@entities/healing/healing-event';
import type { HealingEventRepository, HealingEventBatchFilter, BatchResolveResult, BatchBindResult } from '@usecases/healing/healing-event-repository';
import { rowToHealingEvent, eventToRow, type HealingEventRow } from './healing-event-mapper';
import { assertUpdated } from '../assert-updated';

export class SqliteHealingEventRepository implements HealingEventRepository {
  constructor(private readonly db: Database.Database) {
    db.function('healing_created_at_ms', { deterministic: true }, (value: unknown) => {
      // schema 的 datetime('now') 默认值是空格分隔的 UTC 秒；仅为存量读口识别此格式。
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) && value.length === 19) {
        return parseHealingTimestamp(`${value.replace(' ', 'T')}Z`);
      }
      return parseHealingTimestamp(value);
    });
  }

  async create(event: HealingEvent): Promise<void> {
    // （M-f7148deb 第 1 条）：bound_issue/bound_at 入 INSERT 列清单。
    // 修复前：调用方/种子数据直接给 boundIssue/boundAt 会被静默丢弃（INSERT 不含
    // 两列，库内落 NULL）——round-trip 契约破缺，测试曾用直插 SQL 绕过（隐性契约）。
    // 现在列全量写入，与 eventToRow/rowToHealingEvent 双向映射对齐：任何写入路径
    // 不得静默丢字段。
    const row = eventToRow(event);
    this.db.prepare(`
      INSERT INTO healing_events (
        id, message_id, conversation_id, otter_id, error_type, severity,
        description, suggestion, context, status, resolution, created_at, resolved_at, introduced_by_pr,
        bound_issue, bound_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.message_id, row.conversation_id, row.otter_id,
      row.error_type, row.severity, row.description, row.suggestion,
      row.context, row.status, row.resolution, row.created_at, row.resolved_at,
      row.introduced_by_pr,
      row.bound_issue ?? null, row.bound_at ?? null,
    );
  }

  async findById(id: string): Promise<HealingEvent | null> {
    const row = this.db.prepare(
      'SELECT * FROM healing_events WHERE id = ?',
    ).get(id) as HealingEventRow | undefined;
    return row ? rowToHealingEvent(row) : null;
  }

  async findByIdPrefix(prefix: string, limit = 50): Promise<HealingEvent[]> {
    // LIKE 通配符转义：短锚理论上是十六进制+连字符，但输入不经白名单校验，
    // 带 %/_/反斜杠的输入会改写匹配语义（如 % 全表命中后误判唯一），先转义再拼接。
    // LIMIT 取上限+1：多出的 1 条是截断探针，调用方据此区分「恰好 N 条」与「更多」。
    const escaped = prefix.replace(/[\\%_]/g, '\\$&');
    const rows = this.db.prepare(
      "SELECT * FROM healing_events WHERE id LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?",
    ).all(`${escaped}%`, limit + 1) as HealingEventRow[];
    return rows.map(rowToHealingEvent);
  }

  async findOpen(limit = 50): Promise<HealingEvent[]> {
    const rows = this.db.prepare(
      'SELECT * FROM healing_events WHERE status = ? ORDER BY created_at DESC LIMIT ?',
    ).all('open', limit) as HealingEventRow[];
    return rows.map(rowToHealingEvent);
  }

  async findAll(status: HealingEventStatus, limit = 50): Promise<HealingEvent[]> {
    const rows = this.db.prepare(
      'SELECT * FROM healing_events WHERE status = ? ORDER BY created_at DESC LIMIT ?',
    ).all(status, limit) as HealingEventRow[];
    return rows.map(rowToHealingEvent);
  }

  async findByConversation(conversationId: string, errorType?: string): Promise<HealingEvent[]> {
    // （mimo 审视焦点4）：可选 errorType 过滤——GateBanner 2s 轮询
    // 只消费 rate_limit 事件，过滤下推 SQL + idx_healing_events_conversation 索引命中
    const rows = errorType
      ? this.db.prepare(
          'SELECT * FROM healing_events WHERE conversation_id = ? AND error_type = ? ORDER BY created_at DESC',
        ).all(conversationId, errorType) as HealingEventRow[]
      : this.db.prepare(
          'SELECT * FROM healing_events WHERE conversation_id = ? ORDER BY created_at DESC',
        ).all(conversationId) as HealingEventRow[];
    return rows.map(rowToHealingEvent);
  }

  async findRecentByOtter(otterId: string, errorType: string, limit = 10): Promise<HealingEvent[]> {
    const rows = this.db.prepare(
      'SELECT * FROM healing_events WHERE otter_id = ? AND error_type = ? ORDER BY created_at DESC LIMIT ?',
    ).all(otterId, errorType, limit) as HealingEventRow[];
    return rows.map(rowToHealingEvent);
  }

  async updateStatus(id: string, status: HealingEventStatus): Promise<void> {
    const now = new Date().toISOString();
    // changes=0（ID 不存在）时 fail-closed 抛错——better-sqlite3 UPDATE 不匹配
    // 返回 changes=0 但不抛错，吞掉会让上层 Promise.allSettled 全 fulfilled → 回执假成功
    // （断言收敛至 assertUpdated）
    const result = this.db.prepare(
      'UPDATE healing_events SET status = ?, resolved_at = ? WHERE id = ?',
    ).run(status, status === 'resolved' || status === 'dismissed' ? now : null, id);
    assertUpdated(result, 'healing event', id);
  }

  async dismiss(id: string, resolution: HealingResolution): Promise<void> {
    const now = new Date().toISOString();
    // 缺陷③：单条 dismiss 落 resolution——终态记录不再只有 status+resolved_at 两列，
    // 「为何 dismiss」可考（2026-10-19 事件：298 条空 resolution 只能靠代码阅读反推）。
    // WHERE 带 status='open'：dismiss 已终态事件属语义错配（重复处置），fail-closed 抛错
    // 对齐 assertUpdated 口径。
    const result = this.db.prepare(
      "UPDATE healing_events SET status = 'dismissed', resolution = ?, resolved_at = ? WHERE id = ? AND status = 'open'",
    ).run(JSON.stringify(resolution), now, id);
    assertUpdated(result, 'healing event', id);
  }

  async resolve(id: string, resolution: HealingResolution): Promise<void> {
    const now = new Date().toISOString();
    // 同上，changes=0 fail-closed——「消费即处置」闭环的回执可信度靠此保证
    // （断言收敛至 assertUpdated）
    const result = this.db.prepare(
      'UPDATE healing_events SET status = ?, resolution = ?, resolved_at = ? WHERE id = ?',
    ).run('resolved', JSON.stringify(resolution), now, id);
    assertUpdated(result, 'healing event', id);
  }

  async getStats(): Promise<HealingEventStats> {
    const statusRows = this.db.prepare(
      'SELECT status, COUNT(*) as cnt FROM healing_events GROUP BY status',
    ).all() as Array<{ status: string; cnt: number }>;

    const typeRows = this.db.prepare(
      "SELECT error_type, COUNT(*) as cnt FROM healing_events WHERE status = 'open' GROUP BY error_type",
    ).all() as Array<{ error_type: string; cnt: number }>;

    const severityRows = this.db.prepare(
      "SELECT severity, COUNT(*) as cnt FROM healing_events WHERE status = 'open' GROUP BY severity",
    ).all() as Array<{ severity: string; cnt: number }>;

    const stats: HealingEventStats = { open: 0, resolved: 0, dismissed: 0, byType: {}, bySeverity: {} };
    for (const row of statusRows) {
      if (row.status === 'open') stats.open = row.cnt;
      else if (row.status === 'resolved') stats.resolved = row.cnt;
      else if (row.status === 'dismissed') stats.dismissed = row.cnt;
    }
    for (const row of typeRows) stats.byType[row.error_type] = row.cnt;
    for (const row of severityRows) stats.bySeverity[row.severity] = row.cnt;

    return stats;
  }

  async autoStaleDismiss(staleDays: number): Promise<number> {
    const cutoff = new Date(Date.now() - staleDays * 24 * 60 * 60 * 1000).toISOString();
    const now = new Date().toISOString();
    // （选 A）：severity <> 'high'——high 升级信号不被时间静默，
    // 走超龄识别独立通道（后 findAgedUnboundHigh 只读识别 + alert-registry 提醒，不 dismiss）。
    // 处置轮 dismiss 终态记录三列齐——此前只写 status+resolved_at，与旧 age-out
    // 同构的审计断链写路径（缺陷③第三条孪生）；decidedBy='system' 标注调度器自动行为
    // （非 user/agent 决策），notes 落清理规则供反查。
    const resolution = JSON.stringify({
      action: 'no_action',
      decidedBy: 'system',
      decidedAt: now,
      notes: `${staleDays}d 超龄自动清理（autoStaleDismiss，low/medium 时间静默通道）`,
    } satisfies HealingResolution);
    const result = this.db.prepare(`
      UPDATE healing_events SET status = 'dismissed', resolution = ?, resolved_at = ?
      WHERE status = 'open' AND created_at < ? AND severity <> 'high'
    `).run(resolution, now, cutoff);
    return result.changes;
  }

  /** 超龄 unbound high 只读识别——age-out 从「处置者」收窄为「识别+提醒者」。
   *  取回 status='open' AND severity='high' AND created_at<cutoff AND bound_issue IS NULL 的事件，
   *  **不改任何状态**：bound high 去留跟随 issue 生命周期（bind≠resolve，修复合入后
   *  batch_resolve+filterBoundIssue 收尾）；unbound high 保持 open 等 bind_issue 归口
   * （层3「high 必须 bind_issue」硬规则）——时间静默/时间处置都违反设计意图。
   *  只读无并发窗口，取代旧 ageOutHighAndNotify 的 UPDATE...RETURNING 事务。 */
  async findAgedUnboundHigh(staleDays: number): Promise<HealingEvent[]> {
    const cutoff = new Date(Date.now() - staleDays * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.db.prepare(`
      SELECT * FROM healing_events
      WHERE status = 'open' AND severity = 'high' AND created_at < ? AND bound_issue IS NULL
      ORDER BY created_at ASC
    `).all(cutoff) as HealingEventRow[];
    return rows.map(rowToHealingEvent);
  }

  /** 批量闸的 high 探测——与 batchResolveByFilter 同 WHERE 语义，只 count。
   *  抽 buildBatchWhere 供两路复用，防止闸与更新面的判定漂移。 */
  async countByFilter(filter: HealingEventBatchFilter): Promise<number> {
    const { where, params } = this.buildBatchWhere(filter);
    const row = this.db.prepare(
      `SELECT COUNT(*) as cnt FROM healing_events WHERE ${where}`,
    ).get(...params) as { cnt: number };
    return row.cnt;
  }

  /** batch WHERE 构建抽出（countByFilter / batchResolveByFilter 共用）
   * 新增 ruleId / boundIssue 两个过滤维度（batch_bind /收尾查询用）
   * 条件段抽子函数——语句数超 max-statements 25 上限，且新增维度与既有
   *  四维度同构，抽后两类各自演化不互相挤占预算 */
  private buildBatchWhere(filter: HealingEventBatchFilter): { where: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const status = filter.status ?? 'open';
    clauses.push('status = ?');
    params.push(status);
    this.appendSimpleFilters(filter, clauses, params);
    this.appendStructuralFilters(filter, clauses, params);
    return { where: clauses.join(' AND '), params };
  }

  /** 简单四维度：errorType / createdBefore / createdAfter / severity（列直等/比较） */
  private appendSimpleFilters(
    filter: HealingEventBatchFilter,
    clauses: string[],
    params: unknown[],
  ): void {
    if (filter.errorType) {
      clauses.push('error_type = ?');
      params.push(filter.errorType);
    }
    this.appendTimeFilters(filter, clauses, params);
    if (filter.severity) {
      clauses.push('severity = ?');
      params.push(filter.severity);
    }
  }

  /** 同一时点谓词供预览、更新和高危预检使用；无效值的 NULL 不会匹配。 */
  private appendTimeFilters(filter: HealingEventBatchFilter, clauses: string[], params: unknown[]): void {
    if (filter.createdBefore !== undefined) {
      clauses.push('healing_created_at_ms(created_at) < ?');
      params.push(parseHealingTimestamp(filter.createdBefore));
    }
    if (filter.createdAfter !== undefined) {
      clauses.push('healing_created_at_ms(created_at) > ?');
      params.push(parseHealingTimestamp(filter.createdAfter));
    }
  }

  /** 结构化两维度：ruleId（context JSON 提取）/ boundIssue（归口列）
   *  ruleId Why json_valid 防御：context 列存疑形态（空串/非 JSON）时 json_extract 抛错会炸
   *  整个查询——先验合法性再提取，非法行归 NULL 不匹配（保守不误归口）
   *  boundIssue null 语义 = 未归口面（batch_bind 作用域）；非 null = 按 issue 收尾查询 */
  private appendStructuralFilters(
    filter: HealingEventBatchFilter,
    clauses: string[],
    params: unknown[],
  ): void {
    if (filter.ruleId) {
      clauses.push("json_valid(context) AND json_extract(context, '$.ruleId') = ?");
      params.push(filter.ruleId);
    }
    if (filter.boundIssue !== undefined) {
      if (filter.boundIssue === null) {
        clauses.push('bound_issue IS NULL');
      } else {
        clauses.push('bound_issue = ?');
        params.push(filter.boundIssue);
      }
    }
  }

  async batchResolveByFilter(
    filter: HealingEventBatchFilter,
    resolution: HealingResolution,
    options?: { limit?: number; dryRun?: boolean },
  ): Promise<BatchResolveResult> {
    const limit = options?.limit ?? 100;
    const dryRun = options?.dryRun ?? false;

    // WHERE 构建抽入 buildBatchWhere（与 countByFilter 同语义）
    const { where, params } = this.buildBatchWhere(filter);

    // dryRun: 返回匹配数 + 分批预告（-truncated/totalMatched 与真实执行同语义——
    // 150 条时消费端应看到 truncated=true 提醒需多轮，而非以为一次能干完）
    if (dryRun) {
      const countRow = this.db.prepare(
        `SELECT COUNT(*) as cnt FROM healing_events WHERE ${where}`,
      ).get(...params) as { cnt: number };
      return {
        matched: Math.min(countRow.cnt, limit),
        resolved: 0,
        resolvedIds: [],
        truncated: countRow.cnt > limit,
        totalMatched: countRow.cnt,
      };
    }

    // Why: 单事务保证 count + match + update 原子性
    const now = new Date().toISOString();
    const resolutionJson = JSON.stringify(resolution);
    const result = this.db.transaction(() => {
      const totalRow = this.db.prepare(
        `SELECT COUNT(*) as cnt FROM healing_events WHERE ${where}`,
      ).get(...params) as { cnt: number };

      const matchedRows = this.db.prepare(
        `SELECT id FROM healing_events WHERE ${where} ORDER BY created_at DESC LIMIT ?`,
      ).all(...params, limit) as Array<{ id: string }>;

      if (matchedRows.length === 0) return { matched: 0, resolved: 0, resolvedIds: [], truncated: false, totalMatched: totalRow.cnt };

      const ids = matchedRows.map(r => r.id);
      const placeholders = ids.map(() => '?').join(', ');
      const updateResult = this.db.prepare(
        `UPDATE healing_events SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id IN (${placeholders})`,
      ).run(resolutionJson, now, ...ids);

      return {
        matched: ids.length,
        resolved: updateResult.changes,
        resolvedIds: ids,
        // Why: truncated 让调用方知道还有剩余未处置（100 上限截断）
        truncated: totalRow.cnt > ids.length,
        totalMatched: totalRow.cnt,
      };
    })();

    return result;
  }

  /** 按 filter 批量归口到 GitHub issue（bind≠resolve）。
   * 照 RHI batchBindIssue 成熟模式（同类问题先例）：单事务 count+match+update 原子执行、
   *  LIMIT 100 单批、truncated/totalMatched 标志、dryRun 预览。
   * 语义边界（设计取舍见特性文档）：
   *  - 只作用于未归口 open（status='open' AND bound_issue IS NULL）——已归口换绑属异质操作，
   *    走单条路径逐条判断（本期无批量换绑）
   * - bind 后状态保持 open：归口是结构化认领非静默处置（层3「high 必须 bind_issue」
   *    恰要求此语义——bind 后在 issue 内讨论，修复合入后 batch_resolve + filterBoundIssue 收尾）
   *  - created_at ASC 先老后新：处置最久远优先（与 RHI first_seen ASC 同序口径）
   *  - high 不拦（与 batch_resolve 的 high 批量闸相反且有意为之）：归口把升级信号推向
   *    结构化跟踪面，静默的反面是 bind——两个批量动作的语义性质不同 */
  async batchBindIssue(
    filter: HealingEventBatchFilter,
    issueNumber: number,
    options?: { note?: string; limit?: number; dryRun?: boolean; now?: Date },
  ): Promise<BatchBindResult> {
    const limit = options?.limit ?? 100;
    const dryRun = options?.dryRun ?? false;
    const now = (options?.now ?? new Date()).toISOString();
    // Why 强制未归口面：调用方传错 filter 时宁拒不猜（防重复归口把 bound_issue 换掉）
    const effective: HealingEventBatchFilter = { ...filter, status: filter.status ?? 'open', boundIssue: null };

    const { where, params } = this.buildBatchWhere(effective);

    if (dryRun) {
      const row = this.db.prepare(
        `SELECT COUNT(*) as cnt FROM healing_events WHERE ${where}`,
      ).get(...params) as { cnt: number };
      return { matched: row.cnt, bound: 0, boundIds: [], truncated: false, totalMatched: row.cnt };
    }

    return this.db.transaction(() => {
      const totalRow = this.db.prepare(
        `SELECT COUNT(*) as cnt FROM healing_events WHERE ${where}`,
      ).get(...params) as { cnt: number };
      const matchedRows = this.db.prepare(
        `SELECT id FROM healing_events WHERE ${where} ORDER BY created_at ASC LIMIT ?`,
      ).all(...params, limit) as Array<{ id: string }>;
      if (matchedRows.length === 0) {
        return { matched: 0, bound: 0, boundIds: [], truncated: false, totalMatched: totalRow.cnt };
      }
      const ids = matchedRows.map(r => r.id);
      const placeholders = ids.map(() => '?').join(', ');
      // Why note 不落列：bind 阶段事件未终结，resolution 是终态记录；归口说明写 context
      // 会污染事发快照——处置链留痕由 issue 侧承载（issue body/评论），这与 RHI 设计一致
      const bound = this.db.prepare(
        `UPDATE healing_events SET bound_issue = ?, bound_at = ? WHERE id IN (${placeholders})`,
      ).run(issueNumber, now, ...ids).changes;
      return {
        matched: ids.length,
        bound,
        boundIds: ids,
        truncated: totalRow.cnt > ids.length,
        totalMatched: totalRow.cnt,
      };
    })();
  }
}
