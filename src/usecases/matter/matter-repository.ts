import type { Matter, MatterMergeTarget, MatterQueryFilter } from '@entities/matter/matter';
import type { MatterSweepStall, MatterSweepStalledRow } from './matter-sweep';

/**
 * Matter 持久化仓库接口。
 *
 * 写路径：RegisterMatter（准入白名单三条）+ TransitionMatter（状态迁移单入口）。
 * 读路径：①右侧栏「待办」tab（只读 API）②restart 机械供料（handoff_open_matters）
 *        ③獭侧 list_matters 工具。
 * 每列消费方声明见⑥纪律。
 */

export interface MatterPageCursor {
  updatedAt: string;
  id: string;
}

export interface MatterPage {
  rows: Matter[];
  hasMore: boolean;
  nextCursor: MatterPageCursor | null;
}

/** sourceRef 所需的最小原始条目证据，避免把完整时间线仓储泄漏给 matter usecase。 */
export interface MatterEvidenceEntry {
  id: string;
  conversationId: string;
  entryType: string;
  body: string | null;
}

export type MatterMergeTargetIdentity = Omit<MatterMergeTarget, 'sourceRef'>;

export interface MatterRepository {
  create(matter: Matter): Promise<void>;
  findById(id: string): Promise<Matter | null>;
  /** 原始证据只读查询；sourceRef 的真实性与会话归属在 usecase 校验。 */
  findEntryEvidence(id: string): Promise<MatterEvidenceEntry | null>;
  /** 合入成功提示的精确关联查询；只读，不做任何状态迁移。 */
  findByMergeTarget(target: MatterMergeTargetIdentity): Promise<Matter[]>;
  /** WAITING_PARTNER 全集键集分页，扫描中修改只会令行后移重扫，不漏未改行。 */
  waitingPartnerPage(after?: MatterPageCursor, limit?: number): Promise<MatterPage>;
  /** 按对话查询（可选 state/openOnly/owner/waitingOn 过滤），created_at 倒序 */
  findByConversation(conversationId: string, filter?: MatterQueryFilter, limit?: number): Promise<Matter[]>;
  /** 等待搭档清单（含 WAITING_PARTNER 与收尾态 DONE_PENDING_CONFIRM；日报獭数据源，big 型专属）：
   *  不传 conversationId 时跨对话全量；传 conversationId 时 SQL 下推只查本对话 */
  findWaitingOnPartner(conversationId?: string): Promise<Matter[]>;
  /**
   * 状态迁移写路径（单入口的物理落点）。条件更新同时锁定状态与合入关联；
   * 状态未变不代表关联未变，后者也必须防旧快照覆写。
   * @returns 更新后的实体；目标已迁走时可返回当前实体，由 usecase 判定幂等或冲突
   */
  transition(
    id: string,
    fromState: Matter['state'],
    /** 可迁移字段（与 SQL UPDATE 列一一对应——勿加字段不留 SQL 列：接口-实现漂移即潜伏缺陷）。
     * patch 中未出现的列不进入 SQL 写集，保留数据库当前值，避免旧快照覆写并发补救。
     * closure_kind/carrier/merge_target 均只在调用者显式提交时更新。
     */
    patch: Partial<Pick<Matter, 'state' | 'waitingOn' | 'waitingFor' | 'payload' | 'resolution' | 'resolvedBy' | 'ownerOtterId' | 'closureKind' | 'carrierKind' | 'carrierRef' | 'mergeTarget' | 'waitingSince'>> & { updatedAt: string; closedAt?: string | null },
    expectedMergeTarget: Matter['mergeTarget'],
  ): Promise<Matter | null>;
  /**
   * 等待方消亡规则（等待方生命周期规则①）：owner 獭被解散 →
   * 其名下 WAITING_OTTER 的 matter 自动转回 OPEN 待重派（每日扫描兜底）。
   */
  reopenForDissolvedOwner(otterId: string, now: string): Promise<number>;

  /**
   * 跨对话停滞扫描（未闭环扫描升格——确定性数据源）。
   * 停滞定义：OPEN 无人认领 / WAITING_PARTNER 积压——跨日未收尾（24h 基准）。
   * 只读；调用方（三省吾身大獭）负责提醒，不做自动处置。
   */
  stalledOpen(nowIso: string, stallThresholdIso: string, limit?: number): Promise<MatterSweepStall[]>;

  /**
   * 无载体 OPEN 扫描（登记载体闸的配套兜底）：state=OPEN 且 carrier_kind IS NULL 且超阈。
   * 只读；调用方点名要求当场三选一处置，不做自动处置。
   */
  carrierlessOpen(nowIso: string, stallThresholdIso: string, limit?: number): Promise<MatterSweepStall[]>;

  /**
   * 漏登记的 L2 待裁决项发现（准入路径 3 兜底——可执行化）。
   * 只读；调用方去重 + 决定是否补登记。
   */
  unregisteredYieldsToUser(sinceIso: string, limit?: number): Promise<MatterSweepStalledRow[]>;
}
