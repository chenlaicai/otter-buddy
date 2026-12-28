import type { ReplyInput } from "@usecases/ports/reply-origin";
/**
 * 信号路由器（事件驱动终态）。
 *
 * 职责：把「消息表里的信号」路由为 invoke 或 followUp/steer——入口（web sendMessage / IM / resume
 * 补扫 / scheduler·招聘直投 routeDirectSignal）的调度收敛点。
 *
 * 改动摘要（与 对比）：
 * - 退役：busyQueue / QueuedSignal / drainBusyQueue / signalContent / rebuildInjection
 *   / userHalted / markUserHalt / clearUserHalt / isRateLimited / RATE_LIMIT_BLOCK_*
 *   / shouldThrottle / isOtterActive / DEBOUNCE_MS / ACTIVE_WINDOW_MS / MIN_INVOKE_INTERVAL_SEC
 *   / getGateState / routeAllPending / haltToSmallOtterGuard / buildSteerPrompt / trySteerInjection
 *   / scheduleDebounceRescan / attachachmentInjection / DispatchAttemptRepo / agentGateway
 * - 新增：factory（PiSessionFactory 窄接口：isRunning/followUp/steerSession）
 * - routePendingSignals → routeSignal（事件驱动路由）
 * - 档位概念移除：NORMAL/URGENT/HALT → followUp（默认）/ steer（标急）/ abort（session 方法调用）
 * - 回补（2026-12-09）：附件注入载荷重建——entries 重构把 09-07 的附件注入整段删掉，
 *   web 带附件消息在路由器路径退化为纯文本（图片/文档均不达模型）。补回：SignalView
 *   带 attachmentIds 持久投影，消费信号时从 attachments 重建载荷（IM 已提交载荷同模式）。
 */
import type { Entry, SenderType } from "@entities/conversation/entry";
import type { EntryRepository } from "./entry-repository";
import type { ConversationRepository } from "./conversation-repository";
import type { SteerSessionOptions, SteerSessionResult } from "@usecases/otter/agent-gateway";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { DispatchChainEngine, InvokeFn } from "./dispatch-chain-engine";
import type { AttachmentInjectionService, InjectionPayload } from "./attachment-injection-service";
import type { Logger } from "@usecases/ports/logger";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import { USER_DISPLAY_NAME_KEY } from "@usecases/settings/settings-keys";
import {
  NEUTRAL_EXTERNAL_USER_LABEL,
  externalSenderLabel,
  isExternalSenderId,
} from "./external-identity";
import type { HealingErrorType, HealingEventStatus, HealingEvent, HealingSeverity } from "@entities/healing/healing-event";
import type { ScheduledEvidenceRegistry } from '@entities/execution/scheduled-evidence';

/**
 * 发送者显示名回退链（导出纯函数供直测）——快照名 → 配置显示名 → senderId。
 * 修 [user] 标签瑕疵：senderName 缺失时直接掉 senderId（显示 [user]），与对话历史段的 [chen]
 * （partnerLabel 快照路径）不一致；降级语义对齐 dispatch-chain resolveUnreadSenderLabel 的
 * 回退约定（当前 sender 无快照 → partnerLabel）。
 */
/** 信号发送者标签。外部接入（senderId = `external:<actorId>`）绝不能回退到
 *  全局搭档显示名——否则受限档把外部发言标成「搭档」，诱使模型把外部内容当搭档指令；
 *  外部来源一律中性标签（有 senderName 用 senderName，否则「外部用户 <尾4>」）。 */
export function resolveSignalSenderLabel(
  senderName: string | null | undefined,
  senderId: string,
  partnerLabel?: string,
): string {
  if (isExternalSenderId(senderId)) return externalSenderLabel(senderId, senderName);
  return senderName?.trim() || partnerLabel?.trim() || senderId;
}

function hasInjectionImages(injection?: InjectionPayload): boolean {
  return !!injection?.images?.length;
}

/** scheduler 锚点绑定约束投影：仅服务端 source==='scheduler' 标记可信；
 *  值必须是全 string 数组，否则按无约束降级（畸形 metadata 不放大为崩溃）。 */
function schedulerBoundMachineIdsOf(entry: Entry): string[] | undefined {
  if (entry.metadata?.source !== 'scheduler') return undefined;
  const raw = entry.metadata.requiredExecutionMachineIds;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.every((v): v is string => typeof v === 'string' && v.length > 0) ? raw : undefined;
}

/** entry.attachments → 附件 ID 列表投影（空集返回 undefined；自 entryToSignalView 拆出控复杂度） */
function attachmentIdsOf(entry: Entry): string[] | undefined {
  const refs = entry.attachments;
  if (!refs || refs.length === 0) return undefined;
  return refs.map(a => a.id);
}

/**
 * （复核补）：对话级外部档位判定。
 * Why：entryToSignalView 只按 `source === 'external'` 出档——网页发言 source='web'，
 * 在 kind=external 对话里既会走热旁路（steer/followUp）又会被拼上搭档真名。
 * 路由层必须与 agent-invoker 同口径以对话类别为准，而非消息来源。
 * fail-closed：回读异常按外部处理（宁可降档一轮，不可泄漏身份）。
 */
export async function resolveExternalConversationProfile(
  repo: Pick<ConversationRepository, "getById"> | undefined,
  conversationId: string,
  logger?: Logger,
): Promise<"restricted" | undefined> {
  const getById = (repo as { getById?: (id: string) => Promise<{ kind?: string | null } | null> } | undefined)?.getById;
  if (typeof getById !== "function") return undefined;
  try {
    return (await getById.call(repo, conversationId))?.kind === "external" ? "restricted" : undefined;
  } catch (err) {
    logger?.warn("[signal-router] 对话类别回读失败，按外部档处理（fail-closed）", {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return "restricted";
  }
}

/** invoke 函数签名（与 AgentInvoker.invokeConversation 对齐的最小面；装配处闭包捕获 agentInvoker） */
export type SignalRouterInvokeFn = InvokeFn;

/** 彻底切换补漏：统一信号视图。
 *  数据源优先级：entries（user 信号，新真相源）→ messages（scheduler 内部系统信号，
 *  范围外决策仍写 messages）。消费面：id/senderId/senderName/body/tsp/signalMeta。 */
export interface SignalView {
  id: string;
  senderId: string;
  senderName?: string | null;
  body: string;
  /** 发言石目标（entry.yieldTargets 或 message.talkingStonePassedTo） */
  talkingStonePassedTo: string[] | null;
  /** 销账标记（entry.metadata.signalMeta 或 message.signalMeta） */
  signalMeta: string | null;
  status: string;
  senderType: string;
  /** Only a persisted user entry can authorize a wait wake in its own conversation. */
  userConversationId?: string;
  /** 安全档唯一事实源 = 持久化 entry.source；路由器不得按 senderId 前缀推断。 */
  externalProfile?: "restricted";
  /** 触发 entry 序号（安全词证据锚点 seq 位，机械透传） */
  sequenceNum?: number;
  /** 注入方式（目标 running 时）——steer=打断默认/followUp=排队；
   *  入口 sendMessage 按 body.mode 落 entry.metadata.injectionMode，路由时消费 */
  injectionMode?: "steer" | "followUp";
  /** 销账写回通道（entry metadata 或 message signal_meta） */
  markConsumed: (action: "followed_up" | "steered") => Promise<void>;
  /** 附件 ID 持久投影（user entry.attachments → id 列表）——附件注入载荷重建数据源。 */
  attachmentIds?: string[];
  /** scheduler 触发锚点冻结的绑定约束：仅 entry.metadata.source==='scheduler'
   *  时投影（服务端可信根标记——LLM/外部不可伪造此 source）；缺省=无约束（现状）。 */
  schedulerBoundMachineIds?: string[];
}

export type RouteAction =
  | "invoked"
  | "followed_up"
  | "steered"
  | "skipped_no_target"
  | "skipped_inactive"
  | "skipped_steer_unconfirmed"
  | "deferred_handoff"
  | "retry_invoked";

/** PiSessionFactory 窄接口（信号路由只需要这三个方法） */
export interface SignalRouterSessionFactory {
  isRoomConversation?(conversationId: string): boolean;
  /** otter 是否在热池且正在运行 */
  isRunning(otterId: string): boolean;
  /** 向运行中的 session 队列追加 followUp 消息 */
  followUp(otterId: string, text: string, options?: { replyInput?: ReplyInput }): Promise<boolean>;
  /** 向运行中的 session 队列追加 steer（急讯）消息。
   *  方法名 steerSession（对齐 pi-session-factory 实现——原名 steer 与实现不一致，
   *  test14 实测 factory.steer is not a function 崩进程） */
  steerSession(otterId: string, text: string, options?: SteerSessionOptions): Promise<SteerSessionResult>;
}

/** routeDirectSignal 无法进行执行时抛出——携带不可路由原因 */
export class DirectChainGatedError extends Error {
  constructor(public readonly gate: "skipped_no_signal" | "skipped_inactive" | "skipped_no_target") {
    super(`调度闸门/不可路由拦截：${gate}`);
    this.name = "DirectChainGatedError";
  }
}

export class SignalRouter {
  constructor(
    private readonly deps: {
      conversationRepo: ConversationRepository;
      /** 收尾批2：entries 数据源（user/system 信号唯一真相源；messages 兜底已删） */
      entryRepo: EntryRepository;
      queryOtter: QueryOtter;
      dispatchChainEngine: DispatchChainEngine;
      invokeFn: SignalRouterInvokeFn;
      logger: Logger;
      healingRepo?: HealingEventRepository;
      /** 发送者显示名回退链用（senderName 快照缺失时回退配置显示名，同款降级） */
      settingsRepo?: { get(key: string): Promise<string | null | undefined> };
      /** LRU 热池窄接口（isRunning/followUp/steerSession） */
      factory: SignalRouterSessionFactory;
      /** 附件注入载荷重建（可选——未装配时带附件信号降级纯文本，与装配前行为等价） */
      attachmentInjection?: AttachmentInjectionService;
      handoffOwnsTarget?: (conversationId: string, otterId: string, entryId: string) => boolean;
    },
  ) {}

  /**
   * scheduler·招聘直投通道。
   *
   * Why 不走 routeSignal：行动类 system 消息落库后可能存在扫描窗口，常规路由会产生
   * 「入口直连派发 + 路由器重复点火」的双跑面——入口必须从原点独占点火权。
   *
   * @throws DirectChainGatedError 消息缺失/目标不可路由
   */
  async routeDirectSignal(conversationId: string, messageId: string, otterId: string): Promise<"invoked"> {
    const signal = await this.loadSignalView(messageId);
    if (!signal) {
      this.deps.logger.warn("[signal-router] 直投信号消息缺失", { conversationId, messageId });
      throw new DirectChainGatedError("skipped_no_signal");
    }
    const action = await this.routeSignalForTarget(conversationId, otterId, signal);
    switch (action) {
      case "invoked":
      case "followed_up":
      case "steered":
      case "retry_invoked":
        return "invoked";
      case "skipped_inactive":
        throw new DirectChainGatedError("skipped_inactive");
      case "skipped_no_target":
        throw new DirectChainGatedError("skipped_no_target");
      default:
        throw new DirectChainGatedError("skipped_no_target");
    }
  }

  /**
   * 事件驱动路由：信号到达时路由一个目标。
   *
   * 触发时机：
   * - web sendMessage：user 消息落库后（信号 = talkingStonePassedTo 指向的每个獭）
   * - IM（飞书）：消息入库后经 AgentDispatchService 调用
   * - resume：启动补扫（崩溃窗口兜底）
   *
   * @param filter.otterId 仅路由发往该 otter 的信号（单目标场景）
   * @returns 各信号的路由结果
   */
  async routeSignals(
    conversationId: string,
    filter?: { otterId?: string; triggerMessageId?: string },
  ): Promise<Array<{ signal: SignalView; action: RouteAction }>> {
    // 整合修复（实测双触发根因）：
    // 必须只处理「本次触发的消息」——triggerMessageId 传入时只路由该消息。
    // 旧实现扫 getMessages 全部历史逐条点火：已处理的獭产出消息（tsp 指回）
    // 会被反复重燃，同一条用户消息触发 N 次 invoke（09-09 实测：说一句话大獭被点 3 次）。
    // 獭的产出消息（senderType='otter'）绝不作为路由信号源——链引擎的 hop 续跑
    // （nextTargets）已承载 yield 路由，此处再扫 = 与链引擎双跑。
    if (!filter?.triggerMessageId) {
      // routeAllPending 已退役，无 triggerMessageId 的调用是残留路径——拒绝
      this.deps.logger.warn("[signal-router] routeSignals 无 triggerMessageId 调用（残留路径），拒绝", { conversationId });
      return [];
    }
    return this.routeTriggerMessage(conversationId, filter.triggerMessageId, filter.otterId);
  }

  /** 路由本轮触发消息（事件 A 主路径：web/IM 消息落库后） */
  private async routeTriggerMessage(
    conversationId: string,
    triggerMessageId: string,
    otterIdFilter?: string,
  ): Promise<Array<{ signal: SignalView; action: RouteAction }>> {
    const msg = await this.loadSignalView(triggerMessageId);
    if (!msg || msg.status !== "completed" || msg.senderType === "otter") return [];
    const targets = (msg.talkingStonePassedTo ?? []).filter(t => t !== "user");
    const results: Array<{ signal: SignalView; action: RouteAction }> = [];
    const wake = msg.userConversationId === conversationId ? { wakeWaitInConversationId: conversationId } : undefined;
    for (const targetId of targets) {
      if (otterIdFilter && targetId !== otterIdFilter) continue;
      const action = await this.routeSignalForTarget(conversationId, targetId, msg, wake);
      results.push({ signal: msg, action });
    }
    // 销账：注入成功（followed_up/steered）的信号打 consumed 标记，防重燃
    for (const r of results) {
      if (r.action !== "followed_up" && r.action !== "steered") continue;
      await r.signal.markConsumed(r.action).catch(() => {});
    }
    return results;
  }

  /**
   * 路由单个信号到单个目标（核心路由逻辑）。
   *
   * 决策树：
   * 1. 目标 dissolved/inactive → 跳过（防幽灵点火）
   * 2. factory.isRunning(target) = true → 默认 followUp；标急 steer
   * 3. 否则（空闲/不在池）→ invokeFn 点火（现状路径）
   * 4. followUp/steer 返回 false → 降级 invokeFn
   */
  private async routeSignalForTarget(
    conversationId: string,
    targetId: string,
    signal: SignalView,
    steerOptions?: SteerSessionOptions,
  ): Promise<RouteAction> {
    // 1. dissolved/inactive 目标过滤
    const otter = await this.deps.queryOtter.getById(targetId).catch(() => null);
    if (!otter || otter.status !== "active") {
      this.deps.logger.info("[signal-router] 目标不在场或非 active，跳过", { targetId, status: otter?.status });
      return "skipped_inactive";
    }

    // 对话级档位（覆盖消息级）——外部接入对话里的网页发言也算外部，
    // 既不得走热旁路 steer（绕过 invoke 级档位），也不得在注入文本里带搭档真名。
    const externalProfile = signal.externalProfile
      ?? await resolveExternalConversationProfile(this.deps.conversationRepo, conversationId, this.deps.logger);
    const externalLabel = externalProfile === "restricted";

    // 附件注入载荷重建（每目标一次——消费点各异：热池注入只取文档块，invoke 取图+块）。
    const injection = await this.rebuildInjection(signal);

    if (this.handoffOwnsSignalTarget(conversationId, targetId, signal)) return "deferred_handoff";

    // 2. 目标是否在热池且运行中
    if (!externalProfile && this.deps.factory.isRunning(targetId)) {
      // 绑定信号强制冷 invoke——运行中 invoke 的 ALS 上下文无约束、
      // 无证据句柄，steer/followUp 注入 = 热池直投绕过绑定与证据（方案「带约束信号强制冷」）。
      // 跳过热池分支走 invokeTarget，由单写者 admission 延后到空闲后冷执行。
      if (!signal.schedulerBoundMachineIds?.length) {
        const hotAction = await this.tryHotPoolInjection(signal, { conversationId, targetId, externalLabel, injection, steerOptions });
        if (hotAction) return hotAction;
      } else {
        this.deps.logger.info("[signal-router] 绑定信号强制冷 invoke（热池旁路，等空闲 admission）", {
          conversationId, messageId: signal.id, targetId, boundMachines: signal.schedulerBoundMachineIds,
        });
      }
    }

    if (this.handoffOwnsSignalTarget(conversationId, targetId, signal)) return "deferred_handoff";
    // 3. 空闲/不在池 → invokeFn 点火
    return this.invokeTarget(conversationId, targetId, signal, externalProfile, injection);
  }

  private handoffOwnsSignalTarget(conversationId: string, otterId: string, signal: SignalView): boolean {
    return signal.userConversationId === conversationId && !!this.deps.handoffOwnsTarget?.(conversationId, otterId, signal.id);
  }

  /**
   * 热池注入尝试（followUp/steer 分支，自 routeSignalForTarget 拆出控复杂度）。
   * 销账动作与注入动作同事务语义：注入成功即写 consumed，失败则不写（下次重试）
   * ——否则 resume 补扫与历史扫描会把已注入的信号当成「待处理」再次点火（09-09 实测三句回复根因）。
   * @returns 注入成功的动作；null = 不可达，调用方降级 invokeFn
   */
  private async tryHotPoolInjection(
    signal: SignalView,
    opts: {
      conversationId: string;
      targetId: string;
      externalLabel: boolean;
      injection: InjectionPayload | undefined;
      steerOptions?: SteerSessionOptions;
    },
  ): Promise<"followed_up" | "steered" | "skipped_steer_unconfirmed" | null> {
    const { conversationId, targetId, externalLabel, injection, steerOptions } = opts;
    const hasImages = hasInjectionImages(injection);
    if (hasImages && this.deps.factory.isRoomConversation?.(conversationId)) return null;
    if (hasImages) this.warnHotImages(conversationId, targetId, signal.id, injection);
    /** （test13 拍板 + followUp 按钮）：默认 steer（插话即时生效，打断
     *  当前生成）；用户显式选 followUp（副按钮「排队」）时排队等当前轮说完再接。
     *  mode 来自 entry.metadata.injectionMode（sendMessage 请求体透传落库） */
    const replyInput = resolveSignalReplyInput(signal, conversationId, externalLabel);
    if (signal.injectionMode === "followUp") {
      const followed = await this.deps.factory.followUp(targetId, this.withDocumentBlock(await this.buildSignalText(signal, externalLabel), injection?.documentBlock), ...(replyInput ? [{ replyInput }] as const : []));
      if (followed) {
        this.deps.logger.info("[signal-router] followUp 注入成功（用户显式排队）", { conversationId, messageId: signal.id, targetId });
        return "followed_up";
      }
      this.deps.logger.info("[signal-router] followUp 不可达，降级 invoke", { conversationId, messageId: signal.id, targetId });
      return null;
    }
    const text = this.withDocumentBlock(await this.buildSteerText(signal, externalLabel), injection?.documentBlock);
    const steered = await this.steerWithImageFence(targetId, text, hasImages, withSignalReplyOptions(steerOptions, replyInput));
    if (steered === "unknown") return "skipped_steer_unconfirmed";
    if (steered) {
      this.deps.logger.info("[signal-router] steer 注入成功", { conversationId, messageId: signal.id, targetId });
      return "steered";
    }
    // steer 返回 false = 未在池/已停流，降级 invokeFn
    this.deps.logger.info("[signal-router] steer 不可达，降级 invoke", { conversationId, messageId: signal.id, targetId });
    return null;
  }

  private warnHotImages(conversationId: string, targetId: string, messageId: string, injection?: InjectionPayload): void {
    this.deps.logger.warn("[signal-router] 热池注入仅文本，图片附件降级丢失", {
      conversationId, targetId, messageId, imageCount: injection?.images?.length,
    });
  }

  private steerWithImageFence(targetId: string, text: string, hasImages: boolean, options?: SteerSessionOptions) {
    return this.deps.factory.steerSession(targetId, text, hasImages && options ? { ...options, requiresImagePayload: true } : options);
  }

  /**
   * retry 信号（手动重试路径）：过路由+点火。与 routeSignalForTarget 同路径。
   */
  async retrySignal(
    conversationId: string,
    _messageId: string,
    targetOtterId: string,
    signal: SignalView,
    _retryAttachmentIds?: string[],
  ): Promise<"retry_invoked"> {
    const injection = await this.rebuildInjection(signal);
    await this.invokeTarget(conversationId, targetOtterId, signal, signal.externalProfile, injection);
    return "retry_invoked";
  }

  /** 收尾批2：按 ID 加载信号视图（entries 唯一真相源）。
   *  scheduler 内部信号已切 system entry（原 messages 兜底分支删除——无消费方）。
   *  传入 id 兼容历史调用面：entries 查不到即 null（不回 messages）。 */
  private async loadSignalView(messageId: string): Promise<SignalView | null> {
    try {
      const entry = await this.deps.entryRepo.getEntryById(messageId);
      return entry ? this.entryToSignalView(entry) : null;
    } catch {
      return null;
    }
  }

  /** entry → 信号视图（user 信号主路径） */
  private entryToSignalView(entry: Entry): SignalView {
    return {
      id: entry.id,
      senderId: entry.senderId ?? "",
      senderName: entry.senderName ?? null,
      body: entry.body ?? "",
      talkingStonePassedTo: entry.yieldTargets,
      signalMeta: entry.metadata?.signalMeta ?? null,
      status: entry.status ?? "completed",
      senderType: entry.senderType ?? "",
      userConversationId: entry.entryType === "user" && entry.senderType === "user" ? entry.conversationId : undefined,
      externalProfile: entry.source === "external" ? "restricted" : undefined,
      sequenceNum: entry.sequenceNum,
      injectionMode: entry.metadata?.injectionMode,
      schedulerBoundMachineIds: schedulerBoundMachineIdsOf(entry),
      markConsumed: async (action) => this.markEntrySignalConsumed(entry, action),
      // 附件 ID 投影——注入载荷重建数据源（持久化真相源，替代入口内存载荷）
      attachmentIds: attachmentIdsOf(entry),
    };
  }

  /** entry 信号销账：consumed 标记写 metadata.signalMeta */
  private async markEntrySignalConsumed(entry: Entry, action: "followed_up" | "steered"): Promise<void> {
    const meta = { ...(entry.metadata ?? {}), signalMeta: JSON.stringify({ consumed: action, consumedAt: new Date().toISOString() }) };
    await this.deps.entryRepo.updateEntryMetadata(entry.id, meta);
  }

  /** 信号是否已销账（consumed 标记存在=已注入成功，补扫跳过） */
  private isSignalConsumed(signal: SignalView): boolean {
    if (!signal.signalMeta) return false;
    try {
      const meta = JSON.parse(signal.signalMeta) as { consumed?: string };
      return !!meta.consumed;
    } catch {
      return false;
    }
  }

  /** 构建信号注入文本（followUp 路径：常规排队） */
  private async buildSignalText(signal: SignalView, externalConversation = false): Promise<string> {
    const sender = await this.resolveSignalLabel(signal, externalConversation);
    const content = this.extractContent(signal);
    return `[${sender}] ${content}`;
  }

  /** 构建 steer 文本（急讯路径：下一思考点注入） */
  private async buildSteerText(signal: SignalView, externalConversation = false): Promise<string> {
    const sender = await this.resolveSignalLabel(signal, externalConversation);
    return `【急讯 msg:${signal.id}】来自 ${sender}：${this.extractContent(signal)}`;
  }

  /**
   * 注入文本里的发送者标签（复核）：
   * 外部对话里**任何**发言者都不读全局显示名——外部 sender 走「外部用户 <尾4>」，
   * 网页发言走中性称呼，避免在真实入口处把搭档真名拼进上下文。
   */
  private async resolveSignalLabel(signal: SignalView, externalConversation: boolean): Promise<string> {
    if (externalConversation) {
      return isExternalSenderId(signal.senderId)
        ? externalSenderLabel(signal.senderId, signal.senderName)
        : NEUTRAL_EXTERNAL_USER_LABEL;
    }
    return resolveSignalSenderLabel(signal.senderName, signal.senderId, await this.getPartnerLabel());
  }

  /** 配置显示名读取（缺失/异常降级 undefined → 继续回退 senderId） */
  private async getPartnerLabel(): Promise<string | undefined> {
    if (!this.deps.settingsRepo) return undefined;
    try {
      return (await this.deps.settingsRepo.get(USER_DISPLAY_NAME_KEY))?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** 提取信号内容（SignalView.body 单字段） */
  private extractContent(signal: SignalView): string {
    return signal.body.trim();
  }

  /**
   * 附件注入载荷重建：入口内存载荷（validateAndBuild）在路由器路径不可得，
   * 消费信号时从 entry.attachments 持久投影重建——与 IM buildCommittedInjection 同模式。
   * 降级语义：无附件/未装配/重建失败 → undefined → 纯文本（不阻断链路，warn 留痕）。
   */
  private async rebuildInjection(signal: SignalView): Promise<InjectionPayload | undefined> {
    const attachmentIds = signal.attachmentIds;
    if (!attachmentIds || attachmentIds.length === 0) return undefined;
    if (!this.deps.attachmentInjection?.available) {
      this.deps.logger.warn("[signal-router] 带附件信号但附件注入服务未装配，降级纯文本", {
        messageId: signal.id, attachmentCount: attachmentIds.length,
      });
      return undefined;
    }
    try {
      return await this.deps.attachmentInjection.buildInjectionPayload(attachmentIds);
    } catch (err) {
      this.deps.logger.warn("[signal-router] 附件注入载荷重建失败，降级纯文本", {
        messageId: signal.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /** document 文本块拼接（与 message-controller/agent-dispatch-service 同语义：追加在消息文本后） */
  private withDocumentBlock(text: string, documentBlock?: string): string {
    return documentBlock ? `${text}\n\n${documentBlock}` : text;
  }

  /** Only the existing recovery consumer may dispatch an already-accepted target. */
  async dispatchHandoffSignal(conversationId: string, otterId: string, id: string, invoke: InvokeFn): Promise<void> {
    const signal = await this.loadSignalView(id);
    if (!signal || signal.userConversationId !== conversationId || signal.status !== "completed"
      || !signal.talkingStonePassedTo?.includes(otterId)) throw Error("Invalid persisted handoff signal target");
    const profile = signal.externalProfile
      ?? await resolveExternalConversationProfile(this.deps.conversationRepo, conversationId, this.deps.logger);
    const injection = await this.rebuildInjection(signal);
    const input = await this.buildTargetInput(conversationId, otterId, signal, { profile, injection, invoke, serial: true });
    await this.deps.dispatchChainEngine.executeChain(input);
  }

  /**
   * 点火一次 invoke（链引擎承载）。
   * fire-and-forget：入口不被 invoke 时长阻塞。
   */
  private async invokeTarget(
    conversationId: string,
    otterId: string,
    signal: SignalView,
    externalProfile: "restricted" | undefined = signal.externalProfile,
    injection?: InjectionPayload,
  ): Promise<"invoked"> {
    const input = await this.buildTargetInput(conversationId, otterId, signal, { profile: externalProfile, injection, invoke: this.deps.invokeFn });
    // fire-and-forget
    void (async () => {
      try {
        await this.deps.dispatchChainEngine.executeChain(input);
      } catch (err) {
        this.deps.logger.error("SignalRouter invoke 失败", err instanceof Error ? err : new Error(String(err)), {
          conversationId, otterId,
        });
        await this.recordHealing({
          conversationId, messageId: signal.id, otterId,
          errorType: "other", severity: "high",
          description: `信号消费失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();
    return "invoked";
  }

  private async buildTargetInput(conversationId: string, otterId: string, signal: SignalView, options: {
    profile?: "restricted"; injection?: InjectionPayload; invoke: InvokeFn; serial?: boolean;
  }): Promise<Parameters<DispatchChainEngine["executeChain"]>[0]> {
    const { profile, injection, invoke, serial } = options;
    const userMessageContent = this.withDocumentBlock(await this.buildSignalText(signal, profile === "restricted"), injection?.documentBlock);
    return {
      conversationId,
      userMessageContent,
      senderId: signal.senderId,
      ...(profile && { externalProfile: profile }),
      ...(injection?.images && injection.images.length > 0 ? { images: injection.images } : {}),
      initialTargets: [otterId],
      invokeFn: invoke,
      initialSerialYield: serial,
      triggerMessageId: signal.id,
      // 信号触发消息来源透传——安全词扫描闸只放行 user 信号，
      // system 合成消息/scheduler 锚点不进扫描。注意 11:57 二次复现实际走的是 dispatch()
      // 直连链（首哑告警，见 agent-invoker），非本路径——两条路径均已按来源封闸。
      triggerSenderType: signal.senderType as SenderType,
      triggerSequenceNum: signal.sequenceNum,
      triggerSenderName: signal.senderName,
      // 绑定约束端到端流转（强制冷 invoke/热池旁路由 ChainInput 消费）；
      // 证据句柄按触发锚点 id 从登记表取回（scheduler 触发时登记，fire-and-forget 路径的桥）。
      requiredExecutionMachineIds: signal.schedulerBoundMachineIds,
      scheduledEvidence: this.scheduledEvidenceRegistry?.get(signal.id),
    };
  }

  /** scheduler 证据句柄登记表（attachSignalRouter 时由 SchedulerService 同步挂载）。 */
  private scheduledEvidenceRegistry?: ScheduledEvidenceRegistry;

  attachScheduledEvidenceRegistry(
    registry: ScheduledEvidenceRegistry,
  ): void {
    this.scheduledEvidenceRegistry = registry;
  }

  private async recordHealing(input: {
    conversationId: string;
    messageId: string;
    otterId: string;
    errorType: HealingErrorType;
    severity: HealingSeverity;
    description: string;
  }): Promise<void> {
    if (!this.deps.healingRepo) return;
    const event: HealingEvent = {
      id: crypto.randomUUID(),
      messageId: input.messageId,
      conversationId: input.conversationId,
      otterId: input.otterId,
      errorType: input.errorType,
      severity: input.severity,
      description: input.description,
      suggestion: "检查信号投递路径；消费失败请查 invoke 日志与消息终态",
      context: null,
      status: "open" as HealingEventStatus,
      resolution: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };
    await this.deps.healingRepo.create(event).catch(err => {
      this.deps.logger.warn("SignalRouter healing 落账失败", { error: err instanceof Error ? err.message : String(err) });
    });
  }
}

function withSignalReplyOptions(steerOptions: SteerSessionOptions | undefined, replyInput: ReplyInput | undefined): SteerSessionOptions | undefined {
  return replyInput ? { ...steerOptions, replyInput } : steerOptions;
}

function resolveSignalReplyInput(signal: SignalView, conversationId: string, externalLabel: boolean): ReplyInput | undefined {
  if (!externalLabel && signal.userConversationId === conversationId) {
    return { entryId: signal.id, type: "user", conversationId, excerpt: signal.body.slice(0, 96), roomEligible: true };
  }
}
