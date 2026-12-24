import { MissingYieldPublisherError, type FailureReturn, type PublishCommittedYield, type LiveYieldDisposition, type LiveYieldInput } from "@usecases/ports/yield-routing";
import { stripHtmlCardsOnly } from "@entities/conversation/message-body-projection";
import { projectAttachments } from "@entities/conversation/attachment-projection";
import type { AttachmentRef } from "@entities/conversation/attachment";
import type { ConversationRepository } from "./conversation-repository";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { Logger } from "@usecases/ports/logger";
  /* eslint-disable max-lines -- 注入降级备注后 461>450；护栏 +11 行；拆文件会切断 hop 取源与记账的紧耦合内聚 */
import type { SettingsRepository } from "@usecases/settings/settings-repository";
import { USER_DISPLAY_NAME_KEY } from "@usecases/settings/settings-keys";
import {
  NEUTRAL_EXTERNAL_USER_LABEL,
  externalSenderLabel,
  isExternalSenderId,
} from "./external-identity";
import { runWithTrace, newTraceId } from "@usecases/ports/trace-context";
import type { AgentMetricsPort } from "@usecases/ports/agent-metrics-port";
import type { PartnerResolver } from "@usecases/im/partner-resolver";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import { randomUUID } from "node:crypto";
// L2 安全词扫描
import { scanStopWords } from "@usecases/signal/stop-word-scanner";
import type { SenderType } from "@entities/conversation/entry";
import { accumulateTokenUsage, emptyTokenUsage, totalTokenUsage, type TokenUsage } from "./token-usage";
import type { ScheduledExecutionEvidenceHandle } from '@entities/execution/scheduled-evidence';

/** 多模态：每轮真图上限（服务端硬限制，超出拒绝）。
 *  依据：SDK estImageChars 按图 1200 tokens 估算，实测 GLM 2048px 图 ≈5500 input tokens
 *  （差 4.6 倍），图片多时 compaction 触发严重偏晚。 */
export const MAX_IMAGES_PER_TURN = 2;


export interface InvokeFnParams {
  otterId: string;
  conversationId: string;
  userMessageContent: string;
  senderId: string;
  /** 受限外部会话档：来自持久化触发 entry.source，由调度链显式透传；不得以 senderId 前缀推断。 */
  externalProfile?: "restricted";
  /** 多模态：当前任务消息携带的图片（ImageContent：base64 + mimeType）。
   *  每轮 ≤2 图服务端硬限制（compaction 低估 4.6 倍实测后的预算控制）；
   *  未读历史统一文本投影不按獭分叉，分叉只发生在当前任务消息。 */
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** 本批未读消息的最大 sequence_num（启动成功后推进游标用） */
  batchMaxSeq?: number;
  /** 触发本链的 entry id（工作账本归属证据——写 invokes.trigger_entry_id）。
   *  链引擎逐 hop 透传；与 trace scope 内 traceId 一起构成「链→invoke」的可归因锚点。 */
  triggerMessageId?: string;
  /** 本次 yield 派工角色；由链引擎逐 hop 显式传递 */
  assignmentRole?: "reviewer";
  yieldEntryId?: string;
  /** 本次 invoke prompt 实际注入的定向条目 ID（随 invoke 创建落库，作精确终态因果凭证） */
  deliveredEntryIds?: string[];
  onYieldCommitted: PublishCommittedYield;
  /** 恢复链已有动作的原执行机；仅自动恢复注入，工具闸禁止换机。 */
  requiredExecutionMachineIds?: string[];
  /** 定时任务执行证据句柄。 */
  scheduledEvidence?: ScheduledExecutionEvidenceHandle;
  serialYield?: boolean;
  yieldHolderExcluded?: boolean;
  /** 发出獭决定的忙碌时投递方式（yield 的 mode 参数）：interrupt=steer 打断，缺省=followUp 排队。 */
  yieldMode?: "interrupt";
}

export interface InvokeFnResult {
  /** 委托 hop 的进程内结算标记；不落库、不路由，由持有者原链消费续轮。 */
  delegated?: boolean;
  /** Persisted invoke ID. */
  messageId: string;
  failureReturn?: FailureReturn;
  /** 本次 invoke 所有 attempt 的已知四分量增量之和，绝非 session 累计快照。 */
  tokenUsageDelta?: TokenUsage;
  /** false=turn 内有 attempt 无计量；已知和仍可观测，但不能冒充完整总量。 */
  tokenUsageComplete?: boolean;
  /** @deprecated 仅旧调用者兼容，不参与调度。 */
  aggregatedTargets?: string[];
}

export type InvokeFn = (params: InvokeFnParams) => Promise<InvokeFnResult>;

interface ChainInput {
  conversationId: string;
  userMessageContent: string;
  senderId: string;
  externalProfile?: "restricted";
  initialTargets: string[];
  invokeFn: InvokeFn;
  images?: InvokeFnParams["images"];
  triggerMessageId?: string;
  triggerSenderType?: SenderType;
  triggerSequenceNum?: number;
  triggerSenderName?: string | null;
  ledgerSource?: "chain" | "router" | "retry";
  excludeMessageIds?: Set<string>;
  /** Cold-open recovery resumes the original assignment, not a new user turn. */
  initialYieldEntryId?: string;
  /** The first exact recovery hop must create its own invoke, never delegate into a live one. */
  initialSerialYield?: boolean;
  /** Recovery must report a rejected hop instead of mistaking it for a dispatched assignment. */
  failOnInvokeError?: boolean;
  requiredExecutionMachineIds?: string[];
  /** 定时任务执行证据句柄（scheduler 触发链注入；逐 hop 同句柄——
   *  证据归属 executionId，链内任何 hop 的闸拒绝都记本轮执行）。 */
  scheduledEvidence?: ScheduledExecutionEvidenceHandle;
}

interface ChainHop {
  otterId: string;
  depth: number;
  yieldEntryId?: string;
  /** 回执引用的原工作号；接纳使用自己的 yieldEntryId，不占用原接收任务。 */
  replyToYield?: string;
  assignmentRole?: "reviewer";
  steerText?: string;
  /** 投递方式：interrupt=目标忙碌时走 steer 打断而非 followUp */
  yieldMode?: "interrupt";
  /** interrupt 时派工方填的打断理由（steer 注入文本用） */
  yieldReason?: string;
  /** 本 hop 的派发方（上游 yield 者）——排队注入文本「谁派的」归因用 */
  fromOtterId?: string;
  committedYield?: boolean;
  yieldVerificationFailed?: boolean;
  returningFailure?: boolean;
  committedText?: string;
  serialYield?: boolean;
}

type ChainEvent =
  | { type: "yield"; hop: ChainHop; entryId: string; invokeId: string; speakEntryId?: string }
  | { type: "settled"; hop: ChainHop; result: PromiseSettledResult<InvokeFnResult> };

/** The publisher only wakes the chain's own await continuation. An SDK callback must
 * never start a hop in the inherited invoke epoch / reentrant lock scope. */
class ChainInbox {
  private readonly queue: ChainEvent[] = [];
  private wake?: () => void;

  push(event: ChainEvent): void {
    this.queue.push(event);
    this.wake?.();
    this.wake = undefined;
  }

  async next(): Promise<ChainEvent> {
    if (!this.queue.length) await new Promise<void>((resolve) => { this.wake = resolve; });
    return this.queue.shift()!;
  }
}

interface HopSettlement {
  next?: ChainHop;
  usage?: TokenUsage;
  telemetryGap?: boolean;
  wiringError?: Error;
}

interface CommittedYieldRow {
  id: string;
  entryType?: string;
  status?: string;
  body?: string | null;
  senderId?: string | null;
  senderName?: string;
  senderType?: string | null;
  sequenceNum?: number;
  attachments?: AttachmentRef[];
  conversationId?: string;
  invokeId?: string | null;
  yieldTargets?: string[] | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * 发言链调度引擎。
 * 同时服务于 SSE 和非 SSE 两条路径，通过 invokeFn 注入解耦差异。
 */
const CARD_PLACEHOLDER_RE = /\s*\[html-card(?:-reply)?:[^\]]*\]/g;

/** 未读批中实际面向该獭、剥卡片后仍有实质文本且完整渲染片段进入最终 prompt 的条目 ID。 */
function collectDeliveredReceiptIds(
  rendered: ReadonlyArray<{ item: { id: string; yieldTargets: string[] | null }; body: string; line: string }>,
  otterId: string,
  finalMessage: string,
): string[] {
  return rendered
    .filter(({ item, body, line }) => {
      const targetedToOtter = !item.yieldTargets || item.yieldTargets.length === 0 || item.yieldTargets.includes(otterId);
      const hasSubstance = body.replace(CARD_PLACEHOLDER_RE, "").trim().length > 0;
      return targetedToOtter && hasSubstance && finalMessage.includes(line);
    })
    .map(({ item }) => item.id);
}

export class DispatchChainEngine {
  /** 名册快照缓存（进程内纯运行时缓存，key=conversation:otter，重启自然重建）——
   *  delta 注入对比基准：内容未变不重复注入，变化时重新注入并更新快照 */
  private readonly rosterCache = new Map<string, string>();

  /** 名册段消费——返回应拼接的段（""=未变不注入；首轮/变更返回 roster + 空行） */
  private consumeRosterSegment(conversationId: string, otterId: string, roster: string): string {
    const key = `${conversationId}:${otterId}`;
    const prev = this.rosterCache.get(key);
    // 上限防御——key 只增不减，超限整体清空后重建当前 key（量级小，无需 LRU）
    if (this.rosterCache.size > 500) this.rosterCache.clear();
    this.rosterCache.set(key, roster);
    return prev === roster ? "" : `${roster}\n\n`;
  }

  constructor(
    private readonly deps: {
      conversationRepo: ConversationRepository;
      queryOtter: QueryOtter;
      logger: Logger;
      settingsRepo?: SettingsRepository;
      /** 链级指标（hop 分布/触顶计数），可选 */
      metrics?: AgentMetricsPort;
      /** 搭档身份静态判定（未注入/未配置时降级动态推断） */
      partnerResolver?: PartnerResolver;
      /** 梯度护栏：healing 事件仓库（可选——不注入时 healing 留痕降级为纯日志）。 */
      healingRepo?: HealingEventRepository;
      /** 生产装配必注入：未读上下文及已提交交棒的校验来源。 */
      entryRepo?: { getUnreadEntries(conversationId: string, otterId: string): Promise<Array<{ id: string; entryType: string; senderType: string | null; senderId: string | null; body: string | null; senderName: string; sequenceNum: number; invokeId: string | null; yieldTargets: string[] | null; createdAt?: string | null; attachments?: Array<{ kind: string; originalName: string }> }>>; getEntries(conversationId: string, options?: { entryType?: string; limit?: number }): Promise<Array<{ id: string; entryType: string; senderType: string | null; senderId: string | null; body: string | null; senderName: string; sequenceNum: number; invokeId: string | null; yieldTargets: string[] | null }>>; getEntryById?(id: string): Promise<(CommittedYieldRow & { createdAt?: string | null }) | null>; getLegacyYieldSpeech?(conversationId: string, invokeId: string, yieldSequence: number): Promise<CommittedYieldRow | null> };
      readCommittedYieldIds?: (conversationId: string, invokeId: string) => Promise<string[]>;
      invokeRepo?: { getInvokeById(invokeId: string): Promise<{ id: string; conversationId?: string; status: string; otterId: string; talkingStonePassedTo: string[] | null; endedAt: string | null; metadata?: Record<string, unknown> | null } | null>; updateInvokeMetadata?(invokeId: string, metadata: Record<string, unknown>): Promise<void> };
      /** 专用决定性记录读取：透明条目不消耗有限证据窗口；旧适配器降级通用读取。 */
      selfYieldEntryRepo?: {
        getSelfYieldDecisionEntries(conversationId: string, otterId: string, beforeYieldEntryId: string, limit: number): Promise<Array<{ id: string; entryType: string; senderId: string | null; invokeId: string | null; yieldTargets: string[] | null }>>;
      };
      /** 链式派工的目标忙碌判定与同 session followUp 注入。
       *  factory 与 session 保持架构边界；旧测试/装配缺省时维持直接 invoke。 */
      admitCommittedYield?: (input: LiveYieldInput) => Promise<LiveYieldDisposition>;
      isRunning?: (otterId: string, conversationId?: string) => boolean;
      followUp?: (otterId: string, text: string, options?: { delegated?: boolean; conversationId?: string; requiredExecutionMachineIds?: string[] }) => Promise<boolean>;
      /** steer 打断注入：mode=interrupt 的链式派工走 steer 而非排队；缺省时降级 followUp 排队。 */
      steerSession?: (otterId: string, text: string) => Promise<boolean>;
      /** 系统条目写入（单飞行拒绝的人话通知）。
       *  可选——未注入时通知降级为纯日志，拒绝仍由 rejected 结果通道承载。 */
      systemEntryRepo?: { createSystemEntry(input: { conversationId: string; body: string; yieldTargets?: string[]; senderName?: string }): Promise<unknown> };
      /** 闲置预警新口径（seq 差 + 时间护栏）读时聚合接口。
       *  SQLite 实现已提供；测试桩可部分 mock（可选方法，未注入时预警降级为 null）。 */
      idleStatsRepo?: {
        getMaxEntrySeq(conversationId: string): number | Promise<number>;
        getLastSpeakBySender(conversationId: string): Map<string, { seq: number; createdAt: string }> | Promise<Map<string, { seq: number; createdAt: string }>>;
        getLastInvokeStartedAtByOtter(conversationId: string): Map<string, string> | Promise<Map<string, string>>;
      };
    },
  ) {}

  /**
   * 执行发言链。
   * @param invokeFn 注入的调用函数 — MC 传带 onSSEEvent 的版本，ADS 传不带的版本
   *
   * 整条链包在 trace scope 内（链级 traceId，所有 hop 共享）。
   */
  async executeChain(params: ChainInput): Promise<{ otterReply?: string }> {
    return runWithTrace({ traceId: newTraceId(), source: "chain" }, () => this.executeChainInner(params));
  }

  /** （假急停）：L2 安全词扫描闸——仅 user 来源触发消息进扫描。
   *  scheduler prompt / system 合成消息 / 重试续跑指令等非用户文本不进扫描（案发：雷达 prompt
   *  自带「停下，」被误扫注入「用户消息命中」假提醒致假急停；11:57 复现经 dispatch() 直连链同款）。
   *  失效方向：来源漏传/误标 → 不扫描 = 漏报方向，退化纯 L1（scanner 既定安全方向）。
   *  reminder 带机械证据锚点供下游核实归因。 */
  private buildStopWordReminder(input: {
    userMessageContent: string;
    senderId: string;
    triggerMessageId?: string;
    triggerSenderType?: SenderType;
    triggerSequenceNum?: number;
    triggerSenderName?: string | null;
  }): string | null {
    const { userMessageContent, senderId, triggerMessageId, triggerSenderType, triggerSequenceNum, triggerSenderName } = input;
    if (triggerSenderType !== "user") return null;
    try {
      return scanStopWords(userMessageContent, {
        messageId: triggerMessageId,
        sequenceNum: triggerSequenceNum,
        senderType: triggerSenderType,
        senderHint: triggerSenderName ?? senderId,
      }).reminder;
    } catch {
      return null; // 扫描器异常降级为无 reminder
    }
  }

  private async executeChainInner(params: ChainInput): Promise<{ otterReply?: string }> {
    const { conversationId } = params;
    const input = { ...params, externalProfile: params.externalProfile ?? (await this.isExternalConversation(conversationId) ? "restricted" as const : undefined) };
    const reminder = this.buildStopWordReminder(input);
    const inbox = new ChainInbox();
    const { pending, running, seen, observation } = this.createChainState(input);

    while (pending.length || running.size) {
      // One slot per target for starting invokes, not for admitting input to that invoke.
      for (const hop of this.takeRunnableHops(pending, running)) {
        observation.depth = Math.max(observation.depth, hop.depth);
        this.startHop(input, hop, reminder, inbox);
      }
      const event = await inbox.next();
      if (event.type === "yield") {
        await this.acceptCommittedRoutes(input, event, seen, pending);
        continue;
      }
      const { hop, result } = event;
      await this.reconcileCommittedRoutes(input, hop, result, seen, pending);
      running.delete(hop.otterId);
      const settlement = await this.settleHop(input, hop, result);
      if (settlement.next) pending.push(settlement.next);
      this.observeSettlement(input, observation, settlement, pending);
    }

    const { depth, tokens, telemetryGap, wiringError } = observation;
    this.recordChainObservation(conversationId, depth, tokens, telemetryGap, []);
    if (wiringError) throw wiringError;
    return { otterReply: undefined };
  }

  private createChainState(input: ChainInput) {
    return {
      pending: this.initialHops(input),
      running: new Set<string>(),
      seen: new Set<string>(),
      observation: { tokens: emptyTokenUsage(), depth: 0, telemetryGap: false, wiringError: undefined as Error | undefined },
    };
  }

  private initialHops(input: ChainInput): ChainHop[] {
    return [...new Set(input.initialTargets)].map(otterId => ({
      otterId, depth: 1, yieldEntryId: input.initialYieldEntryId, serialYield: input.initialSerialYield,
    }));
  }

  private async reconcileCommittedRoutes(
    input: ChainInput,
    hop: ChainHop,
    result: PromiseSettledResult<InvokeFnResult>,
    seen: Set<string>,
    pending: ChainHop[],
  ): Promise<void> {
    // The committed row is authoritative when the in-process notification was lost.
    if (result.status !== "fulfilled" || !result.value.messageId || !this.deps.readCommittedYieldIds) return;
    try {
      const invokeId = result.value.messageId;
      for (const entryId of await this.deps.readCommittedYieldIds(input.conversationId, invokeId)) {
        await this.acceptCommittedRoutes(input, { type: "yield", hop, entryId, invokeId }, seen, pending);
      }
    } catch (error) {
      hop.yieldVerificationFailed = true;
      this.deps.logger.warn("Committed yield reconciliation failed", { conversationId: input.conversationId, error: String(error) });
    }
  }

  private observeSettlement(
    input: ChainInput,
    observation: { depth: number; tokens: Required<TokenUsage>; telemetryGap: boolean; wiringError?: Error },
    settlement: HopSettlement,
    pending: ChainHop[],
  ): void {
    if (settlement.usage) accumulateTokenUsage(observation.tokens, settlement.usage);
    observation.wiringError ??= settlement.wiringError;
    if (!settlement.telemetryGap || observation.telemetryGap) return;
    observation.telemetryGap = true;
    this.emitTelemetryGapWarning(input.conversationId, observation.depth, observation.tokens, pending.map(item => item.otterId));
  }

  private takeRunnableHops(pending: ChainHop[], running: Set<string>): ChainHop[] {
    const batch: ChainHop[] = [];
    let blocked = 0;
    for (const hop of pending) {
      if (running.has(hop.otterId)) {
        pending[blocked++] = hop;
        continue;
      }
      running.add(hop.otterId);
      batch.push(hop);
    }
    pending.length = blocked;
    return batch;
  }

  private startHop(input: ChainInput, hop: ChainHop, reminder: string | null, inbox: ChainInbox): void {
    let active = true;
    const publish: PublishCommittedYield = (entryId, invokeId, speakEntryId) => {
      if (active) inbox.push({ type: "yield", hop, entryId, invokeId, speakEntryId });
    };
    const settle = (result: PromiseSettledResult<InvokeFnResult>) => {
      active = false;
      inbox.push({ type: "settled", hop, result });
    };
    // Both promise outcomes go through the inbox; the chain cannot exit before settlement.
    void this.invokeHop(input, hop, reminder, publish).then(
      value => settle({ status: "fulfilled", value }),
      (reason: unknown) => settle({ status: "rejected", reason }),
    );
  }

  /** 同目标 pending 合并（仅普通回执）：目标獭已有排队的普通回执 hop 时，新回执只刷新
   *  归因不追加 hop——被唤醒的 invoke 读当前全量条目上下文，多次排队不带来新信息，
   *  只造成旧回执反复补点的空转。两类 hop 不参与合并、各自存活各醒一次：
   *  带 assignmentRole 的独立派工（审视轮次按启动实例记账，归因各归各的交棒条目）；
   *  returningFailure 失败回传（防重复回传标记必须独立存活）。 */
  private pushCoalesced(pending: ChainHop[], hops: ChainHop[]): void {
    for (const hop of hops) {
      const existingIdx = hop.assignmentRole
        ? -1
        : pending.findIndex(h => h.otterId === hop.otterId && !h.returningFailure && !h.assignmentRole && !h.committedText);
      if (existingIdx < 0) { pending.push(hop); continue; }
      const prev = pending[existingIdx]!;
      pending[existingIdx] = { ...hop, steerText: hop.steerText ?? prev.steerText };
    }
  }

  private async acceptCommittedRoutes(input: ChainInput, event: Extract<ChainEvent, { type: "yield" }>, seen: Set<string>, pending: ChainHop[]): Promise<void> {
    const routes = await this.routeCommittedYield(input, event, seen);
    for (const hop of routes) {
      if (!hop.committedText) {
        this.pushCoalesced(pending, [hop]);
        continue;
      }
      if (await this.admitLiveYield(input.conversationId, hop)) continue;
      // Explicit non-admission: use the existing per-target serial slot, without merging other yields.
      pending.push(hop);
    }
  }

  private async admitLiveYield(conversationId: string, hop: ChainHop): Promise<boolean> {
    const { otterId, yieldEntryId, replyToYield, yieldMode, committedText } = hop;
    let result: LiveYieldDisposition | undefined;
    try {
      result = await this.deps.admitCommittedYield!({ conversationId, otterId, yieldEntryId: yieldEntryId!, mode: yieldMode ?? "queue", text: committedText!,
        ...(replyToYield ? { replyToYield } : {}) });
    } catch (error) {
      // Port bugs also cannot establish non-admission.
      this.deps.logger.warn("Committed yield admission could not be verified", { conversationId, otterId, yieldEntryId, error: String(error) });
    }
    if (result?.state === "not-accepted") return false;
    if (result?.state === "accepted") {
      await this.recordLiveYieldDelivery(result.holderInvokeId, yieldEntryId);
    } else {
      const holder = result?.holderInvokeId ?? "未能确认";
      await this.reportYieldRoutingGap(conversationId, `交棒（${yieldEntryId}）接纳状态不明，接收运行：${holder}。没有自动重投，也不能确认对方已收到。`);
    }
    return true;
  }

  private async recordLiveYieldDelivery(holderInvokeId: string | undefined, yieldEntryId: string | undefined): Promise<void> {
    if (!holderInvokeId || !yieldEntryId) return;
    const repo = this.deps.invokeRepo;
    if (!repo?.updateInvokeMetadata) return;
    try {
      const holder = await repo.getInvokeById(holderInvokeId);
      if (!holder) return;
      const prev = holder.metadata?.deliveredEntryIds;
      const ids = Array.isArray(prev) ? prev.filter((id): id is string => typeof id === "string") : [];
      if (ids.includes(yieldEntryId)) return;
      await repo.updateInvokeMetadata(holderInvokeId, { deliveredEntryIds: [...ids, yieldEntryId] });
    } catch (error) {
      this.deps.logger.warn("Live yield delivery receipt write failed", { holderInvokeId, yieldEntryId, error: String(error) });
    }
  }

  private async reportYieldRoutingGap(conversationId: string, body: string): Promise<void> {
    try { await this.deps.systemEntryRepo?.createSystemEntry({ conversationId, body }); }
    catch (error) { this.deps.logger.warn("Committed yield notice write failed", { conversationId, body, error: String(error) }); }
  }

  private async routeCommittedYield(input: ChainInput, event: Extract<ChainEvent, { type: "yield" }>, seen: Set<string>): Promise<ChainHop[]> {
    if (seen.has(event.entryId)) return [];
    const { hop } = event;
    const entry = await this.readCommittedYield(input.conversationId, event);
    if (!entry) {
      // An unverified notice is not proof that this hop had no committed yield.
      hop.yieldVerificationFailed = true;
      return [];
    }
    // The completed row fixes the target set; dedup the notice plus the targets within it.
    seen.add(entry.id);
    hop.committedYield = true; // Includes user; a later failure cannot take back a committed yield.
    if (input.externalProfile) return [];
    return this.mapCommittedTargets(input, event, entry);
  }

  private replyWorkId(entry: CommittedYieldRow): string | undefined {
    return typeof entry.metadata?.replyToYield === "string" ? entry.metadata.replyToYield : undefined;
  }

  private async mapCommittedTargets(input: ChainInput, event: Extract<ChainEvent, { type: "yield" }>, entry: CommittedYieldRow): Promise<ChainHop[]> {
    const { hop, entryId } = event;
    const targets = [...new Set(entry.yieldTargets)].filter(id => id !== "user");
    const reviewer = entry.metadata?.assignmentRole === "reviewer";
    const protectedRoute = this.isProtectedAssignment(input, entry);
    const liveRoute = await this.canRouteLive(entry, protectedRoute, targets, hop.otterId);
    const hasExplicitAnchor = event.speakEntryId !== undefined || entry.metadata?.yieldSpeakEntryId !== undefined;
    // 无显式锚点时仅当紧邻边界的最新条目是 speak（中间未隔其他 yield/invoke_end）才取正文，避免重投上一棒正文
    const source = liveRoute ? await this.readYieldSpeech(input.conversationId, event, entry, hasExplicitAnchor) : undefined;
    const self = targets.includes(hop.otterId)
      ? await this.checkSelfYieldGuardrail(input.conversationId, hop.otterId, entryId, event.invokeId)
      : { aborted: false };
    const common: Omit<ChainHop, "otterId"> = {
      depth: hop.depth + 1, yieldEntryId: entryId, fromOtterId: hop.otterId,
      replyToYield: this.replyWorkId(entry),
      assignmentRole: reviewer ? "reviewer" : undefined,
      yieldMode: entry.metadata?.yieldMode === "interrupt" ? "interrupt" : undefined,
      yieldReason: typeof entry.metadata?.yieldReason === "string" ? entry.metadata.yieldReason : undefined,
    };
    return targets.flatMap<ChainHop>(otterId => {
      if (otterId === hop.otterId) return self.aborted ? [] : [{ ...common, otterId, serialYield: protectedRoute, steerText: self.steerText }];
      // 显式绑定的 speak 锚点校验失败时仍拒投（防跨会话/跨 invoke 串话）；未绑锚点的交棒走兜底文本照常投递
      if (liveRoute && !source && hasExplicitAnchor) return [];
      return [{ ...common, otterId, serialYield: protectedRoute || liveRoute,
        committedText: liveRoute ? (source ? this.renderCommittedYield(entry, source, otterId) : this.renderYieldWithoutSpeech(entry, otterId, hop.otterId)) : undefined }];
    });
  }

  private async canRouteLive(entry: CommittedYieldRow, protectedRoute: boolean, targets: readonly string[], senderId: string): Promise<boolean> {
    return !!this.deps.admitCommittedYield && !protectedRoute && targets.some(id => id !== senderId) &&
      (!this.replyWorkId(entry) || !!await this.readReplySource(entry));
  }

  private async readReplySource(entry: CommittedYieldRow): Promise<CommittedYieldRow | undefined> {
    const id = entry.metadata?.replyToYield;
    if (typeof id !== "string") return undefined;
    const source = await this.deps.entryRepo?.getEntryById?.(id);
    return source?.entryType === "yield" && source.status === "completed" && source.conversationId === entry.conversationId ? source : undefined;
  }

  private isProtectedAssignment(input: ChainInput, entry: CommittedYieldRow): boolean {
    return entry.metadata?.assignmentRole === "reviewer" || input.requiredExecutionMachineIds !== undefined;
  }

  private async readYieldSpeech(conversationId: string, event: Extract<ChainEvent, { type: "yield" }>, entry: CommittedYieldRow, hasExplicitAnchor: boolean): Promise<CommittedYieldRow | undefined> {
    try {
      const speak = await this.getCanonicalYieldSpeech(conversationId, event.invokeId, entry);
      if (speak && (event.speakEntryId === undefined || event.speakEntryId === speak.id)
        && this.matchesYieldSpeech(speak, event, entry, conversationId)) return speak;
    } catch (error) {
      this.deps.logger.warn("Committed yield speech lookup failed", { conversationId, yieldEntryId: entry.id, error: String(error) });
      if (!hasExplicitAnchor) return undefined;
    }
    if (hasExplicitAnchor) {
      await this.reportYieldRoutingGap(conversationId, `交棒（${entry.id}）未能校验对应发言，未将其他发言替代投递。`);
    }
    // 无显式锚点且无可投递 speak：由 renderYieldWithoutSpeech 用交棒 reason/上下文说明照常投递
    return undefined;
  }

  private async getCanonicalYieldSpeech(conversationId: string, invokeId: string, entry: CommittedYieldRow): Promise<CommittedYieldRow | null | undefined> {
    const anchor = entry.metadata?.yieldSpeakEntryId;
    if (anchor !== undefined) {
      if (typeof anchor !== "string") return null;
      const speech = await this.deps.entryRepo?.getEntryById?.(anchor);
      return speech?.id === anchor ? speech : null;
    }
    if (entry.sequenceNum !== undefined) return this.deps.entryRepo?.getLegacyYieldSpeech?.(conversationId, invokeId, entry.sequenceNum);
  }

  private matchesYieldSpeech(speak: CommittedYieldRow, event: Extract<ChainEvent, { type: "yield" }>, entry: CommittedYieldRow, conversationId: string): boolean {
    return speak.entryType === "speak" && speak.status === "completed"
      && speak.senderType === "otter" && speak.senderId === event.hop.otterId && speak.conversationId === conversationId
      && speak.invokeId === event.invokeId && !!speak.body?.trim()
      && speak.sequenceNum !== undefined && entry.sequenceNum !== undefined && speak.sequenceNum < entry.sequenceNum;
  }

  private renderCommittedYield(entry: CommittedYieldRow, speak: CommittedYieldRow, target: string): string {
    const mode = entry.metadata?.yieldMode === "interrupt" ? "steer 打断" : "followUp 投递";
    const safeReason = typeof entry.metadata?.yieldReason === "string" ? entry.metadata.yieldReason.replace(/\s*\n+\s*/g, " / ").slice(0, 200) : "";
    const reason = mode === "steer 打断" ? `\n打断理由：${safeReason}` : "";
    const from = speak.senderName ?? speak.senderId;
    const replyWorkId = this.replyWorkId(entry);
    // A result references an earlier assignment; its own delivery ID is not a new task.
    const guidance = replyWorkId
      ? `工作号：${replyWorkId}（原派工）\n关联回执（不是新派工，无需再回执）`
      : `工作号：${entry.id}（此处与交棒 ID 相同）\n若这是需要交结果的新派工，replyToYield 填本次交棒 ID。`;
    return `## 链式交棒（${mode}）\n交棒 ID：${entry.id}；来源：${from}；接收者：${target}。${reason}\n${guidance}\n\n${speak.body}${this.appendUnreadAttachmentLine(speak.attachments)}`;
  }

  private renderYieldWithoutSpeech(entry: CommittedYieldRow, target: string, fromOtterId: string): string {
    const mode = entry.metadata?.yieldMode === "interrupt" ? "steer 打断" : "followUp 投递";
    const safeReason = typeof entry.metadata?.yieldReason === "string"
      ? entry.metadata.yieldReason.replace(/\s*\n+\s*/g, " / ").trim().slice(0, 200)
      : "";
    const interruptLabel = mode === "steer 打断" && safeReason ? `\n打断理由：${safeReason}` : "";
    const body = safeReason
      ? (mode === "steer 打断" ? "（本次交棒未附带 speak 正文，背景请查看对话上下文。）" : safeReason)
      : "（本次交棒未附带 speak 正文，背景请查看对话上下文。）";
    const replyWorkId = this.replyWorkId(entry);
    const guidance = replyWorkId
      ? `工作号：${replyWorkId}（原派工）\n关联回执（不是新派工，无需再回执）`
      : `工作号：${entry.id}（此处与交棒 ID 相同）\n若这是需要交结果的新派工，replyToYield 填本次交棒 ID。`;
    return `## 链式交棒（${mode}）\n交棒 ID：${entry.id}；来源：${fromOtterId}；接收者：${target}。${interruptLabel}\n${guidance}\n\n${body}`;
  }

  private async readCommittedYield(conversationId: string, event: Extract<ChainEvent, { type: "yield" }>): Promise<CommittedYieldRow | undefined> {
    const { entryId, invokeId, hop: { otterId } } = event;
    try {
      const [entry, owner] = await Promise.all([
        this.deps.entryRepo?.getEntryById?.(entryId), this.deps.invokeRepo?.getInvokeById(invokeId),
      ]);
      if (owner && owner.id === invokeId && owner.conversationId === conversationId && owner.otterId === otterId && this.matchesCommittedYield(entry, event, conversationId)) return entry;
      this.deps.logger.error("Committed yield ownership did not match its publishing hop", new Error("Invalid yield ownership"), { conversationId, otterId, entryId, invokeId });
    } catch (error) {
      this.deps.logger.error("Committed yield lookup failed", error instanceof Error ? error : new Error(String(error)), { conversationId, otterId, entryId, invokeId });
    }
    return undefined;
  }

  private matchesCommittedYield(entry: CommittedYieldRow | null | undefined, event: Extract<ChainEvent, { type: "yield" }>, conversationId: string): entry is CommittedYieldRow {
    return !!entry && entry.id === event.entryId && entry.entryType === "yield" && entry.status === "completed"
      && entry.conversationId === conversationId && entry.invokeId === event.invokeId;
  }

  private async settleHop(input: ChainInput, hop: ChainHop, result: PromiseSettledResult<InvokeFnResult>): Promise<HopSettlement> {
    if (result.status === "rejected") {
      if (hop.serialYield && hop.yieldEntryId) await this.reportYieldRoutingGap(input.conversationId,
        `交棒（${hop.yieldEntryId}）的接收运行未能正常接续（${hop.otterId}）。没有自动重投。`);
      this.logRejectedTarget(result, hop.otterId, input.conversationId);
      if (input.failOnInvokeError) {
        return { wiringError: result.reason instanceof Error ? result.reason : new Error(String(result.reason)) };
      }
      return { wiringError: result.reason instanceof MissingYieldPublisherError ? result.reason : undefined };
    }
    if (result.value.delegated) return {};
    const usage = result.value.tokenUsageDelta;
    const canReturn = await this.canReturnFailure(input, hop, result.value);
    return { usage, telemetryGap: !usage || result.value.tokenUsageComplete === false, next: canReturn ? { otterId: input.senderId, depth: hop.depth + 1, returningFailure: true } : undefined };
  }

  private async canReturnFailure(input: ChainInput, hop: ChainHop, value: InvokeFnResult): Promise<boolean> {
    const { failureReturn } = value;
    if (!failureReturn || failureReturn.invokeId !== value.messageId || hop.committedYield || hop.yieldVerificationFailed) return false;
    if (hop.returningFailure || input.externalProfile || !this.isCandidateFailureRecipient(input)) return false;
    try {
      const participants = await this.deps.conversationRepo.getActiveParticipants(input.conversationId);
      if (!participants.some(p => p.otterId === input.senderId)) return false;
      return (await this.deps.queryOtter.getById(input.senderId))?.status === "active";
    } catch (error) {
      this.deps.logger.warn("Failure return could not verify its conversation participant", { conversationId: input.conversationId, error: String(error) });
      return false;
    }
  }

  private isCandidateFailureRecipient({ senderId, triggerSenderType }: ChainInput): boolean {
    // A user message can carry an arbitrary sender string; it is not otter ownership.
    return triggerSenderType !== "user" && !!senderId && senderId !== "user" && senderId !== "system" && !isExternalSenderId(senderId);
  }

  /** 链尾标量汇总（info）——深度/已知 token 总量/缺口标记/待派发目标，不判死 */
  private recordChainObservation(conversationId: string, depth: number, tokens: TokenUsage, telemetryGap: boolean, pendingTargets: string[]): void {
    const totalTokens = totalTokenUsage(tokens);
    // Why: 观测设施失败不能反向影响业务路由；缺失计量只降低可解释性，不是停止证据。
    try {
      this.deps.metrics?.recordChainHops(depth);
      this.deps.metrics?.recordChainTokenUsage(totalTokens);
    } catch { /* metrics never break dispatch */ }
    const context = { conversationId, depth, totalTokens, tokenUsage: tokens, telemetryGap, pendingTargets };
    this.deps.logger.info("发言链观测汇总", context);
  }

  /** 计量缺口检出点即时告警——每链最多一次，context 锚定缺口 hop 的位置与当时的聚合量 */
  private emitTelemetryGapWarning(conversationId: string, depth: number, tokens: TokenUsage, pendingTargets: string[]): void {
    try { this.deps.metrics?.recordChainTelemetryGap(); } catch { /* metrics never break dispatch */ }
    this.deps.logger.warn("发言链计量缺口：仅观测，不停止", { conversationId, depth, totalTokens: totalTokenUsage(tokens), tokenUsage: tokens, telemetryGap: true, pendingTargets });
  }

  private async invokeHop(input: ChainInput, hop: ChainHop, reminder: string | null, onYieldCommitted: PublishCommittedYield): Promise<InvokeFnResult> {
    const { conversationId, senderId, userMessageContent, externalProfile, images, triggerMessageId, requiredExecutionMachineIds } = input;
    const { otterId, assignmentRole, yieldEntryId, steerText, yieldMode, yieldReason, fromOtterId } = hop;
    if (hop.committedText) {
      return input.invokeFn({
        otterId, conversationId, senderId, userMessageContent: hop.committedText, externalProfile,
        triggerMessageId, yieldEntryId, deliveredEntryIds: yieldEntryId ? [yieldEntryId] : undefined,
        onYieldCommitted, requiredExecutionMachineIds, serialYield: true,
        yieldMode,
        scheduledEvidence: input.scheduledEvidence,
      });
    }
    const roster = await this.buildRoster(conversationId, senderId);
    const excludeIds = new Set(hop.depth === 1 ? input.excludeMessageIds : undefined);
    if (triggerMessageId) excludeIds.add(triggerMessageId);
    const context = await this.buildMessageWithContext(conversationId, otterId, userMessageContent, senderId, roster, excludeIds.size > 0 ? excludeIds : undefined, triggerMessageId);
    let fullMessage = context.message;
    if (steerText) fullMessage = `${steerText}\n\n${fullMessage}`;
    if (reminder) fullMessage += `\n\n${reminder}`;
    // Restricted input must never be delegated into the ordinary session pool.
    const delegatedHop = externalProfile || hop.serialYield ? null : await this.delegateBusyHop(conversationId, otterId, fullMessage, { requiredExecutionMachineIds, yieldMode, yieldReason, dispatcherId: fromOtterId, yieldEntryId });
    if (delegatedHop) return delegatedHop;
    this.deps.logger.info('发言链调用', { otterId, messageLength: fullMessage.length, yieldEntryId,
      messagePreview: fullMessage.substring(0, 200),
    });
    return input.invokeFn({
      otterId, conversationId, senderId, userMessageContent: fullMessage, externalProfile, images,
      batchMaxSeq: context.batchMaxSeq, triggerMessageId, assignmentRole, yieldEntryId,
      deliveredEntryIds: [...new Set([...context.deliveredEntryIds, ...(yieldEntryId ? [yieldEntryId] : [])])],
      onYieldCommitted, requiredExecutionMachineIds, serialYield: hop.serialYield, yieldHolderExcluded: hop.returningFailure,
      yieldMode,
      scheduledEvidence: input.scheduledEvidence,
    });
  }

  /** 忙碌目标投递：interrupt 走 steer steer 打断，缺省转 SDK 队列（可挂多条）；仅真实送达才返回 delegated 进程内结果。 */
  private async delegateBusyHop(conversationId: string, otterId: string, fullMessage: string, options?: { requiredExecutionMachineIds?: string[]; yieldMode?: "interrupt"; yieldReason?: string; dispatcherId?: string; yieldEntryId?: string }): Promise<InvokeFnResult | null> {
    const { requiredExecutionMachineIds, yieldMode, yieldReason, dispatcherId, yieldEntryId } = options ?? {};
    if (!this.deps.isRunning?.(otterId, conversationId)) return null;
    if (yieldMode === "interrupt" && await this.tryInterruptSteer(conversationId, otterId, fullMessage, yieldReason)) {
      if (yieldEntryId) await this.recordDelegatedReceipt(conversationId, yieldEntryId, otterId, "steered");
      return { messageId: '', delegated: true };
    }
    const queued = await this.tryQueueFollowUp(conversationId, otterId, fullMessage, requiredExecutionMachineIds, dispatcherId);
    if (queued && yieldEntryId) await this.recordDelegatedReceipt(conversationId, yieldEntryId, otterId, "queued");
    return queued;
  }

  private async recordDelegatedReceipt(conversationId: string, yieldEntryId: string, targetId: string, action: "steered" | "queued"): Promise<void> {
    const repo = this.deps.entryRepo as typeof this.deps.entryRepo & { updateEntryMetadata?: (id: string, metadata: Record<string, unknown>) => Promise<void> };
    if (!repo?.updateEntryMetadata || !repo.getEntryById) return;
    try {
      const entry = await repo.getEntryById(yieldEntryId);
      if (!entry || entry.conversationId !== conversationId) return;
      const base = (entry.metadata ?? {}) as Record<string, unknown>;
      const prev = base.signalReceipts;
      const receipts = prev && typeof prev === "object" && !Array.isArray(prev) ? prev as Record<string, unknown> : {};
      await repo.updateEntryMetadata(yieldEntryId, {
        ...base,
        signalReceipts: { ...receipts, [targetId]: { action, consumedAt: new Date().toISOString() } },
      });
    } catch (error) {
      this.deps.logger.warn("Delegated hop receipt write failed", { conversationId, yieldEntryId, targetId, error: String(error) });
    }
  }

  /** 缺省路径：忙碌目标转 SDK 队列（多点——同獭可挂多条，FIFO 消化）；仅真实 queued 才返回 delegated 进程内结果。 */
  private async tryQueueFollowUp(conversationId: string, otterId: string, fullMessage: string, requiredExecutionMachineIds?: string[], dispatcherId?: string): Promise<InvokeFnResult | null> {
    if (!this.deps.followUp) return null;
    let delegated = false;
    try {
      delegated = await this.deps.followUp(otterId, await this.buildQueueText(fullMessage, dispatcherId), { delegated: true, conversationId, ...(requiredExecutionMachineIds && { requiredExecutionMachineIds }) });
    } catch (err) {
      this.deps.logger.warn('发言链 followUp 异常，降级直接 invoke', { conversationId, otterId, error: err instanceof Error ? err.message : String(err) });
    }
    this.deps.logger.info(delegated ? '发言链 hop 已投递（delegated）' : '发言链 followUp 未命中，降级直接 invoke', { conversationId, otterId, delegated });
    // 不建 invoke、不写持久化终态；factory 单点记录 holder healing。
    return delegated ? { messageId: '', delegated: true } : null;
  }

  /** 排队注入文本只做归因：谁派的、什么事（fullMessage 携带）。不注入"消化完交还谁"命令——行为由接收獭按上下文自决，命令式交还会把回传当成新派工形成自续环。 */
  private async buildQueueText(fullMessage: string, dispatcherId?: string): Promise<string> {
    const dispatcher = dispatcherId ? await this.deps.queryOtter.getById(dispatcherId).catch(() => null) : null;
    const name = dispatcher?.name;
    const attribution = name
      ? `本条由「${name}」通过 followUp 投递。`
      : `本条为链上 followUp 投递。`;
    return `## 链式派工（followUp 投递）\n${attribution}\n\n${fullMessage}`;
  }

  /** interrupt steer 打断：steer 注入带打断理由；未命中/异常返回 false 由调用方落回排队。 */
  private async tryInterruptSteer(conversationId: string, otterId: string, fullMessage: string, yieldReason?: string): Promise<boolean> {
    if (!this.deps.steerSession) return false;
    try {
      // 打断注入文本必须带理由——接收獭判断如何处置的唯一依据（yield mode=interrupt 机械校验保证非空）
      // 理由消毒（检视发现）：折叠换行 + 截断，防 reason 含 \n\n 逃逸元信息区混入正文，构成高权威隐蔽注入信道
      const safeReason = String(yieldReason).replace(/\s*\n+\s*/g, " / ").slice(0, 200);
      const steered = await this.deps.steerSession(otterId, `## 链式派工（steer 打断）\n打断理由：${safeReason}\n\n${fullMessage}`);
      if (steered) this.deps.logger.info('发言链 hop 已投递（interrupt/steer）', { conversationId, otterId });
      return steered;
    } catch (err) {
      this.deps.logger.warn('发言链 steer 异常，落回排队投递', { conversationId, otterId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** rejected 结果日志（自 processHopResults 拆出控复杂度） */
  private logRejectedTarget(
    r: PromiseRejectedResult,
    otterId: string | undefined,
    conversationId?: string,
  ): void {
    const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
    this.deps.logger.error('发言链目标调用失败', r.reason instanceof Error ? r.reason : new Error(reason), {
      conversationId,
      otterId,
    });
  }

  // 梯度护栏阈值
  private static readonly SELF_YIELD_STEER_THRESHOLD = 3;
  private static readonly SELF_YIELD_ABORT_THRESHOLD = 5;
  /** 旧适配器的通用读取降级；生产 SQLite 只取 4 条决定性 user/yield，不受透明噪声影响。 */
  private static readonly SELF_YIELD_SCAN_LIMIT = 100;

  /** Count decision records strictly before this yield, including queued successors
   * of the same invoke. User turns and relevant outside handoffs reset the streak. */
  private async countConsecutiveSelfYields(conversationId: string, otterId: string, beforeYieldEntryId: string): Promise<number> {
    try {
      const recent = this.deps.selfYieldEntryRepo
        ? await this.deps.selfYieldEntryRepo.getSelfYieldDecisionEntries(conversationId, otterId, beforeYieldEntryId, DispatchChainEngine.SELF_YIELD_ABORT_THRESHOLD - 1)
        : await this.deps.entryRepo?.getEntries(conversationId, { limit: DispatchChainEngine.SELF_YIELD_SCAN_LIMIT });
      if (!recent) return 0;
      // The dedicated reader has already cut the sequence window; the generic adapter
      // must locate this yield, not skip the entire invoke (successors share its ID).
      let passedCurrent = Boolean(this.deps.selfYieldEntryRepo);
      let count = 0;
      for (const e of recent) {
        if (!passedCurrent) {
          passedCurrent = e.id === beforeYieldEntryId;
          continue;
        }
        const verdict = await this.classifyEntryForSelfYield(e, otterId);
        if (verdict === "intervene") break;
        if (verdict === "self") count++;
        // transparent：跳过不重置
      }
      return count;
    } catch (e) {
      this.deps.logger.warn('[self-yield-guard] 计数查询失败，降级为 0（不阻断链路）', {
        conversationId, otterId, error: e instanceof Error ? e.message : String(e),
      });
      return 0;
    }
  }

  /** yield entry 是否属于该獭（senderName 无法判 id——查 invoke 行的 otterId） */
  /** 单条目三态分类：intervene（介入停扫）/ self（自 yield 计数）/ transparent（透明跳过） */
  private async classifyEntryForSelfYield(
    e: { entryType: string; senderId: string | null; invokeId: string | null; yieldTargets: string[] | null },
    otterId: string,
  ): Promise<"intervene" | "self" | "transparent"> {
    // ① user 条目 → 介入
    if (e.entryType === "user") return "intervene";
    if (e.entryType === "yield") {
      const tsp = e.yieldTargets ?? [];
      const own = await this.isEntryOfOtter(e, otterId);
      if (own) return tsp.includes(otterId) ? "self" : "intervene"; // 自己的 yield：self 计数 / to≠self 介入
      return tsp.includes(otterId) ? "intervene" : "transparent";   // 外部：指向该獭介入 / 透明
    }
    // invoke_end/invoke_start/speak：无 yield 信息，透明
    return "transparent";
  }

  private async isEntryOfOtter(entry: { invokeId: string | null; senderId: string | null; entryType: string }, otterId: string): Promise<boolean> {
    if (entry.senderId) return entry.senderId === otterId;
    if (!entry.invokeId || !this.deps.invokeRepo) return false;
    const invoke = await this.deps.invokeRepo.getInvokeById(entry.invokeId).catch(() => null);
    return invoke?.otterId === otterId;
  }

  /** Stops a self continuation without preempting admitted SDK work. */
  private async checkSelfYieldGuardrail(
    conversationId: string,
    otterId: string,
    yieldEntryId: string,
    invokeId: string,
  ): Promise<{ aborted: boolean; steerText?: string }> {
    const count = await this.countConsecutiveSelfYields(conversationId, otterId, yieldEntryId);
    // 修复：before=yieldEntryId 排除当前消息，count = 前序 self-yield 数，
    // +1 计入当前 hop（当前消息已在 invoke 返回前落库，但 before 参数将其排除在扫描之外）
    const totalCount = count + 1;
    this.deps.logger.info('[self-yield-guard] 计数结果', { conversationId, otterId, messageId: yieldEntryId, previousCount: count, totalCount });
    if (totalCount < DispatchChainEngine.SELF_YIELD_STEER_THRESHOLD) return { aborted: false };

    if (totalCount === DispatchChainEngine.SELF_YIELD_STEER_THRESHOLD) {
      // 第 3 次：steer 警示——返回 steerText 由调用方注入下一 hop（解决 session 已 dispose 的生命周期问题）
      const steerText = `[self-yield-guard] 检测到连续 ${totalCount} 次 self-yield。建议：如果任务确实较长，将中间结论交给大獭/搭档或分派出去，而非无限自续。你可以调用 speak + yield 交棒。`;
      this.deps.logger.info('[self-yield-guard] steer 警示生成，将注入下一 hop', { otterId, totalCount });
      return { aborted: false, steerText };
    }

    if (totalCount >= DispatchChainEngine.SELF_YIELD_ABORT_THRESHOLD) {
      // 第 5 次：abort + healing 留痕
      this.deps.logger.warn('[self-yield-guard] 达到 abort 阈值，阻止本次自续', { otterId, totalCount, conversationId });
      // healing 留痕
      try {
        await this.deps.healingRepo?.create({
          id: randomUUID(),
          messageId: invokeId,
          conversationId,
          otterId,
          errorType: "other",
          severity: "medium",
          description: `#530 self-yield guardrail: 连续 ${totalCount} 次 self-yield 触发 abort（链停非惩罚，可被外部重新 invoke）`,
          suggestion: "检查 otter 是否陷入自 yield 循环；任务确实较长时建议拆分或交棒",
          context: { layer: "chain-engine", selfYieldCount: totalCount, yieldEntryId },
          status: "open",
          resolution: null,
          createdAt: new Date().toISOString(),
          resolvedAt: null,
        });
      } catch (e) {
        this.deps.logger.warn('[self-yield-guard] healing 事件写入失败（不阻断 abort）', { otterId, error: e instanceof Error ? e.message : String(e) });
      }
      // Do not abort the live sender: it still owns already admitted work. Suppress
      // the self-continuation instead; independent committed recipients keep their routes.
      return { aborted: true };
    }

    // 4 次：只日志，不 steer（steer 只在 3 次时触发一次）
    this.deps.logger.info('[self-yield-guard] 连续 self-yield 介于 steer 和 abort 之间', { otterId, totalCount });
    return { aborted: false };
  }

  /**
   * 对话级外部判定（与 agent-invoker 的档位单源同口径）。
   * Why：外部接入对话（kind=external）的上下文里有攻击者可控文本，连搭档本人的 web 发言
   * 也不得把内部身份（显示名/仓库/邮箱）带进同一 prompt。
   * fail-closed：回读异常按外部处理——宁可少注入一个名字，不可在异常时默认泄漏。
   */
  private async isExternalConversation(conversationId: string): Promise<boolean> {
    const repo = this.deps.conversationRepo as unknown as {
      getById?: (id: string) => Promise<{ kind?: string | null } | null>;
    };
    if (typeof repo?.getById !== "function") return false;
    try {
      return (await repo.getById(conversationId))?.kind === "external";
    } catch (err) {
      this.deps.logger.warn("[external-isolation] 对话类别回读失败，按外部对话处理（fail-closed）", {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      return true;
    }
  }

  /**
   * 搭档显示名：外部接入对话一律中性称呼，不读全局 settings。
   * Why（复核）：外部对话上下文里有攻击者可控文本，标签回退成真名即等同泄漏身份。
   */
  private async resolvePartnerLabel(conversationId: string): Promise<string> {
    if (await this.isExternalConversation(conversationId)) return NEUTRAL_EXTERNAL_USER_LABEL;
    return this.deps.settingsRepo
      ? ((await this.deps.settingsRepo.get(USER_DISPLAY_NAME_KEY))?.trim() || '搭档')
      : '搭档';
  }

  /** 在场成员名册：name 映射注入，speak 决策时免费在场（去 otterId，speak 改用名字）
   * senderId 透传——飞书非搭档触发时追加访客提示，海獭知道「当前说话者不是我的搭档」 */
  async buildRoster(conversationId: string, senderId?: string): Promise<string> {
    const participants = await this.deps.conversationRepo.getActiveParticipants(conversationId);
    const lines = await Promise.all(participants.map(async p => {
      const otter = await this.deps.queryOtter.getById(p.otterId);
      return `- ${otter?.name ?? p.otterId}`;
    }));
    // 外部接入触发（senderId = `external:<actorId>`）不注入搭档显示名——
    // 名册是每 hop 都会进 user message 的注入面，泄漏名字/暗示“搭档在场”就等同上一条的口子。
    // （复核补）：senderId 前缀只覆盖外部事件触发；搭档本人从 web 在
    // kind=external 对话里发言时 sender 是 'user'，同样不得注入搭档显示名。
    const external = isExternalSenderId(senderId) || await this.isExternalConversation(conversationId);
    if (external) {
      lines.push("- 外部用户（传 'user' 即结束本轮并交回行动权）");
      return `## 在场成员\n${lines.join('\n')}`;
    }
    const partnerLabel = await this.resolvePartnerLabel(conversationId);
    lines.push(`- ${partnerLabel}（传 'user' 即交还行动权给搭档）`);
    // 静态绑定后，非搭档的飞书发言者（访客）触发时明示身份——
    // 避免海獭把「当前说话的人」误当成搭档（动态推断时代的旧病）
    // 渠道标注按 senderId 形态判定（微信 ilink ID 带 @im.wechat 后缀）——
    // 原硬编码「飞书 open_id」在微信访客触发时误导海獭脑补成飞书账号
    if (senderId && this.deps.partnerResolver?.configured && !this.deps.partnerResolver.isPartner(senderId)) {
      const channelLabel = senderId.includes('@im.wechat') ? '微信' : '飞书';
      lines.push('');
      lines.push(`## 当前说话者\n非我的搭档（访客，${channelLabel} ID: ${senderId}）；我的搭档是 ${partnerLabel}`);
    }
    return `## 在场成员\n${lines.join('\n')}`;
  }

  /** 构建闲置小獭预警信息 */
  /** 构建闲置小獭预警信息（新口径：发言 seq 差 + 时间护栏 + 只对非 big 小獭告警）。
   *
   * 与旧版（turn 刻度）的三点差异：
   * 1. 语义换轨：闲置 = 「距该小獭上次发言以来对话又推进了 K 条发言」（entries 全类型计数）
   *    ——turn 退役后 seq 差是对话推进的唯一稳定刻度；
   * 2. 活跃信号 = speak（发言），不再用「被唤醒」：大獭刚 yield 完石子即被误报「闲置 54 轮」
   *    的乌龙不再发生；刚入场未发言的小獭按「入群后对话发言数」计，不误伤；
   * 3. 时间护栏：seq 差超阈值但 2h 内被唤醒过的小獭不告警（高频干活中），
   *    防止刚被唤醒干活的小獭因尚未发言被误报（搭档 09-18 拍板）。
   *    注：speak 时间本身不参护栏（小獭发言后又有 K 条发言才会计入差值，语义自洽）。
   *
   * 分发对象：仅 big——解散权限专属。旧版对所有被唤醒目标注入（含小獭），
   * 乌龙现场：小獭认真讨论是否解散大獭。注入点不变（buildMessageWithContext），
   * 靠本处 receiver 过滤保证只对 big 生效。 */
  async buildIdleOttersWarning(
    conversationId: string,
    currentOtterId: string,
  ): Promise<string | null> {
    // 预警只发给有解散权的大獭：非 big 直接短路
    const currentOtter = await this.deps.queryOtter.getById(currentOtterId);
    if (!currentOtter || currentOtter.type !== 'big') return null;

    // 新口径数据源（未注入时降级为无预警——增强功能，不阻断主流程）
    const stats = this.deps.idleStatsRepo;
    if (!stats) return null;

    const { seqThreshold, graceHours } = await this.readIdleThresholds();

    const maxSeq = await stats.getMaxEntrySeq(conversationId);
    if (maxSeq === 0) return null; // 对话无任何 entry（异常边界）

    const [participants, lastSpeak, lastInvoke] = await Promise.all([
      this.deps.conversationRepo.getActiveParticipants(conversationId),
      stats.getLastSpeakBySender(conversationId),
      stats.getLastInvokeStartedAtByOtter(conversationId),
    ]);

    // 批量预取 otter（type 过滤 + 名字映射）
    const otterNames = new Map<string, string>();
    const otterTypes = new Map<string, string>();
    await Promise.all(participants.map(async p => {
      const otter = await this.deps.queryOtter.getById(p.otterId);
      if (otter) {
        otterNames.set(p.otterId, otter.name);
        otterTypes.set(p.otterId, otter.type);
      }
    }));

    const now = Date.now();
    const GRACE_MS = graceHours * 3600_000;
    const idleOtters: Array<{ name: string; speakGap: number; lastSeen: string }> = [];

    for (const p of participants) {
      if (p.otterId === currentOtterId) continue;
      if (otterTypes.get(p.otterId) === 'big') continue; // 大獭互相不告警（解散对象只有小獭）
      const name = otterNames.get(p.otterId);
      if (!name) continue; // otter 记录缺失（异常边界）
      // 护栏数据源扩为 max(最后被唤醒, 入场时间)——新入场未被唤醒的小獭
      // 在入场 2h 内不告警（刚进场还没派上活不是闲置）；超 2h 仍未被唤醒也未发言则
      // 报闲置是正确语义（真闲置）。
      // 格式契约：下方 max 取自字典序比较，依赖两源同为 JS ISO UTC
      // （含 Z、同长度）——invokes.startedAt（send-entry toISOString）与
      // participant.createdAt（manage-participant join toISOString）当前均满足。
      // 若未来任一写入方改格式（如 SQLite datetime('now') 无时区），须改为
      // 先 Date.parse 再比毫秒——字典序对混合格式会静默错序。
      const guardSince = [lastInvoke.get(p.otterId), p.createdAt]
        .filter((t): t is string => !!t)
        .reduce((a, b) => (a > b ? a : b), '');
      const hit = this.evaluateIdleParticipant(p.otterId, { maxSeq, lastSpeak, lastInvoke, guardSince, seqThreshold, graceMs: GRACE_MS, now });
      if (hit) idleOtters.push({ name, ...hit });
    }

    if (idleOtters.length === 0) return null;

    const warnings = idleOtters.map(o =>
      `${o.name}（距上次发言已隔 ${o.speakGap} 条消息，最近活动 ${o.lastSeen}）`
    ).join('、');

    return `系统提示：现场有小獭（${warnings}）已长时间未参与，你评估下是否顺手解散。`;
  }

  /** 单只小獭闲置判定（纯函数风格，无副作用）。
 *  返回 null = 不闲置/不告警；返回 { speakGap, lastSeen } = 告警。
 *  发言 seq 差：该小獭最后一条 speak 之后对话又新增的发言数（全类型计数；
 *  未发言过的小獭 seq 记 0，差值 = 入群以来对话总发言推进，不误伤刚入场）。
 *  时间护栏：2h 内被唤醒过（invokes.started_at，JS ISO UTC 直比）不告警（搭档 09-18 拍板）；
 *  speak 时间不参护栏（小獭发言后又有 K 条发言才会计入差值，语义自洽）。 */
  private evaluateIdleParticipant(otterId: string, ctx: {
    maxSeq: number;
    lastSpeak: Map<string, { seq: number; createdAt: string }>;
    lastInvoke: Map<string, string>;
    /** 护栏起点：max(最后被唤醒, 入场时间)——空串表示两者皆无（异常边界，护栏不生效） */
    guardSince: string;
    seqThreshold: number;
    graceMs: number;
    now: number;
  }): { speakGap: number; lastSeen: string } | null {
    const lastSpeakSeq = ctx.lastSpeak.get(otterId)?.seq ?? 0;
    const speakGap = ctx.maxSeq - lastSpeakSeq;
    if (speakGap <= ctx.seqThreshold) return null;

    if (ctx.guardSince) {
      // invokes.startedAt / participant.createdAt 均为 JS ISO UTC（含 Z）——Date.parse 直比
      const guardMs = Date.parse(ctx.guardSince);
      if (!Number.isNaN(guardMs) && ctx.now - guardMs < ctx.graceMs) return null;
    }

    return { speakGap, lastSeen: ctx.guardSince || '从未被唤醒且无入场记录' };
  }

  /** 闲置阈值读取——otter_idle_threshold（seq 差，默认 30）+ otter_idle_grace_hours（小时，默认 2）。
 *  旧键 otter_idle_threshold 语义自本特性起由「轮数」换轨为「发言 seq 差」（turn 退役）。 */
  private async readIdleThresholds(): Promise<{ seqThreshold: number; graceHours: number }> {
    let seqThreshold = 30;
    let graceHours = 2;
    if (this.deps.settingsRepo) {
      const rawSeq = (await this.deps.settingsRepo.get('otter_idle_threshold'))?.trim();
      if (rawSeq) {
        const parsed = parseInt(rawSeq, 10);
        seqThreshold = isNaN(parsed) ? 30 : parsed;
      }
      const rawGrace = (await this.deps.settingsRepo.get('otter_idle_grace_hours'))?.trim();
      if (rawGrace) {
        const parsedGrace = parseFloat(rawGrace);
        graceHours = isNaN(parsedGrace) ? 2 : parsedGrace;
      }
    }
    return { seqThreshold, graceHours };
  }

  /** 组装派发上下文：名册 + 单一时间序发言流（历史未读 + 触发消息流末尾）。
   * 搭档拍板方案 A：删「## 当前任务」叙事段——一切皆发言（聊天室模型），
   *  触发发言并入流末尾（最新=天然焦点），消除「记录 vs 工单」两顶帽子的叙事割裂。
   * 首部注入分钟级当前时间。原分钟级时间戳在 system prompt 身份段（每 invoke
   * 重建即变，打断前缀缓存）；改为：system prompt 日粒度锚点（identity-builder）+ 本处
   * 消息首部分钟级新鲜时间。本段随 user message 持久化、位于历史末尾，不占缓存前缀。
   * 返回 batchMaxSeq（本批未读最大 seq），启动成功后推进游标。
   * @param excludeMessageIds 恢复侧 steer 去重：已消化的 msg id 从未读注入剔除 */
  // eslint-disable-next-line max-params, complexity -- excludeMessageIds 参数 + batchMaxSeq 计算
  async buildMessageWithContext(
    conversationId: string,
    otterId: string,
    userMessageContent: string,
    senderId: string,
    roster: string,
    excludeMessageIds?: Set<string>,
    triggerMessageId?: string,
  ): Promise<{ message: string; batchMaxSeq: number; deliveredEntryIds: string[] }> {
    // 闲置小獭预警（增强功能，失败不影响主流程）
    // 必须在早返回路径之前计算，否则无未读消息时预警会被跳过
    const idleWarning = await this.buildIdleOttersWarning(conversationId, otterId).catch(() => null); /* 预警失败不影响主流程 */

    // 分钟级当前时间（Asia/Shanghai）——补偿 system prompt 日粒度锚点的新鲜度损失。
    // 分钟级=每轮变化，按「有变化的才注入」原则合规，每轮注入。
    const now = new Date();
    const timeAnchor = now.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    // 方案 B：注入行时间戳（月日时分，Asia/Shanghai）——历史消息带时间语义，
    // LLM 可区分「搭档刚说的」与「很久以前说的」（事故：86 分钟前旧话被当新授权）。
    const fmtTime = (iso?: string | null): string => {
      const t = iso == null ? now : new Date(iso);
      // 解析异常不得伪装成当前时间（历史行会变成「历史 · 当前时间」的误导形态）
      if (Number.isNaN(t.getTime())) return '时间未知';
      return t.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    };
    // 方案 B：注入区解读规范——历史行（含重启恢复/历史收缩路径的重放）不得作为新授权/新裁决依据。
    const historyNote = '> 注：标注「历史」的行是本轮之前的消息（重启恢复/历史收缩路径可能重放），括号内为发言时间；旧消息不得作为新授权/新裁决依据。';

    // 彻底切换：未读注入读 entries（user/system/speak），messages 停写后旧数据源只会读到空集
    const unreadAll = this.deps.entryRepo
      ? await this.deps.entryRepo.getUnreadEntries(conversationId, otterId)
      : [];
    // 触发消息 senderName 快照——从未读全集反查（入排除集前必在集内；
    // retry/resume 路径 id 非 entry id 时自然 miss，降级无快照标签）
    const triggerSenderName = (triggerMessageId ? unreadAll.find(m => m.id === triggerMessageId)?.senderName : undefined) ?? null;
    // 恢复侧 steer 去重——已消化的 entry id 剔除
    const filtered = excludeMessageIds ? unreadAll.filter(m => !excludeMessageIds.has(m.id)) : unreadAll;
    // 记录本批未读最大 seq（启动成功后推进游标；entries 序号）
    // 空批语义修正——filtered 空集（典型：触发消息是唯一未读、被 triggerMessageId
    // 去重后为空，1:1 安静轮次必然命中）时 batchMaxSeq 取对话当前 max(seq) 而非 0。
    // 旧口径 batchMaxSeq=0 是「无新读」哨兵，却被 pushCursorOnStartup 当合法 seq 写入游标
    // （pi-session-factory 只挡 undefined 不挡 0、updateLastReadSeq 无单调性校验），
    // 下一轮 getUnreadEntries 按 seq>0 把全历史当未读注入（10-13 三起同型爆窗：121K/75K/304K 字符）。
    // 触发消息此刻已被消费（以 userMessageContent 形态在发言流末尾），游标本就该越过它；
    // 触发消息非 entry（retry/resume 路径）时 getMaxEntrySeq 等价「读到最新」，同样正确。
    // 取 max(filtered, unreadAll) 双保险：excludeMessageIds 剔除的可能不止触发消息。
    // idleStatsRepo 缺失时降级为 0 且打 warn——
    // 根治层失效的静默降级是观测盲区（本次事故全靠推断定位），显式日志让降级可见。
    const idleMaxSeq = this.deps.idleStatsRepo?.getMaxEntrySeq
      ? await this.deps.idleStatsRepo.getMaxEntrySeq(conversationId)
      : (this.deps.logger.warn('[cursor-guard] idleStatsRepo 缺失，空批兜底退化为 0（仅剩 SQL 闸单层防线）', { conversationId, otterId }), 0);
    const batchMaxSeq = filtered.length > 0
      ? Math.max(...filtered.map(m => m.sequenceNum))
      : Math.max(
          unreadAll.length > 0 ? Math.max(...unreadAll.map(m => m.sequenceNum)) : 0,
          idleMaxSeq,
        );
    // 名册 delta 注入——内容未变（同对话同獭）时不重复拼接，仅首轮/变更时注入
    const rosterSegment = this.consumeRosterSegment(conversationId, otterId, roster);

    // partnerLabel/staticResolver 计算上移（原在非空分支）——
    // 触发消息标签两条 return 路径都要用；纯读无副作用，时机前移逻辑等价
    const partnerLabel = await this.resolvePartnerLabel(conversationId);
    const resolver = this.deps.partnerResolver;
    // 三元式收窄（staticResolver 非 undefined ⟹ resolver 非空，回调内自动收窄）
    const staticResolver = resolver?.configured ? resolver : undefined;
    // 触发消息标签与历史渲染同款规则（resolveUserEntryLabel 不用 names，无需 resolveSenderNames）
    const triggerLabel = this.resolveUserEntryLabel(
      { senderName: triggerSenderName }, senderId, senderId, partnerLabel, staticResolver,
    );

    // 触发消息时间戳 + 重放标记。触发消息若为已消费旧消息的重放（不在本轮
    // 未读批、却是真实 entry），必须带「历史」标记并用其真实 createdAt，而非本轮时刻 fmtTime()——
    // 否则 30 分钟前的旧话会被 LLM 当「刚发的新消息」当新指令处理（与 同型）。
    // 非 entry 触发（retry/resume 传 invokeId，getEntryById 为 null）保持原新鲜呈现。
    const { createdAt: triggerCreatedAt, isReplay: triggerIsReplay } = await this.resolveTriggerPresentation(unreadAll, triggerMessageId);
    const triggerTimeStr = triggerIsReplay ? `历史 · ${fmtTime(triggerCreatedAt)}` : fmtTime(triggerCreatedAt);

    if (filtered.length === 0) {
      const result = `${rosterSegment}## 当前时间\n- ${timeAnchor}（Asia/Shanghai）\n\n## 对话历史（你上次发言后的消息）\n${historyNote}\n[${triggerLabel}]（${triggerTimeStr}）${userMessageContent}${idleWarning ? `\n\n${idleWarning}` : ''}`;
      return { message: result, batchMaxSeq, deliveredEntryIds: [] };
    }
    const names = await this.resolveSenderNames(filtered);
    // user 消息优先用持久化快照名（飞书群聊多人识别）。
    // 搭档判定改静态——partnerLabel 只属于配置锚定的搭档（含 Web 'user'），
    //  非搭档即使触发本次派发也不再显示 partnerLabel（动态推断时代的冒名旧病）。
    // 降级：未配置 partnerOpenId 时回退 行为（当前 sender 无快照→partnerLabel）
    // resolver/staticResolver 已上移（触发消息标签共用）；formatEntry 消费同名变量
    const formatEntry = (m: typeof filtered[number]): string => {
      const label = this.resolveUnreadSenderLabel(m, senderId, partnerLabel, staticResolver, names);
      const text = stripHtmlCardsOnly(m.body ?? '');
      return `[${label}]（历史 · ${m.createdAt == null ? '时间未知' : fmtTime(m.createdAt)}）${text}${this.appendUnreadAttachmentLine(m.attachments as AttachmentRef[] | undefined)}`;
    };
    const rendered = filtered.map(m => ({ item: m, body: stripHtmlCardsOnly(m.body ?? ''), line: formatEntry(m) }));

    // 触发消息带发送者标签（triggerLabel 已在前置段计算）——
    // 原本读批剔除后裸文追加，一问一答流（窗口唯一消息即触发消息）称呼不进海獭视野
    const result = `${rosterSegment}## 当前时间\n- ${timeAnchor}（Asia/Shanghai）\n\n## 对话历史（你上次发言后的消息）\n${historyNote}\n${rendered.map(r => r.line).join('\n')}\n\n[${triggerLabel}]（${triggerTimeStr}）${userMessageContent}${idleWarning ? `\n\n${idleWarning}` : ''}`;
    return { message: result, batchMaxSeq, deliveredEntryIds: collectDeliveredReceiptIds(rendered, otterId, result) };
  }

  /** 触发消息「新鲜 vs 重放」判定 + 真实 createdAt。
   *  重放 = 真实 entry 但不在本轮未读批（已被消费、派发链后续 hop 重复以同一 messageId 点火）。
   *  双信号判定（unreadAll 命中 + getEntryById），非时间阈值启发式。 */
  private async resolveTriggerPresentation(
    unreadAll: Array<{ id: string; createdAt?: string | null }>,
    triggerMessageId?: string,
  ): Promise<{ createdAt: string | null; isReplay: boolean }> {
    if (!triggerMessageId) return { createdAt: null, isReplay: false };
    const inUnread = unreadAll.find(m => m.id === triggerMessageId);
    if (inUnread) return { createdAt: inUnread.createdAt ?? null, isReplay: false };
    if (this.deps.entryRepo?.getEntryById) {
      const entry = await this.deps.entryRepo.getEntryById(triggerMessageId);
      if (entry) return { createdAt: entry.createdAt ?? null, isReplay: true };
    }
    return { createdAt: null, isReplay: false };
  }

  /** buildPendingPreview 已退役（台账退役后数据源不存在） */

  /** 多模态：未读历史统一文本投影（不按目标獭分叉——last_read 保证未读皆近，
   *  历史图"知道是什么"即可；分叉只发生在当前任务消息的真图注入） */
  private appendUnreadAttachmentLine(attachments?: AttachmentRef[]): string {
    const projection = projectAttachments(attachments ?? []);
    return projection ? `\n${projection}` : "";
  }

  /** 未读条目发送者标签（system/otter/user 三态；user 走 partner 静态绑定 + 快照名降级） */
  private resolveUnreadSenderLabel(
    m: { senderType: string | null; senderId: string | null; senderName?: string | null; entryType: string },
    senderId: string,
    partnerLabel: string,
    staticResolver: { isPartner: (id: string) => boolean } | undefined,
    names: Map<string, string>,
  ): string {
    const entrySenderId = m.senderId ?? '';
    if (m.senderType === 'system' || m.entryType === 'system') return '系统';
    if (m.senderType === 'user' || m.entryType === 'user') {
      return this.resolveUserEntryLabel(m, entrySenderId, senderId, partnerLabel, staticResolver);
    }
    return names.get(entrySenderId) ?? entrySenderId;
  }

  /** user 条目标签：静态绑定（搭档/访客快照名/裸 ID）或未配置降级（行为）。
   * 搭档标签带自报快照名——partnerLabel（默认「搭档」/全局设置）
   *  是配置层的泛称，快照名是用户自报的真名；有快照优先真名，无则回退 partnerLabel 不变 */
  private resolveUserEntryLabel(
    m: { senderName?: string | null },
    entrySenderId: string,
    senderId: string,
    partnerLabel: string,
    staticResolver: { isPartner: (id: string) => boolean } | undefined,
  ): string {
    // 外部发送者必须先于 resolver 判定中性化——未配置 partnerOpenId 时下面的
    // 降级分支会把它当「当前 sender」回退成 partnerLabel（实证：外部 trigger 渲染成搭档真名）。
    if (isExternalSenderId(entrySenderId)) return externalSenderLabel(entrySenderId, m.senderName);
    if (staticResolver) {
      if (staticResolver.isPartner(entrySenderId)) {
        const sn = m.senderName?.trim();
        return sn ? `${partnerLabel}(${sn})` : partnerLabel; // 真交付：自报称呼进海獭视野，泛称不变
      }
      return m.senderName?.trim() || entrySenderId;  // 访客：快照名，无则裸 ID 不冒充
    }
    // 降级（未配置 partnerOpenId）：维持 行为——当前 sender 无快照 → partnerLabel，
    // 其他人无快照 → 裸 ID（不冒充搭档）
    return m.senderName?.trim() || (entrySenderId === senderId ? partnerLabel : entrySenderId);
  }

  private async resolveSenderNames(messages: Array<{ senderType: string | null; senderId: string | null }>): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const otterSenderIds = [...new Set(messages.filter(m => (m.senderType ?? "") === "otter").map(m => m.senderId ?? ""))];
    await Promise.all(otterSenderIds.map(async id => {
      const otter = await this.deps.queryOtter.getById(id);
      if (otter) names.set(id, otter.name);
    }));
    return names;
  }

  // markBatchRead 已删除——游标推进上移到启动成功回调（pi-session-factory）
  // 原方法职责：invoke 完成后推进 lastReadSeq + lastActiveTurnNumber
  // 新语义：prompt 启动成功即推进（推进到启动时读到的最新 seq），启动失败不推进
}
