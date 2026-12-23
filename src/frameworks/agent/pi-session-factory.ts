import type { RoomUserAttempt } from "@usecases/conversation/entry-repository";
import type { LiveYieldDisposition, LiveYieldInput, RoomClaimed, RoomRecoveryAdmission } from "@usecases/ports/yield-routing";
/**
 * PiSessionFactory：基于 pi-durable 1.6.1 Harness 的 AgentGateway 实现。
 *
 * 设计要点：
 * - Session 复用机制：首次 invoke 创建 session 并持久化，后续 invoke 恢复已有 session
 * - 只有在 reset/create 时才创建新 session，构建 session 链
 * - tools 配置控制编码工具启用，customTools 注入 Otter 工具
 * - 系统提示由 PromptComposer 在每 invoke submit 前编译为唯一 renderedPrompt
 * - 熔断器通过 session.subscribe 拦截 tool_execution_start 事件
 * - 并发安全：外部方法获取锁，内部方法不获取锁，避免死锁
 *
 * Session 复用机制修复
 */
/* eslint-disable max-lines -- 护栏 +11 行（steerSession 方法 + activeSessions steer 字段）；拆工厂会切断 session 生命周期与 steer/abort 的闭包内聚 */

import type { YieldCommitted } from "@usecases/ports/yield-routing";
import { durableSessionDir } from "./durable-session-path";
import fs from 'fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type Database from "better-sqlite3";
import type {
  AgentConfig,
  AgentContext,
  AgentGateway,
  SteerSessionOptions, SteerSessionResult,
} from "@usecases/otter/agent-gateway";
import type { OtterType } from "@entities/otter/otter";
// 以下四项自 interface-adapters 上移 @usecases/ports——消除 frameworks→interface-adapters 倒穿
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";
import type { Logger } from "@usecases/ports/logger";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { ExecutionMachinePoolSnapshot, ExecutionMachineResolver } from "@usecases/ports/execution-machine";
import type { AgentTool, ToolContext } from "@usecases/ports/agent-tools";
import type { Model, Api } from "@earendil-works/pi-ai";
import { ConversationIdle } from "@earendil-works/pi-durable";
import { createAgentSessionStore } from "./agent-session-store";
import { classifyGuardInterceptReason } from "./guard-intercept-classify";
// 影子下线：shadow-eval-recorder import 已删（观察期对照机制随转正移除）
import { sanitizeQuotedText } from "./quoted-text-sanitizer";
import type { TokenUsage } from "@usecases/conversation/token-usage";

/**
 * 拦截事件落账 context 组装（纯函数，供单测直接验证字段完整性）。
 * commandHead 对齐 description 命令前缀 120 字符口径（60 字符可能在长
 * cd 前缀场景截掉 worktree 路径特征），sanitizeQuotedText 脱敏后再截短（口径）。
 */
/**
 * 导出 classifyGuardInterceptReason 供 orchestrator 熔断降级通道用
 * （usecases 层禁直 import frameworks——分层约束，经本模块 re-export 收口）。
 */
export { classifyGuardInterceptReason };

/**
 * ：循环硬熔断门拦截落 healing 的钩子构造（从 PiSessionFactory
 * 提出为独立函数供单测——payload 形态是体检段消费契约，seed 与生产脱节先例见
 * agent-invoker-guard-bounce.test.ts:78-81 注记）。
 */
export function buildLoopBlockInterceptHook(
  healingRepo: Pick<HealingEventRepository, "create"> | undefined,
  otterId: string,
  ids: { messageId?: string; conversationId?: string },
  logger?: Pick<Logger, "warn">,
): ((input: { toolName: string; signature: string; reason: string }) => void) | undefined {
  if (!healingRepo) return undefined;
  return ({ toolName, signature, reason }) => {
    void healingRepo
      .create({
        id: crypto.randomUUID(),
        messageId: ids.messageId ?? "",
        conversationId: ids.conversationId ?? "",
        otterId,
        errorType: "loop_tool_block",
        severity: "medium",
        description: `循环硬熔断门拦截：${toolName}（${signature.slice(0, 120)}）——${reason}`,
        suggestion:
          "结合上下文判断误拦（正当节奏流撞 b2 残余面）还是真复犯；误拦频发时升级签名区分度修复（issue 1399）",
        context: { toolName, signature: signature.slice(0, 120), reason },
        status: "open",
        resolution: null,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      })
      .catch((err: unknown) => {
        // fire-and-forget：保留既有日志证据，落账失败仍不阻断拦截
        logger?.warn("loop_tool_block healing write failed (fire-and-forget)", {
          otterId,
          toolName,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  };
}

export function buildGuardInterceptContext(
  command: string,
  reason: string,
  repeated: boolean,
  priorCount: number,
  directRule?: { ruleId: string; layer: string },
): Record<string, unknown> {
  // （B 治本·拦截点直标）：直标优先（拦截块自带归因键），
  // classify 文案反查降级为存量回溯/旧路径兜底——文案可随意润色，ruleId 不再受其牵连。
  // assurance:"direct" 标记归因来源，直标 vs 反查的归因质量可聚合对比。
  const rule = directRule ?? classifyGuardInterceptReason(reason);
  return {
    layer: "framework",
    ruleId: rule.ruleId,
    ruleLayer: rule.layer,
    ...(directRule ? { assurance: "direct" } : {}),
    commandHead: sanitizeQuotedText(command).substring(0, 120),
    hasWorktreePath: command.includes("/worktrees/"),
    ...(command.startsWith("ruleId=file-tool-guard/") ? {
      assurance: "structured",
      toolName: /(?:^|\s)tool=(write|edit)(?:\s|$)/.exec(command)?.[1],
      operation: /(?:^|\s)operation=([a-zA-Z]+)(?:\s|$)/.exec(command)?.[1],
      targetPath: /(?:^|\s)path=("(?:[^"\\]|\\.)*")(?:\s|$)/.exec(command)?.[1],
    } : {}),
    ...(repeated ? { repeatedIntercept: priorCount + 1 } : {}),
  };
}
import { SYNTHESIS_EXPLICIT_MAX_TOKENS } from "./narrative-synthesis-engine";
// 合成 thinking 能力解析 + 选档 + 兑底重试准入
import { resolveSynthesisThinkingLevelMap, pickSynthesisThinkingLevel, isSynthesisTransportError, type ThinkingLevelMap } from "./synthesis-thinking-capability";
import type { AgentSessionStore } from "./agent-session-store";
import { classifyGuardIntercept } from "./guard-intercept-escalation";
import type { DynamicContext } from "@usecases/ports/sdk-invoke-port";
import type { SynthesisRunResult } from "@usecases/ports/sdk-invoke-port";
import { getLastUsage } from "./context-tokens";
import { DEFAULT_CIRCUIT_BREAKER_CONFIG } from "./tool-call-circuit-breaker";
import type { CircuitBreakerConfig } from "./tool-call-circuit-breaker";
import { getConfig } from "@frameworks/config";
import type { OtterConfigProvider } from "@usecases/ports/otter-config-provider";
import type { OtterRepository } from "@usecases/otter/otter-repository";
import type { RetirementSnapshot, RoutineRetirementScope } from "@usecases/otter/routine-retirement";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import type { SignalEventRepository } from "@usecases/signal/signal-event-repository";
import type { MatterRepository } from "@usecases/matter/matter-repository";
import type { WorkLedgerBinder } from "@usecases/health/work-ledger-binder";
import type { SignalRepository } from "@usecases/health/signal-repository";
import type { HealthSnapshotRepository } from "@usecases/health/health-snapshot-repository";
import type { SettingsRepository } from "@usecases/settings/settings-repository";
import { getCodingToolsForOtterType, getOtterToolNamesForType, SimpleLockManager, getSessionManagerClass, buildMessageWithContext } from "./session-helpers";
import { isSessionLockConflictError, SessionLockConflictError } from "@entities/errors";
import { randomUUID } from "node:crypto";
// （EazoTack 工具瘦身 v1）：manifest toolExposure 段读取
import { loadToolManifest, type ToolManifest } from "../config/tool-manifest-loader";

/**
 * 读取 manifest 的 toolExposure 段（进程内缓存，仅首次读盘）。
 * manifest 缺失/不合规时返回 undefined——全部工具保持 direct（现状行为，fail-open），
 * 但打 info 日志让失效可被日志检索发现（静默失效不可观测）。
 */
let cachedToolExposure: Record<string, "direct" | "deferred"> | undefined | null = null;
function loadToolExposureFromManifest(projectRoot: string, logger: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void }): Record<string, "direct" | "deferred"> | undefined {
  if (cachedToolExposure !== null) return cachedToolExposure ?? undefined;
  const manifest: ToolManifest | null = loadToolManifest(projectRoot, logger);
  cachedToolExposure = manifest?.toolExposure ?? null;
  if (!cachedToolExposure) {
    // manifest 存在但无 toolExposure 段（或 manifest 整体解析失败——后者 loadToolManifest 已打 error）
    logger.info("[tool-exposure] manifest 无 toolExposure 段或解析失败，全部工具 direct（不瘦身）——若非预期请检查 config/tool-manifest.json");
  }
  return cachedToolExposure ?? undefined;
}

/**
 * 计算 session 激活集的纯函数。
 *
 * 语义：激活集 = coding 工具 ∪ direct 自定义工具 ∪（有 deferred 时）tool_search。
 * deferred 工具**不进激活集**（已注册、未激活、可搜索——pi tool_search 只搜非激活工具）。
 *
 * 为什么抽纯函数：pi SDK 的 tools 数组同时充当注册白名单与初始激活清单（耦合，详见
 * _createSessionWithTools 注释），激活集重建是本机制的核心语义——抽离后单测直接锁死，
 * 防 pi SDK 升级改变 _isActivatable/_isDeclarable 语义时无护栏（冒烟一次性不可回归，单测恒验）。
 *
 * 不变量（lint-tool-manifest.mjs 静态校验兜底）：deferred 工具名不得出现在
 * coding 工具集内——否则 session 构造瞬间被 allowedTools×_isDeclarable 路径推入激活集，
 * setActiveToolsByName 修正不了已发生的第一次请求窗口。
 */
export function computeActiveToolNames(
  codingToolNames: readonly string[],
  customTools: ReadonlyArray<{ name: string; exposure?: "direct" | "deferred" }>,
): string[] {
  const hasDeferred = customTools.some(t => t.exposure === "deferred");
  const directCustom = customTools.filter(t => t.exposure !== "deferred").map(t => t.name);
  return [...codingToolNames, ...directCustom, ...(hasDeferred ? ["tool_search"] : [])];
}
import { updateLastReadSeq } from "@frameworks/db/conversation/conversation-repository-mixins";
import { readSessionEntries } from "./session-slicer";
import type { SessionEntryLike } from "@usecases/ports/sdk-invoke-port";
import { attachGuards, buildResult } from "./circuit-breaker-helpers";
import { checkOrchestrationGuard } from "@usecases/conversation/dispatch-guard";
import { haltRegistry, type HaltDirective } from "@usecases/signal/halt-registry";

import type { ModelPool } from "@frameworks/llm/model-pool";
import { IdentityBuilder } from "./identity-builder";
import { buildCustomTools, createInvokeRegister, resetInvokeRegister, type InvokeRegister } from "./tool-builder";
// 会话级 tool_search（替代 SDK createToolSearchExtension，免疫 ctx stale）

import { resolveSessionCwd } from "./session-cwd-resolver";
import { getRepoRoot } from "@frameworks/repo-root";
// bash 物理沙箱——sandbox-exec 包裹獭 bash 执行面
// （审计 F5）：readOnly 合成的自定义工具白名单（只读查询类）
import { SYNTHESIS_READ_ONLY_TOOL_WHITELIST } from "./synthesis-prompt-builder";
import { ModelRuntimeRegistry, otterInvokeStorage } from "./model-runtime-registry";
import { invokeEpochStorage, mintEpoch, type InvokeEpoch } from "./invoke-epoch";
import type { PiCodingAgentModule } from "./model-runtime-registry";
import type { ResourceLoader } from "@earendil-works/pi-coding-agent";
import { PromptAssetProvider } from "./prompt-asset-provider";
import { composePrompt, type ExternalTaskConfig } from "./prompt-composer";
import { createEventHandler } from "./agent-event-utils";
import type { AgentEvent } from "./agent-event-utils";

/**
 * 仅用于计算注册工具全集的占位 ToolContext（模块级基础字段）。
 * Why：createTools 声明上依赖 ToolContext，但实际工厂实现（bootstrap/platforms.ts 注入的
 * tool-factory 路径）只消费 signalRepo / otterId / conversationId 等少数字段，不读实体工具
 * （Ledger 等）。传占位上下文可零副作用获取全部注册工具名，供 manifest "*" 展开使用。
 * signalRepo 等影响条件注册的字段由 buildOtterToolWhitelist 运行时补充。
 * 注：若未来工具工厂改为惰性注册（按 ctx 字段过滤注册集），需改回从 buildCustomTools
 * 内部拿真实全集，见特性文档 的遗留观察。
 */
const EMPTY_TOOL_CONTEXT_BASE: ToolContext = {
  client: undefined as unknown as ToolContext["client"],
  otterId: "",
  conversationId: "",
  currentMessageId: "",
  lastSpeakMessageId: undefined,
  turnPrUrls: undefined,
  turnYieldPrRemindCount: 0,
  turnYieldPrGapSnapshot: null,
};

/** Agent 执行结果 */
export interface AgentRunResult {
  roomUserNaturalEnd?: RoomUserAttempt;
  roomTeamNaturalEnd?: string;
  text: string;
  /** 锁超时后已交给当前 session 的 SDK 队列：本次 invoke 不代表模型执行。 */
  queued?: boolean;
  /** session 累计 token 消耗（成本口径，仅日志用；不代表上下文窗口占用） */
  tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** 本 attempt 四分量增量；只在测量语义已证明的出口写入。 */
  tokenUsageDelta?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** 上下文窗口占用：末次 LLM 调用的 input+output+cacheRead+cacheWrite */
  ctxTokens?: number;
  ctxMax?: number;
  circuitBreakerMetadata?: { totalCalls: number; circuitReason?: string };
  outputGuardMetadata?: { totalLength: number; tripped: boolean; reason?: string; firstByteLatencyMs?: number; timeoutElapsedMs?: number; suspectedFreeze?: boolean };
  /** 本次 invoke 实际使用的模型别名（metrics model label 数据源） */
  modelAlias?: string;
  /** 直出旁白文本（durable watch 映射） */
  directText?: string;
  /** 本次 invoke 重建了全新 session（文件丢失/损坏/重启；） */
  sessionRebuilt?: boolean;
  /** LLM 调用 restart_otter(self) 时标记，由 agent-invoker 执行 restart + 全新 invoke。
   * synthesizePast 透传（工具参数→统一交接管线） */
  _selfRestart?: { otterId: string; conversationId: string; summary?: string; modelAlias?: string; synthesizePast?: boolean };
  /** 末条 assistant 消息的 stopReason（length=生成被 token 上限截断） */
  lastStopReason?: string;
}



type DispatchRecoveredRoomAssignment = (input: {
  conversationId: string;
  userMessageContent: string;
  senderId: string;
  initialTargets: string[];
  triggerMessageId: string;
  initialYieldEntryId: string;
  initialRoomAssignmentKey: string;
  failOnInvokeError: true;
  onInitialRoomClaim: RoomClaimed;
  triggerSenderType: 'otter';
}) => Promise<unknown>;

/** invoke() 选项 */
export interface InvokeOptions {
  dynamicContext?: DynamicContext;
  onEvent?: (event: AgentEvent) => void;
  /** 对话调度携带；纯 session 直调（如麻将）可省略。 */
  conversationId?: string;
  /** 当前 streaming 消息 ID（speak 工具需要） */
  messageId?: string;
  /** 首次 invoke 标志（内部使用，注入身份信息） */
  isFirstInvoke?: boolean;
  /** 多模态：当前任务消息携带的图片，透传给 session.prompt(text, { images })。
   *  模型不支持 vision 时 SDK downgradeUnsupportedImages 自动降级（otter 层不自判）。 */
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** 只读模式——跳过消息持久化和 SSE 广播，用于交接摘要合成。 */
  readOnly?: boolean;
  /** 本批未读消息的最大 sequence_num（启动成功后推进游标用） */
  batchMaxSeq?: number;
  /** 当前 invoke ID（invoke 级上下文，由 agent-invoker 注入） */
  currentInvokeId?: string;
  beforeDurableSubmit?: () => void;
  /** 受限外部会话：受限工具、独立 Session 与工作区 MCP，禁止普通池和其他工具面。 */
  externalProfile?: 'restricted';
  /** 恢复链已有动作的原执行机；仅恢复 invoke 注入，统一机器闸禁止换机。 */
  requiredExecutionMachineIds?: string[];
  /** Committed yield fallback must not be silently re-admitted in another mode on lock timeout. */
  serialYield?: boolean;
  yieldHolderExcluded?: boolean;
  /** 发出獭决定的忙碌时投递方式（yield 的 mode 参数逐层透传）：interrupt=目标忙碌时 steer 打断，
   *  缺省=followUp 排队。仅作用于 room 正式认领的原子 admit。 */
  yieldMode?: "interrupt";
  /** 外部 conversation/connector 已审公开配置；绝不回退普通 otter systemPrompt。 */
  externalTaskConfig?: ExternalTaskConfig;
  /** SSE 发射通道（invoke 级注入，工具层发 entry.yield 等事件用） */
  emitEvent?: (event: { event: string; data: Record<string, unknown> }) => void;
  onYieldCommitted?: YieldCommitted;
  /** Host-issued assignment from a committed room yield. Never supplied by a tool. */
  roomAssignmentKey?: string;
  teamSourceId?: string;
  roomRecovery?: RoomRecoveryAdmission;
  isHostAborted?: () => boolean;
  /** 本对话搭档（用户）id——belief preference 来源身份校验用。
   *  Web 缺省走 tool-builder "user"；IM 平台由装配层经 PartnerResolver 解析后注入。
   * 注：IM 注入（agent-invoker 填充本字段）为 已知未接线项。 */
  partnerUserId?: string;
}

/** 多模态：把 InvokeOptions 折叠成 SDK PromptOptions（images 缺省返回 undefined，保持纯文本路径行为等价） */
function buildPromptOptions(options: InvokeOptions | undefined): DurablePromptOptions | undefined {
  const images = options?.images?.length ? options.images : undefined;
  const beforeSubmit = options?.beforeDurableSubmit;
  if (images || beforeSubmit) return { images, beforeSubmit };
  return undefined;
}

/** initAgentSessionFactory 配置 */
export interface AgentSessionFactoryConfig {
  db: Database.Database;
  handoffWriteFence?: HandoffWriteFence;
  sessionDir?: string;
  mcpOAuthDir?: string;
  trustedLocalPixso?: boolean;
  otterToolClient: OtterToolClient | null;
  /** pi-ai Model 对象（由 models-factory 创建，为 modelPool 的默认模型） */
  model: Model<Api>;
  /** ModelPool（多模型路由，可选） */
  modelPool?: ModelPool;
  /** Otter 身份文案目录（含 BIG_OTTER.md / SMALL_OTTER.md，首次 invoke 时按类型注入） */
  identityPromptDir?: string;
  /** 工具工厂函数（由 Composition Root 注入，解耦 interface-adapters） */
  createTools: (ctx: ToolContext, healingRepo?: HealingEventRepository, logger?: Logger) => AgentTool[];
  /** OS/工作区动作统一执行机路由（内置 local 由组合根注册） */
  executionMachines: ExecutionMachineResolver;
  /** 执行机池快照回调（SDK coding 工具的机器必选参数接缝：装配即启用执行机壳；缺省退 SDK 原生） */
  machinePool?: () => Promise<ExecutionMachinePoolSnapshot>;
  /** Healing event 仓库（可选，由 Composition Root 注入） */
  healingRepo?: HealingEventRepository;
  /** signal_events 仓库（halt 落账） */
  signalRepo?: SignalEventRepository;
  /** RHI 健康信号仓库（signals 表——triage_signal/list_rhi_signals 注册条件） */
  rhiSignalRepo?: SignalRepository;
  /** 健康快照仓库（health_snapshots 表——get_rhi_score_history 注册条件） */
  healthSnapshotRepo?: HealthSnapshotRepository;
  /** matters 仓库（list_matters/transition_matter 注册条件） */
  matterRepo?: MatterRepository;
  /** 工作账本 binder（track_work 工具注册条件） */
  workLedgerBinder?: WorkLedgerBinder;
  /** halt 首次注入回调（进程级 ModelRuntimeRegistry 单次注册） */
  onHaltFirstBlock?: (directive: HaltDirective) => void;
  /** Otter 配置持久化（由 Composition Root 注入） */
  otterConfigProvider: OtterConfigProvider;
  /** Otter Repository（由 Composition Root 注入，替代直接 DB 查询） */
  otterRepo: OtterRepository;
  /** Settings 仓库（读取用户显示名，可选） */
  settingsRepo?: SettingsRepository;
  /** F3：叙事合成兑底模型别名（传输类失败重试一次；缺省 'glm'） */
  synthesisFallbackAlias?: string;
  /** 主仓 data/ 目录绝对路径（resolveSessionCwd 用） */
  dataDir?: string;
  /** 对话仓库（可选）——身份注入读对话标题用 */
  conversationRepo?: ConversationRepository;
  /** 内部 SYSTEM/Skill 资产根；测试隔离时显式覆盖。 */
  promptAssetRoot?: string;
}

/** Durable 1.6.1 是唯一执行 runtime；ResourceLoader 仅用于只读 profile/MCP。 */

import type { DurablePromptOptions, DurableSession, DurableSessionOptions } from "./durable-session";
import { DurableSession as DurableAgentSession } from "./durable-session";
import { DurableEventStream } from "./durable-event-stream";
import { getModelSource, withModelOverride } from "./durable-model-runtime";
import { readDurableActiveSessionEntries } from "./durable-slice-source";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { PiSessionPool } from "@frameworks/pi/pi-session-pool";
import { RoomRuntimeManager, type RecoverableRoomAssignment } from "./room-runtime";
import { roomAssignmentKey } from "@entities/conversation/execution-mode";
import type { RoomAssignmentReceipt, RoomYieldFence, RoomYieldReceipt } from "@usecases/conversation/entry-repository";

/** 启动游标推进守卫——batchMaxSeq<=0（「无新读」哨兵）时不推进，
 *  防 0 写入把游标归零、下一轮全历史当未读注入（10-13 三起同型爆窗事故）。
 *  提取为纯函数导出：供测试直接验证守卫逻辑（不依赖 PiSessionFactory 完整构造）。 */
export function shouldPushCursorOnStartup(batchMaxSeq: number): boolean {
  return batchMaxSeq > 0;
}

import { confirmLegacyRetirementIdle, type HandoffWriteFence } from './handoff-write-fence';

export class PiSessionFactory implements AgentGateway {
  private readonly sessionStore: AgentSessionStore;
  // 条目携带铸造它的 invoke 的 epoch——finally delete 只在 epoch 引用
  // 匹配时执行（stale steal 后旧 invoke 苏醒不得删新 invoke 的条目）。epoch 缺失 = 铸造点
  // 未执行（真 bug），set 侧拒绝注册 + warn（fail-loud）。
  private readonly activeSessions = new Map<string, { abort: () => Promise<void>; steer?: (text: string, options?: SteerSessionOptions) => Promise<void>; toolCallCount: number; guardAbortReason?: string; epoch?: InvokeEpoch; otterId?: string; conversationId?: string; yieldHolderExcluded?: boolean; roomBound?: boolean }>();
  private readonly circuitBreakerConfig: CircuitBreakerConfig;
  private readonly lockManager: SimpleLockManager;
  private readonly roomRuntime: RoomRuntimeManager;
  private readonly legacySessionOtters = new Set<string>();

  private readonly identityBuilder: IdentityBuilder;
  private readonly modelRuntimeRegistry: ModelRuntimeRegistry;
  private readonly promptAssets: PromptAssetProvider;
  /** 待注入身份的 otter（create/reset 后标记，注入成功才消费；进程重启丢失由 createdNew 兜底。已知边界：首次注入被 abort 时重试会重复注入一次，罕见无害，有意不处理） */
  private readonly pendingIdentity = new Set<string>();
  private otterToolClient: OtterToolClient | null;

  /** 池化后的 session 持有（session + invoke 级寄存器 + 工具上下文）。
   * 整合（merge main）：rlcp 热池退役，本池为唯一基座。 */
  private readonly pool: PiSessionPool;
  /** 池条目记录归属 epoch——冷启动铸造它的 invoke 的 epoch；
   * 池命中时转移到命中它的 invoke（合法复用 = 所有权转移，语义保持：
   *  现役合法持有者可逐，stale 旧 invoke 不可）。 */
  private readonly poolMeta = new Map<string, {
    session: DurableSession;
    toolContext: ToolContext;
    register: InvokeRegister;
    otterType: string;
    otterId?: string;
    epoch?: InvokeEpoch;
    /** 同獭至多一个链委托；owner epoch 防止旧 holder 误清后启动委托。 */
    delegatedFollowUpInFlight?: string;
    delegatedOwnerEpoch?: InvokeEpoch;
  }>();

  constructor(
    private readonly cfg: {
      db: Database.Database;
      sessionDir: string;
      mcpOAuthDir?: string;
      trustedLocalPixso?: boolean;
      handoffWriteFence?: HandoffWriteFence;
      otterToolClient: OtterToolClient | null;
      model: Model<Api>;
      modelPool?: ModelPool;
      identityPromptDir?: string;
      createTools: (ctx: ToolContext, healingRepo?: HealingEventRepository, logger?: Logger) => AgentTool[];
      executionMachines: ExecutionMachineResolver;
      machinePool?: () => Promise<ExecutionMachinePoolSnapshot>;
      healingRepo?: HealingEventRepository;
      signalRepo?: SignalEventRepository;
      rhiSignalRepo?: SignalRepository;
      /** 健康快照仓库（get_rhi_score_history 注册条件） */
      healthSnapshotRepo?: HealthSnapshotRepository;
      /** matters 仓库（list_matters/transition_matter 注册条件） */
      matterRepo?: MatterRepository;
      /** 工作账本 binder（track_work 工具注册条件） */
      workLedgerBinder?: WorkLedgerBinder;
      onHaltFirstBlock?: (directive: HaltDirective) => void;
      resourceLoader?: ResourceLoader;
      otterConfigProvider: OtterConfigProvider;
      otterRepo: OtterRepository;
      settingsRepo?: SettingsRepository;
      /** F3：叙事合成兑底模型别名（传输类失败重试一次；缺省 'glm'，
       *  池中不存在则跳过重试）。可选注入（测试/bootstrap），不进 config schema。 */
      synthesisFallbackAlias?: string;
      /** 主仓 data/ 目录绝对路径（resolveSessionCwd 用） */
      dataDir?: string;
      /** 对话仓库（可选）——身份注入读对话标题用 */
      conversationRepo?: ConversationRepository;
      /** 内部 SYSTEM/Skill 资产根；测试隔离时显式覆盖。 */
      promptAssetRoot?: string;
    },
    private readonly logger: Logger,
  ) {
    this.otterToolClient = cfg.otterToolClient;
    this.sessionStore = createAgentSessionStore(cfg.db);
    this.roomRuntime = new RoomRuntimeManager(cfg.db, id => this.durableRoomFile(id), getModelSource(cfg.modelPool), logger);

    this.identityBuilder = new IdentityBuilder(cfg.otterRepo, cfg.settingsRepo, cfg.conversationRepo, cfg.modelPool, logger, cfg.identityPromptDir);
    this.modelRuntimeRegistry = new ModelRuntimeRegistry(cfg.modelPool, logger, cfg.resourceLoader, cfg.onHaltFirstBlock);
    this.promptAssets = new PromptAssetProvider(() => this.modelRuntimeRegistry.getResourceLoader(), cfg.promptAssetRoot);
    this.circuitBreakerConfig = {
      ...DEFAULT_CIRCUIT_BREAKER_CONFIG,
      ...getConfig().circuitBreaker,
    };
    // Why(方案1): 注入 logger，锁获取超时时落结构化诊断日志（持有者、持有时长、队列深度）
    this.lockManager = new SimpleLockManager(undefined, logger, 300_000, (key, holderEpoch) => {
      const otterId = key.startsWith('session:') ? key.slice('session:'.length) : key;
      return {
        invokeStatus: this.readHolderInvokeStatus(otterId, holderEpoch),
        // 的事实源就是 factory.isRunning：池内 drain + activeSessions 缺一不可。
        sdkRunning: this.isRunning(otterId),
      };
    });
    // session 池（running 豁免用 SDK isStreaming；TTL 默认 10min）。
    // 整合（merge main）：rlcp 池退役，以 PiSessionPool 为基座；
    // ctlv 的 invoke 级语义（currentInvokeId/emitEvent/lastSpeakEntryId）移植进寄存器。
    this.pool = new PiSessionPool(async () => { throw new Error("pool factory must not be called directly"); });
    this.pool.onEvict = (key) => { this.clearDelegation(key); this.poolMeta.delete(key); };
    this.pool.start();
  }

  private async ensureRoomSession(conversationId: string, otterId: string): Promise<DurableSession> {
    const poolKey = this.poolKey(otterId, conversationId);
    const existing = this.poolMeta.get(poolKey);
    if (existing) return existing.session;
    const epoch = mintEpoch(otterId, `room-binding:${poolKey}`);
    return invokeEpochStorage.run(epoch, async () => {
      const release = await this.lockManager.acquire(`session:${poolKey}`, undefined, epoch);
      try {
        const current = this.poolMeta.get(poolKey);
        if (current) return current.session;
        const otterConfig = this.cfg.otterConfigProvider.getConfig(otterId);
        if (!otterConfig) throw new Error(`Otter config not found: ${otterId}`);
        const register = createInvokeRegister();
        resetInvokeRegister(register, undefined, { currentConversationId: conversationId, currentInvokeId: `room-binding:${randomUUID()}` });
        const created = await this._createSessionWithTools(otterId, otterConfig.otterType, {
          conversationId, currentInvokeId: register.currentInvokeId,
        }, register);
        this._deleteActiveSessionIfOwned(poolKey);
        this.poolMeta.set(poolKey, { session: created.session, toolContext: created.toolContext, register, otterType: otterConfig.otterType, otterId, epoch });
        this.pool.adopt(poolKey, created.session);
        return created.session;
      } finally {
        release();
      }
    });
  }

  async acceptRoomYield(fence: RoomYieldFence): Promise<RoomYieldReceipt> {
    const conversationId = fence.endEntry.conversationId;
    const source = this.poolMeta.get(this.poolKey(fence.otterId, conversationId));
    if (!source || source.register.currentInvokeId !== fence.endEntry.invokeId) {
      throw new Error('Room yield source is not the live invocation owner');
    }
    const targets = [...new Set(fence.yieldEntry.yieldTargets?.filter(id => id !== 'user') ?? [])];
    const assignments: RoomAssignmentReceipt[] = [];
    for (const target of targets) {
      const targetSession = await this.ensureRoomSession(conversationId, target);
      const assignee = targetSession.roomConversationId;
      if (!assignee) throw new Error(`Room target is not bound: ${target}`);
      const accepted = await source.session.acceptRoomAssignment({
        key: roomAssignmentKey(fence.key, target),
        assignee,
        instruction: fence.instruction,
        recipientId: fence.otterId,
        fromOtterId: fence.otterId,
        assigneeOtterId: target,
        yieldEntryId: fence.yieldEntry.id,
      }, BACKGROUND_CONTEXT) as { taskId: unknown; entryId: unknown; key: string };
      assignments.push({ key: accepted.key, taskId: String(accepted.taskId), entryId: String(accepted.entryId), target });
    }
    return { key: fence.key, assignments };
  }

  async recordRoomProgress(input: { invokeId: string; entryId: string; text: string }): Promise<void> {
    const invoke = this.cfg.db.prepare('SELECT conversation_id, otter_id, metadata FROM invokes WHERE id = ?')
      .get(input.invokeId) as { conversation_id: string; otter_id: string; metadata: string | null } | undefined;
    const metadata = invoke?.metadata ? JSON.parse(invoke.metadata) as Record<string, unknown> : undefined;
    const key = metadata?.roomAssignmentKey;
    if (!invoke || typeof key !== 'string') throw new Error('Room progress has no assignment');
    const session = this.poolMeta.get(this.poolKey(invoke.otter_id, invoke.conversation_id))?.session;
    if (!session) throw new Error('Room progress source is not live');
    await session.recordRoomProgress(key, input.text, BACKGROUND_CONTEXT);
  }

  readonly #roomRecoveryInFlight = new Set<string>();

  async recoverRoomAssignments(dispatch: DispatchRecoveredRoomAssignment) {
    const assignments = await this.roomRuntime.recoverableAssignments();
    const counts = { found: assignments.length, dispatched: 0, failed: 0, deferred: 0 };
    for (const assignment of assignments) counts[await this.recoverRoomAssignment(assignment, dispatch)]++;
    return counts;
  }

  private async recoverRoomAssignment(assignment: RecoverableRoomAssignment & { conversationId: string }, dispatch: DispatchRecoveredRoomAssignment) {
    const { conversationId, assigneeOtterId, fromOtterId, yieldEntryId, key, instruction } = assignment;
    const refs = { conversationId, key, yieldEntryId, assigneeOtterId };
    if (!assigneeOtterId || !fromOtterId || !yieldEntryId) {
      this.logger.warn('Room cold recovery has no dispatch binding', refs);
      return 'failed';
    }
    const active = this.cfg.db.prepare(`SELECT 1 FROM invokes
      WHERE conversation_id = ? AND otter_id = ? AND status = 'running'
        AND json_extract(metadata, '$.roomAssignmentKey') = ?`).get(conversationId, assigneeOtterId, key);
    if (active || this.#roomRecoveryInFlight.has(key)) {
      this.logger.info('Room cold recovery deferred to the current owner', refs);
      return 'deferred';
    }
    this.#roomRecoveryInFlight.add(key);
    let claimedInvokeId: string | undefined;
    try {
      await dispatch({
        conversationId, userMessageContent: instruction, senderId: fromOtterId,
        initialTargets: [assigneeOtterId], triggerMessageId: yieldEntryId,
        initialYieldEntryId: yieldEntryId, initialRoomAssignmentKey: key,
        onInitialRoomClaim: (claimedKey, invokeId) => { if (claimedKey === key) claimedInvokeId = invokeId; },
        failOnInvokeError: true, triggerSenderType: 'otter',
      });
    } catch {
      this.logger.warn('Room cold recovery chain threw', { ...refs, claimedInvokeId });
    } finally {
      this.#roomRecoveryInFlight.delete(key);
    }
    if (claimedInvokeId) return 'dispatched';
    this.logger.warn('Room cold recovery produced no formal claim; no automatic re-dispatch', refs);
    return 'failed';
  }

  async close(): Promise<void> {
    const sessions = new Set([...this.poolMeta.values()].map(entry => entry.session));
    await Promise.allSettled([...sessions].map(session => session.closeForHostShutdown(BACKGROUND_CONTEXT)));
    this.pool.disposeAll();
    await this.roomRuntime.close();
  }

  /** 注入 OtterToolClient（解决 Composition Root 循环依赖） */
  setOtterToolClient(client: OtterToolClient): void {
    this.otterToolClient = client;
  }

  // setCompactionSynthesis 退役（session_before_compact 钩子随时机权
  //  回收而退役，压缩时机改由应用层轮边界水位接管）。

  /** 预加载 pi-coding-agent SDK + ResourceLoader + ModelRuntime，避免首次对话冷启动阻塞 */
  async warmup(): Promise<void> {
    await this.modelRuntimeRegistry.warmup();
    this.logger.info("PiSessionFactory warmup completed");
  }

  /** 获取 ResourceLoader（profile 端点用；需 warmup 完成后调用） */
  getResourceLoader() {
    return this.modelRuntimeRegistry.getResourceLoader();
  }

  /** 懒加载 pi-coding-agent（ESM-only）+ ResourceLoader（skill 发现）+ ModelRuntime（API key） */
  private async ensurePiCodingAgent(): Promise<PiCodingAgentModule> {
    return await this.modelRuntimeRegistry.ensurePiCodingAgent();
  }

  private durableFile(otterId: string, externalProfile?: 'restricted', conversationId?: string): string {
    const base = durableSessionDir(this.cfg.sessionDir);
    if (externalProfile !== 'restricted') return path.join(base, `${otterId}.sqlite`);
    // 受限外部持久历史按 Otter Conversation 隔离，绝不打开普通 Web/其他外部会话的 transcript。
    if (!conversationId || !/^[A-Za-z0-9_-]+$/.test(conversationId) || !/^[A-Za-z0-9_-]+$/.test(otterId)) {
      throw new Error('Restricted external durable session requires path-safe conversationId and otterId');
    }
    return path.join(base, 'external', conversationId, `${otterId}.sqlite`);
  }

  private durableRoomFile(conversationId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(conversationId)) throw new Error('Room durable session requires a path-safe conversationId');
    return path.join(durableSessionDir(this.cfg.sessionDir), 'rooms', conversationId, 'room.sqlite');
  }

  private poolKey(otterId: string, conversationId?: string): string {
    return this.roomRuntime.isRoom(conversationId) ? `room:${conversationId}:${otterId}` : otterId;
  }

  getExecutionRoute(conversationId: string): { mode: 'room'; epoch: number } | undefined {
    return this.roomRuntime.route(conversationId);
  }

  private registerDurableSession(otterId: string, sessionFile: string): void {
    const old = this.sessionStore.getWithFile(otterId);
    this.sessionStore.setWithFile(otterId, old?.piSessionId ?? randomUUID(), sessionFile);
  }

  /** create() 外部版本（带锁） */
  async create(otterId: string, config: AgentConfig): Promise<void> {
    const release = await this.lockManager.acquire(`session:${otterId}`);
    try {
      await this._createSessionAndPersist(otterId, config, false);
      /** 新獭的 session 上下文中没有身份内容，标记首次 invoke 注入 */
      this.pendingIdentity.add(otterId);
    } finally {
      release();
    }
  }

  /**
   * 创建 session 并持久化（内部方法，不带锁）。
   * @param allowOverwrite 是否允许覆盖已有记录（用于迁移场景）
   */
  private _createSessionAndPersist(otterId: string, config: AgentConfig, allowOverwrite: boolean): void {
    if (this.sessionStore.get(otterId) && !allowOverwrite) throw new Error(`Agent already exists for otter: ${otterId}`);
    // alpha 实测回归（验证发现）：main 的 session-restore.createSessionAndPersist 在建
    // session 时同事务写 otter_configs（session-restore.ts:165-173）；迁移版只注册 durable store
    // 映射、丢 setConfig → 新獭首次 invoke 必炸「Otter config not found」。此处还原同构事务：
    // config 写入与 store 映射要么都在、要么都不在（半写状态会让 acquire 的 getConfig 判空路径分裂）。
    const sessionFile = this.durableFile(otterId);
    this.cfg.db.transaction(() => {
      this.cfg.otterConfigProvider.setConfig(otterId, {
        systemPrompt: config.systemPrompt,
        otterType: (config.context?.otterType as OtterType) ?? "big",
        modelAlias: config.modelAlias,
      });
      this.registerDurableSession(otterId, sessionFile);
    })();
  }

  async destroy(otterId: string): Promise<void> {
    const release = await this.lockManager.acquire(`session:${otterId}`);
    try {
      await this._destroyInternal(otterId);
    } finally {
      release();
    }
  }

  private async _destroyInternal(otterId: string): Promise<void> {
    const poolKeys = [...this.poolMeta.keys()].filter(key => key === otterId || this.poolMeta.get(key)?.otterId === otterId);
    for (const key of poolKeys) {
      this.pool.evict(key);
      this.poolMeta.delete(key);
    }
    for (const [key, entry] of [...this.activeSessions]) {
      if (key !== otterId && !key.startsWith(`${otterId}:`) && entry.otterId !== otterId) continue;
      try { await entry.abort(); } catch { /* abort 失败不阻塞销毁 */ }
      this.activeSessions.delete(key);
    }
    // 删除持久化数据（不删除 session 文件，保留用于审计）
    this.cfg.db.transaction(() => { this.sessionStore.delete(otterId); this.cfg.otterConfigProvider.deleteConfig(otterId); })();
    this.pendingIdentity.delete(otterId);
    this.legacySessionOtters.delete(otterId);
  }

  async reset(otterId: string, context?: AgentContext, channel?: 'normal' | 'handoff'): Promise<void> {
    // handoff 渠道 = 交接冻结锁已由调用方持有，走锁旁路（隔离换世通道），
    //  避免与交接锁自死锁（9/23 实证 4 獭连续「Lock acquire timeout」——等的是自己）。
    // resetForHandoff 未实现时降级走正常路径（旧行为，兼容 mock）——
    //  静默降级加观测，生产装配若意外走到降级路径立即现形。
    if (channel === 'handoff') {
      if (this.resetForHandoff) {
        return this.resetForHandoff(otterId, context);
      }
      this.logger.warn('[handoff-swap] resetForHandoff not implemented, degrading to normal reset (lock path)', { otterId });
    }
    if (this.cfg.handoffWriteFence?.holdsGeneration(this.durableFile(otterId))) {
      return this._resetInternal(otterId, context);
    }
    const release = await this.lockManager.acquire(`session:${otterId}`);
    try {
      await this._resetInternal(otterId, context);
    } finally {
      release();
    }
  }

  /** 交接换世隔离通道——reset 的锁旁路变体。
   *  Why（根本设计修复，不再打锁时序补丁）：统一交接管线已持交接冻结锁（acquireSessionLock），
   *  换世再走 reset() 会二次取同一把 per-otter 锁 → 排队在自己后面 → 等满 waiter 超时必死
   *  （9/23 实证 4 獭连续「Lock acquire timeout」，holderHeldForMs 恂 ≈120s、queueLength=0，
   *  等的就是自己）。此前修法（heldAt 纪元/hopeless 预检）都是锁时序补丁——本通道从根上拆掉
   *  「交接换世复用 invoke 池复用锁路径」这个双目的锁模型：per-otter 锁退回单目的
   *  （invoke 池复用，毫秒级短临界区）。
   * 安全性（定稿）：主锁是同獭 invoke 的串行一致性防线，真实临界区覆盖整个模型轮；
   *  并非「毫秒级短临界区」。交接锁的冻结窗口提供互斥前提，换世不走主锁排队注入旧世。
   *  且 reset 换世期间池内旧 session 由 _resetInternal 的 evict 出池（不 dispose，
   * 旧 invoke 若仍活着由 GC 兑底——与 markStale 同语义，已验证）。
   *  Precondition: 调用方已持交接冻结锁（acquireSessionLock），否则与 reset() 等价但与并发 invoke 竞态。 */
  async resetForHandoff(otterId: string, context?: AgentContext): Promise<void> {
    // M-9af49d4a 审视修复（严重 1）：不再预清池——poolMeta 预删会让 _resetInternal 的
    //  活句柄优先与流中守护在 handoff 主通道恒失效（pooled 恒 undefined → 永远双开库，
    // 且冷开 recoverAfterReopen 会 abort 未完任务，与下方 注释「不撕裂旧 invoke」相反）。
    //  池的守护/出池/活句柄取用全部内聚到 _resetInternal 单点（出池语义仍为 markStale 不 dispose）。
    await this._resetInternal(otterId, context);
  }

  /** Keyed reset edits the durable file directly. Drop any cached pre-reset handle
   * while the caller holds both the session lock and the generation fence. */
  invalidateKeyedHandoffSession(otterId: string): void {
    if (!this.holdsGenerationWrite(otterId)) throw Error('Keyed handoff requires generation ownership');
    this.assertNotRunningForReset(otterId);
    this.pool.markStale(otterId);
    this.poolMeta.delete(otterId);
  }

  async confirmIdle(scope: RoutineRetirementScope, read: RetirementSnapshot): Promise<boolean> {
    if (read.roomEpoch !== null) return this.roomRuntime.confirmRetirementIdle(scope, read);
    const file = this.durableFile(scope.otterId);
    return confirmLegacyRetirementIdle(file, read.lastInvoke !== null);
  }

  holdsGenerationWrite(otterId: string): boolean {
    return this.cfg.handoffWriteFence?.holdsGeneration(this.durableFile(otterId)) ?? false;
  }

  async withGenerationWrite<T>(otterId: string, write: () => Promise<T>, resetChannel?: 'normal' | 'handoff'): Promise<T> {
    const fence = this.cfg.handoffWriteFence;
    if (!fence) return write();
    const file = this.durableFile(otterId);
    if (!resetChannel) return fence.generation(file, write);
    if (fence.holdsGeneration(file)) throw new Error('Generation reset requires the Pi session lock first');
    // Unified handoff already owns this same lock; ordinary restart must acquire it first.
    const release = resetChannel === 'normal' ? await this.lockManager.acquire(`session:${otterId}`) : undefined;
    try {
      return await fence.generation(file, async () => {
        this.assertNotRunningForReset(otterId);
        return write();
      });
    } finally { release?.(); }
  }

  private assertNotRunningForReset(otterId: string): void {
    if (this.isRunning(otterId)) throw new Error(`generation reset refused while session running (otter=${otterId})`);
  }

  private async _resetInternal(otterId: string, context?: AgentContext): Promise<void> {
    const fence = this.cfg.handoffWriteFence;
    return fence ? fence.generation(this.durableFile(otterId), () => this._resetWithOwnership(otterId, context))
      : this._resetWithOwnership(otterId, context);
  }

  private async _resetWithOwnership(otterId: string, context?: AgentContext): Promise<void> {
    const roomKeys = [...this.poolMeta.keys()].filter(key => key.startsWith('room:') && this.poolMeta.get(key)?.otterId === otterId);
    this.assertNotRunningForReset(otterId);
    for (const key of roomKeys) {
      this.pool.markStale(key);
      this.poolMeta.delete(key);
    }
    // A new otter generation receives a new binding in every room; old room transcripts stay audit-only.
    const hasLegacyConversation = this.cfg.db.prepare(`SELECT 1 FROM conversation_participants p
      LEFT JOIN conversation_runtime_routes r ON r.conversation_id = p.conversation_id
      WHERE p.otter_id = ? AND r.conversation_id IS NULL LIMIT 1`).get(otterId) !== undefined;
    if (!hasLegacyConversation && !this.legacySessionOtters.has(otterId)
      && this.cfg.db.prepare(`SELECT 1 FROM conversation_participants p
        JOIN conversation_runtime_routes r ON r.conversation_id = p.conversation_id AND r.mode = 'room'
        WHERE p.otter_id = ? LIMIT 1`).get(otterId) !== undefined) {
      this.pendingIdentity.add(otterId);
      this.logger.info('room session generation replaced by rebinding', { otterId, rooms: roomKeys.length });
      return;
    }
    // M-9af49d4a 根因修复：世代物化为同库 reset 边界，账本恒指 plain 库。
    // 失配回顾：此前换世登记 ${otterId}-${uuid}.sqlite 世代文件，而打开路径
    // （_createSessionWithTools 恒用 durableFile(otterId)=plain）从不看账本——换世只翻
    // 账本不换 transcript：水位循环（上下文不降反复触发交接）、幽灵账本（世代文件从未创建）、
    // 前世档案恒机械转储（读取前世文件失败）三连伤。修复后世代边界 = 库内 pi.reset entry
    //（head 指针），前世 = reset 点之前的 entries，同库可审计（durable 原生多世代语义）。
    // 流中守护：换世前提是交接冻结锁/会话锁已持——到达即接线错误，响亮失败而非静默带病。
    const pooled = this.poolMeta.get(otterId);
    // 换世期间池内旧 session 用 markStale 出池（不 dispose）
    // 旧 invoke 若仍活着由 GC 兑底——与 markStale 同语义，已验证）。
    this.pool.markStale(otterId);
    this.poolMeta.delete(otterId);
    const previous = this.sessionStore.getWithFile(otterId);
    this.cfg.db.transaction(() => {
      this.registerDurableSession(otterId, this.durableFile(otterId));
      if (context?.systemPrompt) {
        const existing = this.cfg.otterConfigProvider.getConfig(otterId);
        this.cfg.otterConfigProvider.setConfig(otterId, { systemPrompt: context.systemPrompt, otterType: existing?.otterType ?? 'big', modelAlias: existing?.modelAlias });
      }
    })();
    // 同库 reset：有活句柄用活句柄（免二次开库）；冷启动轻量开一次即关。
    // resetForGeneration 内置守护：落盘后校验 pi.reset+head 边界真实存在，否则抛错——
    // unifiedHandoff 捕获后向搭档显式报「交接未能完成」，静默空转从此不可能。
    if (pooled) {
      await pooled.session.resetForGeneration();
    } else {
      const resetSession = await this.openResetOnlySession(otterId);
      try {
        await resetSession.resetForGeneration();
      } finally {
        await resetSession.close(BACKGROUND_CONTEXT).catch(error =>
          this.logger.warn('reset-only durable session close failed', { otterId, error: String(error) }));
      }
    }
    this.logger.info('durable session generation replaced (in-file reset); old transcript retained for audit', { otterId, previous: previous?.sessionFile, sessionFile: this.durableFile(otterId) });
    this.pendingIdentity.add(otterId);
  }

  /** M-9af49d4a：同库世代 reset 的冷启动执行体——轻量开 durable 会话（无工具面、不入池、
   *  不注册活跃集），执行 reset 后即关。模型解析口径与 _createSessionWithTools 一致。 */
  private async openResetOnlySession(otterId: string): Promise<DurableAgentSession> {
    const otterConfig = this.cfg.otterConfigProvider.getConfig(otterId);
    if (!otterConfig) throw new Error(`Otter config not found: ${otterId}. Call create() first.`);
    let resolvedModel = this.cfg.model;
    let resolvedThinkingLevel: string | undefined;
    if (this.cfg.modelPool) {
      const modelAlias = otterConfig.modelAlias;
      resolvedModel = this.cfg.modelPool.getModel(modelAlias);
      resolvedThinkingLevel = this.cfg.modelPool.getThinkingLevel(modelAlias ?? this.cfg.modelPool.getDefaultAlias());
    }
    const session = await DurableAgentSession.open({
      otterId,
      file: this.durableFile(otterId),
      handoffWriteFence: this.cfg.handoffWriteFence,
      models: getModelSource(this.cfg.modelPool),
      model: resolvedModel,
      ...(resolvedThinkingLevel ? { thinkingLevel: resolvedThinkingLevel } : {}),
      cwd: this.cfg.dataDir ?? "./data",
      executionMachines: this.cfg.executionMachines,
      tools: { customTools: [], codingTools: [] },
      logger: this.logger,
      register: createInvokeRegister(),
      context: BACKGROUND_CONTEXT,
    });
    this.logger.info('durable reset-only session opened', { otterId, sessionFile: this.durableFile(otterId) });
    return session;
  }

  /** 合成模型解析（自 runCompactionSynthesis 抽出，complexity 限）。
   *  链路：modelOverride（换模型重启场景）优先，缺省回退 otter 当前配置——
   * 链路；显式 maxTokens=改动点1；
   * ⚠ 检视 ：durable 运行时按 (provider, modelId) 从 models 源重解析模型，
   *  副本覆盖（maxTokens / thinkingLevelMap）到不了线缆——本方法产出的是副本层语义
   *  （预算计算/观测/测试锚点），线缆实际走池模板值；thinkingLevel 字符串另走
   *  agentChange 独立通道，不受此缺口影响；
   *  resolvedModelAlias = 观测三件套之 1（真实执行模型，非 getModelAliasForLog 的 config 值）。 */
  private resolveSynthesisModel(otterId: string, modelOverride?: string): { resolvedModel: Model<Api>; resolvedModelAlias: string } {
    // modelOverride（换模型重启场景）优先，缺省回退 otter 当前配置（既有行为）。
    //  此前端口声明第三参但实现丢弃，换模型重启时预算按新模型算、请求发给旧模型 → 必 400。
    let resolvedModel = this.cfg.model;
    if (this.cfg.modelPool) {
      const modelAlias = modelOverride ?? this.cfg.otterConfigProvider.getConfig(otterId)?.modelAlias;
      resolvedModel = this.cfg.modelPool.getModel(modelAlias);
    }
    // 改动点1 + （8,192 吸收 low 档思考税）：副本层目标值，
    // 线缆机制缺口见 （durable 重解析丢弃覆盖，现状良性：模板值经 clamp 远大于需求）。
    resolvedModel = { ...resolvedModel, maxTokens: SYNTHESIS_EXPLICIT_MAX_TOKENS };
    // 观测三件套之 1：真实执行模型（14:16 现场显示 mimo-pro 但实际执行 override 的 glm）。
    const resolvedModelAlias = modelOverride ?? this.cfg.otterConfigProvider.getConfig(otterId)?.modelAlias ?? resolvedModel.name ?? 'unknown';
    return { resolvedModel, resolvedModelAlias };
  }

  /** 改动点1：合成 session 禁思考，返回实际生效档位。
   *  Why：thinking 与正文共享 maxTokens（4,096），思考型模型 medium 档思考可烧光全部
   *  预算致正文 0 字 stopReason=length（2026-09-24 14:16 生产实证 57s/length:0 → 机械档案）。
   *  摘要任务 prompt 自带结构化七段指令，off 不降质。
   *  off 合法性依赖模型 thinkingLevelMap（models.js:551-584 map[level]===null → clamp
   *  向高找）——当前生产模型均走 fallback 空 map（off 合法）；若切 kimi-coding 正主
   *  模板（k3 "off":null）会被 clamp 到 low——applied ≠ off 时 warn 把静默失效变可见。 */
  private disableSynthesisThinking(session: { setThinkingLevel(level: string): void; thinkingLevel: string }, otterId: string): string {
    session.setThinkingLevel('off');
    const applied = session.thinkingLevel;
    if (applied !== 'off') {
      this.logger.warn('[compaction-synthesis] thinking off clamped, synthesis may burn output budget', {
        otterId, requested: 'off', applied,
      });
    }
    return applied;
  }

  /**
   * （+）：压缩合成影子通道——临时 inMemory session 直调 LLM。
   *
   * Why 不走 invoke（原 的 ALS 锁旁路方案后被推翻）：
   * ①锁：session_before_compact 钩子在 prompt 中途触发，外层持有 per-otter 锁，嵌套 invoke 再取同锁死锁；
   * ②池：锁旁路后嵌套 invoke 在 _acquirePooled 必判外层 streaming session 为 stale 出池、
   *   冷启动 SessionManager.open 同一 jsonl 顶替池条目——压缩摘要 entry 与外层后续消息全部丢失，
   *   压缩永远不生效且上下文逐轮膨胀（比死锁更隐蔽，每次看起来都「成功」）。
   *
   * Why 影子通道安全：
   * - 合成 prompt 自包含（完整待压缩历史序列化进 prompt），无需会话历史 → inMemory session 语义等价；
   * - 不入池、不触锁、不写共享 jsonl → 与外层 streaming session 零交互；
   * - 合成纯文本直出（speak 等副作用工具在压缩中途触发必错消息归属）→ 不挂 customTools；
   * readOnly 工具白名单本就是零信任防御（合成 prompt 无工具引导），不提供工具不影响合成质量。
   *
   * 已知妥协：无熔断/outputGuard 守卫（60s 超时防线在 compaction-hook 层，COMPACTION_SYNTHESIS_TIMEOUT_MS）。
   */
  async runCompactionSynthesis(otterId: string, prompt: string, modelOverride?: string): Promise<SynthesisRunResult> {
    const { resolvedModel, resolvedModelAlias } = this.resolveSynthesisModel(otterId, modelOverride);
    // F1：合成专用模型副本挂真实能力表 + 显式选档。off 不可表达的端点
    //  （kimi responses 实测拒收 effort:none）不能传 'off'——pi-durable 对 off 的翻译是
    //  「不发 reasoning 参数」，而端点默认行为是开思考且档位不可控（实测 "hi" 烧 48
    //  reasoning tokens）→ pickSynthesisThinkingLevel 显式选最低可表达档（kimi 真值 → low）。
    const capabilityMap = await resolveSynthesisThinkingLevelMap(resolvedModel);
    const synthesisModel = capabilityMap
      ? ({ ...resolvedModel, thinkingLevelMap: capabilityMap } as typeof resolvedModel)
      : resolvedModel;
    const synthesisLevel = pickSynthesisThinkingLevel(
      capabilityMap ?? (resolvedModel as { thinkingLevelMap?: ThinkingLevelMap }).thinkingLevelMap,
    );
    if (capabilityMap) {
      this.logger.info('[compaction-synthesis] capability map attached', {
        otterId, modelAlias: resolvedModelAlias,
        thinkingLevelMap: capabilityMap, requestedLevel: synthesisLevel,
      });
    }
    try {
      return await this.runSynthesisAttempt(otterId, prompt, synthesisModel, resolvedModelAlias, synthesisLevel);
    } catch (err) {
      // F3：传输类失败 → 兑底模型重试一次（有界：+1 次尝试，永不阻塞
      //  换世不变）。非传输失败（逻辑错误/超时——超时在调用方 compaction-hook 层抛，
      //  非本层错误形态）重试无意义，原样上抛由调用方降级机械档案。
      if (!isSynthesisTransportError(err)) throw err;
      const fallbackAlias = this.resolveSynthesisFallbackAlias();
      if (!fallbackAlias || fallbackAlias === resolvedModelAlias) throw err;
      this.logger.warn('[compaction-synthesis] transport failure, retrying once with fallback model', {
        otterId, failedAlias: resolvedModelAlias, fallbackAlias,
        error: err instanceof Error ? err.message : String(err),
      });
      const { resolvedModel: fallbackBase } = this.resolveSynthesisModel(otterId, fallbackAlias);
      const fallbackCapability = await resolveSynthesisThinkingLevelMap(fallbackBase);
      const fallbackModel = fallbackCapability
        ? ({ ...fallbackBase, thinkingLevelMap: fallbackCapability } as typeof fallbackBase)
        : fallbackBase;
      const fallbackLevel = pickSynthesisThinkingLevel(
        fallbackCapability ?? (fallbackBase as { thinkingLevelMap?: ThinkingLevelMap }).thinkingLevelMap,
      );
      const result = await this.runSynthesisAttempt(otterId, prompt, fallbackModel, fallbackAlias, fallbackLevel);
      return { ...result, fallbackUsed: fallbackAlias };
    }
  }

  /** 单次合成尝试——临时 durable 文件 + 影子 session + 直调 LLM。
 *  从 runCompactionSynthesis 抽出（F3 兑底重试需要独立的第二次尝试，各自用独立临时
   *  文件避免失败 session 状态污染重试）。原语义零变化。 */
  private async runSynthesisAttempt(
    otterId: string,
    prompt: string,
    model: Model<Api>,
    modelAlias: string,
    thinkingLevel: string,
  ): Promise<SynthesisRunResult> {
    const synthesisFile = path.join(this.cfg.dataDir && path.isAbsolute(this.cfg.dataDir) ? this.cfg.dataDir : tmpdir(), `durable-synthesis-${randomUUID()}.sqlite`);
    const session = await DurableAgentSession.open({
      otterId, file: synthesisFile,
      // models 源按 (provider,id) 覆盖注入合成副本——durable Harness
      // 经 getModel(provider,id) 重解析模型，副本不进 models 源就到不了线缆（maxTokens/
      // thinkingLevelMap 被池模板替换）。一次性 session 独立包装，随 session 销毁，零泄漏。
      models: withModelOverride(getModelSource(this.cfg.modelPool), model), model, thinkingLevel,
      cwd: resolveSessionCwd('', this.cfg.dataDir ?? './data'), executionMachines: this.cfg.executionMachines,
      tools: { customTools: [], codingTools: [], readOnly: true },
      // M-9b24be04：合成影子通道自带合成 invokeId——durable prompt 的 invoke 归属守卫
      //（"A turn owns watch/admission/settlement"）要求轮有主；影子通道不在任何 invoke
      // ALS 作用域内，不带 id 会在 prompt() 首行被拒（"Durable prompt requires
      // currentInvokeId"）——迁移后叙事合成从未成功的直接原因（修好读取器
      // 后暴露）。合成 id 与真实 invoke 命名空间隔离（synthesis- 前缀），事件归因不串轮。
      invokeId: `synthesis-${randomUUID()}`,
      logger: this.logger, register: createInvokeRegister(), context: BACKGROUND_CONTEXT,
    });
    const turnText = { text: '' };
    const stream = new DurableEventStream(createEventHandler(undefined, undefined, turnText));
    try {
      this.logSynthesisStarting(otterId, modelAlias, thinkingLevel, prompt.length);
      await session.prompt(prompt, undefined, stream, BACKGROUND_CONTEXT);
      const lastStopReason = session.lastStopReason;
      this.logger.info('[compaction-synthesis] shadow channel completed', { otterId, length: turnText.text.length, lastStopReason, usage: session.tokenUsage });
      return { directText: turnText.text, lastStopReason };
    } finally {
      await session.close(BACKGROUND_CONTEXT);
      await fs.promises.unlink(synthesisFile).catch(() => undefined);
    }
  }

  /** F3：兑底模型别名解析——cfg.synthesisFallbackAlias ?? 'glm'，
 *  池中不存在则 undefined（跳过重试，warn 可见）。不进 config schema：缺省值今天正确，
   *  需要换兑底模型时再升格配置键（特性文档 known issue 记录）。 */
  private resolveSynthesisFallbackAlias(): string | undefined {
    const alias = this.cfg.synthesisFallbackAlias ?? 'glm';
    if (!this.cfg.modelPool) return undefined;
    if (!this.cfg.modelPool.hasModel(alias)) {
      this.logger.warn('[compaction-synthesis] fallback model not in pool, skip retry', { alias });
      return undefined;
    }
    return alias;
  }

  /** 观测三件套之 1/2：合成 starting 日志。打真实 resolved 模型
   *  （配置/override 后的执行模型）而非 getModelAliasForLog（config 值）——14:16 现场
   *  显示 mimo-pro 但实际执行模型是 override 的 glm，观测误导排查。 */
  private logSynthesisStarting(otterId: string, resolvedModelAlias: string, appliedThinkingLevel: string, promptLength: number): void {
    this.logger.info('[compaction-synthesis] shadow channel starting', {
      otterId,
      modelAlias: resolvedModelAlias,
      thinkingLevel: appliedThinkingLevel,
      promptLength,
    });
  }

  /** 观测三件套之 3：合成 completed 日志补 usage（input/output/reasoning）。
   *  Usage 来自 @earendil-works/pi-ai types.d.ts:265（reasoning 是 output 子集，可证伪 thinking）。
   *  失败时可直接判别四种模式：off 被 clamp / 端点忽略 disabled / thinking 烧预算 / 截断。 */
  private logSynthesisCompleted(otterId: string, textLength: number, lastStopReason: string | undefined, branch: Parameters<typeof getLastUsage>[0]): void {
    const lastUsage = getLastUsage(branch);
    this.logger.info('[compaction-synthesis] shadow channel completed', {
      otterId, length: textLength, lastStopReason,
      ...(lastUsage ? { usage: { input: lastUsage.input, output: lastUsage.output, reasoning: lastUsage.reasoning ?? null } } : {}),
    });
  }

  /** 死链修复：jsonl entries 读取门面实现（此前端口声明可选但唯一实现体
   *  缺该方法 → 合成分支永远不进 → 100% 机械档案）。
   * 池外路径改直读 sessionStore.getWithFile +
   *  SessionManagerClass.open() 只读打开——永不 create。此前走 restoreOrCreate 的降级
   *  分支会在账本缺失时重建 session 覆盖旧记录（「读门面重写账本」），只读声称不实。
   *  池内已有 live sessionManager 时不另 open（避免重复句柄）。 */
  async readCurrentSessionEntries(otterId: string, conversationId?: string): Promise<SessionEntryLike[] | undefined> {
    try {
      if (this.isRoomConversation(conversationId)) {
        return this.readRoomSessionEntries(otterId, conversationId!);
      }
      const stored = this.sessionStore.getWithFile(otterId);
      if (stored?.sessionFile && stored.sessionFile.endsWith(".jsonl")) {
        const piCodingAgent = this.modelRuntimeRegistry.getPiCodingAgent();
        if (!piCodingAgent) return undefined;
        const SessionManagerClass = getSessionManagerClass(piCodingAgent);
        const sessionManager = SessionManagerClass.open(stored.sessionFile);
        return readSessionEntries(sessionManager) as SessionEntryLike[] | undefined;
      }
      // M-9af49d4a durable 分支——账本指向 sqlite（或未迁移账本行）时直读
      // durable 库投影当前世代 entries。迁移后此分支缺失导致换世档案合成
      // 100% 拿不到原料（「前世 session 文件读取失败」机械转储）。
      // 零副作用只读（不走 Harness.open：probeFirstTurn 在正常 invoke 期也调此处，
      // open 的 recoverAfterReopen 会误 abort 在跑任务）。
      const durableFile = stored?.sessionFile?.endsWith(".sqlite") ? stored.sessionFile : this.durableFile(otterId);
      const projected = await readDurableActiveSessionEntries(durableFile);
      if (projected) {
        this.logger.debug('[handoff] durable session entries projected', { otterId, file: durableFile, count: projected.length });
      }
      return projected;
    } catch (err) {
      this.logger.warn('[handoff] readCurrentSessionEntries failed', {
        otterId, error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  isRoomConversation(conversationId?: string): boolean {
    return conversationId !== undefined && this.roomRuntime.isRoom(conversationId);
  }

  private async readRoomSessionEntries(otterId: string, conversationId: string): Promise<SessionEntryLike[] | undefined> {
    const roomConversationId = this.poolMeta.get(this.poolKey(otterId, conversationId))?.session.roomConversationId;
    if (!roomConversationId) return undefined;
    return readDurableActiveSessionEntries(this.durableRoomFile(conversationId), roomConversationId);
  }

  /** 当前 session jsonl 文件绝对路径（交接保留段截断标记的原文落点锚）。
   *  交接收集期（restartSession 之前）调用：池内 live session 直取 getSessionFile()；
   *  池外从 agent_sessions 账本查 sessionFile——此刻仍指向旧世文件（账本翻新发生在
   *  restartSession 内部），与 readCurrentSessionEntries 同一生命数据源，错位风险一致。 */
  async getCurrentSessionFile(otterId: string, conversationId?: string): Promise<string | undefined> {
    try {
      if (conversationId && this.roomRuntime.isRoom(conversationId)) return this.durableRoomFile(conversationId);
      const pooled = this.poolMeta.get(otterId);
      if (pooled) {
        return this.sessionStore.getWithFile(otterId)?.sessionFile ?? undefined;
      }
      return this.sessionStore.getWithFile(otterId)?.sessionFile ?? undefined;
    } catch (err) {
      this.logger.warn('[handoff] getCurrentSessionFile failed', {
        otterId, error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /** 死链修复：交接冻结锁实现（此前端口声明可选但唯一实现体缺该方法 →
   *  冻结窗口静默跳过 → 并发竞态）。取 invoke 同源的 per-otter 锁；交接模式开启后
   *  后续 waiter 超时自动延长至交接级别（120s，SimpleLockManager.setHandoffMode）。 */
  async acquireSessionLock(otterId: string): Promise<() => void> {
    const key = `session:${otterId}`;
    this.lockManager.setHandoffMode(key, true);
    let acquired = false;
    try {
      const release = await this.lockManager.acquire(key);
      acquired = true;
      // 交接模式（waiter 超时 120s）必须覆盖整个持锁期。
      //  复位放在 release 闭包内（release 时先复位再放锁）——此前放外层 finally 会在
      //  acquire 返回瞬间复位，交接窗口内 waiter 仍是默认 30s 超时（「交接窗口假超时」
      // 语义反转，要消灭的形态）。
      return () => {
        this.lockManager.setHandoffMode(key, false);
        release();
      };
    } finally {
      // 异常路径（acquire 抛错，未拿到锁）：复位 handoffMode，防泄漏。
      if (!acquired) this.lockManager.setHandoffMode(key, false);
    }
  }

  /** 30s 锁冲突不再直接泄漏技术错误；handoff 旧世绝不注入。 */
  private async degradeLockTimeout(otterId: string, message: string, options: InvokeOptions | undefined, handoffAtTimeout: boolean): Promise<AgentRunResult> {
    // 受限外部正文在任何锁降级路径都不得进入普通池；新事件必须重新建立独立授权与生命周期。
    if (options?.externalProfile === 'restricted') {
      await this.recordLockDegradation(otterId, options, 'restricted-lock-conflict', false, '受限外部会话等待执行锁失败，消息未送达，也未注入普通池。');
      throw new Error('受限外部会话正在等待另一项执行，消息未送达，请由外部系统重新发送新事件');
    }
    if (handoffAtTimeout) {
      await this.recordLockDegradation(otterId, options, 'handoff', false, '交接冻结窗口超时，拒绝向即将换世的旧 session 注入。');
      throw new Error('目标海獭正在交接，消息未能送达，请稍后重试');
    }
    const queued = !options?.serialYield && await this.followUp(otterId, message, { delegated: true, reason: 'lock-timeout', delegatedOptions: options });
    if (queued) {
      this.logger.info('Lock timeout delegated (queued)', { otterId, queued: true });
      return { text: '', queued: true };
    }
    await this.recordLockDegradation(otterId, options, 'pool-unavailable', false, '锁被占用但池内 session 不可注入，消息未送达。');
    throw new Error('目标海獭状态异常，消息未能送达，请稍后重试');
  }

  private async recordLockDegradation(otterId: string, options: InvokeOptions | undefined, reason: string, queued: boolean, description: string): Promise<void> {
    try {
      await this.cfg.healingRepo?.create({
        id: randomUUID(),
        messageId: options?.currentInvokeId ?? options?.messageId ?? '',
        conversationId: options?.conversationId ?? '',
        otterId,
        errorType: 'other',
        severity: 'medium',
        description,
        suggestion: queued ? '观察持有者 drain；error/abort 早退时按已知生命周期边界处理。' : '重试前核实 session 池与 invoke 状态，避免并发重复派工。',
        context: { layer: 'session-lock', reason, queued, handoffMode: reason === 'handoff' },
        status: 'open', resolution: null, createdAt: new Date().toISOString(), resolvedAt: null,
      });
    } catch (err) {
      this.logger.warn('锁降级 healing 写入失败（不覆盖业务结果）', { otterId, reason, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** 锁持有者的 invoke 行；epoch 缺失的非 invoke 锁路径没有持有者行可读。 */
  private readHolderInvokeStatus(otterId: string, holderEpoch?: object): 'running' | 'completed' | 'failed' | 'aborted' | null {
    const epoch = holderEpoch as InvokeEpoch | undefined;
    const invokeId = epoch?.invokeId;
    if (!invokeId) return null;
    const row = this.cfg.db.prepare('SELECT status FROM invokes WHERE id = ? AND otter_id = ?').get(invokeId, otterId) as { status?: string } | undefined;
    return row?.status === 'running' || row?.status === 'completed' || row?.status === 'failed' || row?.status === 'aborted' ? row.status : null;
  }

  /** invoke() 外部版本（带锁） */
  async invoke(
    otterId: string,
    message: string,
    options?: InvokeOptions,
  ): Promise<AgentRunResult> {
    // ALS 嵌套检测锁旁路。**防御性保留，当前无活触发路径**——压缩合成已改走
    // 影子通道（runCompactionSynthesis，不走 invoke）；handoff 合成的 pre-invoke 自动触发
    // 路径已退役（agent-invoker.ts 注释块，唯一调用点被注释）。
    // 保留理由：同 otterId 的嵌套 invoke 若再取同一把 per-otter 锁必死锁（原 机制），
    // 未来新增任何「invoke 内嵌套 invoke」路径（如新钩子/新合成场景）由此层兜底免疫；
    // 且嵌套撞 streaming 的池层保护（_acquirePooled）依赖同一份 ALS 判定，两处语义同源。
    // 判定：同 otterId 的 store 存在 = 同一 async context 内的嵌套 invoke，外层已持锁，直接执行。
    // 真并发来自不同 async context（store 为 undefined），照常取锁。
    // 嵌套串行安全由 ALS 链保证（外层 await 内层，不存在并行执行）。
    if (this.isNestedInvoke(otterId, options)) {
      this.logger.debug('[invoke] nested invoke within ALS context, bypassing lock', { otterId, readOnly: options?.readOnly ?? false });
      // 嵌套 invoke 继承外层 epoch（不 mint）——嵌套与外层
      // 共享 session/池条目，独立 epoch 会让外层清理钩子误判嵌套资源为旧世界。
      // 继承来源 = invokeEpochStorage 外层 store；读到 undefined 走 降级面
      // （池/寄存器/清理 fail-loud，锁 fail-soft）。
      return await this._invokeInternal(otterId, message, options);
    }
    // （铸造点，-E-1 判据唯一化）：mint/继承的分支判据锁死到
    // 上方 :705 嵌套检查（otterInvokeStorage，判据零变化）——判非嵌套 → 必铸
    // 新对象 + 遮蔽式 invokeEpochStorage.run(e_new)：即使该 store 里残留可读的
    // 外层 epoch（如非对称失效场景）也被新对象遮蔽，不构成「继承」。
    // 【关键对是首跳】外层 eA（残留可读）vs 遮蔽铸的 eB——只要遮蔽成立，eB 及
    // 后续铸币永不与任何存活旧对象重合；eB/eC 第二跳（steal 后旧 release 持
    // eB vs 新持有者 eC）只是同一不变式的自然延伸——防后人只锁第二跳：
    // 锁的第一跳遮蔽才是等价性根基。
    const poolKey = this.poolKey(otterId, options?.conversationId);
    const epoch = mintEpoch(otterId, options?.currentInvokeId ?? options?.messageId ?? `invoke:${poolKey}`);
    // 遮蔽式 run：锁 acquire（原 :710）在内读 epoch；整个 invoke 链（池/寄存器/
    // 清理钩子/_executeWithSession）都在 epoch 作用域内。otterInvokeStorage.run
    // （:918，含 identityPrefix 构建）原位不动，不与本通道耦合。
    return await invokeEpochStorage.run(epoch, async () => {
      let release: (() => void) | undefined;
      try {
        release = await this.lockManager.acquire(`session:${poolKey}`, undefined, epoch);
      } catch (err) {
        if (isSessionLockConflictError(err)) return this.degradeLockTimeout(otterId, message, options, err instanceof SessionLockConflictError && err.handoffMode);
        throw err;
      }
      try {
        return await this._invokeInternal(otterId, message, options);
      } finally {
        // 原始 prompt promise 包含 SDK followUp drain；至此才可清理委托与放锁。
        this.clearDelegation(poolKey, epoch);
        const pooled = this.poolMeta.get(poolKey);
        if (pooled?.epoch === epoch) pooled.register.onYieldCommitted = undefined;
        release();
      }
    });
  }

  private isNestedInvoke(otterId: string, options?: InvokeOptions): boolean {
    const store = otterInvokeStorage.getStore();
    return store?.otterId === otterId && (store.currentConversationId ?? '') === (options?.conversationId ?? '');
  }

  /** invoke() 内部版本（不带锁） */
  private async _invokeInternal(
    otterId: string,
    message: string,
    options: InvokeOptions | undefined,
  ): Promise<AgentRunResult> {
    // 前置校验
    if (this.otterToolClient == null) {
      throw new Error("OtterToolClient not injected. Call setOtterToolClient() before invoke().");
    }

    // 1. 池化获取 session（命中 = 重置 invoke 级寄存器后直接复用；未命中 = 冷启动重建入池）
    //    身份注入判定：池命中 = session 已有身份上下文（上轮注入过），不再重复注入；
    //    冷启动 createdNew / pendingIdentity 场景与现状一致。
    const { session, sessionKey, toolContext, turnText, isPooled, createdNew } = await this._acquirePooled(otterId, options);

    // 2. 判定身份注入：池命中跳过（身份已在 session 上下文里）；冷启动走原判定
    const needsIdentity = !isPooled && this.pendingIdentity.has(otterId);

    // 3. 执行（不修改原始 options 对象；options 缺省时也要保证身份注入标志传递）
    this.logger.debug('[invoke] Executing with session', { otterId, needsIdentity, isPooled });
    const invokeOptions = { ...options, isFirstInvoke: needsIdentity } as InvokeOptions;
    const result = await this._executeWithSession(otterId, message, invokeOptions, session, sessionKey, toolContext, turnText);
    this.logger.debug('[invoke] Execution complete', { otterId });

    // 4. 注入成功后才消费标记（invoke 失败时保留，下次重试仍会注入）
    this.pendingIdentity.delete(otterId);
    /** session 重建事实随结果透传（metrics 用，orchestrator recordSessionRebuild） */
    if (createdNew) result.sessionRebuilt = true;
    return result;
  }

  /** 池化 session 获取：命中 → 重置 invoke 级寄存器；未命中 → 冷启动重建入池。
   * 整合并入 readOnly 绕过分支 + ctlv 寄存器刷新（语句数/复杂度超限——
   *  池编排是单体内聚逻辑，拆分会让 acquire 状态机跨方法散落，降低可读性） */
  // eslint-disable-next-line max-statements, complexity -- ctlv 合流面并入（readOnly 分支 + invoke 级刷新）
  private async _acquirePooled(
    otterId: string,
    options: InvokeOptions | undefined,
  ): Promise<{ session: DurableSession; sessionKey: string; toolContext: ToolContext; turnText: { text: string }; isPooled: boolean; createdNew: boolean }> {
    const poolKey = this.poolKey(otterId, options?.conversationId);
    // 整合移植（merge main）：readOnly 池绕过——readOnly 需要过滤
    // 工具集（只保留 read），池中 session 是全量工具，命中复用会让合成/handoff 类只读
    // 调用拿到越权工具面（越权风险 + 工具行为不一致）。绕过池 = 不复用/不入池，
    // session 用完由调用方处置。此语义同时修掉 main 的潜在回归（池命中不看 readOnly）。
    if (options?.readOnly || options?.externalProfile === 'restricted') {
      const { createdNew } = await this._restoreOrCreateSession(otterId, options?.conversationId);
      const otterConfig = this.cfg.otterConfigProvider.getConfig(otterId);
      if (!otterConfig) {
        throw new Error(`Otter config not found: ${otterId}. Call create() first.`);
      }
      if (createdNew) this.pendingIdentity.add(otterId);
      const register = createInvokeRegister();
      resetInvokeRegister(register, options?.messageId, { currentConversationId: options?.conversationId, currentInvokeId: options?.currentInvokeId, emitEvent: options?.emitEvent, onYieldCommitted: options?.onYieldCommitted, isHostAborted: options?.isHostAborted });
      const { session, sessionKey, toolContext } = await this._createSessionWithTools(
        otterId, otterConfig.otterType, options, register, options?.readOnly,
      );
      // readOnly / 受限外部 Session 均不入池——用完即弃，不能复用普通全工具 Session
      return { session, sessionKey, toolContext, turnText: register.turnText, isPooled: false, createdNew };
    }
    const existing = this.poolMeta.get(poolKey);
    if (existing) {
      if (existing.session.isStreaming) {
        // 嵌套 invoke（ALS store 同 otterId）遇到 streaming
        // = 合成/handoff 类嵌套调用撞上外层 prompt 中途——**绝不能走下方 stale 出池**：
        // 出池会让外层活 session 被顶替（压缩摘要 entry 与外层后续消息全部丢失，压缩永不生效）。
        // 嵌套场景没有「外层异常」的可能（外层正活着在跑），直接抛错由调用方降级（压缩钩子 catch → Pi 默认）。
        const nestedStore = otterInvokeStorage.getStore();
        if (nestedStore && nestedStore.otterId === otterId) {
          throw new Error(`nested invoke while outer invoke is streaming (otter=${otterId})——外层 session 活跃，嵌套调用不得顶替，由调用方降级`);
        }
        // 并发防御：stale steal（300s 超时）后旧 invoke 仍挂 streaming，
        // 直接复用会让新 invoke 被 SDK 拒绝且寄存器已 reset 致旧 invoke speak 落错消息。
        // ⚠️ 不能立即 dispose：旧 invoke 正在执行中，dispose → agent.abort() 会撕裂旧 invoke。
        // 策略：标记 stale 出池（不再被命中），不 dispose——旧 invoke 终有终点（完成/abort/超时），
        // 其 finally 的 activeSessions.delete 后 session 无引用，GC 兜底；jsonl 早已持久。
        this.logger.warn('[acquire] pooled session still streaming (stale steal), marking stale and cold-starting', { otterId });
        // 出池（不 dispose）：从池和 meta 摘除，旧 session 成为孤儿由旧 invoke 生命周期托管
        this.pool.markStale(poolKey);
        this.poolMeta.delete(poolKey);
      } else {
        // 整合移植：池命中时刷新 invoke 级 ctlv 字段——currentInvokeId 不刷新
        // 则第二次 invoke 复用旧 ID，speak/yield entry 挂错 invoke（时间线结错链）
        resetInvokeRegister(existing.register, options?.messageId, { currentConversationId: options?.conversationId, currentInvokeId: options?.currentInvokeId, emitEvent: options?.emitEvent, onYieldCommitted: options?.onYieldCommitted, isHostAborted: options?.isHostAborted });
        const turnText = existing.register.turnText;
        const sessionKey = options?.messageId ? `${poolKey}:${options.messageId}` : poolKey;
        // 池命中时重置 cwd 到当前对话工作区（U1：invoke 入口重置，不动池结构）
        await this._resetSessionCwd(existing.session, options?.conversationId ?? "");
        existing.session.updateOptions({ currentInvokeId: options?.currentInvokeId });
        this._transferPoolOwnership(existing, otterId);
        this._registerActiveSession(sessionKey, existing.session, options, otterId);
        return { session: existing.session, sessionKey, toolContext: existing.toolContext, turnText, isPooled: true, createdNew: false };
      }
    }

    // 冷启动：恢复 SessionManager → 全量创建 → 入池
    const { createdNew } = await this._restoreOrCreateSession(otterId, options?.conversationId);
    const otterConfig = this.cfg.otterConfigProvider.getConfig(otterId);
    if (!otterConfig) {
      throw new Error(`Otter config not found: ${otterId}. Call create() first.`);
    }
    if (createdNew) this.pendingIdentity.add(otterId);
    const register = createInvokeRegister();
    resetInvokeRegister(register, options?.messageId, { currentConversationId: options?.conversationId, currentInvokeId: options?.currentInvokeId, emitEvent: options?.emitEvent, onYieldCommitted: options?.onYieldCommitted, isHostAborted: options?.isHostAborted });
    const { session, sessionKey, toolContext } = await this._createSessionWithTools(
      otterId, otterConfig.otterType, options, register, options?.readOnly,
    );
    // （fail-loud）：池条目必须携带 epoch——epoch 缺失 = 铸造点未执行
    // （真 bug），拒绝入池 + warn（不入池的后果：session 用完即弃不复用，bug 现形
    // 而非静默带病入池）。与 markStale 同为池层归属判定的数据基座。
    const coldEpoch = invokeEpochStorage.getStore();
    if (!coldEpoch) {
      this._warnEpochMissing('pool-adopt', otterId);
    } else {
      this.poolMeta.set(poolKey, { session, toolContext, register, otterType: otterConfig.otterType, otterId, epoch: coldEpoch });
      // 入池：adopt（宿主自建的 session 由池接管驱逐生命周期）
      this.pool.adopt(poolKey, session);
    }
    return { session, sessionKey, toolContext, turnText: register.turnText, isPooled: false, createdNew };
  }

  /** 恢复或创建 session；createdNew 表示本次重建了全新 session（需要重新注入身份） */
  private async _restoreOrCreateSession(
    otterId: string,
    conversationId?: string,
  ): Promise<{ createdNew: boolean }> {
    const stored = this.sessionStore.getWithFile(otterId);
    if (!stored || !this.cfg.otterConfigProvider.getConfig(otterId)) throw new Error(`Otter config not found: ${otterId}. Call create() first.`);
    if (conversationId && this.roomRuntime.isRoom(conversationId)) {
      return { createdNew: !fs.existsSync(this.durableRoomFile(conversationId)) };
    }
    const sessionFile = stored.sessionFile;
    // 检视处置（建议 2）：原恒假分支（sessionFile 取自 stored.sessionFile 后再比对自身）
    // 已删——registerDurableSession 在 create() 时已写，恢复路径无需重注册。
    return { createdNew: !fs.existsSync(sessionFile) };
  }

  /** 获取 otter 的模型别名（用于日志） */
  private getModelAliasForLog(otterId: string): string {
    if (!this.cfg.modelPool) return 'default';
    const otterConfig = this.cfg.otterConfigProvider.getConfig(otterId);
    return otterConfig?.modelAlias ?? this.cfg.modelPool.getDefaultAlias();
  }

  /**
   * 循环硬熔断门拦截落 healing_events（loop_tool_block，medium）。
   * fire-and-forget；签名截头 120 字符，去重由 loopBlockGuard 内签名级集合负责。
   * healingRepo 缺失时返回 undefined（拦截照常，观测降级）；委托导出函数供 payload 单测。
   */
  private buildLoopBlockInterceptHook(
    otterId: string,
    ids: { messageId?: string; conversationId?: string },
  ): ((input: { toolName: string; signature: string; reason: string }) => void) | undefined {
    return buildLoopBlockInterceptHook(this.cfg.healingRepo, otterId, ids, this.logger);
  }

  /**
   * bash 守卫拦截落 healing_events（框架层 medium 样本）。
   * fire-and-forget：失败仅记日志，不阻断拦截本身；healingRepo 缺失时返回 undefined。
   */
  private buildGuardInterceptHook(
    otterId: string,
    ids: { messageId?: string; conversationId?: string },
  ): ((input: { command: string; reason: string; ruleId?: string; ruleLayer?: string }) => void) | undefined {
    const healingRepo = this.cfg.healingRepo;
    if (!healingRepo) return undefined;
    return ({ command, reason, ruleId, ruleLayer }) => {
      // 方案 C：同一 otter 近 6h 内 guard_intercept ≥3 次 → 升级 high
      // + 建议文本换为「优先排查误拦/升级搭档」——不让高频拦截静默淹没在 medium 池里。
      // fire-and-forget：查询/落账失败不影响拦截本身。
      healingRepo.findRecentByOtter(otterId, "guard_intercept", 20).then(recent => {
        const { repeated, priorCount } = classifyGuardIntercept(recent);
        // 拦截事件结构化——ruleId（指纹分类）+ commandHead（脱敏截短）+
        // hasWorktreePath（类误报的可聚合特征：命令含 worktree 路径却被判主仓写）。
        // 误报治理从「翻台账数数」升级为 SQL 聚合（关闭验证自动化）。
        const context = buildGuardInterceptContext(command, reason, repeated, priorCount,
          ruleId && ruleLayer ? { ruleId, layer: ruleLayer } : undefined);
        return healingRepo.create({
          id: crypto.randomUUID(),
          messageId: ids.messageId ?? "",
          conversationId: ids.conversationId ?? "",
          otterId,
          errorType: "guard_intercept",
          severity: repeated ? "high" : "medium",
          description: `bash 守卫拦截（近 6h 第 ${priorCount + 1} 次）：${reason.substring(0, 200)}（命令前缀：${command.substring(0, 120)}）`,
          suggestion: repeated
            ? "同一 otter 6h 内 ≥3 次被拦——大概率误拦或正当诉求无出路，优先人工排查并考虑白名单/受控脚本（#844），勿再静默批量 resolve"
            : "LLM 已收到引导提示；若同一 otter 短时间内多次被拦，先排查是否误拦——误拦率上升会侵蚀 LLM 对引导的信任。误报确认时在 resolution.notes 标注【误报 ruleId=…】供聚合",
          context,
          status: "open",
          resolution: null,
          createdAt: new Date().toISOString(),
          resolvedAt: null,
        });
      }).catch(err => this.logger.error("guard_intercept healing event write failed (non-fatal)", err instanceof Error ? err : new Error(String(err)), { otterId }));
    };
  }

  /**
   * 写落点求值器影子接线回调（观察模式）——旧链判定后无论拦否
   * 双向对照落 healing_events（真误拦候选 / EVAL_GAIN）。只记录不干预；
   * healingRepo 缺失时无回调（影子静默关）。projectRoot 与拦截钩子同源（process.cwd()）。
   */
  /** 影子下线：buildShadowEvalHook（观察期对照构造）已删——主判定切
   *  evaluateWriteVerdict 后无「旧链 vs 新链」对照面，shadow-eval-recorder 模块整体移除。 */

  private async composeInvokePrompt(otterId: string, options: InvokeOptions | undefined, session: DurableSession): Promise<string> {
    const otterConfig = this.cfg.otterConfigProvider.getConfig(otterId);
    if (!otterConfig) throw new Error(`Otter config not found: ${otterId}. Call create() first.`);
    const scope = {
      otterId,
      conversationId: options?.conversationId ?? "",
      otterType: otterConfig.otterType,
    };
    if (options?.externalProfile === "restricted") {
      return composePrompt({
        scope: { ...scope, externalProfile: "restricted" },
        externalTaskConfig: options.externalTaskConfig,
        publicMcpInstructions: session.mcpInstructions,
      }).text;
    }
    const [assets, identity] = await Promise.all([
      this.promptAssets.snapshot(),
      this.identityBuilder.buildIdentityPrefix(otterId, otterConfig.otterType, scope.conversationId, otterConfig.modelAlias),
    ]);
    return composePrompt({
      scope,
      assets,
      identity,
      taskConfig: otterConfig.systemPrompt,
      mcpInstructions: session.mcpInstructions,
    }).text;
  }

  private async prepareRenderedPrompt(
    otterId: string,
    options: InvokeOptions | undefined,
    session: DurableSession,
    sessionKey: string,
  ): Promise<string> {
    try {
      return await this.composeInvokePrompt(otterId, options, session);
    } catch (error) {
      // Why: composition failed before the guarded prompt boundary, so its finally
      // block cannot release the active entry registered during acquisition.
      this._deleteActiveSessionIfOwned(sessionKey);
      // Bypassed-pool sessions have no later owner; ordinary pooled sessions remain
      // reusable so repaired assets can be retried without rewriting the pool.
      if (options?.readOnly || options?.externalProfile === "restricted") session.dispose();
      throw error;
    }
  }

  /** 使用 session 执行 invoke（session 由 _acquirePooled 获取，本方法不再创建；
   * wrappedHandler 启动游标推进 + pushCursorOnStartup 在此） */
  // eslint-disable-next-line max-params, max-lines-per-function -- 池化后 session/sessionKey/toolContext/turnText 由 acquire 产出透传（拆对象会切断参数与 acquire 返回值的对应关系）；wrappedHandler 启动游标 + ctlv 合流面
  private async _executeWithSession(
    otterId: string,
    message: string,
    options: InvokeOptions | undefined,
    session: DurableSession,
    sessionKey: string,
    toolContext: ToolContext,
    turnText: { text: string },
  ): Promise<AgentRunResult> {

    const conversationId = options?.conversationId ?? "";
    const renderedPrompt = await this.prepareRenderedPrompt(otterId, options, session, sessionKey);
    // 压缩钩子合成 prompt 的 meta 行要显示名而非 UUID；restricted 不读取内部名称。
    const displayName = options?.externalProfile === "restricted"
      ? undefined
      : await this.identityBuilder.getOtterName(otterId).catch(() => undefined);

    // prompt 政策已在上方编译完成；ALS 只承载执行守卫，不再充当 prompt 真源。
    // loopBlockedTools 入 store（tool_call 门读）+ 传 attachGuards（检测器写）。
    const loopBlockedTools = new Map<string, string>();
    // （M-2bf6e98c）：守卫参数提为单一真相源——store（tool_call 门）与
    // attachGuards（abort 兜底链）同点求值，防门与 abort 判定分歧（R-2b）。
    const guardProjectRoot = getRepoRoot();
    const guardSessionCwd = resolveSessionCwd(conversationId, this.cfg.dataDir ?? "./data");
    // B 类外发域名表（bashGuard.allowedEgressDomains）已随判定退役删除，
    // config 不再注入（guardAllowedEgressDomains 字段仅为兼容存量 store 类型保留，恒 undefined）。
    const guardOnIntercept = this.buildGuardInterceptHook(otterId, { messageId: options?.messageId, conversationId: options?.conversationId });
    // 循环硬熔断门拦截落 healing（loop_tool_block）——b2 残余
    // 误伤面的唯一观测源。与 guardOnIntercept 同模式：fire-and-forget，
    // healingRepo 缺失时 undefined（拦截照常，观测降级）。
    const loopBlockOnIntercept = this.buildLoopBlockInterceptHook(otterId, { messageId: options?.messageId, conversationId: options?.conversationId });
    return await otterInvokeStorage.run(
      // otterId 进 store——tool_call handler 查 halt 标用
      {
        otterPromptConfig: undefined,
        identityPrefix: "",
        otterId,
        displayName,
        currentConversationId: conversationId,
        requiredExecutionMachineIds: options?.requiredExecutionMachineIds,
        loopBlockedTools,
        loopBlockOnIntercept,
        guardProjectRoot,
        guardSessionCwd,
        guardOnIntercept,
      },
      // eslint-disable-next-line max-statements, complexity -- pool hit/miss 两条路径 + startup cursor push；pendingRestart 检查增加语句数；守卫拦截 hook 增加分支
      async () => {
        // 1. session 已由 _acquirePooled 提供（池化：命中复用 / 未命中冷启动入池）
        this.logger.debug('[execute] Using pooled session', { otterId, sessionKey });

        // 2. 熔断器 + 输出退化检测 + 编排守卫+ 循环熔断拦截 healing。
        // （guard-v4）：bash 守卫已迁 tool_call 门（model-runtime-registry
        //    bashGuardGate 直读 store 的 guard* 参数），不再经本链传参。
        const { activeEntry, circuitBreaker, unregisterToolCall, outputGuard, cleanupOutputGuard, armFirstByte } = attachGuards({ session, sessionKey, otterId, activeSessions: this.activeSessions, circuitBreakerConfig: this.circuitBreakerConfig, logger: this.logger, orchestrationCheck: (toolName: string, _args?: unknown) => checkOrchestrationGuard(toolContext, toolName), loopBlockedTools });

        // 3. 构建用户消息（dynamicContext 仍拼在 user message；system prompt 已编译为唯一 renderedPrompt）
        const fullMessage = buildMessageWithContext("", message, options?.dynamicContext);
        this.logger.info('LLM request', { otterId, conversationId: options?.conversationId, modelAlias: this.getModelAliasForLog(otterId), messageLength: fullMessage.length,
          ...(options?.roomRecovery ? { roomAssignmentKey: options.roomAssignmentKey } : { messagePreview: fullMessage.substring(0, 300) }),
        });

        // 包装事件处理器——首次事件时推进游标（启动成功语义）。
        // pushCursorOnStartup 第 4 参为 invokeId（批4a 键控语义，getTurnNumberByInvokeId 新模型链）
        let startupCursorPushed = false;
        const batchMaxSeq = options?.batchMaxSeq;
        const baseHandler = createEventHandler(activeEntry, options?.onEvent, turnText);
        const wrappedHandler = (event: { type: string }) => {
          if (!startupCursorPushed && batchMaxSeq !== undefined && event.type !== 'queue_update') {
            startupCursorPushed = true;
            this.pushCursorOnStartup(conversationId, otterId, batchMaxSeq); // invokeId 参数随 turn 活跃度迁移退役而删除
          }
          baseHandler(event as never);
        };
        const durableStream = new DurableEventStream(wrappedHandler);
        try {
          /** prompt 前 arm 首字节超时（覆盖排队+prefill 静默，此前区间无任何兜底） */
          armFirstByte();
          /** 每 invoke 在 submit 前替换完整 system 面，池命中与 restart 走同一契约。 */
          session.updateOptions({ currentInvokeId: options?.currentInvokeId, renderedPrompt, roomAssignmentKey: options?.roomAssignmentKey });
          /** 多模态 images 透传（机制层不做策略；SDK 按模型 input 自动降级）。
   *  空对象省略：undefined 与 {images:[]} 等价走纯文本路径 */
          const roomUserNaturalEnd = await session.prompt(fullMessage, this.roomPromptOptions(options, toolContext, session, otterId, conversationId), durableStream, BACKGROUND_CONTEXT);
          await this.settleRoomAssignmentAfterPrompt(session, options, conversationId);
          const result: AgentRunResult = buildResult(session.turnText, session.tokenUsage, circuitBreaker, session.contextWindow, session.ctxTokens);
          // Durable tokenUsage 已在测量点证明为本 attempt 增量；仅在此出口复制到 delta，
          // 不改通用 buildResult——其他 session 快照可能是累计值。
          result.roomUserNaturalEnd = roomUserNaturalEnd;
          result.roomTeamNaturalEnd = session.roomTeamNaturalEnd;
          result.tokenUsageDelta = session.tokenUsage;
          result.lastStopReason = session.lastStopReason;
          result.outputGuardMetadata = outputGuard.getMetadata();
          result.modelAlias = this.getModelAliasForLog(otterId);

          // 携带 LLM 直出文本（旁白流失检测用）
          if (turnText.text.trim()) {
            result.directText = turnText.text;
          }

          // session.prompt() 完成后检查自重启。
          // Why 不在此处执行 restart：自重启后需要自动 re-invoke（獭继续工作），
          // 这需要 agent-invoker 层递归调用 invokeConversationInner。
          // Why 在 try 内、return 前：finally 的 dispose 清理当前 session，
          // 信号必须在 session 生命周期内捕获。
          if (toolContext.pendingRestart) {
            result._selfRestart = { otterId, conversationId: toolContext.pendingRestart.conversationId, summary: toolContext.pendingRestart.summary, modelAlias: toolContext.pendingRestart.modelAlias, synthesizePast: toolContext.pendingRestart.synthesizePast };
            this.logger.info('Self-restart signal set on result', { otterId });
          }
          return result;
        } catch (err) {
          const e = err as Error & { _toolCallCount?: number; _guardAbortReason?: string; _outputGuardMetadata?: unknown; _modelAlias?: string; _tokenUsageDelta?: TokenUsage };
          // 计数快照必须取自 activeEntry 闭包引用（attachGuards 时已捕获），
          // 不能经 activeSessions.get() 重查——真实竞态是**跨帧删除**先于 catch 读取：
          // (a) destroy() 在 invoke 挂起时外部 abort→delete 条目（pi-session-factory
          //     _destroyInternal），abort 先 resolve 的窗口内 prompt reject 的 catch 在
          //     delete 后运行 → 重查 undefined 退化 0；
          // (b) 同 sessionKey 并发 invoke 互踩（sessionKey 无 messageId 时是裸 otterId
          //     共键）——A 的 finally delete 删 B 的条目，甚至读到 B 的计数（跨 invoke
          //     污染，比 0 更糟）。
          // 已知边界：set 与 attachGuards 之间存在 await 窗口（delete-before-attach），
          // 该窗口被删则 activeEntry=undefined 整轮不计数——修复与旧代码同丢，见 F 文档。
          e._toolCallCount = activeEntry?.toolCallCount ?? this.activeSessions.get(sessionKey)?.toolCallCount ?? 0;
          e._guardAbortReason = activeEntry?.guardAbortReason;
          /** guard abort 路径的首字节样本不随 abort 丢弃（超时样本恰是最关心的） */
          e._outputGuardMetadata = outputGuard.getMetadata();
          /** err 路径 result 不可达，model 随 error 透传（防 guard_abort 样本 model=unknown） */
          e._modelAlias = this.getModelAliasForLog(otterId);
          // 已发生的消耗不因 prompt reject 消失；orchestrator 在 rejected attempt 只合并一次。
          e._tokenUsageDelta = session.tokenUsage;
          throw err;
        } finally {
          unregisterToolCall?.(); cleanupOutputGuard();
          // （裸露面收口）：finally delete 只在「条目 epoch === 本 invoke
          // epoch」（对象引用相等）时执行——stale steal 后旧 invoke 苏醒不再删掉新 invoke
          // 的条目（原无条件 delete 是方案识别的第 5 处裸露面，比防御点 1-3 更危险）。
          // 同键嵌套共享 epoch→ 仍会删（known-boundary，与旧行为持平，见特性文档）。
          this._deleteActiveSessionIfOwned(sessionKey);
          // invoke 生命周期结束，清理 halt 持续 block 状态——
          // 改派后新 invoke 不受旧 halt 影响（halt 指令已随本 invoke 的 block 注入达成使命）
          haltRegistry.endInvoke(otterId);
          // 不再 dispose——session 归还池，等待驱逐或下次 invoke。
          // pendingRestart 的消费（result._selfRestart 已设置）与 restart 后的重建由
          // agent-invoker 层递归 invoke 完成：那时池里还是旧 session——restart 语义
          // 要求「下轮新 session」，故在消费点同步 evict（归属校验防 stale 双活误逐）。
          if (toolContext.pendingRestart) {
            this._evictPooledIfOwned(otterId, conversationId);
          }

          // pendingRestart 消费点的归属校验见 _evictPooledIfOwned 方法注释
          // 整合移植：readOnly session 不入池（_acquirePooled 守卫，
          // 独立冷启动路径，不是池内 session），此处 dispose 释放资源——
          // 不涉及外层 streaming session（语义由 _acquirePooled 的嵌套抛错保护）
          if (options?.readOnly || options?.externalProfile === 'restricted') {
            session.dispose();
          }
        }
      },
    );
  }



  private explicitTeamReply(invokeId: string | undefined, sourceId: string): { entryId: string; text: string } | undefined {
    if (!invokeId) return;
    const row = this.cfg.db.prepare(`SELECT r.id, s.body FROM entries r JOIN entries s
      ON s.id=json_extract(r.metadata,'$.yieldSpeakEntryId') AND s.invoke_id=r.invoke_id AND s.conversation_id=r.conversation_id
      WHERE r.invoke_id=? AND r.entry_type='yield' AND json_extract(r.metadata,'$.replyToYield')=?`).get(invokeId, sourceId) as { id: string; body?: string } | undefined;
    return row?.body?.trim() ? { entryId: row.id, text: row.body } : undefined;
  }

  private latestSpeakProjection(invokeId: string | undefined): { entryId: string; text: string } | undefined {
    if (!invokeId) return undefined;
    const row = this.cfg.db.prepare(`SELECT id, body FROM entries
      WHERE invoke_id = ? AND entry_type = 'speak' AND status = 'completed'
      ORDER BY sequence_num DESC LIMIT 1`).get(invokeId) as { id: string; body: string | null } | undefined;
    return row?.body?.trim() ? { entryId: row.id, text: row.body } : undefined;
  }

  /** pendingRestart 消费点的归属校验 evict。
   * 三条件叠加的误逐场景：旧 invoke 卡死超 300s → stale steal放行
   *  新 invoke 冷启动新 session 入池 → 旧 invoke 苏醒收尾时 pendingRestart 已置位 →
   *  按 otterId 无条件 evict 会逐出新 invoke 的新 session。
   * 归属判定换 epoch（原 toolContext 引用比对）——判定语义不变
   *  （只逐自己的），判定来源统一到 epoch 对象身份（池命中时 epoch 随所有权转移，
   *  stale steal 后池内只会是新 invoke 的 epoch）。不匹配则跳过——旧孤儿 session
   * 由旧 invoke 生命周期托管。epoch 缺失走 fail-loud（拒绝 evict + warn）。 */
  private _evictPooledIfOwned(otterId: string, conversationId?: string): void {
    const epoch = invokeEpochStorage.getStore();
    if (!epoch) {
      this._warnEpochMissing('evict-pooled-if-owned', otterId);
      return;
    }
    const poolKey = this.poolKey(otterId, conversationId);
    if (this.poolMeta.get(poolKey)?.epoch !== epoch) {
      // 可观测性：归属拦截本身留 debug 信号（stale steal 入口已有 warn，此处非异常）
      this.logger.debug('pendingRestart evict skipped: pooled entry owned by newer invoke', { otterId });
      return;
    }
    this.pool.evict(poolKey);
    this.poolMeta.delete(poolKey);
  }

  /** 池命中时所有权转移到命中它的 invoke（语义保持：
   *  现役合法持有者可逐自己条目，stale 旧 invoke 不可）。hitEpoch 缺失时所有权冻结
   * + warn（fail-loud 对齐，不静默）。行为面安全方向：条目 epoch 保持原值
   *  （铸造它的更早 invoke），后续 _evictPooledIfOwned 会因 epoch 不匹配而跳过，
   *  **不误逐新 invoke 的条目**（delta 附注①：并非「绝不被逐出」——铸造者自己的
   *  zombie 清理若携原 epoch 仍会命中，与旧代码持平非回归）；拒绝池命中本身
   *  不可取（每次冷启动是行为大变），降级面止于 warn。 */
  /** 池命中时重置 session cwd 到当前对话工作区。
   *  SDK _buildRuntime 每次用 this._cwd 重建全部工具定义（agent-session.js:2910），
   *  invoke 入口重置后 cwd 跟随当前对话。池键维持 otterId 不变。
   *  mock session（测试）可能无 _buildRuntime——检查方法存在再调。 */
  /** 池命中时重置 session cwd 到当前对话工作区。
   *  先赋 _cwd 后 build——SDK `_buildRuntime`（agent-session.js:2910）按调用时的
   * `this._cwd` 重建全部工具定义（bash execute 用创建时闭包值），顺序反了则重建的
   *  工具仍绑上一个对话的工作区（初版修复方向反了、后纠正——完整过程见 F 文档处置记录）。
   * build 失败回滚 _cwd——保早退条件成立，下次池命中重试（语义保持）。 */
  private async _resetSessionCwd(session: DurableSession, conversationId: string): Promise<void> {
    await session.setCwd(resolveSessionCwd(conversationId, this.cfg.dataDir ?? "./data"), BACKGROUND_CONTEXT);
  }

  private _transferPoolOwnership(existing: { epoch?: InvokeEpoch }, otterId: string): void {
    const hitEpoch = invokeEpochStorage.getStore();
    if (hitEpoch) {
      existing.epoch = hitEpoch;
    } else {
      this._warnEpochMissing('pool-hit-ownership', otterId);
    }
  }

  /** 寄存器注册——条目携带铸造它的 invoke 的 epoch。
   * epoch 缺失 = 铸造点未执行（fail-loud）：拒绝注册 + warn 计数打点。
   *  有意取舍：拒绝注册意味着该 invoke 运行期 abort/steer 入口缺失（行为不同于
   *  旧代码的无条件 set）——「双轨并存 = 根因复制」的优先级高于降级面完全等价
   * （方案），降级发生 = epoch 关键路径失效信号，不允许静默。 */
  private _registerActiveSession(sessionKey: string, session: DurableSession, options: InvokeOptions | undefined, otterId: string): void {
    const conversationId = options?.conversationId;
    const epoch = invokeEpochStorage.getStore();
    if (!epoch) {
      this._warnEpochMissing('active-sessions-register', sessionKey);
      return;
    }
    this.activeSessions.set(sessionKey, {
      abort: () => session.abort(),
      steer: (text, options) => session.steer(text, BACKGROUND_CONTEXT, {
        wakeWait: conversationId !== undefined && options?.wakeWaitInConversationId === conversationId,
      }),
      toolCallCount: 0,
      epoch,
      otterId,
      conversationId,
      roomBound: session.roomConversationId !== undefined,
      yieldHolderExcluded: options?.yieldHolderExcluded || options?.requiredExecutionMachineIds !== undefined || !!options?.externalProfile,
    });
  }

  /** （裸露面收口）：finally delete 仅在「条目 epoch === 本 invoke epoch」
   *  （对象引用相等）时执行。stale steal 后旧 invoke 苏醒不删新 invoke 条目（原
   * 991 无条件 delete 是方案识别的第 5 处裸露面）。同键嵌套共享外层 epoch
   * → 仍会删（known-boundary：与旧行为持平，裸 otterId 共键场景，见特性文档）。 */
  private _deleteActiveSessionIfOwned(sessionKey: string): void {
    const entry = this.activeSessions.get(sessionKey);
    if (!entry) return;
    const epoch = invokeEpochStorage.getStore();
    if (!epoch) {
      this._warnEpochMissing('active-sessions-delete', sessionKey);
      return;
    }
    if (entry.epoch !== epoch) {
      this.logger.debug('[invoke] activeSessions delete skipped: entry owned by newer invoke (epoch mismatch)', { sessionKey });
      return;
    }
    this.activeSessions.delete(sessionKey);
  }

  /** （降级观测）：epoch 缺失的 warn 计数打点（:1024 同模式）。
   *  降级发生 = epoch 关键路径失效信号（铸造点错位/ALS 断裂），不允许静默；
   *  同 site 限频 1 次/分钟防热路径日志洪水，每站点首次必打。 */
  private readonly epochWarnAt = new Map<string, number>();
  private _warnEpochMissing(site: string, subject: string): void {
    const now = Date.now();
    const last = this.epochWarnAt.get(site) ?? 0;
    if (now - last < 60_000) return;
    this.epochWarnAt.set(site, now);
    this.logger.warn('[invoke-epoch] epoch missing from ALS context, operation refused (mint point not executed?)', {
      site, subject,
      hint: 'invoke() 入口应 mint 并 invokeEpochStorage.run；直接调 internal 方法的测试需自建 epoch 上下文',
    });
  }

  /**
   * 启动成功游标推进——prompt 发出且 SDK 订阅建立（首次事件到达）后调用。
   * 推进 lastReadSeq 到本批未读最大 seq。启动失败不推进（消息保持未读，下轮自然重注入）。
   * lastActiveTurnNumber 同点迁移退役——turn 刻度活跃度已被
   * 闲置预警新口径（发言 seq 差 + invokes 时间护栏，读时聚合）取代，不再写列。
   */
  private pushCursorOnStartup(
    conversationId: string,
    otterId: string,
    batchMaxSeq: number,
  ): void {
    // batchMaxSeq=0 是「无新读」哨兵（上游已修为取对话 max(seq)，此处双保险），
    // 不推进——0 写入会把游标归零，下一轮全历史当未读注入（10-13 三起同型爆窗事故）。
    if (!shouldPushCursorOnStartup(batchMaxSeq)) return;
    try {
      // 观测补齐——游标推进打 debug 日志（prev→new），零日志曾致同类事故全靠推断定位
      const prev = this.cfg.db.prepare(
        "SELECT last_read_seq FROM conversation_participants WHERE conversation_id = ? AND otter_id = ?"
      ).get(conversationId, otterId) as { last_read_seq: number | null } | undefined;
      updateLastReadSeq(this.cfg.db, conversationId, otterId, batchMaxSeq);
      this.logger.debug?.('[cursor] startup cursor pushed', { conversationId, otterId, prev: prev?.last_read_seq ?? null, next: batchMaxSeq });
    } catch (cursorErr) {
      this.logger.warn('[cursor] startup cursor push failed (non-fatal)', { error: cursorErr instanceof Error ? cursorErr.message : String(cursorErr) });
    }
  }

  private async settleRoomAssignmentAfterPrompt(session: DurableSession, options: InvokeOptions | undefined, conversationId: string): Promise<void> {
    if (!this.roomRuntime.isRoom(conversationId) || !options) return;
    if (options?.teamSourceId || !options?.roomAssignmentKey) {
      await session.settleHotRoomAssignments(yieldEntryId => this.explicitTeamReply(options.currentInvokeId, yieldEntryId));
    }
    if (options.roomAssignmentKey && !options.teamSourceId) {
      await session.settleRoomAssignment(options.roomAssignmentKey, this.latestSpeakProjection(options.currentInvokeId));
    }
  }

  private ordinaryRoomDispatch(options: InvokeOptions | undefined, toolContext: ToolContext): boolean {
    return !!options?.currentInvokeId && !options.readOnly && !options.externalProfile &&
      !options.beforeDurableSubmit && toolContext.otterType !== "night-reviewer";
  }

  private observeRoomUserAttempt(options: InvokeOptions | undefined): boolean {
    return !!options?.currentInvokeId && !options.readOnly && !options.externalProfile &&
      !options.beforeDurableSubmit && !options.serialYield && !options.teamSourceId && !options.requiredExecutionMachineIds?.length;
  }

  private roomPromptOptions(options: InvokeOptions | undefined, toolContext: ToolContext, session: DurableSession,
    otterId: string, conversationId: string) {
    const epoch = invokeEpochStorage.getStore();
    const invokeId = options?.currentInvokeId;
    const poolKey = this.poolKey(otterId, conversationId);
    return {
      ...buildPromptOptions(options), teamSourceId: options?.teamSourceId, roomRecovery: options?.roomRecovery,
      ordinaryRoomDispatch: this.ordinaryRoomDispatch(options, toolContext),
      observeRoomUserAttempt: this.observeRoomUserAttempt(options),
      roomYieldMode: options?.yieldMode,
      ownsRoomFailureSettlement: options?.roomAssignmentKey && invokeId && epoch?.invokeId === invokeId ? () => {
        const owner = this.poolMeta.get(poolKey);
        const lock = `session:${poolKey}`;
        return owner?.session === session && owner.epoch === epoch && owner.register.currentInvokeId === invokeId &&
          !this.lockManager.isHandoffMode(lock) && this.lockManager.isHeldBy(lock, epoch);
      } : undefined,
    };
  }

  /** 计算某 otter 类型的自定义工具白名单（manifest 展开以注册全集为 universe） */
  private buildOtterToolWhitelist(otterType: string): string[] {
    // 注册工具全集先于白名单计算——manifest "*" 展开以此为全集，
    // 保证 tool-factory 新注册的工具自动进入 big 型白名单。
    // 旧序（先白名单后注册）在 "*" 展开时退化为 getOtterToolNamesForType 的 stale 硬编码 fallback，
    // 曾致新工具对 big 型不可见（0831 现场实证）。
    //
    // 占位 ctx 必须携带影响 tool-factory 条件注册的字段：
    // signalRepo 缺失时 halt_otter/query_signals/resolve_signal 不注册 → 不进白名单 →
    // 真实注册时反被 allowedNames 滤除。client/otterId 等运行时字段工厂不读，可占位。
    const ctx: ToolContext = {
      ...EMPTY_TOOL_CONTEXT_BASE,
      signalRepo: this.cfg.signalRepo,
      rhiSignalRepo: this.cfg.rhiSignalRepo,
      healthSnapshotRepo: this.cfg.healthSnapshotRepo,
      matterRepo: this.cfg.matterRepo,
      workLedgerBinder: this.cfg.workLedgerBinder, // track_work 注册条件（缺此占位 → 白名单漏工具，同前述）
    };
    const registeredTools = this.cfg.createTools(ctx, this.cfg.healingRepo, this.logger);
    return getOtterToolNamesForType(otterType, registeredTools.map(t => t.name), process.cwd(), this.logger);
  }

  private async createSessionMcp(workspaceCwd: string, external: boolean, readOnly?: boolean) {
    const { DurableMcpBridge, readAdminMcpConfig, readSessionMcpConfig } = await import("./durable-mcp");
    const mcpPath = (await import("node:path")).default;
    const credentialDir = external ? undefined : this.cfg.mcpOAuthDir;
    // Never run an MCP subprocess or accept workspace-supplied endpoints inside the credential-holding Hub.
    const entries = credentialDir
      ? (await readAdminMcpConfig(this.cfg.sessionDir)).filter(entry => "url" in entry.config)
      : await readSessionMcpConfig(workspaceCwd, mcpPath.resolve(this.cfg.sessionDir, "mcp.json"), external ? "restricted" : undefined);
    return entries.length ? new DurableMcpBridge(entries, workspaceCwd, this.logger, {
      allowResources: !external, oauthSessionDir: credentialDir, readOnly,
      trustedPixsoSessionDir: !external && this.cfg.trustedLocalPixso ? this.cfg.sessionDir : undefined,
    }) : undefined;
  }

  private _resolveModelForOtter(otterId: string) {
    let resolvedModel = this.cfg.model;
    let resolvedAlias = 'default';
    if (this.cfg.modelPool) {
      const modelAlias = this.cfg.otterConfigProvider.getConfig(otterId)?.modelAlias;
      resolvedModel = this.cfg.modelPool.getModel(modelAlias);
      resolvedAlias = modelAlias ?? this.cfg.modelPool.getDefaultAlias();
    }
    return { resolvedModel, resolvedAlias };
  }

  /** 创建带工具配置的 AgentSession（invoke 级字段走寄存器，不再按 invoke 新建） */
  // eslint-disable-next-line complexity -- Phase 2: readOnly 参数增加工具过滤；描述覆写接线（覆写本体在 tool-description-overrides.ts，此处仅组装）；exposure 接线（manifest 读取 + 激活集重建，机制注释见 _activateDeferredToolSearch）
  private async _createSessionWithTools(otterId: string, otterType: string, options: InvokeOptions | undefined, register: InvokeRegister, readOnly?: boolean) {
    const conversationId = options?.conversationId ?? "";
    const external = options?.externalProfile === 'restricted';
    const registeredOtterToolNames = this.buildOtterToolWhitelist(otterType);
    const otterToolNames = getOtterToolNamesForType(otterType, registeredOtterToolNames, process.cwd(), this.logger, options?.externalProfile);
    // （EazoTack 工具瘦身 v1）：从 manifest 读取 toolExposure 段，
    // deferred 工具不声明给模型，由 tool_search 按需激活。readOnly（合成路径）
    // 不启用 tool_search——工具已白名单过滤，搜索能力只会扩大合成面。
    const toolExposure = readOnly || external ? undefined : loadToolExposureFromManifest(process.cwd(), this.logger);
    // rebase 合并（otterType + healthSnapshotRepo 两路新参并存）
    const { tools: customTools, toolContext } = buildCustomTools({ otterId, conversationId, otterType, partnerUserId: options?.partnerUserId, allowedNames: otterToolNames, register, otterToolClient: this.otterToolClient!, modelPool: this.cfg.modelPool, otterConfigProvider: this.cfg.otterConfigProvider, createTools: this.cfg.createTools, healingRepo: this.cfg.healingRepo, signalRepo: this.cfg.signalRepo, rhiSignalRepo: this.cfg.rhiSignalRepo, healthSnapshotRepo: this.cfg.healthSnapshotRepo, matterRepo: this.cfg.matterRepo, workLedgerBinder: this.cfg.workLedgerBinder, isOtterRunning: (id: string) => this.isRunning(id), logger: this.logger, ...(external ? { externalRestricted: true } : {}), ...(toolExposure ? { toolExposure } : {}) });
    const codingTools = getCodingToolsForOtterType(otterType, options?.externalProfile);
    // readOnly 模式只保留 read 工具，排除 write/edit/bash
    const filteredCodingTools = readOnly ? codingTools.filter(t => t === 'read') : codingTools;
    // （审计 F5）：readOnly 模式的自定义工具同样走白名单过滤。
    // 此前只滤 coding 工具，speak/yield/写库类自定义工具原样进 session——合成獭
    // 理论上可在摘要生成路径越权发言/交棒/写产物。白名单与 otterType manifest 的
    // allowedNames 双重求交（本过滤发生在 allowedNames 之后），新注册工具默认不进。
    const filteredCustomTools = readOnly
      ? customTools.filter(t => SYNTHESIS_READ_ONLY_TOOL_WHITELIST.has(t.name))
      : customTools;

    const { resolvedModel, resolvedAlias } = this._resolveModelForOtter(otterId);

    this.logger.info('Tools registered for agent session', {
      otterId, otterType, modelAlias: resolvedAlias,
      codingTools: filteredCodingTools,
      readOnly: readOnly ?? false,
      customToolNames: filteredCustomTools.map(t => t.name),
      whitelist: [...filteredCodingTools, ...filteredCustomTools.map(t => t.name)],
    });

    const workspaceCwd = resolveSessionCwd(conversationId, this.cfg.dataDir ?? "./data");
    const mcp = await this.createSessionMcp(workspaceCwd, external, readOnly);
    const room = external ? undefined : this.roomRuntime.route(conversationId);
    const sessionFile = room ? this.durableRoomFile(conversationId) : this.durableFile(otterId, options?.externalProfile, conversationId);
    if (!room) this.legacySessionOtters.add(otterId);
    const session = await DurableAgentSession.open({
      otterId,
      file: sessionFile,
      handoffWriteFence: !room && !external ? this.cfg.handoffWriteFence : undefined,
      models: getModelSource(this.cfg.modelPool),
      model: resolvedModel,
      thinkingLevel: this.cfg.modelPool?.getThinkingLevel(resolvedAlias),
      cwd: workspaceCwd,
      executionMachines: this.cfg.executionMachines,
      machinePool: this.cfg.machinePool,
      tools: { customTools: filteredCustomTools, codingTools: filteredCodingTools, readOnly, toolExposure },
      logger: this.logger,
      register,
      invokeId: options?.currentInvokeId,
      context: BACKGROUND_CONTEXT,
      mcp,
      haltRegistry,
      onHaltFirstBlock: this.cfg.onHaltFirstBlock as never,
      ...this.roomSessionOptions(room, conversationId, otterId, options?.roomAssignmentKey),
    });
    toolContext.verifyPlacedTeamInput = (yieldId, invokeId) => session.verifyPlacedTeamInput(yieldId, invokeId);
    this.logger.info('Durable session opened', { otterId, modelAlias: resolvedAlias, sessionFile, executionMode: room?.mode ?? 'per-otter' });

    const poolKey = this.poolKey(otterId, options?.conversationId);
    const sessionKey = options?.messageId ? `${poolKey}:${options.messageId}` : poolKey;
    this._registerActiveSession(sessionKey, session, options, otterId);

    return { session, sessionKey, toolContext };
  }

  private roomSessionOptions(
    room: { mode: 'room'; epoch: number } | undefined,
    conversationId: string,
    otterId: string,
    roomAssignmentKey?: string,
  ): Pick<DurableSessionOptions, 'room' | 'roomAssignmentKey'> {
    if (!room) return {};
    return {
      room: {
        attach: (input: Parameters<NonNullable<DurableSessionOptions['room']>['attach']>[0]) =>
          this.roomRuntime.attach({ conversationId, otterId, generation: this.currentGeneration(otterId), ...input }),
      },
      ...(roomAssignmentKey ? { roomAssignmentKey } : {}),
    };
  }

  private currentGeneration(otterId: string): string {
    const row = this.cfg.db.prepare("SELECT id FROM otter_sessions WHERE otter_id = ? AND status = 'active'").get(otterId) as { id?: string } | undefined;
    if (!row?.id) throw new Error(`Room actor has no active otter generation: ${otterId}`);
    return row.id;
  }

  /** 构建 invoke 结果 */


  /** 中断指定 Otter 的 Agent 生成。
   * 池化后 session 常驻——activeSessions 在 invoke 期间有值，
   *  invoke 结束后 session 在池里仍可直接 abort（idle session 的 abort 是 no-op）。 */
  abort(otterId: string, messageId?: string): void {
    const matching = [...this.activeSessions.entries()].filter(([key, entry]) => {
      if ((entry.otterId ?? key.split(':').at(-1)) !== otterId && !key.startsWith(`${otterId}:`)) return false;
      return !messageId || key.endsWith(`:${messageId}`) || key === otterId;
    });
    if (matching.length) {
      for (const [, entry] of matching) void entry.abort().catch((err: unknown) => {
        this.logger.warn(`[abort] abort 调用失败 otter=${otterId}: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    for (const [key, pooled] of this.poolMeta) {
      if ((pooled.otterId ?? key) !== otterId) continue;
      this.logger.info(`[abort] session idle in pool, abort via pooled session otter=${otterId}`);
      void pooled.session.abort().catch((err: unknown) => {
        this.logger.warn(`[abort] pooled abort 调用失败 otter=${otterId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  getInternalAbortReason(messageId: string): string | undefined { const s = `:${messageId}`; for (const [k, e] of this.activeSessions) { if (e.guardAbortReason && k.endsWith(s) && k.length > s.length) { const r = e.guardAbortReason; e.guardAbortReason = undefined; return r; } } return undefined; }

  isActivePooledInvoke(otterId: string, invokeId: string): boolean {
    for (const [key, active] of this.activeSessions) {
      if (!key.endsWith(`:${invokeId}`) && key !== otterId) continue;
      const pooled = this.poolMeta.get(active.conversationId ? this.poolKey(otterId, active.conversationId) : otterId);
      // 已被移出池的旧 session 可能仍在清理，不能凭旧的活跃键为它打开停止例外。
      if (active.epoch && pooled?.epoch === active.epoch && pooled.register.currentInvokeId === invokeId) return true;
    }
    return false;
  }

  /** 合流：检查 otter 是否有 session 正在运行（isStreaming）。
   *  Part A signal-router 依赖。查 activeSessions（invoke 运行期）+ poolMeta（invoke 间隙
   *  的 streaming 残留——stale steal 场景），两处覆盖原 rlcp 池的 isRunning 语义。 */
  isRunning(otterId: string, conversationId?: string): boolean {
    const poolKey = conversationId ? this.poolKey(otterId, conversationId) : undefined;
    if (poolKey) {
      if (this.poolMeta.get(poolKey)?.session.isStreaming) return true;
      return [...this.activeSessions.values()].some(entry => entry.otterId === otterId && entry.conversationId === conversationId);
    }
    for (const [key, pooled] of this.poolMeta) {
      if ((pooled.otterId ?? key) === otterId && pooled.session.isStreaming) return true;
    }
    return [...this.activeSessions.entries()].some(([key, entry]) =>
      (entry.otterId ?? key) === otterId || key === otterId || key.startsWith(`${otterId}:`));
  }

  /** Both modes borrow the same live lock owner, never an otter-wide active session scan. */
  async admitCommittedYield({ conversationId, otterId, yieldEntryId, mode, text, roomAssignmentKey, replyToYield }: LiveYieldInput): Promise<LiveYieldDisposition> {
    const refused = { state: "not-accepted" } as const;
    const holder = this.findLiveHolder(otterId, conversationId);
    const readBack = async () => await (holder?.session ?? this.poolMeta.get(this.poolKey(otterId, conversationId))?.session)
      ?.readCommittedTeamInput({ yieldEntryId, mode, text, roomAssignmentKey });
    if (!holder) return this.readCommittedYieldWithoutHolder(readBack, refused);
    if (this.roomRuntime.isRoom(conversationId) !== !!roomAssignmentKey && !replyToYield) return { state: "unknown", holderInvokeId: holder.invokeId };
    const { session, invokeId } = holder;

    try {
      // Both SDK methods submit with whenIdle=reject. Unlike the human path, Steer does not wake wait.
      const current = () => this.findLiveHolder(otterId, conversationId)?.invokeId === invokeId;
      if (replyToYield) {
        await session.admitLegacyTeamInput({ yieldEntryId, mode, text, invokeId }, current);
      } else if (roomAssignmentKey) {
        const owner = await session.admitHotRoomAssignment({ key: roomAssignmentKey, yieldEntryId, mode, text, invokeId }, current);
        return { state: "accepted", holderInvokeId: owner };
      }
      await session.admitLegacyTeamInput({ yieldEntryId, mode, text, invokeId }, current);
    } catch (error) {
      if (error instanceof ConversationIdle) return refused;
      try {
        const owner = await readBack();
        if (owner) return { state: "accepted", holderInvokeId: owner };
      } catch { /* A missing or conflicting read cannot authorize another invoke. */ }
      try { this.logger.warn("Committed yield admission unknown", { conversationId, otterId, yieldEntryId, holderInvokeId: invokeId, mode, error: String(error) }); }
      catch { /* Preserve the actual holder anchor if diagnostics fail. */ }
      return { state: "unknown", holderInvokeId: invokeId };
    }

    // Successful admission is not a lock degradation. Keep its log anchored to the holder.
    try {
      this.logger.info("Committed yield admitted", { conversationId, otterId, yieldEntryId, holderInvokeId: invokeId, mode });
    } catch { /* Observability cannot change admission. */ }
    return { state: "accepted", holderInvokeId: invokeId };
  }

  private async readCommittedYieldWithoutHolder(readBack: () => Promise<string | undefined>, refused: LiveYieldDisposition): Promise<LiveYieldDisposition> {
    try {
      const owner = await readBack();
      return owner ? { state: "accepted", holderInvokeId: owner } : refused;
    } catch { return { state: "unknown", holderInvokeId: undefined }; }
  }

  private findLiveHolder(otterId: string, conversationId: string): { session: DurableSession; invokeId: string } | undefined {
    const key = this.poolKey(otterId, conversationId);
    const lock = `session:${key}`;
    const holder = this.poolMeta.get(key);
    if (!holder?.epoch || this.lockManager.isHandoffMode(lock) || !this.lockManager.isHeldBy(lock, holder.epoch)) return;
    const invokeId = holder.register.currentInvokeId;
    if (!invokeId) return;
    const active = this.activeSessions.get(`${key}:${invokeId}`);
    if (active?.epoch !== holder.epoch || active.otterId !== otterId || active.conversationId !== conversationId || active.yieldHolderExcluded) return;
    return { session: holder.session, invokeId };
  }

  /** 合流：向运行中的 session 队列追加 followUp 消息。
   *  Part A signal-router 依赖（followUp 注入语义）。
   * 双路径设计（终审）：本方法从 poolMeta 取池级 session（idle 期队列追加，
   *  SDK 原生排队）；旧 per-otter steer 走 activeSessions 前缀扫描（invoke 运行期实时
   *  打断）——两条注入路径的 session 取源不同是设计意图，非遗漏 */
  followUp(otterId: string, text: string): Promise<boolean>;
  followUp(otterId: string, text: string, options: { delegated: true; reason?: 'chain' | 'lock-timeout'; delegatedOptions?: InvokeOptions }): Promise<boolean>;
  followUp(otterId: string, text: string, options?: { delegated?: boolean; reason?: 'chain' | 'lock-timeout'; delegatedOptions?: InvokeOptions }): Promise<boolean> {
    if (!options?.delegated) return this.enqueueUserFollowUp(otterId, text);
    const conversationId = options.delegatedOptions?.conversationId;
    // A formal room assignment must claim its own durable slot; SDK followUp would bypass the ledger.
    if (this.roomRuntime.isRoom(conversationId)) return Promise.resolve(false);
    const poolKey = this.poolKey(otterId, conversationId);
    // 也不向交接旧世排队；false 让链回退锁等待，由 统一处理超时。
    if (this.lockManager.isHandoffMode(`session:${poolKey}`)) return Promise.resolve(false);
    return this.enqueueDelegatedFollowUp(otterId, text, options);
  }

  /** 的可靠投递变体：await SDK disposition，失败不冒充 queued。 */
  private async enqueueDelegatedFollowUp(otterId: string, text: string, options: { reason?: 'chain' | 'lock-timeout'; delegatedOptions?: InvokeOptions }): Promise<boolean> {
    const poolKey = this.poolKey(otterId, options.delegatedOptions?.conversationId);
    const pooled = this.poolMeta.get(poolKey);
    if (!pooled || !pooled.session.isStreaming) return false;
    if (!this.canDelegateInput(pooled.toolContext, options.delegatedOptions)) return false;
    // 队列多点：同獭可挂多条排队委托（不再限 1）——SDK 原生队列 FIFO 消化；注入文本只带派工方归因，消化后是否交还由接收獭按上下文自决。
    // in-flight 标记语义降为「本 session 有排队委托」：清理闸仍由原 prompt settle（= 队列 drain 完成）统一触发。
    pooled.delegatedFollowUpInFlight = pooled.delegatedFollowUpInFlight ?? randomUUID();
    pooled.delegatedOwnerEpoch = pooled.delegatedOwnerEpoch ?? pooled.epoch;
    try {
      const disposition = await pooled.session.followUp(text, BACKGROUND_CONTEXT);
      if (disposition !== "queued") {
        this.clearDelegation(poolKey, pooled.delegatedOwnerEpoch);
        return false;
      }
      await this.recordDelegatedFollowUp(otterId, pooled, options);
      return true;
    } catch (err) {
      if (this.poolMeta.get(poolKey) === pooled && pooled.delegatedFollowUpInFlight) {
        this.clearDelegation(poolKey, pooled.delegatedOwnerEpoch);
      }
      this.logger.warn('delegated followUp failed', { otterId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  private canDelegateInput(holder: ToolContext, requested?: InvokeOptions): boolean {
    // A queued turn inherits its holder's conversation and machine gate. If those
    // constraints cannot be preserved, fall back to the normal locked invoke.
    if (requested?.conversationId && holder.conversationId !== requested.conversationId) return false;
    return !requested?.requiredExecutionMachineIds?.length;
  }

  /** 归 holder、归等待 invoke；healing 只在 SDK queued 后写入。 */
  private async recordDelegatedFollowUp(
    otterId: string,
    pooled: { toolContext: ToolContext; register: InvokeRegister },
    options: { reason?: 'chain' | 'lock-timeout'; delegatedOptions?: InvokeOptions },
  ): Promise<void> {
    const lockTimeout = options.reason === 'lock-timeout';
    const conversationId = options.delegatedOptions?.conversationId ?? pooled.toolContext.conversationId;
    this.logger.info('delegated followUp accepted', {
      otterId, delegated: true, conversationId, holderInvokeId: pooled.register.currentInvokeId,
    });
    const recordOptions = lockTimeout
      ? options.delegatedOptions
      : { currentInvokeId: pooled.register.currentInvokeId, conversationId };
    await this.recordLockDegradation(otterId, recordOptions, lockTimeout ? 'lock-timeout' : 'chain-delegated', true,
      lockTimeout ? '等锁超时，消息已转交当前 session 的 followUp 队列。' : '链式派工已注入持有者队列；持有者异常早退时消息随 session 生命周期处理。');
  }

  private async enqueueUserFollowUp(otterId: string, text: string): Promise<boolean> {
    const pooled = this.poolMeta.get(otterId);
    if (!pooled || !pooled.session.isStreaming) return false;
    try {
      const disposition = await pooled.session.followUp(text, BACKGROUND_CONTEXT);
      return disposition === "queued";
    } catch (err) {
      if (!(err instanceof ConversationIdle)) {
        this.logger.warn(`[followUp] followUp 调用失败 otter=${otterId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return false;
    }
  }

  /** 原 prompt settle 代表队列 drain 完成；pool evict/失败注入也走此清理。 */
  private clearDelegation(otterId: string, ownerEpoch?: InvokeEpoch): void {
    const pooled = this.poolMeta.get(otterId);
    if (!pooled?.delegatedFollowUpInFlight) return;
    if (ownerEpoch && pooled.delegatedOwnerEpoch && ownerEpoch !== pooled.delegatedOwnerEpoch) return;
    this.logger.info('delegated followUp holder settled', { otterId, delegated: true });
    pooled.delegatedFollowUpInFlight = undefined;
    pooled.delegatedOwnerEpoch = undefined;
  }


  /**  只有 durable 原子 admission 成功才允许路由销账。
   *  activeSessions 可能短暂保留已 idle 的 entry；whenIdle=reject 让该竞态回退新 invoke，
   *  不再把 fire-and-forget 请求误记为 steered。 */
  steerSession(otterId: string, text: string): Promise<boolean>;
  steerSession(otterId: string, text: string, options: SteerSessionOptions | undefined): Promise<SteerSessionResult>;
  async steerSession(otterId: string, text: string, options?: SteerSessionOptions): Promise<SteerSessionResult> {
    const conversationId = options?.wakeWaitInConversationId;
    if (conversationId && this.roomRuntime.isRoom(conversationId)) {
      return options?.requiresImagePayload ? false : this.steerRoomUser(otterId, conversationId, text);
    }
    return this.steerLegacySession(otterId, text, options);
  }

  private async steerRoomUser(otterId: string, conversationId: string, text: string): Promise<SteerSessionResult> {
    const holder = this.findLiveHolder(otterId, conversationId);
    if (!holder) return false;
    try {
      return await holder.session.steerRoomUser(text, () => {
        const current = this.findLiveHolder(otterId, conversationId);
        return current?.session === holder.session && current.invokeId === holder.invokeId;
      });
    } catch (error) {
      if (error instanceof ConversationIdle) return false;
      // No second invoke when a transport/storage failure could follow admission.
      this.logger.warn("Room user Steer admission unconfirmed", { conversationId, otterId, invokeId: holder.invokeId });
      return 'unknown';
    }
  }

  private async steerLegacySession(otterId: string, text: string, options?: SteerSessionOptions): Promise<boolean> {
    for (const [key, entry] of this.activeSessions) {
      if ((entry.otterId === otterId || key === otterId || key.startsWith(`${otterId}:`)) && entry.steer) {
        if (entry.roomBound || this.roomRuntime.isRoom(entry.conversationId)) return false;
        try {
          await entry.steer(text, options);
          return true;
        } catch (err) {
          if (err instanceof ConversationIdle) return false;
          const errMsg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`[steer] steer 调用失败 otter=${otterId}: ${errMsg}`);
          if (this.cfg.healingRepo) {
            await this.cfg.healingRepo.create({
              id: crypto.randomUUID(),
              messageId: "",
              conversationId: "",
              otterId,
              errorType: "other",
              severity: "medium",
              description: `URGENT steer 注入失败（未销账，路由回退新 invoke）：${errMsg}`,
              suggestion: "本次信号未按 steer 销账；路由将尝试新 invoke，仍失败时按入口错误处理",
              context: { layer: "framework", method: "steerSession" },
              status: "open",
              resolution: null,
              createdAt: new Date().toISOString(),
              resolvedAt: null,
            }).catch(() => {/* healing 落账失败不阻断路由回退 */});
          }
          return false;
        }
      }
    }
    this.logger.warn(`[steer] session 不活跃或无 steer 能力 otter=${otterId}`);
    return false;
  }


}

/**
 * 初始化 Agent Session 工厂。
 * 异步工厂：pi-coding-agent 是 ESM-only，需通过动态 import() 加载。
 */
export async function initAgentSessionFactory(config: AgentSessionFactoryConfig, logger: Logger): Promise<PiSessionFactory> {
  return new PiSessionFactory({
    db: config.db,
    sessionDir: config.sessionDir ?? "./data/sessions",
    mcpOAuthDir: config.mcpOAuthDir,
    trustedLocalPixso: config.trustedLocalPixso,
    handoffWriteFence: config.handoffWriteFence,
    otterToolClient: config.otterToolClient,
    model: config.model,
    modelPool: config.modelPool,
    identityPromptDir: config.identityPromptDir,
    createTools: config.createTools,
    executionMachines: config.executionMachines,
    machinePool: config.machinePool,
    healingRepo: config.healingRepo,
    signalRepo: config.signalRepo,
    rhiSignalRepo: config.rhiSignalRepo,
    healthSnapshotRepo: config.healthSnapshotRepo,
    matterRepo: config.matterRepo,
    workLedgerBinder: config.workLedgerBinder,
    onHaltFirstBlock: config.onHaltFirstBlock,
    otterConfigProvider: config.otterConfigProvider,
    otterRepo: config.otterRepo,
    settingsRepo: config.settingsRepo,
    conversationRepo: config.conversationRepo,
    dataDir: config.dataDir,
    promptAssetRoot: config.promptAssetRoot,
    synthesisFallbackAlias: config.synthesisFallbackAlias,
  }, logger);
}
