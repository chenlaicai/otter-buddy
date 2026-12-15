/**
 * SendEntry - 条目发送与 invoke 生命周期管理（彻底切换）
 *
 * 切换后唯一时间线真相源：
 * - entries 表 = 时间线唯一数据源（user/speak/system/invoke_start/invoke_end/yield）
 * - invokes 表 = invoke 生命周期唯一状态机
 * - invoke_events 表 = 流式过程唯一存储
 * - messages 表停写 UI 消息（memory/FTS/飞书依赖后续迁移，本轮不管）
 *
 * user 消息目标解析（路由点火前置依赖）已从 SendMessage 搬到 resolveSendTargets。
 */

import { DomainError } from "@entities/errors";
import type {
  Entry,
  EntrySource,
  EntryMetadata,
} from "@entities/conversation/entry";
import type {
  Invoke,
  InvokeEvent,
  InvokeEventType,
} from "@entities/conversation/invoke";
import type { EntryRepository, RoomYieldFence, RoomYieldReceipt, SuccessfulInvokeEnd } from "./entry-repository";
import { isRoomInvoke, roomYieldKey } from "@entities/conversation/execution-mode";
import { assertExternalYieldAllowed } from "./yield-assignment";
import type { ExactInvokeOwnership, InvokeRepository } from "./invoke-repository";
import type { OtterRepository } from "@usecases/otter/otter-repository";
import type { ConversationRepository } from "./conversation-repository";
import type { Logger } from "@usecases/ports/logger";
import { resolveSpeakerName } from "./speaker-resolver";
import { resolveTargetsForSend, type ResolveTargetsDeps } from "./resolve-send-targets";
import { triggerUnfurlPrefetch } from "./send-entry-unfurl-scan";

/** 用户发送条目输入 */
export interface SendUserEntryInput {
  conversationId: string;
  senderId: string;
  body: string;
  /** 空 = 默认派发解析；显式 = @点名/卡片路由 */
  talkingStonePassedTo?: string[];
  source?: EntrySource;
  metadata?: EntryMetadata | null;
  attachmentIds?: string[];
  /** 飞书群聊多人识别的发送者显示名快照（存 metadata.senderDisplayName） */
  senderDisplayName?: string | null;
  /** 注入方式（目标 running 时）——落 metadata.injectionMode，
   *  signal-router running 分支消费（steer=打断默认/followUp=排队） */
  injectionMode?: "steer" | "followUp";
}

/** 创建 invoke 输入 */
export interface CreateInvokeInput {
  conversationId: string;
  otterId: string;
  triggerEntryId?: string;
  exactOwnership?: ExactInvokeOwnership;
  onExactStartFailed?: () => void;
  /** 创建即携带的 metadata（traceId/trigger 证据——工作账本归属的数据底座）。
   *  可选：旧调用点不传时行为不变（metadata=null，与现状等价）。 */
  metadata?: Record<string, unknown> | null;
}

/** 创建 speak 条目输入 */
export interface CreateSpeakEntryInput {
  conversationId: string;
  /** 可缺省（牌局托管应答等无 invoke 场景——落 null，FK 约束由 ?? null 守住） */
  invokeId?: string;
  otterId: string;
  body: string;
  /** 可选元数据（如 cardSchemaVersion） */
  metadata?: Record<string, unknown>;
}

/** 创建 yield 条目输入 */
export interface CreateYieldEntryInput {
  conversationId: string;
  invokeId: string;
  otterId: string;
  speakEntryId: string;
  yieldTargets: string[];
  assignmentRole?: "reviewer"; // 本次派工角色，随 yield entry 传给下一 invoke
  yieldMode?: "interrupt"; // 投递方式：interrupt=标急打断（缺省 queue 排队），随 entry metadata 传给链引擎
  yieldReason?: string; // interrupt 时的打断理由（链引擎 steer 注入文本用）
}

/** 创建 invoke_end 条目输入 */
export interface CreateInvokeEndEntryInput {
  conversationId: string;
  invokeId: string;
  otterId: string;
  status: "completed" | "failed" | "aborted";
  body?: string;
}

/** 创建系统条目输入 */
export interface CreateSystemEntryInput {
  conversationId: string;
  body: string;
  /** 收尾批2：scheduler 内部信号——yieldTargets 即信号目标（原 messages.talkingStonePassedTo）。
   *  仅 scheduler 生产者使用；无目标的居中系统条目不传 */
  yieldTargets?: string[];
  senderName?: string;
}

/** invoke 结果 */
export interface InvokeResult {
  invoke: Invoke;
  invokeStartEntry: Entry;
}

/** speak 条目结果 */
export interface SpeakEntryResult {
  entry: Entry;
}

/** yield 条目结果 */
export interface YieldEntryResult {
  yieldEntry: Entry;
  invokeEndEntry: Entry;
  invoke: Invoke;
  /** 房间执行权已随本次交棒移交——yield 须保持终结语义（让出发言权的獭不得继续生成） */
  roomHandover: boolean;
}

function makeInvokeEndEntry(input: CreateInvokeEndEntryInput, otterName: string, now: string): Entry {
  const { conversationId, invokeId, status } = input;
  const verb = status === "failed" ? "行动失败" : status === "aborted" ? "被中断" : "先休息一下～";
  // entries.status 不是 invoke 终态；从 metadata 恢复失败/中断条目的重试按钮。
  const metadata: Record<string, unknown> = {
    ...(status !== "completed" && { invokeStatus: status }),
  };
  return {
    id: crypto.randomUUID(), conversationId, sequenceNum: 0, entryType: "invoke_end",
    senderType: null, senderId: null, body: input.body || `🦦 ${otterName}${verb}`, invokeId,
    yieldTargets: null, status: "completed", source: null,
    metadata: Object.keys(metadata).length ? metadata : null,
    senderName: otterName, contextTokens: null, contextTokensMax: null, createdAt: now, completedAt: now,
  };
}

export class SendEntry {
  constructor(
    private readonly entryRepo: EntryRepository,
    private readonly invokeRepo: InvokeRepository,
    private readonly otterRepo: OtterRepository,
    private readonly conversationRepo: ConversationRepository,
    /** 彻底切换：logger + 目标解析依赖（未注入 resolveDeps 时 sendUserEntry
     *  不解析目标，由入口预解析；logger 独立成字段以保持构造 ≤5 参）
     * ：onEntryProjectionEnqueued —— 源事务已保存投递凭据后弱触发 worker。
     * unfurlPrefetch（可选）——裸 URL 独占行 → 后台抓取落库。
     *  两个钩子均为非阻断语义：失败仅 warn，持久 pending 由启动与巡检兜底。 */
    private readonly aux: {
      logger: Logger;
      acceptRoomYield?: (fence: RoomYieldFence) => Promise<RoomYieldReceipt>;
      recordRoomProgress?: (input: { invokeId: string; entryId: string; text: string }) => Promise<void>;
      resolveDeps?: ResolveTargetsDeps;
      onEntryProjectionEnqueued?: (entryId: string) => void;
      unfurlPrefetch?: (urls: string[]) => void;
    },
  ) {
    this.logger = aux.logger;
    this.onEntryProjectionEnqueued = aux.onEntryProjectionEnqueued;
    this.unfurlPrefetch = aux.unfurlPrefetch;
  }

  private readonly logger: Logger;
  private readonly onEntryProjectionEnqueued?: (entryId: string) => void;
  private readonly unfurlPrefetch?: (urls: string[]) => void;

  private triggerEntryProjection(entryId: string): void {
    try {
      this.onEntryProjectionEnqueued?.(entryId);
    } catch (err) {
      this.logger.warn("Failed to trigger entry projection worker (non-fatal)", {
        entryId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 用户发送条目（立即 completed）。
   * 彻底切换：user 消息唯一落点（messages 表不再写入）。
   * 未预解析目标时在此解析（默认派发 / @提及），路由点火方消费返回的 talkingStonePassedTo。
   */
  async sendUserEntry(input: SendUserEntryInput): Promise<{ entry: Entry; talkingStonePassedTo: string[]; mentionFeedback?: string }> {
    /** 目标解析：显式目标直用；空则走默认派发链（resolveDeps 未注入时空数组——入口必须预解析） */
    const { talkingStonePassedTo, mentionFeedback } = await resolveTargetsForSend(this.aux, this.logger, input);

    const now = new Date().toISOString();
    const entry: Entry = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      sequenceNum: 0, // 原子分配（createEntryAtomic 忽略入参）
      entryType: "user",
      senderType: "user",
      senderId: input.senderId,
      body: input.body,
      invokeId: null,
      /** 补漏：user entry 的发言石目标 = 点火依据（信号路由读此字段） */
      yieldTargets: talkingStonePassedTo,
      status: "completed",
      source: input.source ?? "web",
      // 注入方式落 metadata（与 senderDisplayName 合并——两者可同时存在）
      metadata: this.buildUserEntryMetadata(input),
      senderName: input.senderDisplayName?.trim() ?? "",
      contextTokens: null,
      contextTokensMax: null,
      createdAt: now,
      completedAt: now,
    };

    const created = await this.createUserEntryWithAttachments(entry, input);

    // 预抓取钩子（非阻断——发送路径不等待网络）。URL 扫描规则
    // 与前端 bare-url 插件同一口径：行内（含行首）裸 http/https URL，独占一段
    // （```html-card 围栏体内的链接由卡片自身渲染，不算裸链不触发预抓取）。
    if (input.source !== 'external') this.triggerUnfurlPrefetch(input.body);

    this.logger.info('User entry sent', {
      conversationId: input.conversationId,
      entryId: created.id,
      senderId: input.senderId,
      bodyLength: input.body.length,
      talkingStonePassedTo,
    });

    this.triggerEntryProjection(created.id);

    return { entry: created, talkingStonePassedTo, mentionFeedback };
  }

  private async createUserEntryWithAttachments(entry: Entry, input: SendUserEntryInput): Promise<Entry> {
    const attachmentIds = input.attachmentIds ?? [];
    // IM text should still reach the conversation if the attachment binding fails.
    // No such fallback for Web, where the user must be able to retry the whole send.
    const allowAttachmentBindingFailure = !!input.body.trim() && attachmentIds.length > 0
      && (input.source === "feishu" || input.source === "weixin");
    const created = await this.entryRepo.createEntryAtomic(entry, {
      attachmentIds,
      ...(allowAttachmentBindingFailure ? { allowAttachmentBindingFailure: true } : {}),
    });
    if (allowAttachmentBindingFailure && !created.attachments?.length) {
      this.logger.warn("IM entry saved without attachments after binding failure", { entryId: created.id, source: input.source });
    }
    return created;
  }

  /** 预抓取触发——裸 URL 扫描（纯函数）+ 非阻断分发。
   *  扫描口径与前端 bare-url 插件一致：行内（含行首）http/https URL 独占一段才算裸链
   *  （围栏体内的链接由卡片自身渲染）。异常仅 warn——预抓取永不阻断发送路径。 */
  private triggerUnfurlPrefetch(body: string): void {
    triggerUnfurlPrefetch(body, this.unfurlPrefetch, this.logger);
  }

  /** 组装 user entry metadata：显式 metadata / senderDisplayName / injectionMode 三者合并（可同存） */
  private buildUserEntryMetadata(input: SendUserEntryInput): EntryMetadata | null {
    const displayName = input.senderDisplayName?.trim();
    const base: EntryMetadata | null = input.metadata
      ?? (displayName ? { senderDisplayName: displayName } as EntryMetadata : null);
    if (!input.injectionMode) return base;
    return { ...(base ?? {}), injectionMode: input.injectionMode };
  }

  async createInvoke(input: CreateInvokeInput): Promise<InvokeResult> {
    const otter = await this.otterRepo.getById(input.otterId);
    if (!otter) {
      throw new DomainError(`createInvoke: otterId 不存在: ${input.otterId}`, "not_found");
    }

    const now = new Date().toISOString(); const metadata = input.metadata ?? null;
    const invoke: Invoke = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      otterId: input.otterId,
      status: "running",
      triggerEntryId: input.triggerEntryId ?? null,
      talkingStonePassedTo: null,
      startedAt: now,
      endedAt: null,
      toolCallCount: 0,
      tokenUsageInput: null, tokenUsageOutput: null, tokenUsageCacheRead: null, tokenUsageCacheWrite: null,
      ctxWindowUsed: null,
      pid: process.pid, metadata,
    };
    const exact = input.exactOwnership;
    if (exact) {
      if (!this.invokeRepo.createExactRecoveryInvoke || !this.invokeRepo.failExactInvokeStart) throw Error('Exact invoke registration unavailable');
      await this.invokeRepo.createExactRecoveryInvoke(invoke, exact);
    } else await this.invokeRepo.createInvoke(invoke);
    const invokeStartEntry: Entry = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      sequenceNum: 0,
      entryType: "invoke_start",
      senderType: null,
      senderId: null,
      body: `🦦 ${otter.name}开始行动～`,
      invokeId: invoke.id,
      yieldTargets: null,
      status: "completed",
      source: null,
      metadata: null,
      senderName: otter.name,
      contextTokens: null,
      contextTokensMax: null,
      createdAt: now,
      completedAt: now,
    };

    const createdEntry = await this.entryRepo.createEntryAtomic(invokeStartEntry).catch(async (error: unknown) => {
      if (!exact) throw error;
      try {
        await this.invokeRepo.failExactInvokeStart!(invoke.id, exact, new Date().toISOString());
      } catch (settlementError) {
        throw new AggregateError([error, settlementError], 'Could not settle an exact invoke whose start entry failed', { cause: settlementError });
      } finally {
        input.onExactStartFailed?.();
      }
      throw error;
    });

    this.logger.info('Invoke created', { invokeId: invoke.id, otterId: input.otterId, conversationId: input.conversationId });

    return { invoke, invokeStartEntry: createdEntry };
  }

  /** 创建 speak 条目（speak 工具调用时——獭气泡唯一来源） */
  async createSpeakEntry(input: CreateSpeakEntryInput): Promise<SpeakEntryResult> {
    const otter = await this.otterRepo.getById(input.otterId);
    if (!otter) {
      throw new DomainError(`createSpeakEntry: otterId 不存在: ${input.otterId}`, "not_found");
    }

    const now = new Date().toISOString();
    const sourceInvoke = input.invokeId ? await this.invokeRepo.getInvokeById(input.invokeId) : null;
    const external = sourceInvoke?.metadata?.externalProfile === 'restricted';

    const entry: Entry = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      sequenceNum: 0,
      entryType: "speak",
      senderType: "otter",
      senderId: input.otterId,
      body: input.body,
      invokeId: input.invokeId ?? null,
      yieldTargets: null,
      status: "completed",
      source: external ? 'external' : null,
      metadata: input.metadata ?? null,
      senderName: resolveSpeakerName("otter", input.otterId, otter.name) ?? otter.name,
      contextTokens: null,
      contextTokensMax: null,
      createdAt: now,
      completedAt: now,
    };

    const created = await this.entryRepo.createEntryAtomic(entry);

    // 预抓取钩子（非阻断）——user/speak 共用同一扫描口径
    if (!external) this.triggerUnfurlPrefetch(input.body);

    this.logger.info('Speak entry created', {
      entryId: created.id,
      invokeId: input.invokeId,
      otterId: input.otterId,
    });

    this.triggerEntryProjection(created.id);
    await this.recordRoomSpeakProgress(sourceInvoke, created.id, input.body);

    return { entry: created };
  }

  private async recordRoomSpeakProgress(
    invoke: Awaited<ReturnType<InvokeRepository["getInvokeById"]>>,
    entryId: string,
    text: string,
  ): Promise<void> {
    if (!invoke || !isRoomInvoke(invoke) || !this.aux.recordRoomProgress) return;
    if (typeof invoke.metadata?.roomAssignmentKey !== 'string') return;
    await this.aux.recordRoomProgress({ invokeId: invoke.id, entryId, text }).catch(error => {
      this.aux.logger.warn('Room progress commit failed after the speak projection', {
        invokeId: invoke.id, entryId, error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /** 创建 yield 条目 + invoke_end 条目 + 更新 invoke 记录（yield 工具调用时）
   *  彻底切换：yield = invoke 正常完成的唯一信号（成功检测判据） */
  async createYieldEntry(input: CreateYieldEntryInput, signal?: AbortSignal, isHostAborted?: () => boolean): Promise<YieldEntryResult> {
    const otter = await this.otterRepo.getById(input.otterId);
    if (!otter) {
      throw new DomainError(`createYieldEntry: otterId 不存在: ${input.otterId}`, "not_found");
    }

    const invoke = await this.invokeRepo.getInvokeById(input.invokeId);
    if (!invoke) throw new DomainError(`createYieldEntry: invoke 不存在: ${input.invokeId}`, "not_found");
    assertExternalYieldAllowed(invoke, input.yieldTargets, input.assignmentRole);
    const now = new Date().toISOString();

    const yieldEntry: Entry = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      sequenceNum: 0,
      entryType: "yield",
      senderType: null,
      senderId: null,
      body: `→ 交给 ${input.yieldTargets.join(", ")}`,
      invokeId: input.invokeId,
      yieldTargets: input.yieldTargets,
      status: "completed",
      source: null,
      metadata: input.assignmentRole || input.yieldMode ? {
        ...(input.assignmentRole && { assignmentRole: input.assignmentRole }),
        ...(input.yieldMode && { yieldMode: input.yieldMode }),
        ...(input.yieldReason && { yieldReason: input.yieldReason }),
      } : null,
      senderName: otter.name,
      contextTokens: null,
      contextTokensMax: null,
      createdAt: now,
      completedAt: now,
    };

    const endEntry = makeInvokeEndEntry({ ...input, status: "completed" }, otter.name, now);
    const hasRoomTargets = input.yieldTargets.some(target => target !== 'user');
    // 房间 invoke 的任意交棒（含交回 user）都保持终结语义：执行权随交棒让出，
    // 让出方不得继续生成（仅房间目标走 reserve/project 事务，交回 user 走普通终态提交）。
    const roomHandover = isRoomInvoke(invoke);
    const committed = roomHandover && hasRoomTargets
      ? await this.commitRoomYield({ ...input, endEntry, yieldEntry }, signal, isHostAborted)
      : await this.commitSuccessfulEnd({ ...input, endEntry, yieldEntry }, signal, isHostAborted);
    return { yieldEntry: committed.yieldEntry!, invokeEndEntry: committed.invokeEndEntry, invoke: committed.invoke, roomHandover };
  }

  private async commitRoomYield(input: SuccessfulInvokeEnd & { yieldEntry: Entry }, signal?: AbortSignal, isHostAborted?: () => boolean) {
    const accept = this.aux.acceptRoomYield;
    if (!accept || !this.entryRepo.reserveRoomYield || !this.entryRepo.projectRoomYield) {
      throw new DomainError('房间没有可用的执行所有者；不转回旧派工。', 'validation');
    }
    if (signal?.aborted || isHostAborted?.()) throw new DomainError('本轮已中断，未授权派工。', 'validation');
    const fence = await this.entryRepo.reserveRoomYield({
      ...input, key: roomYieldKey(input.endEntry.conversationId, input.endEntry.invokeId!, input.speakEntryId),
    });
    if (!fence) throw new DomainError('本轮不能派工：来源发言已更新/终结，或成员/角色不允许。', 'validation');
    const receipt = await accept(fence);
    return this.entryRepo.projectRoomYield(fence, receipt);
  }

  private async commitSuccessfulEnd(input: SuccessfulInvokeEnd, signal?: AbortSignal, isHostAborted?: () => boolean) {
    // 宿主可先收到取消而 SDK 尚未同步。最后一次查阅已结束；检查后同步进入事务。
    if (signal?.aborted || isHostAborted?.()) throw new DomainError("本轮已中断，未提交本次终结。", "validation");
    const committed = await this.entryRepo.completeInvokeAtomic(input);
    if (!committed) throw new DomainError("当前回合不能终结：发言不属于本轮、已更新/结束/中断，或角色不允许。", "validation");
    return committed;
  }

  hasOpenCompletedContinuation(invokeId: string): boolean {
    return this.entryRepo.hasOpenCompletedContinuation(invokeId);
  }

  /** 终态和结束条目同一事务；null 表示已结束，没有新的异常可发布。 */
  async createInvokeEndEntry(input: Omit<CreateInvokeEndEntryInput, "status"> & { status: "aborted" | "failed" }, returnTargets?: string[]): Promise<Entry | null> {
    const otter = await this.otterRepo.getById(input.otterId);
    if (!otter) throw new DomainError(`createInvokeEndEntry: otterId 不存在: ${input.otterId}`, "not_found");
    const end = makeInvokeEndEntry(input, otter.name, new Date().toISOString());
    return this.entryRepo.endInvokeAbnormallyAtomic(end, input.otterId, input.status, returnTargets);
  }

  /** 创建系统条目 */
  async createSystemEntry(input: CreateSystemEntryInput): Promise<{ entry: Entry }> {
    const now = new Date().toISOString();

    const entry: Entry = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      sequenceNum: 0,
      entryType: "system",
      senderType: "system",
      senderId: "system",
      body: input.body,
      invokeId: null,
      yieldTargets: input.yieldTargets ?? null,
      status: "completed",
      source: null,
      metadata: null,
      senderName: input.senderName ?? "system",
      contextTokens: null,
      contextTokensMax: null,
      createdAt: now,
      completedAt: now,
    };

    const created = await this.entryRepo.createEntryAtomic(entry);

    this.logger.info('System entry created', {
      entryId: created.id,
      conversationId: input.conversationId,
    });

    return { entry: created };
  }

  /** 追加 invoke 事件（流式过程记录） */
  async appendInvokeEvent(
    invokeId: string,
    eventType: InvokeEventType,
    payload: Record<string, unknown>,
  ): Promise<InvokeEvent> {
    const maxSeq = await this.invokeRepo.getMaxEventSequenceNum(invokeId);
    const event: InvokeEvent = {
      id: crypto.randomUUID(),
      invokeId,
      eventType,
      payload,
      sequenceNum: maxSeq + 1,
      createdAt: new Date().toISOString(),
    };

    await this.invokeRepo.appendInvokeEvent(event);
    return event;
  }

  /** 更新 invoke 工具调用计数 */
  async incrementInvokeToolCallCount(invokeId: string): Promise<void> {
    const invoke = await this.invokeRepo.getInvokeById(invokeId);
    if (!invoke) return;
    await this.invokeRepo.updateInvokeToolCallCount(invokeId, invoke.toolCallCount + 1);
  }

  /** 更新 invoke token 使用量 */
  async updateInvokeTokenUsage(invokeId: string, input: number, output: number, cacheRead?: number, cacheWrite?: number): Promise<void> {
    await this.invokeRepo.updateInvokeTokenUsage(invokeId, input, output, cacheRead, cacheWrite);
  }

  /** 末次 LLM 往返 ctx 窗口占用（invoke.tick 落库，刷新恢复用） */
  async updateInvokeCtxWindowUsed(invokeId: string, ctxWindowUsed: number): Promise<void> { await this.invokeRepo.updateInvokeCtxWindowUsed(invokeId, ctxWindowUsed); }

  /** 更新 invoke model 归属（merge 进 metadata，不动其他键） */
  async updateInvokeModel(invokeId: string, model: string): Promise<void> {
    const invoke = await this.invokeRepo.getInvokeById(invokeId);
    if (!invoke) return;
    await this.invokeRepo.updateInvokeMetadata(invokeId, { ...(invoke.metadata ?? {}), model });
  }

  /** 批4a：按 ID 取条目（get_message 工具） */
  async getEntryById(entryId: string): Promise<Entry | null> { return this.entryRepo.getEntryById(entryId); }

  async getEntryByShortAnchor(conversationId: string, prefix: string): Promise<Entry | "ambiguous" | null> {
    return this.entryRepo.getEntryByShortAnchor(conversationId, prefix);
  }

  /** 收尾批3：全文搜索（entries_fts——search_messages 工具数据源） */
  async searchEntries(conversationId: string, query: string, limit?: number): Promise<Entry[]> {
    return this.entryRepo.searchEntries(conversationId, query, limit);
  }

  /** 查询条目列表 */
  async getEntries(
    conversationId: string,
    opts?: { entryType?: string; limit?: number },
  ): Promise<Entry[]> {
    return this.entryRepo.getEntries(conversationId, {
      entryType: opts?.entryType as "speak" | "user" | "invoke_start" | "invoke_end" | "yield" | "system" | undefined,
      limit: opts?.limit,
    });
  }

  /** 获取 invoke 信息 */
  async getInvokeById(invokeId: string): Promise<Invoke | null> {
    return this.invokeRepo.getInvokeById(invokeId);
  }

  /** 更新 invoke 状态（orchestrator 终态回调） */
  async updateInvokeStatus(invokeId: string, status: 'completed' | 'failed' | 'aborted'): Promise<void> {
    await this.invokeRepo.updateInvokeStatus(invokeId, status, new Date().toISOString());
  }

  /** 更新 invoke 发言石去向（abort/no_yield 耗尽时回传触发者） */
  async updateInvokeTalkingStonePassedTo(invokeId: string, targets: string[]): Promise<void> {
    await this.invokeRepo.updateInvokeTalkingStonePassedTo(invokeId, targets);
  }
}
