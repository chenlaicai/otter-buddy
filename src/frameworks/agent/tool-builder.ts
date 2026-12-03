/**
 * 工具构建器。
 *
 * 从 PiSessionFactory 拆出（瘦身），职责：
 * - 将 Otter 工具适配为 pi-coding-agent ToolDefinition 格式
 * - 构建 toolContext
 */

import type { YieldCommitted } from "@usecases/ports/yield-routing";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";
import type { AgentTool, ToolContext } from "@usecases/ports/agent-tools";
import { truncateToolResult, type ToolResponse } from "@usecases/ports/agent-tools";
import type { Logger } from "@usecases/ports/logger";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import type { SignalEventRepository } from "@usecases/signal/signal-event-repository";
import type { SignalRepository } from "@usecases/health/signal-repository";
import type { HealthSnapshotRepository } from "@usecases/health/health-snapshot-repository";
import type { MatterRepository } from "@usecases/matter/matter-repository";
import type { WorkLedgerBinder } from "@usecases/health/work-ledger-binder";
import type { ModelPool } from "@frameworks/llm/model-pool";
import type { OtterConfigProvider } from "@usecases/ports/otter-config-provider";
import { otterInvokeStorage } from "@entities/execution/otter-invoke-context";
import { bashGuardGate } from "./model-runtime-registry";

function checkWaitProbeCommand(command: string): string | undefined {
  const store = otterInvokeStorage.getStore();
  if (!store?.guardProjectRoot) return "本轮无可用的 Bash 安全守卫；不执行条件探针。";
  return bashGuardGate(store, "bash", { command })?.reason;
}

/**
 * Invoke 级寄存器（session 池化）。
 * 池化后工具闭包跨 invoke 复用，「每 invoke 必变」的字段集中在此，
 * invoke 入口统一重置；工具经 getter 引用读取（读取时机 = 工具执行时）。
 */
export interface InvokeRegister {
  currentMessageId: string;
  /** 当前 invoke 的工具副作用归属；池命中必须随 conversationId 重绑。 */
  currentConversationId: string;
  /** speak 检测「卡片写在 speak 外」用的本轮 assistant 文本缓冲 */
  turnText: { text: string };
  pendingDispatches: Map<string, string>;
  dispatchWarningShown: boolean;
  orchestrationWarningShown: boolean;
  /** synthesizePast 透传（restart_otter 工具参数→自重启统一交接） */
  pendingRestart?: { conversationId: string; summary?: string; modelAlias?: string; synthesizePast?: boolean };
  /** 当前 invoke ID（invoke 级上下文——池命中不刷新则第二次 invoke 复用旧 ID，
   *  speak/yield entry 会挂错 invoke；随寄存器 invoke 入口重置） */
  currentInvokeId?: string;
  /** SSE 发射通道（工具层发 entry.yield 等事件用；invoke 级注入） */
  emitEvent?: (event: { event: string; data: Record<string, unknown> }) => void;
  onYieldCommitted?: YieldCommitted;
  isHostAborted?: () => boolean;
  /** 当前打开的 speak entry ID（speak/yield 检测「本轮已发言」用；
   *  新 invoke 重置为 undefined） */
  lastSpeakEntryId?: string;
  /** PR 呈递三件套守卫：本回合 speak 出现的 PR URL（强/弱信号分层） */
  turnPrUrls?: { strong: string[]; weak: string[]; registered: string[] };
  /** yield 边界 PR 守卫拒绝计数（观测用；放行判定走缺口快照比对；恒有值，创建即 0） */
  turnYieldPrRemindCount: number;
  /** yield 边界 PR 守卫缺口快照（上次拒绝时的缺口序列化；与当前相同 = 零进展放行；
   *  invoke 入口重置） */
  turnYieldPrGapSnapshot: string | null;
  /** PR 卡片闸事故 PR 呈递拍板机械闸：本回合 speak body 累计（yield 主闸判定面；invoke 入口重置） */
  speakBodies: string[];
}

export function createInvokeRegister(): InvokeRegister {
  return {
    currentMessageId: "",
    currentConversationId: "",
    turnText: { text: "" },
    pendingDispatches: new Map<string, string>(),
    dispatchWarningShown: false,
    orchestrationWarningShown: false,
    pendingRestart: undefined,
    currentInvokeId: undefined,
    emitEvent: undefined,
    lastSpeakEntryId: undefined,
    turnPrUrls: undefined,
    turnYieldPrRemindCount: 0,
    turnYieldPrGapSnapshot: null,
    speakBodies: [],
  };
}

/** invoke 入口重置（新 invoke 开始 = 寄存器回初值；pendingRestart 由消费点清除）。
 * 扩展：currentInvokeId/emitEvent 每次刷新（池命中不刷新则第二次
 *  invoke 复用旧 invoke ID，speak/yield entry 挂错 invoke）；lastSpeakEntryId
 *  重置 undefined（新 invoke 从零开始计发言）。 */
export function resetInvokeRegister(reg: InvokeRegister, messageId?: string, invokeDeps?: Pick<InvokeRegister, "currentInvokeId" | "emitEvent" | "onYieldCommitted" | "isHostAborted"> & { currentConversationId?: string }): void {
  reg.currentMessageId = messageId ?? "";
  reg.currentConversationId = invokeDeps?.currentConversationId ?? "";
  reg.turnText.text = "";
  reg.pendingDispatches.clear();
  reg.dispatchWarningShown = false;
  reg.orchestrationWarningShown = false;
  reg.pendingRestart = undefined;
  reg.currentInvokeId = invokeDeps?.currentInvokeId;
  reg.emitEvent = invokeDeps?.emitEvent;
  reg.onYieldCommitted = invokeDeps?.onYieldCommitted;
  reg.isHostAborted = invokeDeps?.isHostAborted;
  reg.lastSpeakEntryId = undefined;
  reg.turnPrUrls = undefined;
  reg.turnYieldPrRemindCount = 0;
  reg.turnYieldPrGapSnapshot = null;
  reg.speakBodies = [];
}

/** buildCustomTools 所需的参数类型 */
export interface BuildCustomToolsParams {
  otterId: string;
  conversationId: string;
  /** 本对话搭档（用户）id；缺省 "user"（Web 口径） */
  partnerUserId?: string;
  otterType?: string;
  /** 受限外部会话标记——透传到 ToolContext，供 speak/yield 窄化副作用 */
  externalRestricted?: boolean;
  allowedNames: string[];
  /** invoke 级寄存器（getter 绑定的读取目标） */
  register: InvokeRegister;
  otterToolClient: OtterToolClient;
  modelPool?: ModelPool;
  otterConfigProvider?: OtterConfigProvider;
  createTools: (ctx: ToolContext, healingRepo?: HealingEventRepository, logger?: Logger) => AgentTool[];
  healingRepo?: HealingEventRepository;
  /** signal 工具（halt_otter/query_signals）的仓库 */
  signalRepo?: SignalEventRepository;
  /** matter 工具（list_matters/transition_matter）的仓库 */
  matterRepo?: MatterRepository;
  /** RHI 信号工具（triage_signal/list_rhi_signals）的仓库 */
  rhiSignalRepo?: SignalRepository;
  /** 健康分历史工具（get_rhi_score_history）的仓库（F20261203bizqr） */
  healthSnapshotRepo?: HealthSnapshotRepository;
  /** 工作账本 binder（track_work 工具） */
  workLedgerBinder?: WorkLedgerBinder;
  /** 目标獭活跃性查询（halt_otter 打标前检查），透传到 ToolContext */
  isOtterRunning?: (otterId: string) => boolean;
  logger: Logger;
  /**
   * （EazoTack 工具瘦身 v1）：工具暴露级别映射（来自 config/tool-manifest.json toolExposure 段）。
   * 未提供时全部 direct（现状行为）。deferred 工具不声明给模型，由 tool_search 按需激活。
   */
  toolExposure?: Record<string, "direct" | "deferred">;
}

/** buildCustomTools 返回类型 */
export interface BuildCustomToolsResult {
  tools: Array<{
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    /**
     * pi ToolExposure 暴露级别。direct（默认，声明给模型）或
     * deferred（不声明，tool_search BM25 命中后激活——低频工具移出每轮必达 token 预算）。
     * pi 语义见 pi-coding-agent 1.1.0 extensions/types.d.ts ToolExposure。
     */
    exposure?: "direct" | "deferred";
    execute: (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResponse>;
  }>;
  toolContext: ToolContext;
}

/** PR 呈递三件套守卫回合寄存器访问器（getter 穿透——池化后闭包跨 invoke 复用，
 *  寄存器在 invoke 入口重置）。抽出为辅助对象：buildCustomTools 行数预算。 */
function prGuardAccessors(register: InvokeRegister): Pick<ToolContext, "turnPrUrls" | "turnYieldPrRemindCount" | "turnYieldPrGapSnapshot"> {
  return {
    get turnPrUrls() { return register.turnPrUrls; },
    set turnPrUrls(v: { strong: string[]; weak: string[]; registered: string[] } | undefined) { register.turnPrUrls = v; },
    get turnYieldPrRemindCount() { return register.turnYieldPrRemindCount; },
    set turnYieldPrRemindCount(v: number) { register.turnYieldPrRemindCount = v; },
    get turnYieldPrGapSnapshot() { return register.turnYieldPrGapSnapshot; },
    set turnYieldPrGapSnapshot(v: string | null) { register.turnYieldPrGapSnapshot = v; },
  };
}

/**
 * 将 Otter 工具适配为 pi-coding-agent ToolDefinition 格式。
 * 适配点：label 字段 + execute 透传 signal（用户中断时工具可检查 signal.aborted 提前返回）。
 * onUpdate/ctx SDK 特有，Otter 工具不需要，忽略。
 */
export function buildCustomTools(params: BuildCustomToolsParams): BuildCustomToolsResult {
  const { otterId, conversationId, allowedNames, register, otterToolClient, modelPool, otterConfigProvider, createTools, healingRepo, signalRepo, rhiSignalRepo, healthSnapshotRepo, matterRepo, workLedgerBinder, isOtterRunning, logger, toolExposure, partnerUserId, externalRestricted } = params;
  // 新建 session 时初始化；后续 invoke 只能经 resetInvokeRegister 重绑。
  register.currentConversationId = conversationId;

  // 返回 toolContext 引用，供 PiSessionFactory 检查 pendingRestart
  // invoke 级字段 getter 化——闭包捕获 ctx 对象，字段读取时
  // 穿透到寄存器当前值（池化后闭包跨 invoke 复用，寄存器在 invoke 入口重置）。
  const toolContext: ToolContext = {
    client: otterToolClient,
    otterId, otterType: params.otterType,
    get conversationId() { return register.currentConversationId; },
    partnerUserId: partnerUserId ?? "user",
    ...(externalRestricted ? { externalRestricted: true } : {}),
    modelPool, otterConfigProvider,
    signalRepo,
    rhiSignalRepo, healthSnapshotRepo,
    matterRepo,
    workLedgerBinder,
    get currentMessageId() { return register.currentMessageId; },
    getTurnAssistantText: () => register.turnText.text,
    get pendingDispatches() { return register.pendingDispatches; },
    get dispatchWarningShown() { return register.dispatchWarningShown; },
    set dispatchWarningShown(v: boolean) { register.dispatchWarningShown = v; },
    get orchestrationWarningShown() { return register.orchestrationWarningShown; },
    set orchestrationWarningShown(v: boolean) { register.orchestrationWarningShown = v; },
    get pendingRestart() { return register.pendingRestart; },
    set pendingRestart(v: { conversationId: string; summary?: string; modelAlias?: string; synthesizePast?: boolean } | undefined) { register.pendingRestart = v; },
    // invoke 级字段 getter 化（与 模式合流——池命中经 resetInvokeRegister 刷新）
    get currentInvokeId() { return register.currentInvokeId; },
    get emitEvent() { return register.emitEvent; },
    get onYieldCommitted() { return register.onYieldCommitted; },
    get isHostAborted() { return register.isHostAborted; },
    get lastSpeakMessageId() { return register.lastSpeakEntryId; },
    set lastSpeakMessageId(v: string | undefined) { register.lastSpeakEntryId = v; },
    ...prGuardAccessors(register),
    get speakBodiesThisTurn() { return register.speakBodies; },
    isOtterRunning, checkWaitProbeCommand,
  };
  const otterTools = createTools(toolContext, healingRepo, logger);

  const tools = otterTools
    .filter(t => allowedNames.includes(t.name))
    .map(t => ({
      name: t.name,
      label: t.name,
      description: t.description,
      parameters: t.parameters,
      // manifest toolExposure 段打标——deferred 工具不声明给模型，
      // 由 tool_search（BM25）按需激活；未配置的工具保持 direct（现状）。
      // 注意：deferred 工具的 description 是 tool_search 的索引语料，不可为空。
      ...(toolExposure?.[t.name] === "deferred" ? { exposure: "deferred" as const } : {}),
      execute: async (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => {
        const result = await t.execute(toolCallId, params, signal);
        const truncated = truncateToolResult(result);
        /**
         * otter ToolResponse.isError → SDK details.__isError 透传。
         * SDK 的 AgentToolResult 不消费顶层 isError 字段；otter-hooks 的 tool_result handler
         * 读 details.__isError 返回 { isError: true } 覆盖 SDK 标志，透传到 Anthropic API。
         */
        if (result.isError) {
          truncated.details = { ...truncated.details, __isError: true };
          // 摩擦精确时刻触发提示——错误结果尾部引导 tool_use_feedback 反馈。
          // 仅 isError 时出现（无噪音）；speak 自身报错不提示（反馈动作发生在 speak，避免循环暗示）。
          if (t.name !== "speak") {
            truncated.content = truncated.content.map(c =>
              c.type === "text" && c.text.length > 0
                ? { ...c, text: `${c.text}\n[提示] 此工具报错了？若属难用/参数设计问题，可在下次 speak 用 healing 参数反馈（type: tool_use_feedback，description 以 [tool:${t.name}] 开头）` }
                : c
            );
          }
        }
        return truncated;
      },
    }));

  return { tools, toolContext };
}
