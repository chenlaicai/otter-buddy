import type { ReplyOriginDTO } from "@contract/api/entry";
import type { ReplyInput } from "@usecases/ports/reply-origin";
/* eslint-disable max-lines -- 新增触发链路；后续可拆分为 handoff-support.ts */
/**
 * AgentInvoker - SDK 调用适配器
 *
 * Why: 将编排逻辑上提到 AgentTurnOrchestrator（usecase 层），
 * AgentInvoker 瘦身为 SDK 调用 + SSE 事件映射 + AttemptDriver 提供。
 *
 * 职责边界：
 * - orchestrator 负责：退出分类、重试决策、终态防护、metrics 埋点
 * - invoker 负责：SDK 调用、SSE 事件映射、消息生命周期、上下文构建
 */

import { HostShutdownInterruption } from "@usecases/ports/host-shutdown-interruption";
import { isCommittedSelfYield } from "@entities/conversation/exact-resume-key";
import { MissingYieldPublisherError, type YieldCommitted } from "@usecases/ports/yield-routing";
import type { HandoffDegradeReason } from "@frameworks/agent/session-slicer";
import { HANDOFF_DEGRADE_REASON_TEXT, isCompactionOnlyEntries, KEEP_SPEAK_COUNT } from "@frameworks/agent/session-slicer";
import type { SdkInvokePort, AgentStreamEvent, DynamicContext, SynthesisRunResult, ContextHandoffSignalData } from "@usecases/ports/sdk-invoke-port";
import type { SendEntry } from "@usecases/conversation/send-entry";
import type { QueryMessage } from "@usecases/conversation/query-message";
import type { ManageSession } from "@usecases/otter/manage-session";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { Logger } from "@usecases/ports/logger";
import type { MessageBroadcaster } from "@usecases/im/message-broadcaster";
import type { WorkspaceGateway } from "@usecases/ports/workspace-gateway";
import type { SettingsRepository } from "@usecases/settings/settings-repository";
import { USER_DISPLAY_NAME_KEY } from "@usecases/settings/settings-keys";
import type { SSEEvent } from "@contract/sse/events";
import { runWithTrace, getTraceContext, newTraceId } from "@usecases/ports/trace-context";

/** invoke 创建时的确定性 metadata（traceId + source）。
 *  只取 trace scope 内的稳定字段（不携业务对象）——与 PinoLogger 的 traceLogFields 同源。
 *  工作账本归属链：work_item_traces.trace_id ← invokes.metadata.traceId（JSON_EXTRACT 派生）。 */
function buildInvokeCreationMetadata(assignmentRole?: "reviewer"): Record<string, unknown> | null {
  const trace = getTraceContext();
  if (trace.traceId === undefined && trace.source === undefined && !assignmentRole) return null;
  return { ...(trace.traceId !== undefined && { traceId: trace.traceId }), ...(trace.source !== undefined && { traceSource: trace.source }), ...(assignmentRole && { assignmentRole }) };
}
import type { AgentMetricsPort } from "@usecases/ports/agent-metrics-port";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { ScheduledTaskRepository } from "@usecases/scheduled-task/scheduled-task-repository";
import type { ManageContext } from "@usecases/otter/manage-context";
import type { MatterRepository } from "@usecases/matter/matter-repository";
import type { ScheduledTaskPendingItemRepository } from "@usecases/scheduler/pending-item-repository";
import { renderScheduledTaskAlerts } from "@usecases/scheduler/scheduled-task-alerts";
import type { Invoke } from "@entities/conversation/invoke";
import type { LinkedResource } from "@entities/conversation/conversation";
import type { OtterSession } from "@entities/otter/otter-session";
 
import { collectUnavailabilityReasons, type StateInventoryDeps, type HandoffEntryReader } from "@frameworks/agent/state-inventory";
 
import type { SynthesisPrefetch } from "@frameworks/agent/synthesis-prompt-builder";
// 统一交接引擎与 jsonl 切片的 DI 契约（层约束：interface-adapters 不
// import frameworks 实现——同 buildHandoffPackage 注入先例，运行时由 bootstrap 装配）
import { DomainError } from "@entities/errors";
import { scanStopWords } from "@usecases/signal/stop-word-scanner";
import { addTokenUsage } from "@usecases/conversation/token-usage";

/** 合成 prompt 长度→token 估算比率——9/23 生产日志实测校准。
 * 起退役：预检与 trim 共享 synthesisFullBudgetChars（引擎端口注入），
 *  不再各自维护密度常数（此前 trim chars/3 预检 chars/2 双口径漂移的教训）。 */

/** 层积岩清理：synthesizePast 默认值单点真相源——此前 4 处散布
 *  （水位入口/自重启/otter-controller/tool-factory/bootstrap clients 的内联 `= true` /
 *  `!== false`）各自硬编码，改默认值要全文 grep。收敛到本常量，语义不变（默认合成）。 */
export const HANDOFF_SYNTHESIZE_PAST_DEFAULT = true;

/** 统一交接的引擎输入形状（与 narrative-synthesis-engine 的同名接口结构兼容——
 *  独立声明避免 interface-adapters→frameworks 的模块依赖，参数类型就地内联） */
export interface EngineSynthesisInput {
  otterName: string;
  oldSessionId?: string;
  trigger: '水位' | '手动' | '自重启' | '熔断' | '恢复';
  messagesToSummarize: Array<{ role: string; content?: unknown }>;
  previousSummary?: string;
  lineage?: string;
  selfSummary?: string;
  stateInventoryText?: string;
  /** （M-12b165a7）：本对话未闭环 matters 清单进合成原料（与引擎 NarrativeSynthesisInput.openMatters 结构兼容） */
  openMatters?: string;
  prefetch?: {
    contextKeys?: string[];
    activeArtifacts?: Array<{ id: string; resourceType: string; title?: string }>;
    recentUserMessages?: string[];
  };
  timestamp?: string;
  /** 目标模型上下文窗口（tokens）——传入则历史段预算裁剪（丢最老保最近）；缺省不裁 */
  contextWindowTokens?: number;
  /** 观测锚：trim 结果回调（与引擎 NarrativeSynthesisInput.onTrim 结构兼容） */
  onTrim?: (result: {
    inputChars: number;
    measuredFixedChars: number;
    historyBudgetChars: number;
    droppedCount: number;
    promptChars: number;
  }) => void;
}

/** jsonl 切片结果的最小消费面（与 session-slicer.JsonlSlice 结构兼容）。
 * 契约：messagesToSummarize=叙事合成原料；turnPrefixMessages 恒空、
 *  isSplitTurn 恒 false（cutPoint 概念退役）。
 * keptEntries 暴露给调用方——保留段空（无 speak 有原料）时调用方据此
 *  标注「前世无发言」但原料照送合成，不再连坐跳过叙事合成。 */
export interface EngineJsonlSlice {
  firstKeptEntryId: string | undefined;
  messagesToSummarize: Array<{ role: string; content?: unknown }>;
  turnPrefixMessages: Array<{ role: string; content?: unknown }>;
  isSplitTurn: boolean;
  previousSummary: string | undefined;
  tokensBefore: number;
  keptEntries?: unknown[];
}

/** 引擎函数包（bootstrap 注入；缺省时统一交接降级机械档案） */
export interface HandoffEngineDeps {
  buildNarrativeSynthesisPrompt: (input: EngineSynthesisInput) => string;
  buildMechanicalArchive: (input: {
    otterName: string;
    trigger: string;
    oldSessionId?: string;
    selfSummary?: string;
    stateInventoryText?: string;
    recencyWindow?: string;
    fileTrail?: string;
    /** 降级原因（贯穿日志与档案文案的唯一枚举） */
    degradeReason?: HandoffDegradeReason;
    /** F4：降级错误摘要（≤200 chars，档案自证） */
    degradeErrorDetail?: string;
    /** 本对话未闭环 matters 清单（机械供料 handoff_open_matters——
     *  确定性字段不进叙事合成，matter 表活在 session 之外，獭生封存 ≠ 事情失传） */
    openMatters?: string;
  }) => string;
  assembleHandoffArchive: (params: {
    narrativeSummary?: string;
    selfSummary?: string;
    lineage?: string;
    fileTrail?: string;
    stateInventory?: string;
    recencyWindow?: string;
    /** 机械供料——未闭环 matters 清单（同 buildMechanicalArchive 语义） */
    openMatters?: string;
  }) => string;
  sliceSessionEntries: (entries: unknown[], options?: { scopeKey?: string }) => EngineJsonlSlice | undefined;
  serializeKeptWindow: (slice: EngineJsonlSlice) => string;
  collectStateInventory: (conversationId: string, otterId: string, deps: unknown) => Promise<unknown>;
  renderStateInventory: (inventory: unknown) => string;
  scanWorkspaceFiles: (path: string) => string[];
  renderFileTrail: (trail: unknown) => string;
  /** 合成超时上界 ms */
  synthesisTimeoutMs: number;
  /** 合成全文预算函数（trim 与预检共享的唯一预算对象）——
   *  引擎端口注入（层约束：interface-adapters 不 import frameworks 常量）。
   *  可选 → 必填——可选时漏注入 = 预检静默失效 fail-open。 */
  synthesisFullBudgetChars: (contextWindowTokens: number) => number;
}
import { resolveSpeakerName } from "@usecases/conversation/speaker-resolver";
// 高危 healing 事件提醒（高危路由消费侧）
import { healingAlertRegistry, renderHealingAlerts } from "@usecases/healing/healing-alert-registry";
import { signalAlertRegistry, renderSignalAlerts } from "@usecases/signal/signal-alert-registry";
import { HandoffState, restoreHandoffContext, DEFAULT_CTX_MAX } from "./handoff-support";
import { shouldInjectSessionPreamble } from "@frameworks/agent/session-helpers";
import { isSessionLockConflictError } from "@entities/errors";
import { MIN_SENSIBLE_CTX_WINDOW, type OtterContextWindowProvider } from "@usecases/ports/otter-context-window-provider";
import { mapToSSEEvent, mapToInvokeEventInput, extractMessageEndUsage } from "@usecases/conversation/agent-turn-orchestrator/event-mapping";
import { classifyGuardInterceptReason } from "@frameworks/agent/guard-intercept-classify";
import { AgentTurnOrchestrator } from "@usecases/conversation/agent-turn-orchestrator/orchestrator";
import { CircuitBreakSupport } from "./circuit-break-support";
import type { TurnInput, TurnResult, AttemptDriver, TurnCallbacks, InvokeResultShape, CircuitBreakInfo, FirstDumbInfo, ContentFilterInfo, HealingEventInput } from "@usecases/conversation/agent-turn-orchestrator/types";
import type { ModelInfo, ModelPoolLike } from "@usecases/ports/model-pool-like";
import { buildContentFilterRetryMsg, buildContentFilterTerminalMsg } from "@usecases/conversation/agent-turn-orchestrator/content-filter-error";
import { ExactWatermarkPermissionDenied, type InvokeRepository } from "@usecases/conversation/invoke-repository";
import type { AgentTurnPort, AgentTurnResult, InvokeConversationParams } from "@usecases/ports/agent-turn-port";
import type { AgentDispatchService } from "@usecases/conversation/agent-dispatch-service";
import { externalTokenBudgetExceeded, shanghaiDayRange } from "@usecases/conversation/external-token-budget";
import { ROOM_EXECUTION_MODE } from "@entities/conversation/execution-mode";
import type { ScheduledExecutionEvidenceHandle } from '@entities/execution/scheduled-evidence';

export interface ExternalTokenBudgetConfig {
  dailyTokenBudgetPerConversation: number;
  budgetExceededMessage: string;
}

// buildAutoHandoffOptions / buildManualHandoffOptions 退役——
// 红线重审后推翻原判：影子通道改变了 当年的技术形态（合成者是干净的
// inMemory 引擎而非退化獭的 invoke 通道），手动/熔断路径统一走 LLM 合成 + 降级链。
// 四件套 options 组装由统一 handoff 入口（unifiedHandoff）内的机械供料收集取代。

/** 普通 Otter 的自动换世/跨獭恢复信号不得从受限外部会话泄漏到编排面。 */
function ordinaryRecoveryValue<T>(externalProfile: 'restricted' | undefined, value: T): T | undefined {
  return externalProfile ? undefined : value;
}

export interface AcceptedWatermarkHandoff {
  ownership: { key: string; token: string; generationId: string };
  triggerEntryId: string;
  registered: boolean;
  conversationId: string;
  otterId: string;
  register(archive: string): Promise<OtterSession>;
}

export interface WatermarkHandoffAdmission {
  admit(input: { conversationId: string; otterId: string; triggerEntryId: string }): Promise<AcceptedWatermarkHandoff | null>;
  settleUnauthorized?(otterId: string, claim: { key: string; token: string }): Promise<boolean>;
  restore?(claim: { key: string; token: string }): AcceptedWatermarkHandoff;
}

export class AgentInvoker implements AgentTurnPort {
  /** Messages explicitly aborted by the user (written only by abort()) */
  private readonly userAbortedMessages = new Set<string>();
  private shutdownStopIntake: 'normal' | 'draining' | 'closed' = 'normal';
  private readonly settlingTurns = new Map<string, { done: Promise<unknown>; handingOffRecovery: boolean }>();
  /** SDK auto_retry_start 观测窗——retry backoff 期间 abort 时 err 被 retry 层抹掉
   *  errorMessage（{...rest, stopReason: "aborted"}），exit 分类拿不到底层错误；
   *  但 auto_retry_start 事件带完整 errorMessage，且 retry 会话在成功/耗尽前不结束。
   *  invokeId → 最近一次 retry 的 errorMessage，abort 归因消费后随 invoke 生命周期清理。 */
  private readonly retryContextByInvoke = new Map<string, string>();
  private readonly orchestrator: AgentTurnOrchestrator;
  /** 熔断执行器（healingRepo 未注入时为 null，熔断禁用） */
  private readonly circuitBreak: CircuitBreakSupport | null;
  /** handoff 状态管理 */
  private readonly handoffState = new HandoffState();
  /** 按 otter 缓存解析出的 ctxMax（池条目启动后不可变，见 ModelPool 注释） */
  private readonly resolvedCtxMax = new Map<string, number>();
  /** 按 otter 缓存解析出的 ctxMax。缓存边界：
   * ModelPool 的 entries 启动后不可变；defaultAlias 可通过 settings 页运行时切换，
   * 仅影响无显式 modelAlias otter 的新解析（新 session 口径）——已缓存的 otter 保持首解析值。 */

  // eslint-disable-next-line max-params -- AgentInvoker 依赖较多，参数数量由 DI 框架决定
  constructor(
    private readonly agentInvoke: SdkInvokePort,
    private readonly queryMessage: QueryMessage,
    private readonly manageSession: ManageSession,
    private readonly queryOtter: QueryOtter,
    private readonly logger: Logger,
    private readonly messageBroadcaster?: MessageBroadcaster,
    private readonly workspaceGateway?: WorkspaceGateway,
    private readonly settingsRepo?: SettingsRepository,
    /** 可选注入，缺省 no-op（不破坏既有测试） */
    private readonly metrics?: AgentMetricsPort,
    /** 可选注入，缺省禁用熔断（不破坏既有测试） */
    private readonly healingRepo?: HealingEventRepository,
    /** 可选注入，用于活状态盘点（不破坏既有测试） */
    private readonly conversationRepo?: ConversationRepository,
    /** 可选注入，用于调度任务盘点（不破坏既有测试） */
    private readonly scheduledTaskRepo?: ScheduledTaskRepository,
    /** 可选注入，用于产物盘点（不破坏既有测试） */
    private readonly listArtifacts?: (conversationId: string) => Promise<LinkedResource[]>,
    /** 可选注入，用于 otter_context 读写（借用式交接上下文） */
    private readonly manageContext?: ManageContext,
    /** 可选注入，熔断 session 年龄窗口阈值（ms），缺省 2h */
    private readonly healthySessionThresholdMs?: number,
    /** 可选注入，otter 实际模型 contextWindow 解析（缺省回退 128k，兼容旧测试） */
    private readonly ctxWindowProvider?: OtterContextWindowProvider,
    /** invoke 生命周期管理（彻底切换后必注入——invoke/entries 唯一写入面） */
    private readonly sendEntry?: SendEntry,
    /** 彻底切换：invoke 仓库（熔断摘要读 invoke_events） */
    private readonly invokeRepo?: InvokeRepository,
    /** 可选注入，首哑信号消费时 dispatch 大獭——正常装配走 attachAgentDispatchService
     * setter（bootstrap 时序补偿）；构造直传仅供测试（缺省降级仅日志，不破坏既有测试构造调用） */
    agentDispatchService?: AgentDispatchService,
    /** 统一交接引擎函数包（bootstrap 注入；缺省时统一交接降级机械档案） */
    private readonly engine?: HandoffEngineDeps,
    /** matters 仓库（机械供料 handoff_open_matters 数据源；可选注入） */
    private readonly matterRepo?: MatterRepository,
    /** 每次唤醒读取待执行状态镜像（非消费即删）。 */
    private readonly scheduledTaskPendingRepo?: ScheduledTaskPendingItemRepository,
    /** content_filter 首次失败时选择不同模型的备用条目。 */
    private readonly modelPool?: ModelPoolLike,
    /** 外部对话每日 token 额度；未注入时保持旧装配/测试行为。 */
    private readonly externalTokenBudget?: ExternalTokenBudgetConfig,
    /** 日界计算时钟（测试可注入），生产缺省当前时间。 */
    private readonly now: () => Date = () => new Date(),
  ) {
    this.agentDispatchService = agentDispatchService;
    this.orchestrator = new AgentTurnOrchestrator(logger, metrics);
    this.circuitBreak = healingRepo && sendEntry
      ? new CircuitBreakSupport({
        manageSession,
        // 收尾批3：历史读取切 entries（user entry 唯一真相源）
        entryReader: {
          getEntries: async (convId: string, opts?: { entryType?: string; limit?: number }) =>
            sendEntry.getEntries(convId, opts),
        },
        // 彻底切换：sendSystem 走 entries（system entry），不再写 messages
        sendSystem: async (convId, body) => {
          const { entry } = await sendEntry.createSystemEntry({ conversationId: convId, body });
          // 契约收口：投影补 createdAt
          return { id: entry.id, body: entry.body, sequenceNum: entry.sequenceNum, createdAt: entry.createdAt };
        },
        healingRepo,
        invokeRepo,
        logger,
        healthySessionThresholdMs,
        // 熔断换世也清水位状态（与 unifiedHandoff 入口同语义）。
        onSessionRestarted: (id: string) => { this.handoffState.clearLastCtxTokens(id); },
      })
      : null;
  }

  // 首哑信号消费依赖——AgentDispatchService 构建晚于 agentInvoker
  //（initPlatforms / app.ts setupFeishu 内各建一份），时序上无法构造注入。
  // 选定 setter 延迟挂接：装配完成后由调用方挂接首个可用实例（见 app.ts），
  // 对既有构造零侵入（agentDispatchService 为可选参数，缺省降级仅日志）。
  private agentDispatchService?: AgentDispatchService;

  /** 装配后挂接 AgentDispatchService（bootstrap 时序补偿，见属性注释）。
   *  幂等：飞书/微信双通道装配时后挂接者覆盖前者——两实例的 dispatch 能力等价
   *  （同 dispatchChainEngine/entryRepo/agentInvokePort），覆盖无语义差异 */
  attachAgentDispatchService(service: AgentDispatchService): void {
    this.agentDispatchService = service;
  }

  private onHandoffSignalsReady?: () => void;

  attachHandoffSignalWake(wake: () => void): void { this.onHandoffSignalsReady = wake; }

  private watermarkAdmission?: WatermarkHandoffAdmission;

  /** Assembled with the existing restart consumer and a shared boot epoch. */
  attachWatermarkHandoffAdmission(admission: WatermarkHandoffAdmission): void {
    this.watermarkAdmission = admission;
  }

  private async admitWatermarkHandoff(params: InvokeConversationParams): Promise<AcceptedWatermarkHandoff | null> {
    const { yieldEntryId, conversationId, otterId } = params;
    if (!this.watermarkAdmission || !yieldEntryId || this.agentInvoke.getExecutionRoute?.(conversationId)) return null;
    const entry = await this.sendEntry?.getEntryById(yieldEntryId);
    if (!entry?.invokeId || typeof entry.metadata?.yieldSpeakEntryId !== 'string') return null;
    if (!isCommittedSelfYield(entry, await this.invokeRepo?.getInvokeById(entry.invokeId), conversationId, otterId)) return null;
    return this.watermarkAdmission.admit({ conversationId, otterId, triggerEntryId: yieldEntryId });
  }

  /** 入座獺谓词（RoomService.isSeated）延迟挂接——
   *  时序：agentInvoker 先于 controllers 诞生（app.ts initAgentAndScheduler → initControllers），
   *  与 agentDispatchService 同款 setter 补偿，对既有构造零侵入。缺省不拦（非三麻部署降级）。 */
  private mahjongSeatQuery?: { isSeated(otterId: string): boolean };

  /** 装配后挂接入座谓词（app.ts initControllers 之后调用） */
  attachMahjongSeatQuery(query: { isSeated(otterId: string): boolean }): void {
    this.mahjongSeatQuery = query;
  }

  /**
   * 驱动 Agent 对话：构建上下文 -> 创建 streaming 消息 -> invoke -> 事件映射 -> 完成/失败。
   * 行为实现。
   *
   * streaming 事件通过 messageBroadcaster.broadcastEvent 统一推送给所有订阅者。
   * onSSEEvent 可选覆盖（测试用），默认走 broadcastEvent。
   *
   * trace 兜底——已有链级 trace（DispatchChainEngine 注入）则直接执行；
   * 直连路径（scheduler/手动重试）生成新 traceId 并标记 source="direct"。
   */
  async invokeConversation(params: InvokeConversationParams): Promise<AgentTurnResult> {
    // A chain wrapper that drops the publisher must fail before creating an invoke.
    if (getTraceContext().source === "chain" && !params.onYieldCommitted) {
      throw new MissingYieldPublisherError();
    }
    // 牌局中对话侧防护：入座獺不进 LLM 推理（局中水位换世会打穿牌局上下文）——
    // 自动应答「打牌中」。判据 = RoomService.isSeated 精确谓词（非通用 isRunning——定时任务里的
    // 獺不误伤，大獭 10/16 裁决）。安全词例外：消息命中「停下」→ 放行走 LLM（L2 急停不能被牌局
    // 吞掉；reminder 已由链引擎附在消息尾随，扫到即放行）——过度放行是安全方向（顶多一轮 LLM）。
    // 扫描面口径：链引擎在 invoke 前已把 roster+未读批+触发消息拼进
    // userMessageContent（dispatch-chain-engine.ts:844 buildMessageWithContext → executeOneHop 全量透传）
    // ——批次/历史行里含「停下」同样命中放行，多消息批不是盲区；非链直调（scheduler/重试）无批次语义。
    if (this.mahjongSeatQuery?.isSeated(params.otterId) && scanStopWords(params.userMessageContent).matched.length === 0) {
      return this.blockSeatedInvoke(params);
    }
    if (getTraceContext().traceId) {
      return this.invokeConversationInner(params);
    }
    return runWithTrace({ traceId: newTraceId(), source: "direct" }, () => this.invokeConversationInner(params));
  }

  /** 入座獺的对话 invoke 拦截——speak entry 自动应答 + entry.speak 广播（实时气泡），
   *  不进 LLM、不建 invoke。返回合成 turn 结果：链引擎 fetchProducedMessage 查 invokes 无此 id →
   *  tsp 空 → 发言链自然收束（降级路径既有的容错语义，不新增分支）。 */
  private async blockSeatedInvoke(params: { otterId: string; conversationId: string }): Promise<AgentTurnResult> {
    const start = Date.now();
    const body = "【打牌中】我正在牌局里（对局进行中），这轮先不进推理——牌局结束后回来说话。";
    let entryId: string | undefined;
    try {
      const created = await this.sendEntry?.createSpeakEntry({
        conversationId: params.conversationId,
        otterId: params.otterId,
        body,
        metadata: { source: "mahjong-d2" },
      });
      entryId = created?.entry.id;
      if (created) {
        this.messageBroadcaster?.broadcastEvent(params.conversationId, {
          event: "entry.speak",
          data: {
            entryId: created.entry.id,
            otterId: params.otterId,
            body,
            otterName: created.entry.senderName,
            sequenceNum: created.entry.sequenceNum,
            createdAt: created.entry.createdAt,
          },
        });
      }
    } catch (err) {
      this.logger.warn('[mahjong-d2] seated auto-reply failed（仍拦截，不进 LLM）', {
        otterId: params.otterId,
        conversationId: params.conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.logger.info('[mahjong-d2] conversation invoke blocked (seated in mahjong game)', {
      otterId: params.otterId,
      conversationId: params.conversationId,
      entryId,
    });
    const d2Id = `d2-${crypto.randomUUID()}`;
    return { invokeId: d2Id, messageId: d2Id, duration: Date.now() - start };
  }

   
  /**
   * 外部接入对话的档位来源（对话级单源）。
   * Why：消息级 source=external 只覆盖外部事件；搭档本人从 web UI 在外部对话里发言、
   * 或任何后续 hop，都必须继续受限（否则攻击者文本与全工具档同处一个上下文面）。
   * fail-closed：读不到对话类别时抛错拒绝执行——不得默认降级为全权档。
   */
  private async externalProfileForConversationKind(conversationId: string): Promise<'restricted' | undefined> {
    if (!conversationId || !this.conversationRepo) return undefined;
    // 装配降级面：受限注入成部分桩（测试/旧装配）时无 getById——按「无对话级档位」处理，
    // 实际外部事件的档位仍由消息入口的 source=external 强制（双层保险不互相依赖）。
    const getById = this.conversationRepo.getById as unknown;
    if (typeof getById !== 'function') return undefined;
    let kind: string | undefined;
    try {
      kind = (await this.conversationRepo.getById(conversationId))?.kind;
    } catch (err) {
      throw new DomainError(`conversation profile lookup failed: ${err instanceof Error ? err.message : String(err)}`, 'validation');
    }
    return kind === 'external' ? 'restricted' : undefined;
  }

  /** 在 invoke/模型调用发生前执行外部对话日额度闸。超额只留可识别的系统错误条目供轮询适配器消费。 */
  private async assertExternalTokenBudget(conversationId: string): Promise<void> {
    const budget = this.externalTokenBudget?.dailyTokenBudgetPerConversation;
    if (budget === undefined || budget === 0) return;
    const sumUsage = this.invokeRepo?.sumConversationTokenUsage;
    if (typeof sumUsage !== 'function') {
      throw new DomainError('external token budget usage lookup is unavailable', 'validation');
    }
    const { start, end } = shanghaiDayRange(this.now());
    const used = await sumUsage.call(this.invokeRepo, conversationId, start, end);
    if (used < budget) return;
    const error = externalTokenBudgetExceeded(this.externalTokenBudget!.budgetExceededMessage);
    try {
      await this.sendEntry?.createSystemEntry({ conversationId, body: error.message });
    } catch (entryError) {
      this.logger.warn('[external-budget] rejection marker entry failed', {
        conversationId, error: entryError instanceof Error ? entryError.message : String(entryError),
      });
    }
    throw error;
  }

  // eslint-disable-next-line max-lines-per-function, max-statements, complexity -- 双路径迁移期；轮边界水位触发器 +3 语句（时机权回收应用层）；+invoke.start 身份透传 1 分支；水位写回 +2 语句（max-statements 覆盖已与 main 对齐）
  private async invokeConversationInner(params: InvokeConversationParams): Promise<AgentTurnResult> {
    const { otterId, conversationId, userMessageContent, onSSEEvent, retryCount = 0, images, batchMaxSeq, triggerMessageId, externalProfile: requestedProfile } = params;
    // （口径①）：对话级档位高于消息级——外部接入对话（kind=external）的
    // 任何 invoke 一律 restricted，不得被单条消息的 source（如搭档从 web UI 发言的 web 档）抬升。
    // 外层消息入口的 source 判定只覆盖“外部事件”，本闸覆盖“同一对话里的人类发言”与所有后续 hop。
    const externalProfile = requestedProfile ?? await this.externalProfileForConversationKind(conversationId);
    // fail-closed：外部身份命名不能替代持久化 source → profile 契约，失配时拒绝而非降级全工具。
    if (!externalProfile && params.senderId.startsWith('external:')) {
      throw new DomainError('external sender requires a persisted external source and restricted profile', 'validation');
    }
    if (externalProfile) await this.assertExternalTokenBudget(conversationId);
    const startTime = Date.now();

    const emitEvent = this.createPresentationEmitter(conversationId, onSSEEvent);

    // 记录 Agent 调用开始日志
    this.logger.info('Agent invocation started', {
      otterId,
      conversationId,
      messageLength: userMessageContent.length,
      ...(retryCount > 0 && { retryCount }),
    });

    /**
     * 水位交接触发器（invoke 轮边界检查——时机权从 Pi 钩子收回应用层）。
     *
     * 写回语义变为「换 session 交接」后，Pi 钩子内换 session 是竞态地狱（同构：
     * 外层 invoke 持锁+池引用），故时机权收回：每轮 invoke 开始前查上轮 ctxTokens，
     * 超过该獭模型的交接阈值（ctxTokens > handoffThresholdTokens，2026-09-20 需求变更：
     * 按模型直给已用 token 绝对值，旧全局 compactionReserveTokens 预留制退役）即执行统一交接。
     *
     * 检查密度取舍（反向）：从 Pi 每轮 LLM 调用边界降为 invoke 轮边界，
     * 轮内工具循环暴涨可能漏检——补偿 = SDK overflow 兜底（reserve=50K 贴溢出点，
     * U1 验证 overflow 判定独立于 reserve）。
     */
    let exactHandoff: AcceptedWatermarkHandoff | null = null;
    const signalClaim = params.exactSignalClaim;
    if (signalClaim) params = { ...params, exactSignalClaim: undefined, serialYield: true };
    if (params.exactHandoffClaim) {
      exactHandoff = await this.prepareClaimedWatermark(params, params.exactHandoffClaim, externalProfile);
      // The claim belongs to this registration, not to any later explicit restart/retry.
      params = { ...params, exactHandoffClaim: undefined };
    } else if (!signalClaim && !externalProfile && this.shouldTriggerWatermarkHandoff(otterId)) {
      this.logger.info('[handoff] watermark exceeded at invoke boundary, starting unified handoff', {
        otterId, conversationId,
        lastCtxTokens: this.handoffState.getLastCtxTokens(otterId),
        threshold: this.ctxWindowProvider?.getOtterHandoffThresholdTokens(otterId),
      });
      const accepted = await this.admitWatermarkHandoff(params);
      try {
        await this.runWatermarkHandoff(otterId, conversationId, accepted, '水位');
      } catch (err) {
        if (accepted) {
          if (!(err instanceof ExactWatermarkPermissionDenied)) await this.watermarkAdmission?.settleUnauthorized?.(otterId, accepted.ownership);
          throw err;
        }
        // 水位路径交接失败也计入熔断（锁冲突
        // （SessionLockConflictError——交接窗口内本獭 invoke 撞车，属正常互斥非合成失败）不计入，
        // 否则一次普通并发就会累积熔断计数。语义：锁冲突不该算「交接失败」。
        if (!isSessionLockConflictError(err)) {
          this.handoffState.noteHandoffOutcome(otterId, 'synthesis-failed');
        }
        // 交接失败（含 inProgress 撞车 conflict——
        //  交接窗口内本獭 invoke 正是「重启后 30 秒内发言」主场景）不杀本消息——
        // 同源：交接失败永不阻塞 invoke，照常走当前世。conflict 除外？不，
        //  水位入口的 conflict 只可能来自另一路交接已在进行（手动/熔断），本消息
        //  照旧执行是最安全的降级（旧世上下文继续，下轮再检水位）。
        this.logger.warn('[handoff] watermark handoff failed at invoke boundary, continuing with current session', {
          otterId, conversationId, error: err instanceof Error ? err.message : String(err),
          consecutiveFailures: this.handoffState.getConsecutiveFailures(otterId),
          lockConflict: isSessionLockConflictError(err),
        });
      }
      exactHandoff = accepted;
      // 交接完成后继续本 invoke——新世 session 由 restartSession 建立，本消息成为新世首个输入，
      // 起始档案经 dynamicContext（buildDynamicContext 读新 session.summary + 借用式 context）注入
    }

    if (exactHandoff) params = { ...params, serialYield: true };
    this.logger.debug('Building dynamic context', { otterId, externalProfile });
    /** 受限外部会话不能读取/消费普通 Otter 的会话摘要、借用式档案或工作区前情，
     * 也不能因普通会话的熔断/水位状态触发换世。当前事件与受限 durable 是唯一历史来源。 */
    if (!externalProfile && !exactHandoff) await this.circuitBreak?.maybeSecondaryCircuitBreak(otterId, conversationId);
    const dynamicContext: DynamicContext = externalProfile ? {} : await this.buildDynamicContext(otterId, conversationId);
    // 高危 healing 事件提醒——仅 big 獭消费（编排者处置义务），
    // small 獭 invoke 不取队列（队列滞留，大獭下轮补提醒）。失败不阻断主流程（台账在，提醒可再等）。
    // otterType 查询与下方 otter 复用：此处仅取 type，会话中 otter 主体仍在 streaming 消息创建后取。
    const invokedOtter = await this.queryOtter.getById(otterId);
    const otterType = invokedOtter?.type;
    if (!externalProfile && otterType === 'big') {
      const alerts = healingAlertRegistry.takeAll(conversationId);
      if (alerts.length > 0) {
        dynamicContext.healingAlerts = renderHealingAlerts(alerts);
        this.logger.info('Healing high alerts injected', { otterId, conversationId, count: alerts.length });
      }
      // pending 信号裁决提醒——协议义务的物理可见面（跨对话滞留，无二次提醒；超龄由 aging 落系统异常记录供分析）
      const signalAlerts = signalAlertRegistry.takeAll(conversationId);
      if (signalAlerts.length > 0) {
        dynamicContext.signalAlerts = renderSignalAlerts(signalAlerts);
        this.logger.info('Signal resolution alerts injected', { otterId, conversationId, count: signalAlerts.length });
      }
    }
    if (!externalProfile && this.scheduledTaskPendingRepo) {
      try {
        const otterName = invokedOtter?.name;
        const pendingItems = otterName
          ? await this.scheduledTaskPendingRepo.list(conversationId, otterName)
          : [];
        const scheduledTaskAlerts = otterName ? renderScheduledTaskAlerts(pendingItems, otterName) : undefined;
        if (scheduledTaskAlerts) {
          dynamicContext.scheduledTaskAlerts = scheduledTaskAlerts;
          this.logger.info('Scheduled task pending alerts injected', { otterId, conversationId, count: pendingItems.length });
        }
      } catch (err) {
        this.logger.warn('Scheduled task pending alert query failed (non-fatal)', {
          otterId, conversationId, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.logger.debug('Dynamic context built', { otterId, hasSummary: !!dynamicContext.sessionSummary, hasWorkspace: !!dynamicContext.workspacePath });

    this.logger.debug('Creating invoke (timeline model)', { otterId, conversationId });
    const otter = invokedOtter;
    const roomRoute = externalProfile ? undefined : this.agentInvoke.getExecutionRoute?.(conversationId);
    const sourceYield = params.yieldEntryId ? await this.sendEntry?.getEntryById(params.yieldEntryId) : undefined;
    const sourceInvoke = sourceYield?.invokeId ? await this.invokeRepo?.getInvokeById(sourceYield.invokeId) : undefined;
    const committedSource = sourceYield?.entryType === "yield" && sourceYield.status === "completed" &&
      sourceYield.conversationId === conversationId && sourceInvoke?.conversationId === conversationId &&
      !!sourceYield.invokeId && sourceYield.yieldTargets?.includes(otterId);
    if (roomRoute && params.yieldEntryId && !committedSource) {
      throw new DomainError('房间交棒缺少与当前接收方匹配的提交条目。', 'validation');
    }
    const receivedAssignmentId = committedSource && sourceInvoke.otterId !== otterId &&
      !externalProfile && !exactHandoff && !signalClaim ? sourceYield.id : undefined;
    const serialYieldId = roomRoute && params.serialYield && committedSource && sourceInvoke.otterId !== otterId ? sourceYield.id : undefined;
    const protectedAssignment = !!(sourceYield?.metadata?.assignmentRole || params.assignmentRole || params.requiredExecutionMachineIds?.length);
    const genuineTeamSource = protectedAssignment ? undefined : receivedAssignmentId;
    // 彻底切换：不再创建 streaming 主 message（messages 表停写 UI 消息）。
    // invoke 开始 = createInvoke + invoke_start entry + invoke.start SSE（唯一路径，失败硬抛）
    // traceId/trigger 证据随创建落 metadata——工作账本归属的确定性数据底座
    // （trace scope 由链引擎/入口注入，此处在 scope 内读取；重试链自然继承同一 traceId）。
    const { invoke, invokeStartEntry } = await this.sendEntry!.createInvoke({
      conversationId,
      otterId,
      triggerEntryId: exactHandoff?.triggerEntryId ?? triggerMessageId,
      exactOwnership: exactHandoff?.ownership ?? signalClaim,
      onExactStartFailed: exactHandoff ? this.onHandoffSignalsReady : undefined,
      metadata: {
        ...buildInvokeCreationMetadata(params.assignmentRole),
        ...(params.yieldEntryId && { yieldEntryId: params.yieldEntryId }),
        ...(exactHandoff && triggerMessageId && triggerMessageId !== exactHandoff.triggerEntryId && { chainTriggerEntryId: triggerMessageId }),
        ...(externalProfile ? { externalProfile } : {}),
        ...(params.requiredExecutionMachineIds?.length ? { requiredExecutionMachineIds: params.requiredExecutionMachineIds } : {}),
        ...(roomRoute ? { executionMode: ROOM_EXECUTION_MODE, roomEpoch: roomRoute.epoch } : {}),
      },
    }).catch(error => {
      if (error instanceof ExactWatermarkPermissionDenied) this.onHandoffSignalsReady?.();
      throw error;
    });
    const currentInvokeId = invoke.id;
    const publish = params.onYieldCommitted;
    const yieldHolderExcluded = !!params.assignmentRole || params.yieldHolderExcluded;
    const resolvedOtterName = resolveSpeakerName("otter", otterId, otter?.name) ?? otterId;
    // SSE: invoke.start（triggerEntryId = invoke_start entry id——时间线居中条目与 invoke 关联）
    // otter 实体在手则透传出生色（闭包透传，零额外查询；otter 为 null（已解散等）时缺省，前端展示回退）
    emitEvent({ event: "invoke.start", data: { invokeId: invoke.id, otterId, otterName: resolvedOtterName, conversationId, startedAt: invoke.startedAt, triggerEntryId: invokeStartEntry.id, otterType: otter?.type, otterColor: otter?.color ?? null } });
    this.logger.info('Invoke created', { invokeId: invoke.id, otterId, conversationId });

    const markExactSdkEntry = (exactHandoff || signalClaim) ? () => this.invokeRepo?.markExactSdkEntry?.(currentInvokeId) : undefined;

    const turnInput = this.buildTurnInput(params, currentInvokeId, startTime);

    // invokeId 进 trace scope（onEvent 回调与收尾日志自动携带）
    // 轮开始前快照 active 世代 id——停车后锁外换世前再读一次，若期间已被其他路径换世则去重跳过重复换世。
    const turnStartSessionId = externalProfile ? undefined : (await this.manageSession.getActiveSession(otterId).catch(() => null))?.id;
    const turn = runWithTrace({ messageId: currentInvokeId }, async () => {
      // 用闭包捕获自重启信号（orchestrator 不透传未知字段）
      // 扩展 modelAlias 字段——配额耗尽时应急切模型
      let pendingSelfRestart: { otterId: string; conversationId: string; summary?: string; modelAlias?: string; synthesizePast?: boolean } | undefined;

      // 创建 AttemptDriver 和 TurnCallbacks
      const driver = this.createAttemptDriver(otterId, conversationId, dynamicContext, emitEvent, { otterName: otter?.name, otterType: otter?.type, otterColor: otter?.color ?? null, onSelfRestart: (signal) => { pendingSelfRestart = signal; }, images, batchMaxSeq, currentInvokeId, externalProfile, requiredExecutionMachineIds: params.requiredExecutionMachineIds, scheduledEvidence: params.scheduledEvidence, serialYield: params.serialYield, yieldMode: params.yieldMode, yieldHolderExcluded, replyInput: params.replyInput, suppressReplyEvidence: params.suppressReplyEvidence,
        onYieldCommitted: publish && ((entryId, speakEntryId) => publish(entryId, currentInvokeId, speakEntryId)), teamSourceId: genuineTeamSource, serialYieldId,
        markExactSdkEntry,
      });
      // 彻底切换：invoke 态回调（无 failMessage→abort SDK 联动——handleAutoRetry 同 invoke 重试不再杀 session）
      const callbacks = this.createTurnCallbacks(emitEvent, otterId);

      const turnResult = this.withAdditionalDelta(await this.settleTurn(turnInput, driver, callbacks), undefined, true);

      /**
       * 一级熔断：orchestrator 上抛熔断信号（executeTurn 循环内不消费）→
       * restart + 写 circuit_break 事件 + 全新 invoke（新入口重新 buildDynamicContext，前情摘要随新 session.summary 注入）。
       */
      // 同 invoke 的 attempts 由 orchestrator 累加真实增量；递归重启的各段在下方合并。
      const retried = await this.recoverTurnResult(turnResult, params, emitEvent, turnStartSessionId);
      if (retried) return this.withAdditionalDelta(retried, turnResult.tokenUsageDelta, turnResult.tokenUsageComplete !== false);

      /**
       * 首哑信号消费（_circuitBreak 之后——circuit break 是系统级保护优先于场景级信号）。
       * fire-and-forget：首哑处置不嵌套当前 invoke（唤醒大獭走独立直连链），失败仅日志不影响当前收尾。
       */
      const firstDumb = ordinaryRecoveryValue(externalProfile, turnResult._firstDumb);
      if (firstDumb) {
        void this.handleFirstDumbSignal(firstDumb);
      }

      /**
       * 自重启信号：LLM 调用 restart_otter(self) 后，SDK 标记信号不执行 restart，
       * 由 agent-invoker 执行 restart + 全新 invoke（獭继续工作）。
       * Why 对齐 handleCircuitBreakSignal 模式：restart 后必须递归调用 invokeConversationInner，
       * 新 session 的 summary 仅在入口 buildDynamicContext 注入一次。
       */
      const selfRestart = ordinaryRecoveryValue(externalProfile, pendingSelfRestart);
      if (selfRestart) {
        const selfRestarted = await this.handleSelfRestartSignal(selfRestart, params, currentInvokeId);
        if (selfRestarted) return this.withAdditionalDelta(selfRestarted, turnResult.tokenUsageDelta, turnResult.tokenUsageComplete !== false);
      }

      // 死链修复：水位状态写回（此前 setLastCtxTokens 零调用 →
      // shouldTriggerWatermarkHandoff 永远 false → 水位交接从未触发）。ctxTokens 来自
      // turn 内 message_end usage（右栏实时口径同公式），换世后首 invoke 读不到 usage
      // 属自然语义（新世上下文为空）。
      const lastCtxTokens = ordinaryRecoveryValue(externalProfile, driver._lastCtxTokens);
      if (lastCtxTokens !== undefined && Number.isFinite(lastCtxTokens)) {
        this.handoffState.setLastCtxTokens(otterId, lastCtxTokens);
      }
      // 递归熔断/自重启的增量由 withAdditionalDelta 在递归边界统一合并，
      // 内层不得提前把 previousRestartDelta 加到返回值，否则每层都会重复计前段。
      return { ...turnResult, messageId: turnResult.invokeId };
    });
    const wake = exactHandoff && this.onHandoffSignalsReady;
    return wake ? turn.finally(wake) : turn;
  }

  private async prepareClaimedWatermark(params: InvokeConversationParams, claim: NonNullable<InvokeConversationParams['exactHandoffClaim']>, profile?: 'restricted'): Promise<AcceptedWatermarkHandoff> {
    const { conversationId, otterId, triggerMessageId, yieldEntryId } = params;
    const handoff = this.watermarkAdmission?.restore?.(claim);
    if (profile || this.agentInvoke.getExecutionRoute?.(conversationId) || !handoff
      || handoff.conversationId !== conversationId || handoff.otterId !== otterId
      || handoff.triggerEntryId !== triggerMessageId || handoff.triggerEntryId !== yieldEntryId) {
      throw new DomainError('Exact recovery does not match the original watermark self-yield', 'conflict');
    }
    if (!handoff.registered) {
      await this.runWatermarkHandoff(otterId, conversationId, handoff, '恢复');
    }
    return handoff;
  }

  private async runWatermarkHandoff(otterId: string, conversationId: string, accepted: AcceptedWatermarkHandoff | null, trigger: '水位' | '恢复') {
    try {
      return await this.unifiedHandoff(otterId, conversationId, {
        accepted, trigger, synthesizePast: trigger === '水位' && HANDOFF_SYNTHESIZE_PAST_DEFAULT,
      });
    } catch (error) {
      // unifiedHandoff has already released the session lock. Do not recheck a later grant.
      if (error instanceof ExactWatermarkPermissionDenied) this.onHandoffSignalsReady?.();
      throw error;
    }
  }

  private createPresentationEmitter(conversationId: string, onSSEEvent?: (event: SSEEvent) => void): (event: SSEEvent) => void {
    // Broken subscribers must not prevent a committed recipient from reaching its SDK invoke.
    return (event) => {
      try {
        if (onSSEEvent) onSSEEvent(event);
        else this.messageBroadcaster?.broadcastEvent(conversationId, event);
      } catch (error) {
        this.logger.warn("[invoke] presentation event failed", { conversationId, event: event.event, error: String(error) });
      }
    };
  }

  private withAdditionalDelta<T extends Pick<AgentTurnResult, "tokenUsageDelta" | "tokenUsageComplete">>(
    result: T,
    delta: AgentTurnResult["tokenUsageDelta"],
    deltaComplete: boolean,
  ): T {
    result.tokenUsageDelta = addTokenUsage(delta, result.tokenUsageDelta);
    result.tokenUsageComplete = deltaComplete && result.tokenUsageComplete !== false;
    return result;
  }

  private async settleTurn(input: TurnInput, driver: AttemptDriver, callbacks: TurnCallbacks): Promise<TurnResult> {
    const done = this.orchestrator.executeTurn(input, driver, callbacks);
    this.settlingTurns.set(input.invokeId, { done, handingOffRecovery: false });
    try {
      return await done;
    } finally {
      this.settlingTurns.delete(input.invokeId);
      this.retryContextByInvoke.delete(input.invokeId);
    }
  }

  private handleSdkAttemptError(invokeId: string, error: unknown): never {
    if (error instanceof HostShutdownInterruption) {
      // Fence intake synchronously before the orchestrator adjudicates this result.
      const turn = this.settlingTurns.get(invokeId);
      if (turn) turn.handingOffRecovery = true;
    }
    throw error;
  }

  /** 创建 AttemptDriver：包装 SdkInvokePort（currentInvokeId 必传） */
  private createAttemptDriver(
    otterId: string,
    conversationId: string,
    dynamicContext: DynamicContext,
    emitEvent: (event: SSEEvent) => void,
    opts: { otterName?: string; otterType?: string; otterColor?: string | null; onSelfRestart?: (signal: { otterId: string; conversationId: string; summary?: string; modelAlias?: string; synthesizePast?: boolean }) => void; images?: Array<{ type: "image"; data: string; mimeType: string }>; batchMaxSeq?: number; currentInvokeId: string; externalProfile?: 'restricted'; requiredExecutionMachineIds?: string[]; scheduledEvidence?: ScheduledExecutionEvidenceHandle; serialYield?: boolean; yieldMode?: "interrupt"; yieldHolderExcluded?: boolean; replyInput?: ReplyInput; suppressReplyEvidence?: boolean; onYieldCommitted?: YieldCommitted; teamSourceId?: string; serialYieldId?: string; markExactSdkEntry?: (() => void) | null },
  ): AttemptDriver {
    /** ctxTokens 旁路盒——TurnResult 不带 ctxTokens，闭包直改
     *  外部 let 不可行，driver 对象生命周期覆盖整个 turn，invokeConversationInner 收尾处
     *  读 driver._lastCtxTokens（类型上显式可选字段）写回 handoffState 水位状态。 */
    const ctxTokensBox = { value: undefined as number | undefined };
    const driver: AttemptDriver = {
      invoke: async (input: TurnInput, onEvent: (event: AgentStreamEvent) => void) => {
        const toolStarts = new Map<string, number>();
        /** toolCallCount 透传盒——handleStreamEvent 提取后闭包直改外部 let 不再可行，改盒式引用 */
        const countBox = { count: 0 };

        this.logger.debug('Calling agentInvoke.invoke', { otterId: input.otterId, invokeId: input.invokeId });
        const result = await this.agentInvoke.invoke(input.otterId, input.userMessageContent, {
          dynamicContext,
          conversationId: input.conversationId,
          messageId: input.invokeId, // SDK 层 messageId 语义 = abort/guard 键控（invokeId 承担）
          currentInvokeId: opts.currentInvokeId,
          beforeDurableSubmit: opts.markExactSdkEntry ?? undefined,
          externalProfile: opts.externalProfile,
          requiredExecutionMachineIds: opts.requiredExecutionMachineIds,
          scheduledEvidence: opts.scheduledEvidence,
          serialYield: opts.serialYield,
          yieldMode: opts.yieldMode,
          yieldHolderExcluded: opts.yieldHolderExcluded,
          replyInput: opts.replyInput,
          suppressReplyEvidence: opts.suppressReplyEvidence,
          emitEvent,
          onYieldCommitted: opts.onYieldCommitted,
          teamSourceId: opts.teamSourceId, serialYieldId: opts.serialYieldId,
          isHostAborted: () => this.userAbortedMessages.has(input.invokeId),
          ...(opts?.images && { images: opts.images }),
          batchMaxSeq: opts?.batchMaxSeq,
          onEvent: (e: AgentStreamEvent) => this.handleStreamEvent(e, input, otterId, emitEvent, opts, toolStarts, countBox, onEvent, conversationId),
        }).catch((error: unknown) => this.handleSdkAttemptError(input.invokeId, error));
        // 死链修复：invoke 结果 ctxTokens 写盒（水位状态数据源）
        ctxTokensBox.value = result.ctxTokens;
        // SDK 标记了自重启信号时，通知调用方（闭包捕获）
        if (result._selfRestart) opts?.onSelfRestart?.(result._selfRestart);
        return { result: result as unknown as InvokeResultShape, toolCallCount: countBox.count };
      },

      abort: (otterId: string, invokeId?: string) => {
        this.userAbortedMessages.add(invokeId ?? '');
        this.agentInvoke.abort(otterId, invokeId);
      },

      getInternalAbortReason: (invokeId: string) => {
        return this.agentInvoke.getInternalAbortReason(invokeId);
      },

      isUserAborted: (invokeId: string) => {
        return this.userAbortedMessages.has(invokeId);
      },

      getRetryErrorMessage: (invokeId: string) => {
        return this.retryContextByInvoke.get(invokeId);
      },
    };
    // ctxTokens 旁路盒经 defineProperty 挂 driver——AttemptDriver
    //  类型已显式声明 _lastCtxTokens 可选字段，消除消费侧 cast。
    Object.defineProperty(driver, '_lastCtxTokens', {
      get: () => ctxTokensBox.value,
      configurable: true,
    });
    return driver;
  }

  /** 彻底切换：系统消息唯一落点 = entries（system entry），messages 停写 */
  private async recoverTurnResult(
    turnResult: TurnResult,
    params: Parameters<typeof this.handleAutomaticRecoverySignals>[1],
    emitEvent: (event: SSEEvent) => void,
    turnStartSessionId?: string,
  ): Promise<AgentTurnResult | null> {
    if (turnResult.endUnconfirmed) return { ...turnResult, messageId: turnResult.invokeId };
    // 上下文触顶停车：池锁已随 session.prompt 返回在 finally 释放，此处锁外走完整 unifiedHandoff；
    // 护栏触顶/冲突未换世时返回 null 落回主闭包写回 lastCtxTokens 并返回当前 turnResult。
    if (turnResult._contextHandoff) {
      const { otterId, conversationId, senderId, onSSEEvent } = params;
      const handoffed = await this.handleContextHandoffSignal(turnResult._contextHandoff, { otterId, conversationId, senderId, onSSEEvent, turnStartSessionId });
      if (handoffed) return handoffed;
    }
    return this.handleAutomaticRecoverySignals(turnResult, params, emitEvent);
  }

  /** invoke 持久化回调集（createTurnCallbacks 拆分）：直透 send-entry 用例层 */
  private makeInvokePersistenceCallbacks(): Pick<TurnCallbacks,
    'getInvokeById' | 'updateInvokeStatus' | 'completeYieldedInvoke'
    | 'updateInvokeTokenUsage' | 'updateInvokeModel' | 'createInvokeEndEntry' | 'completeRoomUserInvoke' | 'markRoomUserEndUnconfirmed'
  > {
    const sendEntry = this.sendEntry!;
    return {
      completeYieldedInvoke: (input, name, attempt) => {
        // 正常交棒完成说明未陷死循环，清零运行中自动换世窗口计数。
        this.handoffState.clearContextAutoHandoffs(input.otterId);
        return sendEntry.completeYieldedInvoke(input, name, attempt);
      },
      markRoomUserEndUnconfirmed: (input,body) => sendEntry.markRoomUserEndUnconfirmed(input,body),
      completeRoomUserInvoke: (input,name,attempt) => sendEntry.completeRoomUserInvoke(input,name,attempt),
      getInvokeById: async (invokeId: string) => {
        const invoke = await sendEntry.getInvokeById(invokeId);
        if (!invoke) return null;
        return { status: invoke.status, toolCallCount: invoke.toolCallCount, roomUserYieldCommitted: invoke.metadata?.roomUserYieldCommitted === 1, roomTeamYieldCommitted: typeof invoke.metadata?.roomTeamAttempt === "string", talkingStonePassedTo: invoke.talkingStonePassedTo };
      },

      updateInvokeStatus: async (invokeId: string, status: 'completed' | 'failed' | 'aborted') => {
        await sendEntry.updateInvokeStatus(invokeId, status);
      },

      updateInvokeTokenUsage: async (invokeId: string, input: number, output: number, cacheRead?: number, cacheWrite?: number) => {
        await sendEntry.updateInvokeTokenUsage(invokeId, input, output, cacheRead, cacheWrite);
      },

      updateInvokeModel: async (invokeId: string, model: string) => {
        await sendEntry.updateInvokeModel(invokeId, model);
      },

      createInvokeEndEntry: async (invokeId: string, status: 'failed' | 'aborted', body?: string, returnTargets?: string[]) => {
        const invoke = await sendEntry.getInvokeById(invokeId);
        if (!invoke) return null;
        const end = await sendEntry.createInvokeEndEntry({
          conversationId: invoke.conversationId,
          invokeId,
          otterId: invoke.otterId,
          status,
          body,
        }, returnTargets);
        return end ? { entryId: end.id, body: end.body ?? '' } : null;
      },
    };
  }

  private async sendSystemEntry(convId: string, body: string) {
    const sendEntry = this.sendEntry!;
    const { entry } = await sendEntry.createSystemEntry({ conversationId: convId, body });
    this.logger.debug('System entry sent', { entryId: entry.id, conversationId: convId });
    // 契约收口：投影补 createdAt（SSE 载荷必含字段）
    return { id: entry.id, body: entry.body, sequenceNum: entry.sequenceNum, createdAt: entry.createdAt };
  }

  /** 创建 TurnCallbacks：invoke 生命周期 + SSE 事件推送（彻底切换：全部 invoke 化）
   * invoke 持久化回调收编 makeInvokePersistenceCallbacks（拆分守 max-lines） */
  private createTurnCallbacks(
    emitEvent: (event: SSEEvent) => void,
    otterId?: string,
  ): TurnCallbacks {
    return {
      ...this.makeInvokePersistenceCallbacks(),

      emitInvokeEnd: (invokeId: string, status: 'completed' | 'failed' | 'aborted', duration: number, stats?: { toolCallCount?: number; tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }; invokeEndEntryId?: string; endBody?: string; otterName?: string; otterType?: string; otterColor?: string | null }) => {
        emitEvent({ event: 'invoke.end', data: { invokeId, otterId: otterId ?? '', status, duration, endedAt: new Date().toISOString(), toolCallCount: stats?.toolCallCount, tokenUsage: stats?.tokenUsage, invokeEndEntryId: stats?.invokeEndEntryId, endBody: stats?.endBody, otterName: stats?.otterName, otterType: stats?.otterType, otterColor: stats?.otterColor ?? null } });
      },

      recordHealingEvent: async (input: HealingEventInput) => {
        if (!this.circuitBreak) return;
        await this.circuitBreak.recordHealingEvent(input);
      },

      // bounce 计数查询——直透 CircuitBreakSupport（无 healingRepo 时 circuitBreak 为 null，
      // 拋错交由 orchestrator fail-closed 升级；不静默返回 0，防「降级配置下无限回发」）
      getRecentGuardBounces: async (otterId: string, windowMs: number) => {
        if (!this.circuitBreak) throw new Error('guard bounce count unavailable: healing repo not configured');
        return this.circuitBreak.countRecentGuardBounces(otterId, windowMs);
      },

      // 疑似误拦降级通道数据源——滑窗内 bounce 事件列表（含 ruleId/ruleLayer/commandHead）。
      // classifyGuardInterceptReason 在 frameworks 层（guard-intercept-classify），usecases 禁直 import
      // （分层）——分类动作在 interface-adapters 回调实现内完成，orchestrator 只消费归一后的
      // currentRuleId/currentRuleLayer。处置：layer 随分类归一，供高危层文案中性化判定。
      getRecentGuardBounceEvents: async (otterId: string, windowMs: number, guardReason?: string) => {
        if (!this.circuitBreak) throw new Error('guard bounce events unavailable: healing repo not configured');
        const cls = guardReason ? classifyGuardInterceptReason(guardReason) : undefined;
        return this.circuitBreak.recentGuardBounceEvents(otterId, windowMs, cls?.ruleId, cls?.layer);
      },

      isCircuitBreakerEnabled: () => !!this.circuitBreak,

      isSessionCircuitBreakCreated: async (otterId: string) => {
        return this.circuitBreak ? this.circuitBreak.isSessionCircuitBreakCreated(otterId) : false;
      },

      sendSystem: (convId: string, body: string) => this.sendSystemEntry(convId, body),

      getOtterById: async (otterId: string) => {
        const otter = await this.queryOtter.getById(otterId);
        return otter ? { name: otter.name, type: otter.type, color: otter.color } : null;
      },

      // 首哑判定数据源——invokeRepo 缺省时拋错由 orchestrator fail-open
      // 降级（detectFirstDumb 外层 catch，回到现状静默终链）
      getInvokeCount: async (conversationId: string, otterId: string) => {
        if (!this.invokeRepo) throw new Error('invoke count unavailable: invoke repo not configured');
        const invokes = await this.invokeRepo.getInvokes(conversationId, { otterId });
        return invokes.length;
      },

      getPartnerLabel: async () => {
        return this.settingsRepo ? ((await this.settingsRepo.get(USER_DISPLAY_NAME_KEY))?.trim() || '搭档') : '搭档';
      },

      emitEvent,

      logger: this.logger,

      metrics: this.metrics,
    };
  }

  /**
   * 流事件埋点——工具调用/耗时/错误、SDK 自动重试、compaction。
   * 工具按 toolCallId 配对计时（对齐 circuit-breaker 的防御式配对）。
   */
  private recordStreamEventMetrics(e: AgentStreamEvent, toolStarts: Map<string, number>): void {
    if (!this.metrics) return;
    try {
      this.recordStreamEventMetricsInner(e, toolStarts);
    } catch (err) {
      /** onEvent 在 SDK 事件分发通道内同步执行，metrics 异常绝不能打断事件流 */
      this.logger.warn('stream event metrics failed (non-fatal)', {
        eventType: e.type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private recordStreamEventMetricsInner(e: AgentStreamEvent, toolStarts: Map<string, number>): void {
    if (!this.metrics) return;
    switch (e.type) {
      case "tool_execution_start": {
        this.metrics.recordToolCall(String(e.name ?? e.toolName ?? "unknown"));
        const toolCallId = e.toolCallId as string | undefined;
        if (toolCallId) toolStarts.set(toolCallId, Date.now());
        break;
      }
      case "tool_execution_end": {
        const tool = String(e.name ?? e.toolName ?? "unknown");
        this.recordToolEndMetric(e, tool, toolStarts);
        break;
      }
      case "auto_retry_start":
        this.metrics.recordRetry("sdk_auto");
        break;
      default:
        this.recordCompactionMetric(this.metrics, e);
        break;
    }
  }

  private recordCompactionMetric(metrics: AgentMetricsPort, event: AgentStreamEvent): void {
    const reason = typeof event.reason === "string" ? event.reason : "";
    if (event.type === "compaction_committed") metrics.recordCompaction(reason, false);
    if (event.type === "compaction_end" && typeof event.errorMessage === "string") metrics.recordCompactionFailure(reason);
  }

  /** 工具执行结束：按 toolCallId 配对计时 + 顶层 isError 错误计数 */
  private recordToolEndMetric(e: AgentStreamEvent, tool: string, toolStarts: Map<string, number>): void {
    const toolCallId = e.toolCallId as string | undefined;
    const start = toolCallId !== undefined ? toolStarts.get(toolCallId) : undefined;
    if (toolCallId !== undefined && start !== undefined) {
      this.metrics?.recordToolDuration(tool, Date.now() - start);
      toolStarts.delete(toolCallId);
    }
    /** 错误标志在事件顶层（result.isError 成功路径被 SDK 硬编码 false） */
    if (e.isError === true) this.metrics?.recordToolError(tool);
  }

  /**
   * retry 观测窗生命周期。
   * auto_retry_start：捕获 backoff 的底层错误（429 等）——backoff 期间 abort 时 err 通道
   * 拿不到 errorMessage，exit 分类从这里取归因上下文。
   * auto_retry_end(success=true)：retry 成功 = backoff 等待已结束、LLM 恢复干活——观测窗
   * 必须清空，否则陈旧 429 原文在「retry 成功后干活 N 分钟用户才 abort」（常态时机）时被
   * 误回填为「底层错误：429」——陈旧误归因比无归因更误导。
   * 只在 success===true 时清：abort 打断 backoff 时 SDK 也发 auto_retry_end(success:false)，
   * 无条件清会把正确归因一起清掉。
   */
  private trackRetryWindow(e: AgentStreamEvent, invokeId: string): void {
    if (e.type === "auto_retry_start") {
      const errorMessage = (e as { errorMessage?: unknown }).errorMessage;
      if (typeof errorMessage === "string" && errorMessage) {
        this.retryContextByInvoke.set(invokeId, errorMessage);
      }
    } else if (e.type === "auto_retry_end" && (e as { success?: unknown }).success === true) {
      this.retryContextByInvoke.delete(invokeId);
    }
  }

  /** 彻底切换：流式事件处理（SSE 转发 + speak entry 发射 + invoke_events 持久化 + 计数）
   * message_end → invoke.tick（右栏 ctx/工具计数实时化）+ ctx_window_used 落库 */
  // eslint-disable-next-line max-params, complexity, max-statements -- 事件管线需要完整上下文；事件分发本质是多分支；+compaction 失败上浮分支
  private handleStreamEvent(
    e: AgentStreamEvent,
    input: { invokeId: string },
    otterId: string,
    emitEvent: (event: SSEEvent) => void,
    opts: { otterName?: string; otterType?: string; otterColor?: string | null; currentInvokeId: string; externalProfile?: 'restricted' },
    toolStarts: Map<string, number>,
    toolCallCountBox: { count: number },
    onEvent: (e: AgentStreamEvent) => void,
    conversationId?: string,
  ): void {
    this.logger.debug('Agent event received', { invokeId: input.invokeId, eventType: e.type, toolName: e.name ?? e.toolName });
    this.recordStreamEventMetrics(e, toolStarts);
    this.trackRetryWindow(e, input.invokeId);
    // SDK 压缩失败上浮——compaction_end 携带 errorMessage 时 warn 留痕。
    // 9/22 事故实证：18:40 SDK threshold 压缩触发但摘要失败，compaction_end(errorMessage)
    // 走 _emit 普通订阅通道到达本处，但 otter 侧只记 metrics 不读 errorMessage——呼救被静默吞掉。
    // （session_compact_failed 走 extension 通道，subscribe 收不到，errorMessage 是唯一可达信号。）
    if (e.type === "compaction_end") {
      const errorMessage = (e as { errorMessage?: unknown }).errorMessage;
      if (typeof errorMessage === "string" && errorMessage) {
        this.logger.warn('SDK compaction failed', {
          invokeId: input.invokeId,
          otterId,
          reason: (e as { reason?: unknown }).reason,
          errorMessage,
        });
      }
    }
    if (e.type === "tool_execution_start") {
      toolCallCountBox.count++;
    }
    /** 结构化事件如实推送（agent.retry / compaction）；流式过程事件已停发（只落 invoke_events） */
    const sse = mapToSSEEvent(e);
    if (sse) {
      emitEvent({ event: sse.event, data: { ...sse.data, invokeId: input.invokeId } });
    }
    if (e.type === "tool_execution_end" && (e.name ?? e.toolName) === "speak") {
      this.logger.debug('speak tool executed', { invokeId: input.invokeId });
      // 彻底切换 + 语义清理：speak 是原子工具调用（无流式生命周期）——
      // 落库即 completed，单事件 entry.speak 携带全量 body 一次性渲染完整气泡。
      // entry.start 伪事件已退役（原与 entry.speak 背靠背同数据发射，纯为模拟不存在的占位生命周期）。
      const speakDetails = (e.result as { details?: { entryId?: string } } | undefined)?.details;
      if (speakDetails?.entryId) {
        const resolvedName = resolveSpeakerName("otter", otterId, opts?.otterName) ?? otterId;
        const entryId = speakDetails.entryId as string;
        const body = String((speakDetails as { body?: unknown }).body ?? "");
        // 契约收口：sequenceNum/createdAt 必含——已读游标与排序数据源（缺席即红点僵死）
        const sequenceNum = (speakDetails as { sequenceNum?: number }).sequenceNum;
        const createdAt = (speakDetails as { createdAt?: string }).createdAt;
        const replyOrigin = (speakDetails as { replyOrigin?: ReplyOriginDTO }).replyOrigin;
        // attachments 透传——speak 工具暂无附件写入源，details 无此字段时缺席；
        // IM 出站通道见 data.attachments 缺失即按 entryId 补拉（entry 读出链自带投影，见双通道实现）。
        // -运行时闸防畸形穿透（接入前 details 恒无此字段，闸为未来接入者驻守）
        const rawAttachments = (speakDetails as { attachments?: unknown }).attachments;
        const speakAttachments = Array.isArray(rawAttachments) ? (rawAttachments as Array<Record<string, unknown>>) : undefined;
        emitEvent({ event: "entry.speak", data: { entryId, invokeId: opts.currentInvokeId, otterId, body, otterName: resolvedName, otterType: opts.otterType, otterColor: opts.otterColor ?? null, ...(sequenceNum != null && { sequenceNum }), ...(createdAt && { createdAt }), ...(replyOrigin && { replyOrigin }), ...(speakAttachments && speakAttachments.length > 0 && { attachments: speakAttachments }) } });
      }
    }
    // 彻底切换：流式过程唯一存储 = invoke_events（message_events 停写）
    // 落库后广播 invoke.event（弹窗实时观察）——需 otterId/conversationId 路由上下文
    this.persistInvokeEvent(e, opts.currentInvokeId, { otterId, conversationId });
    // message_end → invoke.tick（ctx 窗口占用快照 + 工具计数，右栏实时化）
    if (e.type === "message_end") {
      this.emitInvokeTick(e, {
        otterId, conversationId, invokeId: opts.currentInvokeId,
        toolCallCount: toolCallCountBox.count, externalProfile: opts.externalProfile,
      }, emitEvent);
    }
    // 传递事件给 orchestrator
    onEvent(e);
  }

  /** message_end 提取 usage → 发射 invoke.tick + ctx_window_used 落库。
   *  usage.totalTokens = input+output+cacheRead+cacheWrite（实测 pi session jsonl 验证，不含 reasoning）。
   *  usage 缺失（SDK 版本差异/部分 provider 不报）→ 静默不发射，右栏显示 '—' 兑底（AT-11）。
   * 同步实时写回 lastCtxTokens——水位随流式每轮更新，交接判定（invoke 开头
   *  shouldTriggerWatermarkHandoff）永远拿最新值。此前唯一写回点在 invoke 成功收尾，overflow/截断的
   *  invoke 恰好不留水位证据 → 满 buffer 獭交接永不触发、反复被触发反复 400（《主目录污染》僵尸死循环）。 */
  private emitInvokeTick(
    e: AgentStreamEvent,
    ctx: { otterId: string; conversationId?: string; invokeId: string; toolCallCount: number; externalProfile?: 'restricted' },
    emitEvent: (event: SSEEvent) => void,
  ): void {
    const usage = extractMessageEndUsage(e);
    if (usage == null) return;
    const ctxWindowUsed = usage.totalTokens ?? (usage.input + usage.output + usage.cacheRead + usage.cacheWrite);
    if (!Number.isFinite(ctxWindowUsed) || ctxWindowUsed <= 0) return;
    // 每轮流式返回即更新交接水位——不等 invoke 收尾（收尾路径在失败时不会执行）
    // 外部 durable 与普通 Otter 水位分属不同生命周期；实时事件也不能污染共享 otterId 状态。
    if (!ctx.externalProfile) this.handoffState.setLastCtxTokens(ctx.otterId, ctxWindowUsed);
    const ctxMax = this.getCtxMax(ctx.otterId);
    if (ctx.conversationId) {
      emitEvent({ event: "invoke.tick", data: { invokeId: ctx.invokeId, otterId: ctx.otterId, conversationId: ctx.conversationId, ctxWindowUsed, ctxMax, toolCallCount: ctx.toolCallCount } });
    }
    // 落库（刷新恢复用）：失败静默降级——右栏仅丢实时性，不影响主流程
    this.sendEntry?.updateInvokeCtxWindowUsed(ctx.invokeId, ctxWindowUsed).catch((err: unknown) => {
      this.logger.warn(`Failed to persist ctx_window_used for ${ctx.invokeId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** 流式事件同步落 invoke_events（Session 弹窗数据源）+ 工具计数递增 */
  private persistInvokeEvent(e: AgentStreamEvent, invokeId: string, ctx?: { otterId?: string; conversationId?: string }): void {
    const sendEntry = this.sendEntry;
    if (!sendEntry) return;
    const ievt = mapToInvokeEventInput(e);
    if (ievt) sendEntry.appendInvokeEvent(invokeId, ievt.eventType, ievt.payload).then((saved: unknown) => {
      /** 落库成功后广播 invoke.event（Session 弹窗观察模式）。
 *  广播是 fire-and-forget 增量通道：落库才是真相源，弹窗重新打开时全量拉取补齐。
 *  主界面不渲染此事件（弹窗独享）——不会引起主界面 re-render */
      const s = saved as { id?: string; sequenceNum?: number; createdAt?: string } | null;
      if (s?.id != null && s.sequenceNum != null) {
        this.messageBroadcaster?.broadcastEvent(ctx?.conversationId ?? "", {
          event: "invoke.event",
          data: {
            invokeId,
            otterId: ctx?.otterId ?? "",
            conversationId: ctx?.conversationId,
            event: {
              id: s.id,
              eventType: ievt.eventType,
              payload: ievt.payload,
              sequenceNum: s.sequenceNum,
              createdAt: s.createdAt ?? new Date().toISOString(),
            },
          },
        });
      }
    }).catch((err: unknown) => {
      const m = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to persist invoke event for ${invokeId}: ${m}`);
    });
    if (e.type === "tool_execution_start") {
      sendEntry.incrementInvokeToolCallCount(invokeId).catch(() => {});
    }
  }

  /** 中断 Agent 生成（UA-2: 调用 SdkInvokePort.abort()）；标记按 invokeId 键控 */
  abort(otterId: string, invokeId: string): boolean {
    const turn = this.settlingTurns.get(invokeId);
    if (this.shutdownStopIntake === 'closed' ||
      (this.shutdownStopIntake === 'draining' && (!turn || turn.handingOffRecovery))) return false;
    this.userAbortedMessages.add(invokeId);
    this.agentInvoke.abort(otterId, invokeId);
    return true;
  }

  beginHostShutdown(): void {
    this.shutdownStopIntake = 'draining';
  }

  async drainAcceptedStops(): Promise<void> {
    this.shutdownStopIntake = 'closed';
    // The SDK closing does not imply the app's aborted terminal transaction completed.
    // Keep SQLite open for turns with an accepted stop, but not for unrelated work.
    await Promise.allSettled([...this.settlingTurns]
      .filter(([invokeId]) => this.userAbortedMessages.has(invokeId))
      .map(([, turn]) => turn.done));
  }

  /** 已有 completed 账的续轮只有同时具备当前 SDK 归属与未结束的续轮发言，才接受停止。 */
  abortCompletedContinuation(invoke: Invoke): boolean {
    const { id, otterId, status, metadata } = invoke;
    if (status !== 'completed' || metadata?.externalProfile === 'restricted'
      || !this.agentInvoke.isActivePooledInvoke?.(otterId, id)
      || !this.sendEntry?.hasOpenCompletedContinuation(id)) return false;
    // 读 SQLite 与标记取消必须在同一同步段，避免成功已经抢先落账还回 202。
    return this.abort(otterId, id);
  }

  /** 目标獭是否有存活执行现场——委托 SdkInvokePort.isRunning
   *  （PiSessionFactory：activeSessions + 池内 streaming 的 U3 口径同源）。
   *  scheduler 孤儿 running 执行扫描判活消费；端口未实现按无存活（false）。 */
  isRunning(otterId: string): boolean {
    return this.agentInvoke.isRunning?.(otterId) ?? false;
  }

  /** 构建 DynamicContext：会话摘要（前情）。记忆召回由 agent 通过 search_memory tool 主动触发。
   * 换世首轮注入——sessionSummary/workspacePath 仅在新世首轮注入（session 尚无
   *  user 消息），后续轮次历史里已有原文，不再重复拼接（实测每轮重复 ~780 字符逐字节相同）。
   * 红线不破：熔断 restart / 水位交接后都是新 session（无 user 消息）→ 首轮注入 ✓ */
  private async buildDynamicContext(
    otterId: string,
    conversationId: string,
  ): Promise<DynamicContext> {
    const ctx: DynamicContext = {};

    // 首轮判定。entries 门面缺失（mock/旧装配）或读取失败 → 保守视为首轮（宁重复不丢失）
    const isFirstTurn = await this.probeFirstTurn(otterId, conversationId);

    try {
      let session = await this.manageSession.getActiveSession(otterId);
      if (!session) {
        /**
         * 兜底：agent 会话存在但 domain 账本缺失（存量獭/异常路径）时补登记，
         * 保证「有 agent 会话 ⟹ 有 active domain session」，restart/dissolve 不再空操作。
         * 挂在这是因此处每次 invoke 本来就查一次 getActiveSession，零额外读放大，
         * 且 web/飞书/定时任务全部汇入本 invoker。
         *
         * 源头堵漏：backfill 前查 otter 状态——dissolved 獭不得建行。
         * 修的是路由器不再点火 dissolved，但本兜底是另一入口：任何触达 dissolved
         * 獭的 invoke 路径都会在此产生幽灵 otter_sessions 行（事故实证，6b1042ae）。
         * dissolved 獭 invoke 本身就是异常，让后续路径因无 session 自然报错，不静默补账。
         */
        const otter = await this.queryOtter.getById(otterId).catch(() => null);
        if (otter && otter.status !== 'active') {
          this.logger.warn('Skip domain session backfill for non-active otter', {
            otterId, otterStatus: otter.status, action: 'session_backfill_rejected',
          });
        } else {
        try {
          session = await this.manageSession.createSession(otterId);
          this.logger.info('Backfilled missing domain session on invoke', { otterId, action: 'session_backfill' });
        } catch (backfillErr) {
          /**
           * 并发补登记撞 conflict 属良性（他人已建）；其余失败必须留痕——
           * 兜底坏掉的唯一表现是 restart 再次静默空操作（原 bug 复发）。
           */
          this.logger.warn('Domain session backfill failed, re-reading active session', {
            otterId,
            error: backfillErr instanceof Error ? backfillErr.message : String(backfillErr),
          });
          session = await this.manageSession.getActiveSession(otterId).catch(() => null);
        }
        }
      }
      if (session?.summary && isFirstTurn) {
        ctx.sessionSummary = session.summary;
      }
    } catch (err) {
      this.logger.warn(`Session lookup failed for otter ${otterId}, degrading to no-session context:`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // 从 otter_context 恢复交接上下文（借用式，消费即删）
    await restoreHandoffContext(otterId, ctx, this.manageContext, this.logger);

    // 工作区路径恒定不变，同归首轮注入组（移自 invokeConversation 的每轮注入）
    if (isFirstTurn) {
      await this.injectWorkspacePath(ctx, conversationId);
    }

    return ctx;
  }

  /** 构建 TurnInput。originalUserMessage 单独保留——retry 会覆写 userMessageContent 为系统提醒文案，熔断摘要必须取原始消息 */
  private buildTurnInput(
    params: { otterId: string; conversationId: string; userMessageContent: string; senderId: string; retryCount?: number; manualRetry?: boolean },
    invokeId: string,
    startTime: number,
  ): TurnInput {
    const { otterId, conversationId, userMessageContent, senderId, retryCount = 0, manualRetry = false } = params;
    return {
      otterId,
      conversationId,
      invokeId,
      userMessageContent,
      originalUserMessage: params.userMessageContent,
      senderId,
      retryCount,
      manualRetry,
      attemptStartTime: startTime,
    };
  }

  /** 注入对话工作区路径到 DynamicContext */
  private async injectWorkspacePath(ctx: DynamicContext, conversationId: string): Promise<void> {
    if (!this.workspaceGateway) return;
    const ok = await this.workspaceGateway.exists(conversationId);
    if (ok) {
      ctx.workspacePath = this.workspaceGateway.getWorkspacePath(conversationId);
    }
  }
  /**
   * 统一交接入口——所有触发场景（水位/手动/自重启/熔断）的单一 handoff 动作。
   *
   * 时序（方案「交接时序」节，同步原子 + 冻结窗口）：
   * T_start: 取 per-otter 锁（等当前 turn 结束），持锁至交接完成——窗口内该獭
   *          invoke 全部锁排队（冻结：旧世不接新单），档案切片在此刻锁定（快照一致）。
   * 窗口内:  原料收集（jsonl 切片 + 状态盘点 + prefetch）→ synthesizePast 时影子通道合成
   *          （不触锁不入池）→ 组装叠加式档案。
   * T_done:  restartSession 换世（reason 按场景）→ 释放锁 → 排队消息由新世消化。
   *
   * 降级链（不变量：交接失败永不阻塞重启）：
   * - 合成失败/超时/空/截断 → 机械转储档案（buildMechanicalArchive），照样换世
   * - synthesizePast=false → 跳过合成，档案 = 自总结（必有）+ 机械档案
   * - jsonl 空/缺失 → 同上（首哑复活场景前世为空）
   * - restartSession 失败 → 补偿删除借用式 context，错误上抛（调用方决定重试）
   */
  // eslint-disable-next-line max-statements, complexity, max-lines-per-function -- 统一交接：持锁+原料收集+合成+降级链+换世同内聚（拆分会割裂 T_start 快照一致性——原料必须在持锁后同一闭包内收集）
  private async unifiedHandoff(
    otterId: string,
    conversationId: string,
    params: {
      trigger: '水位' | '手动' | '自重启' | '熔断' | '恢复';
      selfSummary?: string;
      accepted?: AcceptedWatermarkHandoff | null;
      synthesizePast: boolean;
      modelAlias?: string;
      /** 层积岩清理：lockMode 'none' 死分支删除（注释自认无调用方，
       *  所有触发路径均 'acquire'）——交接窗口的冻结互斥不再有「跳过取锁」的口子。 */
      /** 需求变更（2026-09-20）：交接进度系统消息通道（前端 entry.system SSE 消费）。
       *  缺省 true；测试可注入 false 关闭。 */
      progressEntry?: boolean;
      /** 与当前上下文实际池锁同源的锁 key（缺省回退 session:${otterId}） */
      lockKey?: string;
    },
  ): Promise<OtterSession> {
    const { trigger, selfSummary, synthesizePast, modelAlias, progressEntry = true } = params;

    // 防重入（同獭并发交接：手动重启连点 / 水位与手动撞车）
    if (this.handoffState.isInProgress(otterId)) {
      throw new DomainError(`[handoff] already in progress for ${otterId}`, "conflict");
    }
    this.handoffState.setInProgress(otterId, true);
    // 换世统一在入口清水位状态（任何 await 前）——
    //  无论后续走合成/机械/降级/裸重启哪条路径，换世后都不残留旧世 ctxTokens，
    //  防误触发水位二次换世。此前 clearLastCtxTokens 在 restartSession 成功后，
    //  降级/异常路径绕过 → 残留。
    this.handoffState.clearLastCtxTokens(otterId);

    /** 交接进度系统消息（需求变更 2026-09-20：等待要有反馈）。失败静默——UX 反馈不阻塞交接主线。 */
    /** otterDisplay 求值加容错——queryOtter.getById
     *  抛错时模板实参求值（在 try 外）会泄漏 inProgress → 永久 409。fallback 到 otterId
     *  兜底（进度消息降级为「獭 <id>」），异常不穿透 sendProgress 调用点。 */
    const otterDisplay = async (): Promise<string> => {
      try {
        const o = await this.queryOtter.getById(otterId);
        return o ? `${o.type === 'big' ? '大獭' : '小獭'}「${o.name}」` : otterId;
      } catch {
        return otterId;
      }
    };
    const sendProgress = async (body: string): Promise<void> => {
      if (!progressEntry) return;
      try {
        const sysMsg = await this.sendSystemEntry(conversationId, body);
        this.messageBroadcaster?.broadcastEvent(conversationId, {
          event: 'entry.system', data: { entryId: sysMsg.id, content: sysMsg.body, sequenceNum: sysMsg.sequenceNum, createdAt: sysMsg.createdAt },
        });
      } catch (err) {
        this.logger.warn('[handoff] progress entry failed (non-fatal)', {
          otterId, conversationId, error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    if (progressEntry) {
      // 文案诚实：进度文案只说此刻确定的事——「正在重启獭生」，
      //  不预告「前世总结中」（可能随后降级为机械档案，预告即撒谎）；删掉「预计 5-15 秒
      //  最长约 1 分钟」（合成实际超时上限 300s，给的时间框是错的）。
      //  trigger 文案分场景：手动/自重启/熔断各有语境，不统一说「上下文已满」
      //  （自重启是配额切换/污染重置，熔断是快速止损——只有水位才是「上下文已满」）。
      const phaseLabel = trigger === '水位'
        ? `⏳ ${await otterDisplay()}的上下文已满，正在重启獭生并封装前世档案…`
        : `⏳ ${await otterDisplay()}正在重启獭生${synthesizePast ? '，前世档案生成中' : ''}…`;
      await sendProgress(phaseLabel);
    }

    // 冻结窗口：持锁直到交接完成——所有触发路径统一 'acquire'（lockMode 死分支已删，
    // 层积岩清理）。
    // acquireSessionLock 挪进 try——此前在 try 外，
    //  超时抛错时 finally 的 setInProgress(false) 不执行（try/finally 尚未进入），该獭
    //  永久 409 conflict（acquireSessionLock 超时路径正是本 PR 激活的）。
    let releaseLock: (() => void) | undefined;
    try {
      releaseLock = await this.agentInvoke.acquireSessionLock?.(otterId, params.lockKey);

      // ---- 原料收集（持锁后快照一致）----
      const workspacePath = this.workspaceGateway?.getWorkspacePath(conversationId);
      // queryOtter.getById 合并进同一 Promise.all（此前 1047/1118 两处
      //  重复查询）；切片返回值扩为 {slice, degradeReason}——切片失败的降级原因
      //  （empty-session / jsonl-read-fail）随原料一起上抛，供合成跳过与档案文案定位。
      const [lineageInfo, inventoryOutcome, prefetch, sliceOutcome, otter, openMattersOutcome] = await Promise.all([
        this.resolveHandoffLineage(otterId),
        this.collectInventoryText(conversationId, otterId, workspacePath),
        this.buildSynthesisPrefetch(conversationId, otterId),
        this.collectJsonlSlice(otterId, conversationId),
        this.queryOtter.getById(otterId),
        // 机械供料 handoff_open_matters——本对话未闭环 matters 清单。
        // 确定性字段不进叙事合成（matter 表活在 session 之外，獭生封存 ≠ 事情失传）。
        // matterRepo 未注入（旧装配）时降级空——机械供料是增强不是交接硬依赖；
        // H3：失败/未装配显式标 incomplete，不静默伪装「无待办」。
        this.collectOpenMatters(conversationId),
      ]);
      // H3 交接采集可信度：inventory 项不可用 + matters 关键失败 → incomplete，
      // 标注行随盘点文本进档案与合成原料（保留可降级裸重启语义——不阻塞，只可见）
      const incompletenessReasons = [
        ...inventoryOutcome.incompleteReasons,
        ...(openMattersOutcome.failed ? [openMattersOutcome.reason ?? 'matters 采集失败'] : []),
      ];
      const openMattersText = openMattersOutcome.text;
      const inventoryText = incompletenessReasons.length > 0
        ? `> ⚠ 交接采集不完整（${incompletenessReasons.join('；')}）——盘点中的「不可用」项非真空，接世后优先复核未闭环事项\n${inventoryOutcome.text}`
        : inventoryOutcome.text;
      if (incompletenessReasons.length > 0) {
        this.logger.warn('[handoff] collection incomplete', { otterId, conversationId, reasons: incompletenessReasons });
      }
      const { slice, degradeReason: sliceDegradeReason, compactionOnly } = sliceOutcome;
      const otterNameResolved = otter?.name ?? otterId;
      // 换模型换世——目标模型与当前 active session 模型不同则重置熔断计数（此前模型卡死
      //  连炸 2 次熔断后，换模型本可解锁却被旧计数永久锁住；换模型=换合成行为主体，旧失败不迁移）。
      if (modelAlias) {
        const activeModelAlias = (await this.manageSession.getActiveSession(otterId).catch(() => null))?.modelAlias;
        if (activeModelAlias && modelAlias !== activeModelAlias
          && this.handoffState.getConsecutiveFailures(otterId) > 0) {
          this.handoffState.clearHandoffFailures(otterId);
          this.logger.info('[handoff] modelAlias change, resetting circuit breaker count', {
            otterId, from: activeModelAlias, to: modelAlias,
          });
        }
      }

      // 机械档案四件（秒级，必有）：近期保留段（jsonl 切片序列化——起
      // 为固定条数的最近 speak 纯 text，单条超长裁剪）+ 状态盘点 + 文件轨迹 + 谱系
      // slice 恒返回结构——slice undefined 只有「真空 session / jsonl 读失败」
      //  两种形态（reason 随 sliceDegradeReason 上抛）；「无 speak 有原料」slice 非空、
      //  keptEntries=[]，保留段标注「前世无发言」但原料照送合成。两种形态都降级 DB 兜底保留段。
      // 全 compaction 形态 slice 也非空（恒返回结构），但 messagesToSummarize 为空——
      //  由 !hasMaterial 分支按 compactionOnly 标记标为 'compaction-only'（非 empty-session），
      //  档案/完成文案按枚举文案区分「真空」与「全压缩」。
      const hasKept = !!slice && (slice.keptEntries?.length ?? 0) > 0;
      const recencyBase = slice
        ? hasKept
          ? this.engine!.serializeKeptWindow(slice)
          : '（前世无发言——纯工具轮 session，叙事合成照跑；历史脉络见下方叙事摘要）'
        : await this.collectRecencyWindowFallback(conversationId);
      // 旧世 session jsonl 文件路径锚——保留段截断标记指向的原文落点，
      // 附在保留段末尾（叙事/机械两种档案形态都在此处渲染保留段；谱系节在机械档案中
      // 不存在、叙事档案里由 LLM 生成且 gen 代数推导对行数敏感，均不适合承载）。
      // 必须在 restartSession 之前收集——此后 agent_sessions 账本已翻到新世。
      const recencyWindow = recencyBase ? await this.appendSessionFileAnchor(otterId, recencyBase, conversationId) : recencyBase;
      const fileTrail = workspacePath
        ? this.engine!.renderFileTrail({ modified: [], readOnly: [], workspaceFiles: this.engine!.scanWorkspaceFiles(workspacePath) })
        : '';

      // ---- 叙事合成（synthesizePast=true 时；影子通道，不触锁）----
      // 合成触发条件改为「synthesizePast && 原料非空」——保留段空
      //  （keptEntries=[]）不再连坐废掉整个合成（此前 slice undefined 就跳过合成，把「无 speak
      //  但有工具轮原料」误判为「无可压缩内容」，事故实证：6 秒空 speak session 拿到机械档案）。
      // 死循环熔断——连续 ≥2 次合成失败则跳过合成直接机械档案
      // （9/23 压缩死亡链：失败后 continuing with current session → ctx 继续涨 → 再触发再失败）。
      // 注释口径修正：清零挂「合成成功」而非「交接成功」——交接成功但
      //  合成降级（机械档案）不清零，计数继续累积，下次交接熔断分支生效。
      // 判定去掉 synthesizePast && 前缀——熔断重启真实路径传
      // synthesizePast=false（快速止损），若保留前缀则该条件恒 false、circuit-open 分支永不
      //  命中，虚假归因原样存在。计数≥2 无论触发方传什么都该归因 circuit-open（熔断是系统
      // 强制，非用户选择）；的 synthesizePast=false 只控制「跑不跑合成」，不影响 reason 归因。
      const priorFailures = this.handoffState.getConsecutiveFailures(otterId);
      const skipSynthesisByCircuitBreaker = priorFailures >= 2;
      // 原料非空判定：slice 恒返回结构后，slice undefined = 真空/jsonl 读失败（原料不可得）；
      //  slice 非空则看 messagesToSummarize（保留段之外全量，含无 speak 时的全量消息）。
      //  第三形态（全 compaction entry、无普通消息）：slice 非空但 messagesToSummarize 为空——
      // !hasMaterial 分支按 compactionOnly 标记标为 'compaction-only'，不再笼统为空 session。
      const hasMaterial = !!slice && slice.messagesToSummarize.length > 0;
      if (skipSynthesisByCircuitBreaker) {
        // 熔断开启——reason 贯穿日志 + 完成文案可见
        // （不再叠 synthesizePast &&——熔断重启传 false 时也要打这条 warning，
        // 否则真实熔断路径静默跳过，「熔断可见」在日志层同样失效）
        this.logger.warn('[handoff] synthesis circuit breaker open: consecutive failures >= 2, forcing mechanical archive', {
          otterId, trigger, priorFailures, synthesizePast, degradeReason: 'circuit-open',
        });
      }
      let narrativeSummary: string | undefined;
      let degradeReason: HandoffDegradeReason | undefined;
      // F4：降级错误摘要——随档案自证（不依赖进程日志存活）
      let degradeErrorDetail: string | undefined;
      // circuit-open 判定先于 !synthesizePast——熔断重启传
      // synthesizePast=false（快速止损），若 !synthesizePast 优先级最高会把熔断场景归因成
      // 「触发方选择跳过」（虚假归因：没人选，是熔断强制），「熔断可见」在熔断重启主路径
      //  不成立。现让 circuit-open 优先命中：熔断场景完成文案显「熔断强制机械」而非「触发方选择」。
      if (skipSynthesisByCircuitBreaker) {
        degradeReason = 'circuit-open';
      } else if (!synthesizePast) {
        // 触发方显式关闭合成——用户选择，非降级（档案文案如实标注）
        degradeReason = 'user-off';
      } else if (!hasMaterial) {
        // 原料不可得——真空 session / jsonl 读失败 / 全 compaction 极端形态（不再因保留段空误闯此分支）
        // slice 非空但 messagesToSummarize 为空 + entries 全 compaction → 'compaction-only'
        //  （该形态下 collectJsonlSlice 的 degradeReason 是 undefined，不能再用兜底 empty-session 笼统归因）
        degradeReason = sliceDegradeReason ?? (compactionOnly ? 'compaction-only' : undefined);
        this.logger.info('[handoff] no material to synthesize, mechanical archive only', {
          otterId, trigger, degradeReason,
        });
      }
      if (synthesizePast && !skipSynthesisByCircuitBreaker && hasMaterial) {
        try {
          const prompt = this.engine!.buildNarrativeSynthesisPrompt({
            otterName: otterNameResolved,
            oldSessionId: lineageInfo.oldSessionId,
            trigger,
            messagesToSummarize: slice.isSplitTurn
              ? [...slice.messagesToSummarize, ...slice.turnPrefixMessages]
              : slice.messagesToSummarize,
            previousSummary: slice.previousSummary,
            lineage: lineageInfo.lineage,
            selfSummary,
            stateInventoryText: inventoryText,
            prefetch,
            // （M-12b165a7）：matters 供料进合成原料（此前仅档案段——叙事路径漏件）
            openMatters: openMattersText,
            // 预算裁剪（丢最老保最近）——目标窗口缺省时取合成模型覆盖值或该獭当前模型
            contextWindowTokens: this.resolveSynthesisContextWindow(otterId, modelAlias),
            // 观测锚：trim 日志（输入/固定段实测/预算/dropped/最终 prompt 长度）——
            //  「裁没裁」从此可查（9/24 生产 vs 探针数字偏差的定谳锚）。
            onTrim: (r) => this.logger.info('[handoff] synthesis trim', {
              otterId, trigger,
              inputChars: r.inputChars,
              measuredFixedChars: r.measuredFixedChars,
              historyBudgetChars: r.historyBudgetChars,
              droppedCount: r.droppedCount,
              promptChars: r.promptChars,
            }),
          });
          // 合成后预检——trimMessagesToBudget 只裁历史段，previousSummary/§⑤ 状态盘点等
          //  固定段在大 session 可突破 10K token 预算假设（9/23 实测 546KB jsonl 裁剪后合成请求仍超窗，
          //  白等 96s 才 400，还全程拖着交接锁逼死后续 waiter）。超窗直接跳合成走机械档案，
          //  与合成失败同语义计一次失败——既有 ≥2 熔断机制会接管「固定段结构性超窗」的死亡链。
          // 预检与 trim 共享同一预算函数（synthesisFullBudgetChars，经引擎端口注入——
          //  层约束不 import frameworks 常量）。口径修正：预算对象 = 全文（与 trim 同一对象），
          //  不再各自口径（此前 trim 管历史段/预检比全文，trim 裁满的产物会被预检自拦）。
          const synthesisWindow = this.resolveSynthesisContextWindow(otterId, modelAlias);
          const budgetChars = synthesisWindow !== undefined
            ? this.engine!.synthesisFullBudgetChars(synthesisWindow)
            : undefined;
          const overWindow = budgetChars !== undefined && prompt.length > budgetChars;
          if (overWindow) {
            degradeReason = 'over-window';
            this.metrics?.recordSynthesis('error');
            this.handoffState.noteHandoffOutcome(otterId, 'synthesis-failed');
            this.logger.warn('[handoff] prompt still over window after trim, skipping synthesis (mechanical archive)', {
              otterId, trigger, degradeReason,
              promptChars: prompt.length,
              budgetChars,
              consecutiveFailures: this.handoffState.getConsecutiveFailures(otterId),
            });
          } else {
            narrativeSummary = await this.runShadowSynthesis(otterId, prompt, modelAlias);
            // 无 speak 有原料时合成照跑——叙事摘要里补一句保留段说明，告知新世「保留段
            //  空不是丢失，是前世本就没发言；工具轮原料已完整压缩进上方叙事」（抽 helper 破 max-depth）。
            narrativeSummary = this.annotateNoSpeakIfKeptEmpty(narrativeSummary, slice);
          }
        } catch (err) {
          // 区分超时与泛型错误（此前一律 'synthesis failed'，超时无法单独定位）
          degradeReason = err instanceof Error && err.message === 'Narrative synthesis timeout'
            ? 'synthesis-timeout'
            : 'synthesis-error';
          // F4：失败原文进档案（≤200 chars 由引擎侧截断）
          degradeErrorDetail = err instanceof Error ? err.message : String(err);
          this.metrics?.recordSynthesis('error');
          this.handoffState.noteHandoffOutcome(otterId, 'synthesis-failed');
          this.logger.warn('[handoff] narrative synthesis failed, degrading to mechanical archive', {
            otterId, trigger, degradeReason, error: err instanceof Error ? err.message : String(err),
            consecutiveFailures: this.handoffState.getConsecutiveFailures(otterId),
          });
        }
      }
      // 合成跳过分支已并入上方 degradeReason 判定（empty-session /
      //  jsonl-read-fail / user-off / circuit-open），此处不再单独 else-if。

      // ---- 组装叠加式档案 + 换世 ----
      const archive = narrativeSummary
        ? this.engine!.assembleHandoffArchive({
          narrativeSummary,
          selfSummary,
          fileTrail,
          stateInventory: inventoryText,
          recencyWindow,
          openMatters: openMattersText,
        })
        : this.engine!.buildMechanicalArchive({
          otterName: otterNameResolved,
          trigger,
          oldSessionId: lineageInfo.oldSessionId,
          selfSummary,
          stateInventoryText: inventoryText,
          recencyWindow,
          fileTrail,
          degradeReason,
          degradeErrorDetail,
          openMatters: openMattersText,
        });

      // 演进：档案走 session.summary 单点写入（不再预写 otter_context 借用式 key），
      // 天然原子——restart 失败无幽灵上下文泄漏，无需补偿删除
      const reason = trigger === '水位' ? 'compaction' : 'restart';
      // channel='handoff'——交接冻结锁已由本管线持有（unifiedHandoff 入口
      //  acquireSessionLock），换世的 archive→reset 必须走锁旁路（resetForHandoff），
      //  否则二次取同一把 per-otter 锁 = 自死锁（9/23 实证 4 獭连续「Lock acquire timeout」，
      //  holderHeldForMs 恂 ≈120s、queueLength=0——等的是自己）。
      const session = params.accepted
        ? await params.accepted.register(archive)
        : await this.manageSession.restartSession(otterId, archive, modelAlias, reason, 'handoff');
      // 水位状态已在 unifiedHandoff 入口统一清理），此处不再重复。
      // 熔断清零挂「合成成功」（narrativeSummary 非空）而非
      // 「交接成功」——死亡链场景每次交接都是「合成失败→机械档案→restart 成功」，清零挂交接成功
      // 会让计数永远到不了 2，熔断形同虚设。合成成功才清零（机械档案交接不清零，计数继续累积，
      // 下次交接直接跳过合成熔断分支生效）。计数口径收敛到 noteHandoffOutcome 单点。
      if (narrativeSummary) {
        this.handoffState.noteHandoffOutcome(otterId, 'succeeded');
      }
      this.logger.info('[handoff] unified handoff completed', {
        otterId, trigger, synthesizePast, narrative: !!narrativeSummary, degradeReason,
        archiveTokens: Math.ceil(archive.length / 4), newSessionId: session.id,
      });
      // 完成 feedback（需求变更 2026-09-20）：档案形态告知（叙事/机械）+ 降级 reason 可见——
      // 机械档案不再笼统「前世已封存」，补具体降级原因（熔断开启/超时/无原料…），
      //  熔断场景搭档一眼可见「连续失败熔断开启」而非模糊的「机械档案」。
      const completionReason = !narrativeSummary && degradeReason
        ? `（${HANDOFF_DEGRADE_REASON_TEXT[degradeReason]}）`
        : '';
      await sendProgress(
        `✅ ${await otterDisplay()}前世已封存（${narrativeSummary ? '完整叙事档案' : `机械档案${completionReason}`}），新一世携带前世记忆开始`,
      );
      return session;
    } catch (err) {
      // 失败 feedback：仅上抛的失败发（降级链内部已吞的失败照常 done）。
      // sendProgress 自身失败静默（防反馈通道故障反噬主流程）
      if (progressEntry) {
        await sendProgress(`⚠️ 「${trigger}」交接未能完成，本次保持当前世代——可稍后重试或手动重启`).catch(() => { /* non-fatal */ });
      }
      throw err;
    } finally {
      releaseLock?.();
      this.handoffState.setInProgress(otterId, false);
    }
  }

  /** 保留段空（无 speak 有原料）时在叙事摘要末尾补说明——
   *  告知新世「保留段空不是丢失，是前世本就没发言；工具轮原料已完整压缩进叙事」。
   *  保留段非空原样返回（有 speak 时无需标注）。 */
  private annotateNoSpeakIfKeptEmpty(summary: string, slice: EngineJsonlSlice): string {
    if (!slice.keptEntries || slice.keptEntries.length > 0) return summary;
    return `${summary}\n\n（前世无发言——纯工具轮 session，无 speak 可保留；以上叙事由全部工具轮原料合成）`;
  }

  /** 水位判定：上轮 ctxTokens 超过该獭模型的交接阈值（按模型直给，2026-09-20 需求变更）。
   *  阈值无法解析（模型缺失/旧装配）时不触发——水位交接静默失活优于拿错阈值误触发。
   * 交接进行中（inProgress）短路不触发——交接窗口内
   *  本獭 invoke（「重启后 30 秒内发言」主场景）不该因旧世残留水位被判超阈值，且
   *  unifiedHandoff 自身的防重入会抛 conflict。
   * 每次判定留痕（debug）——9/22 事故实证：大獭 ctx 261k 超 40k 阈值
   *  但水位从未触发且零日志，静态推演无法定位断在守卫链哪一环。防线放弃时必须可见。 */
  private shouldTriggerWatermarkHandoff(otterId: string): boolean {
    if (this.handoffState.isInProgress(otterId)) {
      this.logger.debug('[handoff] watermark check skipped: handoff in progress', { otterId });
      return false;
    }
    const last = this.handoffState.getLastCtxTokens(otterId);
    const threshold = this.ctxWindowProvider?.getOtterHandoffThresholdTokens(otterId);
    const triggered = last !== undefined && threshold !== undefined && last > threshold;
    this.logger.debug('[handoff] watermark check', { otterId, lastCtxTokens: last, threshold, triggered });
    return triggered;
  }

  /** 解析合成目标窗口——重启换模型时按目标模型（新世以新模型启动，
   *  合成 prompt 最终给的是新模型）；未换模型按该獭当前配置。缺省 undefined（不裁剪，向后兼容）。 */
  private resolveSynthesisContextWindow(otterId: string, modelOverride?: string): number | undefined {
    if (modelOverride) return this.ctxWindowProvider?.getContextWindowByAlias(modelOverride);
    return this.ctxWindowProvider?.getOtterContextWindow(otterId);
  }

  /** 影子通道合成 + fail-closed 防线（空/截断拒入库；超时降级机械档案——
   * 超时为兜底异常语义 300s，防 LLM 卡死/网络挂起，不是质量闸门。
   *  实证分布（9/23 日志）：正常 20-65s，最大真实案例 146s；60s 会把大 session 正常合成误判超时。） */
  private async runShadowSynthesis(otterId: string, prompt: string, modelOverride?: string): Promise<string> {
    if (!this.agentInvoke.runCompactionSynthesis) {
      throw new Error('runCompactionSynthesis not available on SdkInvokePort');
    }
    // mimo 独家修正：超时 setTimeout 的 timer 原先从不 clearTimeout——
    //  合成正常返回后计时器仍挂到 300s（Node 句柄保活）。补 clear：成功路径先 clear；
    //  超时/异常路径（Promise.race reject 或 runCompactionSynthesis throw）也要 clear，否则
    //  异常时 timer 泄漏同样保活 300s。
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let result: SynthesisRunResult;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Narrative synthesis timeout')), this.engine?.synthesisTimeoutMs ?? 300_000);
      });
      result = await Promise.race([
        this.agentInvoke.runCompactionSynthesis(otterId, prompt, modelOverride),
        timeoutPromise,
      ]);
      // F3：兑底挽救可见（主模型传输失败→兑底重试成功的形态入日志）
      if (result.fallbackUsed) {
        this.logger.info('[compaction-synthesis] completed via fallback model', {
          otterId, fallbackUsed: result.fallbackUsed, requestedAlias: modelOverride,
        });
      }
    } finally {
      // 成功/超时/异常三条路径都经 finally clear——不再只有成功路径清理，
      //  异常时 timer 泄漏同样保活 300s。
      if (timeoutId) clearTimeout(timeoutId);
    }
    const text = result.directText?.trim() ?? '';
    // length-stop fail-closed（借鉴 Pi getSummarizationFailure）：截断摘要不完整，不得入库
    if (result.lastStopReason === 'length') {
      this.metrics?.recordSynthesis('truncated');
      throw new Error('LLM synthesis truncated (stopReason=length), refusing to persist incomplete summary');
    }
    if (text.length === 0) {
      this.metrics?.recordSynthesis('empty');
      throw new Error('LLM synthesis returned empty result');
    }
    this.metrics?.recordSynthesis('success');
    return text;
  }

  /** jsonl 切片收集（倒序取最近可见发言——token 预算切片退役）。
   * 返回值扩为 {slice, degradeReason}——切片失败的具体形态（真空 session /
   *  jsonl 读失败）随原料上抛，供合成跳过判定与档案文案贯穿统一 reason 枚举。
   * reason 三元方向纠正——`!entries || length===0` 合并分支里，
   *  `entries` 为 undefined 是「读失败/门面缺失」、为 [] 是「真空 session」，两者 reason 相反；
   *  原实现 `entries ? undefined : 'empty-session'` 把读失败标成 empty-session、真空标成 undefined，
   *  排查被引向完全相反方向。现拆成显式分支对齐。
   *  entries 读取门面缺失（mock/旧装配）归入 jsonl-read-fail；切片异常亦同。 */
  // 原料不可得时的降级 reason 上抛结构（含 compactionOnly 判定标记，供 hasMaterial 分支细分归因）
  private async collectJsonlSlice(otterId: string, conversationId: string): Promise<{ slice: EngineJsonlSlice | undefined; degradeReason: HandoffDegradeReason | undefined; compactionOnly: boolean }> {
    try {
      const entries = await this.agentInvoke.readCurrentSessionEntries?.(otterId, conversationId);
      if (!entries) {
        // 读失败 / 门面缺失——不是真空 session（真空是 [] 有结构），归入 jsonl-read-fail
        return { slice: undefined, degradeReason: 'jsonl-read-fail', compactionOnly: false };
      }
      if (entries.length === 0) {
        // 真空 session（0 条 entry，空数组有结构）——无原料，合成跳过合理（区分于「无 speak 有原料」）
        return { slice: undefined, degradeReason: 'empty-session', compactionOnly: false };
      }
      const compactionOnly = isCompactionOnlyEntries(entries as never);
      // scopeKey=otterId——切片观测日志按獭归因（[keeprecent-slice] cut；密度告警已随估算机制退役）
      const slice = this.engine?.sliceSessionEntries(entries as never, { scopeKey: otterId });
      // slice 非空（恒返回结构）：keptEntries 可能为空（无 speak 有原料）——原料照送合成。
      // 全 compaction 极端形态：slice 非空但 messagesToSummarize 为空（compaction 被
      //  messageFromEntry 跳过），此处只上抛 compactionOnly 标记，reason 由 !hasMaterial 分支标定。
      // slice 为 undefined 仅剩防御性形态（slicer 恒返回结构，理论不可达）→ 'jsonl-read-fail'（切面异常语义）
      if (slice) return { slice, degradeReason: undefined, compactionOnly };
      return { slice, degradeReason: 'jsonl-read-fail', compactionOnly };
    } catch (err) {
      this.logger.warn('[handoff] jsonl slice failed, degrading', {
        otterId, error: err instanceof Error ? err.message : String(err), degradeReason: 'jsonl-read-fail',
      });
      return { slice: undefined, degradeReason: 'jsonl-read-fail', compactionOnly: false };
    }
  }

  /** 保留段末尾附旧世 session 文件路径锚（截断标记「原文见前世
   *  session jsonl」的落点，新世獭 read/bash 可直接定位）。门面缺失/读取失败降级
   *  无锚，不阻塞交接。 */
  private async appendSessionFileAnchor(otterId: string, recencyWindow: string, conversationId: string): Promise<string> {
    try {
      const sessionFile = await this.agentInvoke.getCurrentSessionFile?.(otterId, conversationId);
      return sessionFile ? `${recencyWindow}\n（前世 session 文件：${sessionFile}）` : recencyWindow;
    } catch (err) {
      this.logger.warn('[handoff] old session file anchor failed, continuing without', {
        otterId, error: err instanceof Error ? err.message : String(err),
      });
      return recencyWindow;
    }
  }

  /** 会话记录不可读时，只用对话里的可见发言补近期原话（不补用户消息或完整会话历史）。 */
  private async collectRecencyWindowFallback(conversationId: string): Promise<string> {
    try {
      const reader = this.handoffEntryReader();
      const speaks = await reader.getEntries(conversationId, { entryType: 'speak', limit: KEEP_SPEAK_COUNT });
      // DB 按条目序号从新到旧返回；按原序展示，避免同毫秒发言按时间戳排序失真。
      return speaks.slice(0, KEEP_SPEAK_COUNT).reverse()
        .map(e => `[海獭]: ${(e.body ?? '').slice(0, 1_500)}`)
        .join('\n');
    } catch {
      return '';
    }
  }

  /**
   * 状态盘点文本收集（DB 权威源机械快照；失败不阻塞交接——但按 H3 显式标注而非静默空）。
   * 返回文本 + 不完整原因清单（collector 抛错落「不可用」行，绝不写成「无」）。
   */
  private async collectInventoryText(conversationId: string, otterId: string, workspacePath?: string): Promise<{ text: string; incompleteReasons: string[] }> {
    try {
      if (!this.conversationRepo) return { text: '', incompleteReasons: ['状态盘点依赖未装配'] };
      const deps = this.buildStateInventoryDeps(conversationId, workspacePath);
      const inventory = await this.engine!.collectStateInventory(conversationId, otterId, deps);
      const text = this.engine!.renderStateInventory(inventory);
      // engine mock（旧装配/测试）可能返回不带四态的库存——undefined 字段不判失败
      const reasons = collectUnavailabilityReasons(inventory);
      return { text, incompleteReasons: reasons };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.warn('[handoff] state inventory failed, continuing without', { conversationId, error });
      return { text: '', incompleteReasons: [`状态盘点整体失败:${error.slice(0, 120)}`] };
    }
  }

  /**
   * 机械供料 handoff_open_matters——本对话未闭环 matters 清单。
   * 确定性字段：即使叙事合成彻底失败（机械降级），pending 清单仍在——
   * matter 表活在 session 之外，獭生封存 ≠ 事情失传。
   * matterRepo 未注入（旧装配/mock）或查询失败 → 降级空串（增强不是硬依赖）。
   */
  /**
   * H3：matters 是关键采集——失败不再静默空串，返回 failed 标记并入 handoffCompleteness
   * （新世要知道「本档案没读到未闭环清单」，不能把缺失当「没有待办」）。
   * 依赖未注入（旧装配/mock）同样标 failed：不能确认「无待办」。
   */
  private async collectOpenMatters(conversationId: string): Promise<{ text: string; failed: boolean; reason?: string }> {
    if (!this.matterRepo) return { text: '', failed: true, reason: 'matterRepo 未装配' };
    try {
      const matters = await this.matterRepo.findByConversation(conversationId, { openOnly: true }, 50);
      if (matters.length === 0) return { text: '', failed: false };
      const lines = [
        `本对话未闭环事情（${matters.length} 件）：`,
        ...matters.map((m, i) => {
          const anchor = `M-${m.id.slice(0, 8)}`;
          const waitingDesc = m.state === 'WAITING_PARTNER'
            ? `待搭档裁决（${m.waitingFor ?? '拍板'}）`
            : m.state === 'WAITING_OTTER'
              ? `獭处理中（owner=${(m.ownerOtterId ?? '?').slice(0, 8)}）`
              : m.state === 'DONE_PENDING_CONFIRM'
                ? '已交付待确认（非拍板）'
                : '待认领';
          const waitedMs = Date.now() - Date.parse(m.createdAt);
          const waitedDays = Math.floor(waitedMs / 86_400_000);
          const waitedText = waitedDays > 0 ? `，已等 ${waitedDays} 天` : '';
          return `${i + 1}. [${anchor}] ${m.title} —— ${waitingDesc}${waitedText}`;
        }),
      ];
      return { text: lines.join('\n'), failed: false };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.warn('[handoff] open matters collect failed, continuing without', { conversationId, error });
      return { text: '', failed: true, reason: `matters 读取失败:${error.slice(0, 120)}` };
    }
  }

  /**
   * stateInventoryDeps 的统一构造（三条路径共用，消除重复）。
   * 收尾批1：历史读取切 entries（entryReader = sendEntry.getEntries 窄面）。
   */
  private buildStateInventoryDeps(conversationId: string, workspacePath?: string): StateInventoryDeps {
    return {
      entryReader: this.sendEntry ?? this.queryMessageCompatEntryReader(),
      conversationRepo: this.conversationRepo!,
      scheduledTaskRepo: this.scheduledTaskRepo,
      healingRepo: this.healingRepo ?? undefined,
      listArtifacts: this.listArtifacts ? () => this.listArtifacts!(conversationId) : (async () => []),
      workspacePath,
      logger: this.logger,
    };
  }

  /** entries 读取器（sendEntry 注入时直接用；旧装配降级空读——不回 messages） */
  private handoffEntryReader(): HandoffEntryReader {
    return this.sendEntry ?? {
      getEntries: async () => [],
    };
  }

  /** state-inventory 降级兼容：sendEntry 缺失时返回空读（历史 reading 已全部切 entries） */
  private queryMessageCompatEntryReader(): HandoffEntryReader {
    return { getEntries: async () => [] };
  }

  /**
   * （审计 F2/F3）：交接谱系机械解析。
   *
   * 从当前 active session 的 summary（上一代交接时写入）提取既有谱系行
   * （`- genN xxx:` 格式，每代一行只追加），并返回真实 session ID。
   * 查询失败不阻塞交接（返回 undefined，合成端 gen1 重建谱系）——谱系是增强
   * 信息，不是交接硬依赖（同源原则）。
   */
  private async resolveHandoffLineage(otterId: string): Promise<{ oldSessionId?: string; lineage?: string }> {
    try {
      const active = await this.manageSession.getActiveSession(otterId);
      if (!active) return {};
      // 从旧 summary 提取谱系行：匹配「- genN 开头」的行（kimi 模板 §⑦ 格式）。
      // 历史兼容：旧代未带 gen 标记时提取不到，视为谱系断档，新代从 gen1 重建。
      const lineage = (active.summary ?? '')
        .split('\n')
        .filter(l => /^\s*-\s*gen\d+\s/.test(l))
        .map(l => l.trim())
        .join('\n');
      return {
        oldSessionId: active.id,
        lineage: lineage.length > 0 ? lineage : undefined,
      };
    } catch (err) {
      this.logger.warn('[handoff] Lineage resolve failed, continuing without', {
        otterId, error: err instanceof Error ? err.message : String(err),
      });
      return {};
    }
  }

  /**
   * （审计 F1/F5）：合成 §④/⑥ 机械预取。
   *
   * 枚举型事实机械供料（判据：必然准确的给机制）：context keys、active 产物清单、
   * 最近搭档消息原文。全部容忍失败（返回部分数据或 undefined），不阻塞交接。
   */
  private async buildSynthesisPrefetch(conversationId: string, otterId: string): Promise<SynthesisPrefetch | undefined> {
    const results = await Promise.allSettled([
      this.manageContext ? this.manageContext.get(otterId) : Promise.resolve({} as Record<string, string>),
      this.listArtifacts ? this.listArtifacts(conversationId) : Promise.resolve([] as LinkedResource[]),
      this.fetchRecentUserMessages(conversationId),
    ]);
    const prefetch: SynthesisPrefetch = {};
    if (results[0].status === 'fulfilled') prefetch.contextKeys = Object.keys(results[0].value);
    if (results[1].status === 'fulfilled') {
      prefetch.activeArtifacts = (results[1].value as Array<{ id: string; resourceType: string; title?: string; status?: string; createdAt?: string }>)
        .filter(a => !a.status || a.status === 'active')
        .map(a => ({ id: a.id, resourceType: a.resourceType, title: a.title, createdAt: a.createdAt }));
    }
    if (results[2].status === 'fulfilled' && results[2].value.length > 0) prefetch.recentUserMessages = results[2].value;
    return Object.keys(prefetch).length > 0 ? prefetch : undefined;
  }

  /**
   * 拉取最近 N 条用户（搭档）消息原文，时间正序。
   * 供合成 prompt §⑥ 机械预取——LLM 只负责挑选哪句是指令，不负责翻找。
   */
  private async fetchRecentUserMessages(conversationId: string, limit = 6): Promise<string[]> {
    try {
      // 收尾批1：切 entries（user entry body 即全文，无 segments 聚合）
      const entries = await this.handoffEntryReader().getEntries(conversationId, { entryType: 'user', limit });
      return entries
        .map(e => (e.body ?? '').trim())
        .filter(t => t.length > 0 && t.length <= 500)
        .reverse();
    } catch {
      return [];
    }
  }

  /**
   * 构建 LLM 叙事合成函数。
   *
   * 返回一个闭包，接收 prompt 字符串，返回 LLM 合成的摘要文本。
   * 内部调用 readOnly invocation（跳过消息持久化和 SSE 广播）。
   */
  private buildSynthesisFunction(otterId: string, conversationId: string): (prompt: string) => Promise<string> {
    return async (prompt: string): Promise<string> => {
      this.logger.info('[handoff-synthesis] Starting readOnly invocation', { otterId, conversationId });

      // 构建动态上下文（包含 session summary，但不包含件②③④——那些是给新 session 的）
      const dynamicContext: DynamicContext = {};

      // readOnly 调用：跳过消息持久化和 SSE 广播
      const result = await this.agentInvoke.invoke(otterId, prompt, {
        conversationId,
        dynamicContext,
        readOnly: true,
      });

      // LLM 直出文本在 directText（turnText 缓冲，pi-session-factory
      // 在 invoke 结果组装后填充），result.text 是 buildInvokeResult 的占位空串——
      // 只读 text 会 100% 误判 empty result，把已生成的摘要扔进降级（上线
      // 后微信对话 3/3 合成全失败的根因）。fallback 链：directText → text → 失败。
      const synthesisText = result.directText?.trim() || result.text?.trim() || '';

      // length-stop fail-closed（借鉴 Pi getSummarizationFailure）。
      // 截断的摘要不抛错、非空、看似成功——直接写进 session.summary 会误导下一代海獭。
      // 与 Pi 同立场：截断摘要不许当 checkpoint，throw 走防线②机械转储降级。
      if (result.lastStopReason === 'length') {
        this.metrics?.recordSynthesis('truncated');
        throw new Error('LLM synthesis truncated (stopReason=length), refusing to persist incomplete summary');
      }

      if (synthesisText.length === 0) {
        this.metrics?.recordSynthesis('empty');
        throw new Error('LLM synthesis returned empty result');
      }

      this.metrics?.recordSynthesis('success');
      this.logger.info('[handoff-synthesis] Completed', {
        otterId,
        length: synthesisText.length,
        source: result.directText?.trim() ? 'directText' : 'text',
      });

      return synthesisText;
    };
  }

  /** healing_repo 健康探针——外部健康检查可调用，验证熔断事件落库能力 */
  async probeHealingRepo(): Promise<boolean> {
    return this.circuitBreak ? this.circuitBreak.probeHealingRepo() : false;
  }

  /**
   * 手动重启统一入口（取代 的 restartWithAutoHandoffIfBlank）。
   *
   * 语义变化（叠加式档案）：不再「有摘要直透/无摘要合成」二选一——
   * 新世起始上下文 = 优雅组织(引擎七段总结【按 synthesizePast】+ 自总结【如有】)。
   * 有无 selfSummary 都走统一管线（unifiedHandoff），这正是「底层完全一样」的最终形态。
   *
   * 忙碌拒绝（搭档拍板 2026-09-18 16:31）：running invoke 存在 → 409 DomainError，
   * 不进锁等待不排队——重启是干净动作（锁雪崩 500 的根治）。
   *
   * 降级链（同源原则）：任何环节失败（无对话/引擎缺失/合成异常）→ 降级为
   * 无档案直透重启，永不阻塞 restart。
   */
  async restartWithUnifiedHandoff(
    otterId: string,
    params: {
      selfSummary?: string;
      synthesizePast?: boolean;
      modelAlias?: string;
      /** 当前调用侧 Conversation；省略时只允许唯一关联对话，禁止取 ids[0] 猜测。 */
      conversationId?: string;
    },
  ): Promise<OtterSession> {
    const { selfSummary, synthesizePast = HANDOFF_SYNTHESIZE_PAST_DEFAULT, modelAlias } = params;

    // 忙碌检查：running invoke 存在即拒绝（U3 口径：isRunning = activeSessions 或池内 streaming）
    if (this.agentInvoke.isRunning?.(otterId)) {
      this.logger.warn('[manual-restart] otter busy (running invoke), rejecting', { otterId });
      throw new DomainError(`Otter ${otterId} 正在执行任务（忙碌中），不允许手动重启，请稍后再试`, "conflict");
    }

    /** 裸重启统一收口——换世必须清水位状态，
     *  否则旧世 ctxTokens 残留 → 下轮 invoke 误判超阈值 → 二次换世（幽灵世代）。
     *  所有 unifiedHandoff 之外的 restartSession 调用点（手动降级/自重启保底）必须走本 helper。 */
    const bareRestart = async (summary?: string): Promise<OtterSession> => {
      this.handoffState.clearLastCtxTokens(otterId);
      const session = await this.manageSession.restartSession(otterId, summary, modelAlias);
      // 裸重启成功 = 换世完成，失败链已断——熔断计数清零。
      //  此前只 +1 永不清（clearHandoffFailures 只在合成成功时调），进程重启也不恢复
      //  （内存态），该獭会被永久熔断（9/23 实证：重启后仍反复交接失败）。
      // 说明：清零仅发生在「降级裸重启成功」——即「交接管线已炸但
      //  换世本身成功」的场景；若裸重启也失败（异常上抛），本行不执行，计数保留。
      //  「失败+1→bare 成功清零」不会掩盖「换世本身连续失败」的信号（那是上抛路径）。
      this.handoffState.clearHandoffFailures(otterId);
      return session;
    };

    const conversationId = await this.resolveRestartConversationId(otterId, params.conversationId);
    if (!conversationId) {
      this.logger.warn('[manual-restart] No conversation found, restarting bare', { otterId });
      return bareRestart(selfSummary);
    }
    // 外部原文与普通内部交接档案严格分域；restricted durable 分区仍由 session 工厂维护。
    // 连 selfSummary 也不写入普通新 session，避免经 HTTP 参数绕回普通档案。
    if (await this.externalProfileForConversationKind(conversationId)) {
      this.logger.info('[manual-restart] External conversation excluded from ordinary handoff', { otterId, conversationId });
      return bareRestart();
    }

    try {
      return await this.unifiedHandoff(otterId, conversationId, {
        trigger: '手动',
        selfSummary,
        synthesizePast,
        modelAlias,
      });
    } catch (err) {
      // 防重入冲突（已在交接中）与忙碌冲突原样上抛；其余失败降级裸重启（永不阻塞）
      if (err instanceof DomainError && err.kind === 'conflict') throw err;
      // 降级路径计入失败熔断 + 留痕用户原始选择（synthesizePast 原值）
      // 计数口径收敛到 noteHandoffOutcome 单点（行为不变，入口统一）。
      this.handoffState.noteHandoffOutcome(otterId, 'synthesis-failed');
      const failures = this.handoffState.getConsecutiveFailures(otterId);
      this.logger.warn('[manual-restart] unified handoff failed, degrading to bare restart', {
        otterId, error: err instanceof Error ? err.message : String(err),
        synthesizePast, consecutiveFailures: failures,
      });
      return bareRestart(selfSummary);
    }
  }

  /** 工具/自重启/显式 HTTP 始终携带当前 Conversation；只有旧 HTTP 客户端省略时才查关联。
   *  唯一关联可安全解析，多关联必须 conflict，零关联保留裸重启降级。 */
  private async resolveRestartConversationId(otterId: string, explicitConversationId?: string): Promise<string | undefined> {
    if (explicitConversationId) return explicitConversationId;
    let ids: string[];
    try {
      ids = await this.manageSession.conversationQuery.getIdsByOtterId(otterId);
    } catch (err) {
      this.logger.warn('[manual-restart-auto] Conversation resolve failed', {
        otterId, error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
    if (ids.length > 1) {
      throw new DomainError(`Otter ${otterId} 关联 ${ids.length} 个对话，省略 conversationId 无法确定交接作用域；请显式传入当前 conversationId`, 'conflict');
    }
    return ids.length === 1 ? ids[0] : undefined;
  }

  /** 压缩钩子合成函数。
   * （+）：合成**不走 invoke**——invoke 路径双重不可行：
   * ①锁：钩子在 prompt 中途触发，外层持有 per-otter 锁，嵌套 invoke 再取同锁死锁（原）；
   *  ②池：锁旁路后嵌套 invoke 在 `_acquirePooled` 必判外层 streaming session 为 stale 出池、
   *  冷启动 SessionManager.open 同一 jsonl 顶替池条目——压缩摘要 entry 与外层后续消息全部丢失，
   *  压缩永远不生效且上下文逐轮膨胀（比死锁更隐蔽）。
   *  影子通道：临时 inMemory session 直调 LLM——自包含合成 prompt 无需会话历史，
   *  不入池、不触锁、不写共享 jsonl，天然规避①②。
   *  与 handoff 合成同款的空结果/截断 fail-closed 防线保留（防线②机械转储降级）。 */
  buildCompactionSynthesisFn(otterId: string): (prompt: string) => Promise<string> {
    return async (prompt: string): Promise<string> => {
      this.logger.info('[compaction-synthesis] Starting shadow synthesis', { otterId });
      // 影子通道缺省（mock/测试注入的 port 未实现）→ 抛错由钩子降级 Pi 默认（fail-closed，与合成失败同路径）
      if (!this.agentInvoke.runCompactionSynthesis) {
        throw new Error('runCompactionSynthesis not available on SdkInvokePort');
      }
      const result = await this.agentInvoke.runCompactionSynthesis(otterId, prompt);
      const synthesisText = result.directText?.trim() ?? '';
      if (result.lastStopReason === 'length') {
        this.metrics?.recordSynthesis('truncated');
        throw new Error('LLM synthesis truncated (stopReason=length), refusing to persist incomplete summary');
      }
      if (synthesisText.length === 0) {
        this.metrics?.recordSynthesis('empty');
        throw new Error('LLM synthesis returned empty result');
      }
      this.metrics?.recordSynthesis('success');
      this.logger.info('[compaction-synthesis] Completed', { otterId, length: synthesisText.length });
      return synthesisText;
    };
  }

  /**
   * 解析 otter 实际模型的 contextWindow。
   *
   * 回退链：otter 配了 modelAlias → getContextWindow(alias)；
   * 没配 alias → 默认模型窗口（provider 闭包内 getContextWindow(undefined)）；
   * 查出 undefined / 0 / < 合理下限 → DEFAULT_CTX_MAX 兜底
   * （models-factory 注释实锤：contextWindow 缺省时 SDK 视为 0，会让阈值恒真）。
   *
   * 结果按 otterId 缓存：ModelPool 条目启动后不可变，仅默认 alias 可运行时切换
   * （settings 页），切换只影响新 session 的窗口口径，缓存可接受。
   */
  private getCtxMax(otterId: string): number {
    const cached = this.resolvedCtxMax.get(otterId);
    if (cached !== undefined) return cached;

    const window = this.ctxWindowProvider?.getOtterContextWindow(otterId);
    const usable = window !== undefined && window >= MIN_SENSIBLE_CTX_WINDOW;
    const resolved = usable ? window : DEFAULT_CTX_MAX;
    const source = usable ? 'model-pool' : 'fallback-128k';
    this.resolvedCtxMax.set(otterId, resolved);
    // 低噪声可观测：每 otter 仅首饮打一次，部署后 grep 该事件即可验证解析链路
    this.logger.info('[handoff] ctxMax resolved', { otterId, ctxMax: resolved, source });
    return resolved;
  }

  /** 换世首轮判定探针（抽离独立方法守 buildDynamicContext 复杂度门禁）。
   *  门面缺失（mock/旧装配）或读取失败 → 保守视为首轮（宁重复不丢失前情） */
  private async probeFirstTurn(otterId: string, conversationId: string): Promise<boolean> {
    try {
      const entries = await this.agentInvoke.readCurrentSessionEntries?.(otterId, conversationId);
      return entries ? shouldInjectSessionPreamble(entries) : true;
    } catch (preambleErr) {
      this.logger.warn('Session preamble probe failed, injecting conservatively', {
        otterId, error: preambleErr instanceof Error ? preambleErr.message : String(preambleErr),
      });
      return true;
    }
  }

  /**
   * 熔断信号处理。restart 成功 → 全新 invoke 的结果；未触发或降级返回 null。
   * 全新 invoke 是硬约束：sessionSummary 仅在 invokeConversation 入口 buildDynamicContext 注入一次，
   * orchestrator 内 continue 拿不到新 session 的前情摘要（详见 实现红线）。
   */
  private async handleCircuitBreakSignal(
    turnResult: { _circuitBreak?: CircuitBreakInfo },
    params: {
      otterId: string;
      conversationId: string;
      userMessageContent: string;
      senderId: string;
      onSSEEvent?: (event: SSEEvent) => void;
      retryCount?: number;
      manualRetry?: boolean;
    },
    emitEvent: (event: SSEEvent) => void,
  ): Promise<AgentTurnResult | null> {
    if (!turnResult._circuitBreak || !this.circuitBreak) return null;

    // 熔断重启走统一交接（红线重审后放开合成——定罪的「退化獭
    // 现场 invoke 合成」技术形态已消失：合成者是影子通道的干净 inMemory 引擎，
    // 读序列化 jsonl、fail-closed 防线、机械供料不依赖 jsonl 质量；熔断场景合成
    // 命中率预期低于水位/手动（GIGO 残余，方案红线重审节），失败自动降级机械档案）。
    // executeCircuitBreakRestart 内部走 manageSession.restartSession——档案先行注入
    // session.summary 由 unifiedHandoff 完成，此处取回它建立的新 session 供递归 invoke。
    let circuitHandoffSession: OtterSession | null = null;
    try {
      circuitHandoffSession = await this.unifiedHandoff(params.otterId, params.conversationId, {
        trigger: '熔断',
        // 熔断语义是快速止损——不拖交接锁跑最长 300s 合成。熔断重启
        //  直接 synthesizePast=false 走机械档案（秒级），换世后由新世在正常 invoke 里
        //  走水位/手动交接补叙事（若仍需要）。此前硬编码 true 会在熔断现场叠加「最长 300s
        //  合成 + 交接锁」，熔断的「快速止损」语义名存实亡。
        synthesizePast: false,
        // lockMode 改 'acquire'——熔断发生在 orchestrator
        //  收尾，此时本 invoke 的 PiSessionFactory.invoke 锁已释放（finally 归还），传 'none'
        //  跳过取锁会让交接窗口失去冻结保护（另一 invoke 可闯入）。取 invoke 同源锁是正确的
        //  交接互斥保障。
      });
    } catch (handoffErr) {
      // 统一交接失败不阻塞熔断：executeCircuitBreakRestart 内部降级裸重启
      // 熔断路径交接失败计入熔断计数（锁冲突不计入）。
      if (!isSessionLockConflictError(handoffErr)) {
        this.handoffState.noteHandoffOutcome(params.otterId, 'synthesis-failed');
      }
      this.logger.warn('[circuit-break] unified handoff failed, circuit-break restart degrades to bare', {
        otterId: params.otterId,
        error: handoffErr instanceof Error ? handoffErr.message : String(handoffErr),
        consecutiveFailures: this.handoffState.getConsecutiveFailures(params.otterId),
        lockConflict: isSessionLockConflictError(handoffErr),
      });
    }
    if (circuitHandoffSession) {
      // unifiedHandoff 已完成唯一换世（新 session 携带四段叠加档案），
      // 不再执行 executeCircuitBreakRestart 的第二次 restartSession（会导致幽灵世代+档案被熔断摘要覆盖）。
      // 只补熔断终态事件（newSessionId 指向 unifiedHandoff 建立的新世），让熔断台账/查询完整。
      await this.circuitBreak.writeCircuitBreakEvent(turnResult._circuitBreak, {
        newSessionId: circuitHandoffSession.id,
        trigger: 'primary',
      }).catch((evErr) => {
        this.logger.warn('[circuit-break] handoff-path circuit event write failed (non-blocking)', {
          otterId: params.otterId,
          error: evErr instanceof Error ? evErr.message : String(evErr),
        });
      });
    } else {
      // unifiedHandoff 失败（已 warn）：降级走 executeCircuitBreakRestart 裸重启（内部自行降级链）
      const restarted = await this.circuitBreak.executeCircuitBreakRestart(turnResult._circuitBreak, emitEvent);
      if (!restarted) {
        return null;
      }
    }
    try {
      /** retryCount 归零：新 session 语义上等同新 invoke，首次退化应获得自我纠正机会而非直达熔断判定 */
      return await this.invokeConversationInner({ ...params, retryCount: 0, manualRetry: false });
    } catch (err) {
      /** 递归失败不掩盖已完成的熔断收尾：降级返回原 turnResult（消息已 failed，系统消息已发） */
      this.logger.error('Circuit break re-invoke failed, falling back to interrupted state', err instanceof Error ? err : new Error(String(err)), {
        otterId: params.otterId,
        conversationId: params.conversationId,
      });
      return null;
    }
  }

  /**
   * + 自重启信号处理。
   * LLM 调用 restart_otter(self) 后，SDK 标记 _selfRestart 信号不执行 restart；
   * agent-invoker 执行 restart + 写 self_restart healing 事件 + 传 continuation message 递归 invoke。
   *
   * Why continuation message 而非原始消息：
   * "你重启自己"是一次性指令，执行一次即完成。递归调用时若传同一消息，
   * 新 session 的 LLM 会再次执行 → 无限循环。continuation message 告知"你已重启，请继续"，
   * 消除循环根因。tool-factory 层 + healing_events 上限判定提供纵深防御。
   */
  /** 自重启裸重启保底——清水位状态再换世（同手动降级收口语义），
   *  防旧世 ctxTokens 残留 → 下轮 invoke 误判超阈值 → 二次换世。抽出以守 handleSelfRestartSignal
   *  max-statements 上限。 */
  private async handleContextHandoffSignal(
    signal: ContextHandoffSignalData,
    params: { otterId: string; conversationId: string; senderId: string; onSSEEvent?: (event: SSEEvent) => void; turnStartSessionId?: string },
  ): Promise<AgentTurnResult | null> {
    const { otterId, conversationId } = params;
    const currentSessionId = () => this.manageSession.getActiveSession(otterId).then(s => s?.id).catch(() => undefined);
    const alreadyHandedOff = params.turnStartSessionId !== undefined && await currentSessionId() !== params.turnStartSessionId;
    if (!alreadyHandedOff) {
      // 并发去重空跑不消耗护栏槽位：仅真实发起换世前才计数。
      if (!this.handoffState.tryConsumeContextAutoHandoff(otterId)) {
        await this.notifyContextHandoff(conversationId, '🔄 连续自动交接后上下文仍迅速触顶，已暂停自动重启（30 分钟内最多 3 次），请检查任务或手动处理。');
        return null;
      }
      const ready = await this.runContextUnifiedHandoff(otterId, conversationId, signal, params.turnStartSessionId, currentSessionId);
      if (!ready) return null;
    }

    // 白名单参数递归续跑（严禁 spread params）：不继承 triggerMessageId/batchMaxSeq/images/yieldEntryId 等单次触发态。
    return this.invokeConversationInner({
      otterId,
      conversationId,
      userMessageContent: '[系统] 你的上下文已达到交接阈值，系统已自动完成世代交接并封存前世档案。请阅读新世起始档案与当前工作区状态，从原任务中断的位置继续推进（不要重复已完成的修改或外部副作用）；若任务已完成，请直接 speak 汇报结果并 yield 交棒。',
      senderId: params.senderId,
      onSSEEvent: params.onSSEEvent,
      retryCount: 0,
      manualRetry: false,
    });
  }

  private async runContextUnifiedHandoff(
    otterId: string,
    conversationId: string,
    signal: ContextHandoffSignalData,
    turnStartSessionId: string | undefined,
    currentSessionId: () => Promise<string | undefined>,
  ): Promise<boolean> {
    try {
      await this.unifiedHandoff(otterId, conversationId, {
        trigger: '水位',
        synthesizePast: true,
        progressEntry: true,
        lockKey: signal.lockKey,
      });
      return true;
    } catch (err) {
      return this.recoverContextHandoffFailure(err, otterId, conversationId, turnStartSessionId, currentSessionId);
    }
  }

  private async recoverContextHandoffFailure(
    err: unknown,
    otterId: string,
    conversationId: string,
    turnStartSessionId: string | undefined,
    currentSessionId: () => Promise<string | undefined>,
  ): Promise<boolean> {
    // conflict 冲突绝不裸重启覆盖他人：先复查是否已被对方换世，已换世则直接续跑，否则写提示交回。
    const conflict = isSessionLockConflictError(err) || (err instanceof DomainError && err.kind === 'conflict');
    if (conflict) {
      const nowId = await currentSessionId();
      if (nowId !== undefined && nowId !== turnStartSessionId) return true;
      await this.notifyContextHandoff(conversationId, '🔄 上下文已达阈值，自动交接与其他交接任务冲突暂未执行，系统将在后续触发时重试。');
      return false;
    }
    this.handoffState.noteHandoffOutcome(otterId, 'synthesis-failed');
    this.logger.warn('[context-handoff] unified handoff failed, falling back to bare restart', {
      otterId, error: err instanceof Error ? err.message : String(err),
    });
    try {
      await this.selfRestartBareFallback(otterId, undefined, undefined);
      return true;
    } catch (restartErr) {
      this.logger.error('[context-handoff] bare restart fallback failed', restartErr instanceof Error ? restartErr : new Error(String(restartErr)), { otterId });
      await this.notifyContextHandoff(conversationId, '⚠️ 上下文已达阈值，自动交接与保底重启均未成功，请手动重启或稍后重试。');
      return false;
    }
  }

  private async notifyContextHandoff(conversationId: string, body: string): Promise<void> {
    try {
      const sysMsg = await this.sendSystemEntry(conversationId, body);
      this.messageBroadcaster?.broadcastEvent(conversationId, {
        event: 'entry.system', data: { entryId: sysMsg.id, content: sysMsg.body, sequenceNum: sysMsg.sequenceNum, createdAt: sysMsg.createdAt },
      });
    } catch (err) {
      this.logger.warn('[context-handoff] system entry failed (non-fatal)', { conversationId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async selfRestartBareFallback(
    otterId: string,
    summary: string | undefined,
    modelAlias: string | undefined,
  ): Promise<OtterSession> {
    this.handoffState.clearLastCtxTokens(otterId);
    const session = await this.manageSession.restartSession(otterId, summary, modelAlias);
    // 自重启裸重启成功也清零熔断计数（此前 bare fallback 不清零——
    //  「统一交接连炸两次合成 → 自重启 bare 成功」后计数残留，下次正常交接被旧计数误熔断）。
    //  裸重启成功 = 换世完成 = 失败链已断，与手动 bareRestart 同语义。
    this.handoffState.clearHandoffFailures(otterId);
    return session;
  }

  // eslint-disable-next-line max-lines-per-function, complexity, max-statements -- 自重启统一交接 + 防循环 + 裸重启保底 + continuation 递归（同内聚，拆分割裂降级链；计数收敛 +1 语句仍在阈值边缘）
  private async handleSelfRestartSignal(
    signal: { otterId: string; conversationId: string; summary?: string; modelAlias?: string; synthesizePast?: boolean },
    params: {
      otterId: string;
      conversationId: string;
      userMessageContent: string;
      senderId: string;
      onSSEEvent?: (event: SSEEvent) => void;
      retryCount?: number;
      manualRetry?: boolean;
    },
    currentMessageId: string,
  ): Promise<AgentTurnResult | null> {
    if (!signal) return null;
    const { otterId, summary, conversationId } = signal;

    // 防循环（第二道防线）：当前 session 是否由自重启创建
    // 加意图来源维度——传 conversationId 检测用户消息介入，
    // 搭档显式指令的重启不再误拦（issue 现场：重启后搭档发过 2 条新指令仍被拦）
    if (this.circuitBreak) {
      const isSelfRestartSession = await this.circuitBreak.isSessionSelfRestartCreated(otterId, conversationId, { invokeId: currentMessageId });
      if (isSelfRestartSession) {
        this.logger.warn('Self-restart blocked: current session was created by self-restart', { otterId });
        return null;
      }
    }

    let newSessionId: string;

    // 自重启走统一交接（synthesizePast 由工具参数透传——獭最清楚
    // 前世价值；summary=自总结作为叠加档案的 §① 意图书 + 合成原料）。
    // 防循环机制不变（本方法开头的 session 成因判定 + tool 层拦截）。
    try {
      const newSession = await this.unifiedHandoff(otterId, conversationId, {
        trigger: '自重启',
        selfSummary: summary,
        // 獭未传 summary 且前世有料时也合成（修复现状 gap：空 summary 自重启 = 从零开始）；
        // summary 非空时合成照跑——叠加档案语义：引擎档案【总有】+ 自总结【可能有】
        synthesizePast: signal.synthesizePast ?? HANDOFF_SYNTHESIZE_PAST_DEFAULT,
        modelAlias: signal.modelAlias,
        // lockMode 改 'acquire'——自重启信号虽在 invoke 收尾
        //  消费，但 PiSessionFactory.invoke 的锁在 finally 已归还（invoke 先于 signal 处理返回），
        //  传 'none' 跳过取锁会让交接窗口失去冻结保护。取 invoke 同源锁是正确的交接互斥保障。
      });
      newSessionId = newSession.id;
      this.logger.info('Self-restart completed (unified handoff), re-invoking with new session', { otterId, newSessionId });
    } catch (handoffErr) {
      // 统一交接失败（含 jsonl 缺失等降级路径耗尽）→ 裸重启保底（自重启永不阻塞）
      // 自重启路径交接失败计入熔断计数（锁冲突不计入）。
      if (!isSessionLockConflictError(handoffErr)) {
        this.handoffState.noteHandoffOutcome(otterId, 'synthesis-failed');
      }
      this.logger.warn('[self-restart] unified handoff failed, falling back to bare restart', {
        otterId, error: handoffErr instanceof Error ? handoffErr.message : String(handoffErr),
        consecutiveFailures: this.handoffState.getConsecutiveFailures(otterId),
        lockConflict: isSessionLockConflictError(handoffErr),
      });
      try {
        // 裸重启保底也清水位状态（收口语义同手动降级）。
        const newSession = await this.selfRestartBareFallback(otterId, summary, signal.modelAlias);
        newSessionId = newSession.id;
      } catch (restartErr) {
        this.logger.error('Self-restart failed, continuing with current session', restartErr instanceof Error ? restartErr : new Error(String(restartErr)), { otterId });
        return null;
      }
    }

    // 写 self_restart 事件（上限判定数据源）
    if (this.circuitBreak) {
      await this.circuitBreak.writeSelfRestartEvent(otterId, conversationId, newSessionId, currentMessageId).catch(err => {
        this.logger.error('self_restart event write failed (non-fatal)', err instanceof Error ? err : new Error(String(err)), { otterId, newSessionId });
      });
    }

    try {
      // 传 continuation message 而非原始消息（消除循环根因）
      const continuationMessage = summary
        ? `[系统] 你已完成自重启。前情摘要：${summary}\n请基于前情摘要继续当前工作。如果没有明确任务，请告知搭档你已重启完成，等待新指令。`
        : `[系统] 你已完成自重启，前世上下文已封存。请告知搭档你已重启完成，等待新指令。`;
      return await this.invokeConversationInner({
        ...params,
        conversationId,
        userMessageContent: continuationMessage,
        retryCount: 0,
        manualRetry: false,
      });
    } catch (reinvokeErr) {
      this.logger.error('Self-restart re-invoke failed, falling back to interrupted state', reinvokeErr instanceof Error ? reinvokeErr : new Error(String(reinvokeErr)), {
        otterId: params.otterId,
        conversationId: params.conversationId,
      });
      return null;
    }
  }

  /** 熔断与内容过滤共用外层恢复出口，主 invoke 状态机只保留一个恢复分支。 */
  private async handleAutomaticRecoverySignals(
    turnResult: TurnResult,
    params: {
      otterId: string;
      conversationId: string;
      userMessageContent: string;
      senderId: string;
      externalProfile?: 'restricted';
      onSSEEvent?: (event: SSEEvent) => void;
      retryCount?: number;
      manualRetry?: boolean;
    },
    emitEvent: (event: SSEEvent) => void,
  ): Promise<AgentTurnResult | null> {
    if (params.externalProfile) return null;
    const circuitRetried = await this.handleCircuitBreakSignal(turnResult, params, emitEvent);
    if (circuitRetried) return circuitRetried;
    if (!turnResult._contentFilter) return null;
    return this.handleContentFilterSignal(turnResult._contentFilter, params);
  }

  /** 首次 content_filter 换一次模型续跑；无备用/交接失败/续跑仍失败立即升级。 */
  private async handleContentFilterSignal(
    signal: ContentFilterInfo,
    params: {
      otterId: string;
      conversationId: string;
      userMessageContent: string;
      senderId: string;
      externalProfile?: 'restricted';
      onSSEEvent?: (event: SSEEvent) => void;
      retryCount?: number;
      manualRetry?: boolean;
    },
  ): Promise<AgentTurnResult | null> {
    const fallback = signal.retryCount === 0
      ? this.modelPool?.getModelInfos().find(m => m.alias !== signal.modelAlias)
      : undefined;
    if (!fallback) {
      await this.handleContentFilterTerminal(signal);
      return null;
    }

    if (!await this.restartContentFilterWithFallback(signal, fallback)) return null;

    try {
      const recovered = await this.invokeConversationInner({ ...params, retryCount: 1, manualRetry: false });
      const retryInvoke = await this.sendEntry?.getInvokeById(recovered.invokeId).catch(() => null);
      if (retryInvoke?.status === 'completed') return recovered;
      // 二次 content_filter 已在嵌套恢复出口通知；其他普通 failed 也必须升级。
      if (!(recovered as TurnResult)._contentFilter) {
        await this.handleContentFilterTerminal({
          ...signal,
          modelAlias: fallback.alias,
          failedInvokeId: recovered.invokeId,
          retryCount: 1,
        });
      }
      return recovered;
    } catch (err) {
      this.logger.error('[content-filter] fallback re-invoke failed', err instanceof Error ? err : new Error(String(err)), {
        otterId: signal.otterId,
        conversationId: signal.conversationId,
        fallbackModel: fallback.alias,
      });
      await this.handleContentFilterTerminal(signal);
      return null;
    }
  }

  /** 统一交接优先，失败时裸换模型保底；两种换世都失败才升级。 */
  private async restartContentFilterWithFallback(signal: ContentFilterInfo, fallback: ModelInfo): Promise<boolean> {
    const summary = `上一轮模型 ${signal.modelAlias} 返回 content_filter；切换到 ${fallback.alias} 继续原任务。`;
    try {
      await this.unifiedHandoff(signal.otterId, signal.conversationId, {
        trigger: '恢复', selfSummary: summary, synthesizePast: false, modelAlias: fallback.alias,
      });
    } catch (err) {
      this.logger.warn('[content-filter] fallback handoff failed, trying bare model restart', {
        otterId: signal.otterId,
        conversationId: signal.conversationId,
        fallbackModel: fallback.alias,
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        await this.selfRestartBareFallback(signal.otterId, summary, fallback.alias);
      } catch (restartErr) {
        this.logger.error('[content-filter] bare model restart failed', restartErr instanceof Error ? restartErr : new Error(String(restartErr)), {
          otterId: signal.otterId,
          conversationId: signal.conversationId,
          fallbackModel: fallback.alias,
        });
        await this.handleContentFilterTerminal(signal);
        return false;
      }
    }
    if (this.sendEntry) {
      const otter = await this.queryOtter.getById(signal.otterId).catch(() => null);
      const otterName = resolveSpeakerName("otter", signal.otterId, otter?.name) ?? signal.otterId;
      await this.sendSystemEntry(signal.conversationId, buildContentFilterRetryMsg(otterName, signal.modelAlias, fallback.alias)).catch((err: unknown) => {
        this.logger.warn('[content-filter] retry notification failed; recovery continues', {
          conversationId: signal.conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return true;
  }

  /** 终态双通道留痕 + 唤醒在场大獭；不再依赖上下文满后的被动换世。 */
  private async handleContentFilterTerminal(signal: ContentFilterInfo): Promise<void> {
    try {
      const otter = await this.queryOtter.getById(signal.otterId).catch(() => null);
      const otterName = resolveSpeakerName("otter", signal.otterId, otter?.name) ?? signal.otterId;
      healingAlertRegistry.enqueue(signal.conversationId, {
        eventId: crypto.randomUUID(),
        conversationId: signal.conversationId,
        otterId: signal.otterId,
        errorType: "content_filter",
        description: `模型 ${signal.modelAlias} 内容过滤后自动恢复未成功，需编排者处置`,
        createdAt: new Date().toISOString(),
      });
      if (this.sendEntry) {
        await this.sendSystemEntry(signal.conversationId, buildContentFilterTerminalMsg(otterName, signal.modelAlias)).catch((err: unknown) => {
          this.logger.warn('[content-filter] terminal system entry failed; dispatch continues', {
            conversationId: signal.conversationId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      if (!this.agentDispatchService) return;
      const bigOtterIds = await this.resolveBigOtterIds(signal.conversationId, signal.otterId);
      if (bigOtterIds.length === 0) return;
      await this.agentDispatchService.dispatch({
        conversationId: signal.conversationId,
        userMessageContent: `[content_filter 恢复] ${otterName}（模型 ${signal.modelAlias}）自动换模型续跑不可用或仍失败。\n原任务：${signal.originalUserMessage}\n请裁决改派其他獭、换段/缩减敏感内容，或由搭档人工调整后再试；不要重复同一内容的自动重试。`,
        senderId: 'system',
        resolvedTargets: bigOtterIds,
        triggerSenderType: 'system',
      });
    } catch (err) {
      this.logger.error('[content-filter] terminal notification failed', err instanceof Error ? err : new Error(String(err)), {
        otterId: signal.otterId,
        conversationId: signal.conversationId,
      });
    }
  }

  /**
   * 首哑信号处理——小獭首次 invoke 即配额型终态时唤醒大獭处置。
   * 严格串行三步（方案时序保证：alert 入队必须先于 dispatch，否则大獭 buildDynamicContext 错过上下文）：
   * 1. enqueue firstDumb alert（队列，大獭 takeAll 消费）
   * 2. await 写 system entry（搭档可见留痕）
   * 3. dispatch resolvedTargets 直连链点火大獭（fireDirectChain fire-and-forget 不嵌当前链）
   * 处置指令文本自包含——双通道冗余（alert 丢失时 userMessageContent 仍带全量上下文）。
   */
  private async handleFirstDumbSignal(signal: FirstDumbInfo): Promise<void> {
    try {
      // 无 dispatch 能力时提前降级（web-only 部署未挂接）——alert + system entry 仍执行，只跳过 Step 3。
      // Why 提前判定：原实现在 Step 3 对 undefined 做非空断言 `this.agentDispatchService!`，web-only
      // 部署首哑时会抛 TypeError 被外层 catch 吞为 error 日志——降级应是显式路径而非意外异常。
      const canDispatch = !!this.agentDispatchService;

      // Step 1：高警入队（同步）——先于 dispatch，保证大獭 invoke 的 buildDynamicContext takeAll 能取到
      healingAlertRegistry.enqueue(signal.conversationId, {
        eventId: crypto.randomUUID(),
        conversationId: signal.conversationId,
        otterId: signal.otterId,
        errorType: "first_dumb",
        description: `[首哑告警] 小獭首次发言即配额耗尽（模型 ${signal.modelAlias}），已唤醒大獭处置`,
        createdAt: new Date().toISOString(),
      });

      // Step 2：system entry 留痕（搭档可见）——解析一次名字供本条与 dispatch 消息共用
      let otterName = signal.otterId;
      if (this.sendEntry) {
        const otter = await this.queryOtter.getById(signal.otterId);
        otterName = resolveSpeakerName("otter", signal.otterId, otter?.name) ?? signal.otterId;
        await this.sendSystemEntry(signal.conversationId, `[首哑告警] 小獭「${otterName}」（模型 ${signal.modelAlias}）首次发言即配额耗尽，已唤醒大獭处置`);
      }

      // Step 3：dispatch 大獭——查在场大獭，无则降级仅日志（healing 已落账，告警已发）
      if (!canDispatch) {
        this.logger.warn('[first-dumb] dispatch service not attached (web-only deploy?), degraded to alert+log-only', { conversationId: signal.conversationId });
        return;
      }
      const bigOtterIds = await this.resolveBigOtterIds(signal.conversationId);
      if (bigOtterIds.length === 0) return;

      const resetHintClause = signal.resetHint ? `，重置提示：${signal.resetHint}` : '';
      const dispatchMessage = `[首哑告警] 你新建的小獭「${otterName}」（模型 ${signal.modelAlias}）首次发言即配额耗尽（配额终态${resetHintClause}）。\n原派工任务：${signal.originalUserMessage}\n处置决策树：\n1. 首选 restart_otter(otterId, modelAlias=<可用fallback>, summary=<任务摘要>) 原地复活，然后重新 yield 派工；\n2. 无可用 fallback / restart 失败 → 升级搭档（附决策简报）；\n3. 复活后再次配额耗尽 → 走运行中路径，不再升级。`;
      await this.agentDispatchService!.dispatch({
        conversationId: signal.conversationId,
        userMessageContent: dispatchMessage,
        senderId: 'system',
        resolvedTargets: bigOtterIds,
        // 合成告警文本非用户消息——显式声明 system 来源，不进安全词扫描
        // （案发路径：dispatchMessage 含原派工任务原文/提醒模板例句，曾被当用户消息扫描注入假急停提醒）
        triggerSenderType: 'system',
      });
      this.logger.info('[first-dumb] big otter dispatched for first-dumb recovery', {
        otterId: signal.otterId,
        conversationId: signal.conversationId,
        bigOtterIds,
      });
    } catch (err) {
      // fire-and-forget：首哑处置失败仅日志——回到现状（healing 已落账），不阻断当前 invoke 收尾
      this.logger.error('[first-dumb] signal handling failed, falling back to silent terminal', err instanceof Error ? err : new Error(String(err)), {
        otterId: signal.otterId,
        conversationId: signal.conversationId,
      });
    }
  }

  /** 查 conversation 在场大獭（依赖未注入 / 无大獭时降级仅日志，返回空数组） */
  private async resolveBigOtterIds(conversationId: string, excludeOtterId?: string): Promise<string[]> {
    if (!this.conversationRepo) {
      this.logger.warn('[first-dumb] conversation repo not injected, skipping wake-up', { conversationId });
      return [];
    }
    const participants = await this.conversationRepo.getActiveParticipants(conversationId);
    const bigOtterIds: string[] = [];
    for (const p of participants) {
      if (p.otterId === excludeOtterId) continue;
      const otter = await this.queryOtter.getById(p.otterId);
      if (otter?.type === 'big') bigOtterIds.push(p.otterId);
    }
    if (bigOtterIds.length === 0) {
      this.logger.warn('[first-dumb] no big otter in conversation, degraded to log-only', { conversationId });
    }
    return bigOtterIds;
  }
}
