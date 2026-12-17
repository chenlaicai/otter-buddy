import type { Invoke } from "@entities/conversation/invoke";
import type {
  EntryMetadata,
  Entry,
  EntryStatus,
  EntryType,
  SenderType,
} from "@entities/conversation/entry";
import type { AttachmentRef } from "@entities/conversation/attachment";

/** Host-only identity; never supplied by a tool argument or public RPC. */
export interface RoomUserAttempt {
  token: string;
  sdkActor: string;
  submission: string;
  run: string;
}

export interface YieldCommit {
  roomTeamAttempt?: string;
  roomUserAttempt?: RoomUserAttempt;
  previousRoomUserAttempt?: RoomUserAttempt | null;
  /** 仅房间交棒同时终结。 */
  endEntry?: Entry;
  otterId: string;
  speakEntryId: string;
  yieldEntry: Entry;
}

export type RoomYieldReservation = YieldCommit & { key: string; endEntry: Entry };
export type RoomYieldFence = RoomYieldReservation & { instruction: string };
export type RoomAssignmentReceipt = { key: string; taskId: string; entryId: string; target: string };
export type RoomYieldReceipt = { key: string; assignments: RoomAssignmentReceipt[] };
export type RoomYieldProjection = { invoke: Invoke; invokeEndEntry?: Entry; yieldEntry: Entry };

export interface GetEntriesOptions {
  limit?: number;
  before?: string;
  status?: EntryStatus;
  senderType?: SenderType;
  entryType?: EntryType;
}

export interface CreateEntryOptions {
  /** Bind before committing an entry and its projections. */
  attachmentIds?: string[];
  /** For IM text delivery only: discard the whole attachment binding on failure. */
  allowAttachmentBindingFailure?: boolean;
  /** 用户发送意图中的附件 ID；outbox 不保存附件或消息正文。 */
  attachmentIntentIds?: string[];
}

export interface EntryRepository {
  attachHandoffSignalAdmission?(admit: (entry: Entry) => void): void;
  // Entry 生命周期
  createEntry(entry: Entry, options?: CreateEntryOptions): Promise<void>;
  createEntries(entries: Entry[]): Promise<void>;
  /**
   * 彻底切换：原子序号插入——INSERT ... SELECT COALESCE(MAX(sequence_num),0)+1
   * 消灭「读 MAX 再写」竞态（多獭并发 invoke_start/speak 撞号 → UNIQUE 冲突丢条目）。
   * 入参 sequenceNum 被忽略，返回的 Entry 携带 DB 分配的真实序号。
   */
  createEntryAtomic(entry: Entry, options?: CreateEntryOptions): Promise<Entry>;
  /** 原子序号批量插入（事务内逐条 MAX+1，天然连续递增）；返回携带真实序号的 Entry 列表 */
  createEntriesAtomic(entries: Entry[]): Promise<Entry[]>;
  reserveRoomYield?(input: RoomYieldReservation): Promise<RoomYieldFence | null>;
  projectRoomYield?(fence: RoomYieldFence, receipt: RoomYieldReceipt): Promise<RoomYieldProjection>;
  /** 交棒与目标原子提交；仅房间同时写结束条目。 */
  commitYieldAtomic(input: YieldCommit): Promise<{ invoke: Invoke; invokeEndEntry?: Entry; yieldEntry: Entry } | null>;
  /** 普通回合自然退出：在同一事务中查交棒、更新 running 并写结束条目。 */
  markRoomUserEndUnconfirmed?(notice: Entry, otterId: string): boolean;
  completeRoomUserAttempt?(end: Entry, actorId: string, verified: RoomUserAttempt): boolean;
  completeYieldedInvokeAtomic(end: Entry, otterId: string, roomTeamAttempt?: string): Promise<Entry | null>;
  /** 异常与成功共享终态边界；已终结且无新发言则不写。 */
  endInvokeAbnormallyAtomic(endEntry: Entry, otterId: string, status: "aborted" | "failed", returnTargets?: string[]): Promise<Entry | null>;
  /** 停止入口最后一次查证；调用者必须同步接着记录取消，不能跨 await。 */
  hasOpenCompletedContinuation(invokeId: string): boolean;
  /** 信号销账：consumed 标记写 metadata */
  updateEntryMetadata(entryId: string, metadata: EntryMetadata): Promise<void>;
  updateEntryStatus(
    entryId: string,
    status: EntryStatus,
    completedAt?: string,
  ): Promise<void>;
  updateEntryBody(entryId: string, body: string): Promise<void>;
  updateEntryInvokeId(entryId: string, invokeId: string): Promise<void>;

  // Entry 查询
  getCommittedYieldIds?(conversationId: string, invokeId: string): Promise<string[]>;
  getEntryById(id: string): Promise<Entry | null>;
  /** 仅在指定对话内解析前缀；歧义时不返回任何条目。 */
  getEntryByShortAnchor(conversationId: string, prefix: string): Promise<Entry | "ambiguous" | null>;
  getEntries(
    conversationId: string,
    options?: GetEntriesOptions,
  ): Promise<Entry[]>;
  /** 决定性记录：指定 yield 之前的 user / 相关 yield，DESC，不让透明条目挤掉证据。 */
  getSelfYieldDecisionEntries(conversationId: string, otterId: string, beforeYieldEntryId: string, limit: number): Promise<Entry[]>;
  /** 取指定条目之前的 N 条（时间线回看） */
  /** Legacy yield rows without a persisted speech ID: find the prior decision boundary of this exact invoke. */
  getLegacyYieldSpeech?(conversationId: string, invokeId: string, yieldSequence: number): Promise<Entry | null>;
  getEntriesBefore(entryId: string, count: number): Promise<Entry[]>;
  getEntriesAfter(entryId: string, count: number): Promise<Entry[]>;
  /** 按 senderName 取 since 之后最早的 system entry（ASC——窗口内最早一条 = 本次触发锚点，
   *  避免 DESC 窗口内最新一条在同任务短窗双触发时串锚）。时间窗过滤由调用方做。 */
  getFirstSystemEntrySince(
    conversationId: string,
    senderName: string,
    sinceIso: string,
  ): Promise<Entry | null>;
  getMaxSequenceNum(conversationId: string): Promise<number>;

  // FTS 搜索
  searchEntries(conversationId: string, query: string, limit?: number): Promise<Entry[]>;

  /** 批4a：按 metadata.externalId(s) 查重（招聘桥接入站去重，原 messages.findByExternalId） */
  findByExternalId(externalId: string): Promise<Entry | null>;

  // 附件关联
  attachAttachment(entryId: string, attachmentId: string, sequenceNum?: number): Promise<void>;
  getAttachments(entryId: string): Promise<Array<{ attachmentId: string; sequenceNum: number }>>;
  /** 按附件 id 批量取投影 refs（记忆索引用——发送意图描述，attach 前可查） */
  getAttachmentRefsByIds(ids: string[]): Promise<AttachmentRef[]>;

  /**
   * 彻底切换：獭未读注入数据源——entries 表（user/system/speak 按 sequenceNum）。
   * 游标口径与旧 messages.getUnreadMessages 一致（conversation_participants.last_read_seq），
   * 但 entries 与 messages 两套独立 seq 计数——游标列语义切到 entries 序号。
   */
  getUnreadEntries(conversationId: string, otterId: string): Promise<Entry[]>;

  // 恢复相关
  getInFlightEntries(conversationId: string): Promise<Entry[]>;
  failInFlightEntries(failedAt: string, noticeBody: string, skipEntryIds?: ReadonlySet<string>): Promise<number>;
}
