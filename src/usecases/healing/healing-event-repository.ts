import type { HealingEvent, HealingEventStats, HealingEventStatus, HealingResolution, HealingErrorType } from '@entities/healing/healing-event';

/** Healing event 持久化仓库接口 */
export interface HealingEventRepository {
  /** 创建事件（全字段 round-trip 契约：含 boundIssue/boundAt 归口两列——
   * 任何字段不得静默丢弃，写入后 findById 必须能读回同值） */
  create(event: HealingEvent): Promise<void>;
  findById(id: string): Promise<HealingEvent | null>;
  /** 按完整 id 前缀匹配（短锚展开数据源）——全状态匹配，命中多条时调用方
   *  以歧义报错 fail-closed（前缀唯一才允许展开为完整 id 处置）。
   *  limit 为候选展示上限：实现返回上限+1 条（多出的 1 条是截断探针），
   *  调用方据此区分「恰好 N 条」与「超过 N 条」。 */
  findByIdPrefix(prefix: string, limit?: number): Promise<HealingEvent[]>;
  findOpen(limit?: number): Promise<HealingEvent[]>;
  findAll(status: HealingEventStatus, limit?: number): Promise<HealingEvent[]>;
  findByConversation(conversationId: string, errorType?: string): Promise<HealingEvent[]>;
  /** 按 otter 查最近指定类型事件（created_at 倒序），熔断判定数据源 */
  findRecentByOtter(otterId: string, errorType: string, limit?: number): Promise<HealingEvent[]>;
  updateStatus(id: string, status: HealingEventStatus): Promise<void>;
  /** 缺陷③：带 resolution 的单条 dismiss——终态记录三列齐（status/resolution/resolved_at）。 */
  dismiss(id: string, resolution: HealingResolution): Promise<void>;
  resolve(id: string, resolution: HealingResolution): Promise<void>;
  getStats(): Promise<HealingEventStats>;
  /** 自动清理：dismiss 超过 N 天未更新的 open 事件。
   * （选 A）：high 升级信号（如 变体重试 ≥3 次升级）永不
   * 被时间静默——排除 high 走独立通道（后 findAgedUnboundHigh 只读识别 + 提醒，不处置）。 */
  autoStaleDismiss(staleDays: number): Promise<number>;
  /** 超龄 unbound high 只读识别（升级提醒通道）——不置任何状态。
   *  bound high 不在取回面（去留随 issue 生命周期）；unbound high 保持 open 等 bind_issue
   * 归口（层3 硬规则），提醒送达后由獭处置。取代旧 ageOutHighAndNotify。 */
  findAgedUnboundHigh(staleDays: number): Promise<HealingEvent[]>;

  /**
   * 按 filter 批量 resolve，替代逐条 ID 操作。
   * Why: 消除「query 50 条 + 手工抄 ID 漏 1 起」类缺口。
   *
   * @param filter - 过滤条件（status/errorType/createdBefore/createdAfter），全部 AND
   * @param resolution - resolve 记录
   * @param options.limit - 单批上限（默认 100）
   * @param options.dryRun - true 时只返回匹配数不执行 resolve
   */
  batchResolveByFilter(
    filter: HealingEventBatchFilter,
    resolution: HealingResolution,
    options?: { limit?: number; dryRun?: boolean },
  ): Promise<BatchResolveResult>;
  /** 按 batch filter 计数（批量闸探测 high 匹配数）——
   *  与 batchResolveByFilter 同 WHERE 语义，只 count 不更新 */
  countByFilter(filter: HealingEventBatchFilter): Promise<number>;
  /** 按 filter 批量归口到 GitHub issue（bind≠resolve）。
   *  Why: guard_intercept 同 ruleId 事件族逐条 resolve 会撞「连续同构调用」循环守卫，
   *  且归类信息只活在 resolutionNotes 文本里无法聚合查询——照 RHI batchBindIssue
   * （同类问题先例）把归口链结构化。
   *  语义边界：只作用于 status='open' AND bound_issue IS NULL（已归口换绑属异质操作，
   * 本期不提供批量路径）；high 不拦（归口是结构化认领非静默处置，层3 恰要求
   *  high 必须 bind_issue）；事件保持 open，修复合入后走 batch_resolve + filterBoundIssue 收尾。 */
  batchBindIssue(
    filter: HealingEventBatchFilter,
    issueNumber: number,
    options?: { note?: string; limit?: number; dryRun?: boolean; now?: Date },
  ): Promise<BatchBindResult>;
}

/** 批量 resolve 过滤条件（全 AND） */
export interface HealingEventBatchFilter {
  /** 状态筛选，默认 'open' */
  status?: HealingEventStatus;
  errorType?: HealingErrorType;
  createdBefore?: string; // ISO timestamp
  createdAfter?: string;  // ISO timestamp
  /** severity 筛选（批量闸探测 high 匹配数用） */
  severity?: 'low' | 'medium' | 'high';
  /** 按 context.ruleId 筛选（guard_intercept 指纹分类器
   * 落的结构化字段，）——同 ruleId = 同根因事件族 */
  ruleId?: string;
  /** 按归口 issue 筛选；null 语义 = 未归口（bound_issue IS NULL）——
   *  batch_bind 的作用面与修复合入后的收尾查询都用它 */
  boundIssue?: number | null;
}

/** 批量 resolve 结果 */
export interface BatchResolveResult {
  matched: number;
  resolved: number;
  resolvedIds: string[];
  /** true 时 matched < totalMatched，调用方应再次执行以处理剩余批次 */
  truncated?: boolean;
  /** filter 全量匹配数（不含 limit），供调用方判断是否有剩余 */
  totalMatched?: number;
}

/** 批量归口结果（字段名与 RHI SignalBatchBindResult / BatchResolveResult 对齐） */
export interface BatchBindResult {
  matched: number;
  bound: number;
  boundIds: string[];
  truncated?: boolean;
  totalMatched?: number;
}
