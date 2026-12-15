import { DurableReplyEvidence, appendReplyCandidates, roomReplySourceGate } from "./durable-reply-evidence";
import { chooseReplyOrigin, SPEAK_REPLY_ORIGIN, type ReplyInput } from "@usecases/ports/reply-origin";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import {
  Harness, GenerationTask, InboxDoc, LiveDoc, ToolTask, UsageDoc, createRegistry,
  defineExtension, hook, section, type AgentChange, type Conversation, type ConversationView,
  type Registry, type ToolHooks, type ToolRegistration, type HarnessOptions,
} from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { createMachineScopedCodingTools } from "./machine-scoped-coding-tools";
import type { ExecutionMachinePoolSnapshot } from "@usecases/ports/execution-machine";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { Logger } from "@usecases/ports/logger";
import { stripEmptyAssistantText, aggregateFragmentedToolCalls } from "./assistant-message-sanitizer";
import { externalizeHistoricalImages } from "./image-externalizer";
import { externalizeHistoricalToolResults } from "./toolresult-externalizer";
import { hasProjectionCandidate, resolveHistoricalPredicate } from "./durable-history-projection";
import type { ExecutionMachineResolver } from "@usecases/ports/execution-machine";
import { bashGuardGate, haltToolCallGuard, loopBlockGuard, otterInvokeStorage } from "./model-runtime-registry";
import { DurableWaitSteer } from "./durable-wait-steer";
import { toDurableTool } from "./durable-tool-registry";
import { DurableEventStream, DurableLiveEdges, contextTokensFromUsage } from "./durable-event-stream";
import { DurableToolSearch } from "./durable-tool-search";
import type { InvokeRegister } from "./tool-builder";
import { accumulateTokenUsage, diffTokenUsage, emptyTokenUsage, type TokenUsage } from "@usecases/conversation/token-usage";
import type { RoomSessionAttachment } from "./room-runtime";
import { RoomWorkflowTask, type RoomAssignment, type RoomResult } from "./room-task-commit";
import { buildDurableHarnessOptions } from "./durable-harness-options";

export interface DurablePromptOptions { replyInput?: ReplyInput; suppressReplyEvidence?: boolean; images?: Array<{ type: "image"; data: string; mimeType: string }> }
export type DurableSessionState = "running" | "idle" | "failed" | "closed";

export interface DurableToolBundle {
  customTools: Parameters<typeof toDurableTool>[0][];
  codingTools: string[];
  readOnly?: boolean;
  toolExposure?: Record<string, "direct" | "deferred">;
}

export interface DurableSessionOptions {
  otterId: string;
  file: string;
  models: Models;
  model: Model<Api>;
  thinkingLevel?: string;
  cwd: string;
  executionMachines: ExecutionMachineResolver;
  tools: DurableToolBundle;
  logger: Logger;
  register: InvokeRegister;
  invokeId?: string;
  context: Context;
  mcp?: { registrations(signal?: AbortSignal): Promise<ToolRegistration[]>; instructions(): string; close(): Promise<void> };
  haltRegistry?: { takeForBlock(otterId: string): any[]; isHalted(otterId: string): boolean };
  haltSignal?: { addHook(otterId: string, hook: () => void): void };
  onHaltFirstBlock?: (directive: unknown) => void;
  /** Host hook seam for tool-result boundary tests and observability. */
  afterTool?: ToolHooks["afterTool"];
  /** 执行机池快照回调（机器必选参数的 fail-closed 校验清单源；缺省时 gate 降级文案）。 */
  machinePool?: () => Promise<ExecutionMachinePoolSnapshot>;
  room?: {
    attach(input: {
      harness: Pick<HarnessOptions, "registry" | "env" | "settings">;
      agent: AgentChange;
      context: Context;
    }): Promise<RoomSessionAttachment>;
  };
  /** Stable assignment issued by the committed room yield for this invoke. */
  roomAssignmentKey?: string;
}

/** One per-otter store/writer. Never share a conversation across otters. */
export class DurableSession {
  private harness!: Harness;
  private conversation!: Conversation;
  private watcher?: WatchHandle<ConversationView>;
  private _state: DurableSessionState = "idle";
  private closeRequested = false;
  private promptWatch?: DurableEventStream;
  private waitSteer?: DurableWaitSteer;
  private watcherStarted = false;
  private readonly liveEdges = new DurableLiveEdges(event => {
    // 分发到当前轮也会经过 session 订阅总线；没有调用方时仍通知订阅者。
    if (this.promptWatch) this.promptWatch.dispatch(event);
    else this.emit(event);
  });
  private lastWatchedEntry?: number;
  /** 当前 prompt 的四分量增量；undefined=本次尚未完成测量，绝不复用上一轮或伪造零。 */
  private invocationTokens?: TokenUsage;
  private totalTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  readonly model: Model<Api>;
  readonly contextWindow?: number;
  private readonly registry: Registry;
  /** SDK coding 工具面：machinePool 装配时为执行机壳（machine 必选），缺省退回 SDK 原生
   *  （旧测试/旧装配零变化；生产装配经 app.ts 恒注入 machinePool，生产语义恒为机器必选）。 */
  private readonly codingTools: ReturnType<typeof createCodingTools> | ReturnType<typeof createMachineScopedCodingTools>;
  private readonly codingExtension: ReturnType<typeof defineExtension>;
  /** SDK 侧会话 cwd（env 工厂最近一次收到的 EnvTarget.cwd）——执行机壳重建 env 用。
   *  时序由 SDK 保证：每个工具调用先构造 env 再 execute，wrapper 读到的必是本调用的 cwd。 */
  private lastEnvCwd?: string;
  private readonly deferredTools: string[];
  private readonly otterExtension: ReturnType<typeof defineExtension>;
  private toolSearchExtension?: ReturnType<typeof defineExtension>;
  private currentInvokeId?: string;
  private readonly replyEvidence = new DurableReplyEvidence();
  private hasBoundInvoke = false;
  private renderedPrompt = "";
  private extraTools: ToolRegistration[] = [];
  private roomAttachment?: RoomSessionAttachment;

  private constructor(private readonly options: DurableSessionOptions) {
    this.model = options.model;
    this.currentInvokeId = options.invokeId;
    this.hasBoundInvoke = options.invokeId !== undefined;
    this.contextWindow = options.model.contextWindow;
    this.deferredTools = options.tools.customTools.filter(t => options.tools.toolExposure?.[t.name] === "deferred").map(t => t.name);
    this.otterExtension = defineExtension({
      name: options.room ? `otter:${options.otterId}` : "otter",
      // Why: Durable executes the one prompt compiled at the invoke boundary; it must
      // not reconstruct policy from legacy identity, skill, or MCP side channels.
      sections: [section("otter", () => this.renderedPrompt, { tag: false })],
      tools: this.customToolRegistrations().map(tool => options.tools.toolExposure?.[tool.name] === "deferred" ? { ...tool, deferred: true as const } : tool),
      hooks: [hook(ToolTask, {
        beforeTool: (call) => this.beforeTool(call),
        ...(options.afterTool ? { afterTool: options.afterTool } : {}),
      }), hook(GenerationTask, {
        // kimi 流式缺陷的两层净化（出口恒净，存量中毒 session 一并痊愈；历史记录不动、可审计）：
        // 1) kimi 会把一次 function call 拆成多个碎片 item（仅首个带 call_id/name），
        //    碎片以空 call_id 落库，回放时多条 `call_id:""` 被 kimi 判 400 duplicated
        //    ——先聚合恢复参数、剔除碎片与孤儿 error。
        // 2) kimi 会在 toolCall 响应里附带空 text 块，回放时插在
        //    function_call 与其 output 之间触发 kimi /responses 邻接校验 400（session 每轮必死）——再剥空 text 块。
        beforeRequest: async ({ messages }, api, context) => {
          const aggregated = aggregateFragmentedToolCalls(messages);
          const cleaned = stripEmptyAssistantText(aggregated ?? messages);
          // 发送层历史投影：净化（kimi 协议邻接）先行，投影（历史图片外置 + 长文本收缩）后置——
          // 投影只替换块内容，不动角色序列与邻接，顺序安全。历史边界不用角色索引猜：以 SDK 持久化的
          // run 归属逐条证明（LiveDoc.run + ContextView 可见 entries/contributions 配对）——
          // 任一同 key 证据属当前活跃 run 就保留；证据全属已结束 run 才投影；证不出的保留。
          // 零拷贝保持：三段全未变 → undefined 不替换。
          const stage = cleaned ?? aggregated ?? messages;
          let projected: readonly unknown[] = stage;
          if (hasProjectionCandidate(stage)) {
            const isHist = await resolveHistoricalPredicate(api, context, stage, () => this.conversation.context(context));
            if (isHist) {
              projected = externalizeHistoricalToolResults(externalizeHistoricalImages(stage as any[], isHist), isHist);
            }
          }
          const proof = await this.replyEvidence.capture(this.harness, this.conversation, api, context);
          if (proof) projected = appendReplyCandidates(projected as typeof messages, proof);
          return projected === messages ? undefined : { messages: projected as typeof messages };
        },
      })],
    });
    this.codingTools = options.machinePool
      ? createMachineScopedCodingTools({
        machinePool: options.machinePool,
        resolveMachine: id => options.executionMachines.resolve(id),
        sessionCwd: () => this.lastEnvCwd ?? options.cwd,
        conversationId: () => otterInvokeStorage.getStore()?.currentConversationId,
      })
      : createCodingTools();
    this.codingExtension = options.room
      ? defineExtension({ name: `otter-coding:${options.otterId}`, tools: this.codingTools.tools })
      : this.codingTools as never;
    this.registry = createRegistry();
    this.registry.install(this.codingExtension); this.registry.install(this.otterExtension);
    if (options.room) this.registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  }

  static async open(options: DurableSessionOptions): Promise<DurableSession> {
    const session = new DurableSession(options);
    await session.ensureDir();
    if (!options.room) {
      const storage = await openNodeSqliteStorage(options.file);
      session.harness = await Harness.open(storage, buildDurableHarnessOptions({
        models: options.models, model: options.model, cwd: options.cwd,
        registry: session.registry, onCwd: cwd => { session.lastEnvCwd = cwd; },
      }), options.context);
    }
    if (options.mcp) {
      const tools = await options.mcp.registrations();
      session.extraTools = tools;
      session.registry.install(defineExtension({ name: options.room ? `mcp-native:${options.otterId}` : "mcp-native", tools }));
    }
    // tool_search 只在「实际存在 deferred 工具」时注册（deferred customTools 或 deferred MCP）。
    // extraTools 在 open() 阶段才就位，故在此处动态创建并安装（构造时无法知道 MCP 的 deferred 面）。
    // direct-only MCP / restricted external 不注册空候选 tool_search，保持工具声明面与 deferred 检索语义一致。
    if (!options.tools.readOnly && (session.deferredTools.length > 0 || session.extraTools.some(t => t.deferred === true))) {
      session.toolSearchExtension = defineExtension({ name: options.room ? `tool-search:${options.otterId}` : "tool-search", tools: [new DurableToolSearch(() => session.toolSearchCandidates(), options.logger).registration()] });
      session.registry.install(session.toolSearchExtension);
    }
    const change = session.agentChange();
    if (options.room) {
      session.roomAttachment = await options.room.attach({
        harness: buildDurableHarnessOptions({
          models: options.models, model: options.model, cwd: options.cwd,
          registry: session.registry, onCwd: cwd => { session.lastEnvCwd = cwd; },
        }),
        agent: change,
        context: options.context,
      });
      session.harness = session.roomAttachment.harness;
      session.conversation = session.roomAttachment.conversation;
    } else {
      session.conversation = await session.harness.root(options.context, { agent: change });
    }
    await session.reconcileToolsAfterReopen(change, options.context);
    if (!options.room) await session.recoverAfterReopen();
    return session;
  }

  // harness.root 只在 root conversation 首次创建时应用 agent（重开直接返回），因此重开必须自己在 configure 里
  // 把 tools/modelTools 对账到当前配置：direct 白名单与 modelTools 基底随工作区 MCP 配置而变，只 configure 会变
  // 字段会留下旧 state.tools/modelTools——同一个持久库从 direct-only MCP 变为 deferred MCP 时，重开得到
  // offered/deferred 双双为空且没有 tool_search。
  // 但不能无条件全量覆盖：上一 session 已通过 tool_search 加载的 deferred 工具名持久化在 state.tools 白名单里，
  // 粗暴重置会让冷启动重开后这些工具重新 not available。对账规则：resolved agent 里「已 offer 且 deferred」
  // 的工具 = 已加载且当前仍为 deferred 的工具，把它们并回当前 direct 白名单与 modelTools 基底——刷新配置面，
  // 同时保留合法加载。prompt() 轮内不再 configure，该加载在会话内不会被任何 configure 抹掉。
  private async reconcileToolsAfterReopen(change: AgentChange, context: Context): Promise<void> {
    const before = await this.conversation.agent(context);
    const loadedDeferred = before.tools.filter(tool => tool.deferred === true);
    const tools = Array.isArray(change.tools) ? [...change.tools] : [];
    const modelToolsAdd = change.modelTools && "add" in change.modelTools ? [...(change.modelTools.add ?? [])] : [];
    for (const tool of loadedDeferred) {
      if (!tools.some(t => t.name === tool.name)) tools.push(tool);
      if (!modelToolsAdd.some(t => t.name === tool.name)) modelToolsAdd.push(tool);
    }
    await this.conversation.configure({
      model: change.model,
      ...(change.thinkingLevel ? { thinkingLevel: change.thinkingLevel } : {}),
      extensions: change.extensions,
      tools,
      modelTools: { add: modelToolsAdd },
      cwd: change.cwd,
    }, context);
  }

  private async ensureDir(): Promise<void> {
    // 搭档定调（2026-11-06）：会话单主人是运行环境责任，海獭不做锁——
    // 单实例由部署层保证（launchd/systemd + 崩溃重启退避），数据一致性由
    // sqlite busy_timeout + pi-durable commit 校验兑底。原 proper-lockfile 实现
    // 移除（含其 60s stale 判死窗口在 SIGKILL 快速重启下的误拦）。
    const fs = await import("node:fs");
    await fs.promises.mkdir(path.dirname(this.options.file), { recursive: true });
  }

  private agentChange(): AgentChange {
    const searchTools = this.toolSearchExtension?.tools ?? [];
    return {
      model: { provider: this.options.model.provider, modelId: this.options.model.id },
      ...(this.options.thinkingLevel ? { thinkingLevel: this.options.thinkingLevel as never } : {}),
      extensions: this.options.room
        ? [this.codingExtension, this.otterExtension, ...(this.toolSearchExtension ? [this.toolSearchExtension] : []), ...(this.options.mcp ? [defineExtension({ name: `mcp-native:${this.options.otterId}`, tools: this.extraTools })] : [])]
        : { add: [this.codingExtension, this.otterExtension, ...(this.toolSearchExtension ? [this.toolSearchExtension] : []), ...(this.options.mcp ? [defineExtension({ name: "mcp-native", tools: this.extraTools })] : [])] },
      tools: [
        ...(this.codingTools.tools ?? []).filter(tool => this.options.tools.codingTools.includes(tool.name)),
        ...this.customToolRegistrations().filter(tool => this.options.tools.toolExposure?.[tool.name] !== "deferred"),
        ...searchTools,
        ...this.extraTools.filter(tool => !tool.deferred),
      ],
      modelTools: { add: [...this.customToolRegistrations(), ...searchTools, ...this.extraTools] },
      cwd: this.options.cwd,
    };
  }

  private customToolRegistrations(): ToolRegistration[] {
    return this.options.tools.customTools.map(tool => toDurableTool(tool.name !== "wait" ? tool : {
      ...tool,
      execute: (id, args, signal) => {
        const scope = this.waitSteer;
        return scope ? scope.run(waitSignal => tool.execute(id, args, waitSignal), signal, args.until) : tool.execute(id, args, signal);
      },
    }, tool.name === "speak" ? async (args, api, context) => {
      const proof = await this.replyEvidence.lookup(this.harness, this.conversation, api, context);
      const selection = args.replyToEntryId;
      const origin = chooseReplyOrigin(proof?.inputs ?? [], proof?.allKnown ?? false, selection);
      return { ...args, [SPEAK_REPLY_ORIGIN]: { origin, unsupportedSelection: selection != null && !origin } };
    } : undefined));
  }

  /** tool_search 检索候选：deferred customTools + deferred MCP extraTools（与 SDK candidates=agent.deferred 对齐）。 */
  private toolSearchCandidates(): Array<{ name: string; description?: string; parameters?: unknown }> {
    return [
      ...this.options.tools.customTools.filter(t => this.deferredTools.includes(t.name)),
      ...this.extraTools.filter(t => t.deferred === true).map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
    ];
  }

  // Durable tool admission keeps the physical gates that must run BEFORE execution:
  // invoke ownership, halt, loop blacklist, bash guard. The behavioral guards
  // (circuit breaker / orchestration / per-event watchdog / output guard) consume
  // tool_execution_* events through the multicast subscribe channel instead —
  // wiring both feeds would double-count the breaker sliding window.
  private async beforeTool(call: { name: string; arguments: Record<string, unknown>; id: string }): Promise<{ block: string } | undefined> {
    const ctx = otterInvokeStorage.getStore();
    if (!this.currentInvokeId) return { block: "Durable tool execution requires currentInvokeId; refusing side effect." };
    const halt = haltToolCallGuard(ctx, this.options.haltRegistry as never, call.name);
    const guard = await halt ?? loopBlockGuard(ctx, call.name, call.arguments) ?? bashGuardGate(ctx, call.name, call.arguments);
    if (guard) return { block: guard.reason };
    // 守卫放行后才写入当前工具调用 id（SUGG-4：被拦截的 call.id 不应
    // 残留到下一枚覆盖前——那会让非工具期的 env 动作误归属到被拦调用）。
    if (ctx) ctx.currentToolCallId = call.id;
    return undefined;
  }

  // Multicast event bus: guards (circuit breaker, output guard, orchestration check)
  // and future consumers each own their subscription; emitting to the current
  // DurableEventStream outlet replaces the single-listener override the SDK had.
  private readonly listeners = new Set<(event: unknown) => void>();

  private async watchConversation(): Promise<WatchHandle<ConversationView>> {
    if (!this.watcher) {
      this.watcher = await this.conversation.watch(BACKGROUND_CONTEXT, { min: 100, max: 200 });
      this.liveEdges.seed(this.watcher.value);
    }
    return this.watcher;
  }

  emit(event: unknown): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch (error) { this.options.logger.warn("durable event listener failed", { error: String(error) }); }
    }
  }
  getSessionStats(): { tokens: TokenUsage } { return { tokens: this.totalTokens }; }
  subscribe(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  updateOptions(next: { currentInvokeId?: string; renderedPrompt?: string; roomAssignmentKey?: string }): void {
    this.currentInvokeId = next.currentInvokeId;
    this.hasBoundInvoke = true;
    if (next.renderedPrompt !== undefined) this.renderedPrompt = next.renderedPrompt;
    this.options.roomAssignmentKey = next.roomAssignmentKey;
  }

  get mcpInstructions(): string {
    return this.options.mcp?.instructions() ?? "";
  }

  // A turn owns watch, admission, settlement and usage accounting as one boundary.
  // eslint-disable-next-line max-statements
  async prompt(text: string, options: DurablePromptOptions | undefined, stream: DurableEventStream, context: Context): Promise<void> {
    this.invocationTokens = undefined;
    const scope = otterInvokeStorage.getStore();
    // 原 scope.currentInvokeId fallback 分支是死代码（store 每次 execute 新建、
    // 此前无人写入）——摘除，避免本阶段写入后跨 prompt 复用旧值。
    const invokeId = this.hasBoundInvoke ? this.currentInvokeId : (this.options.invokeId ?? this.options.register.currentInvokeId);
    if (!invokeId) throw new Error("Durable prompt requires currentInvokeId");
    this.currentInvokeId = invokeId;
    // invoke id 写入 ALS store——动作台账归属（RemoteExecutionMachine 读取）；
    // 工具调用 id 由 beforeTool 逐枚覆盖。
    if (scope) scope.currentInvokeId = invokeId;
    // 不再每轮 configure(agentChange())——它会把 state.tools 重置为初始激活集，
    // 覆盖 tool_search `control.addTools` 的加载结果（deferred 工具跨 invoke 报 not available）。
    // 初始 tools/modelTools 由 open() 的 harness.root 首次创建时写入（重开时只刷新会变字段）；
    // prompt/identity 经 otterExtension section 的动态 render 即时生效，无需 configure。
    const before = await this.usage(BACKGROUND_CONTEXT);
    // 检视处置（严亟 1）：事件单一源在 watch→sink 路径——派生事件先上 session 事件总线
    // （熔断器/看门狗/编排守卫/outputGuard 经 subscribe 消费），再分发到调用方 stream；
    // sink 同时是派生状态（lastMessage/lastUsage）真相源，promptWatch 指向 sink。
    // 不依赖 factory 层包装：任何直接调 prompt 的路径（含测试）守卫均在场。
    const watcher = await this.watchConversation();
    // 初始值含历史条目；历史工具调用和压缩摘要都不属于当前轮次。
    const entryBoundary = Math.max(0, ...watcher.value.entries.map(entry => Number(entry.id)));
    const sink = new DurableEventStream(event => { this.emit(event); stream.dispatch(event); }, undefined, entryBoundary);
    this.promptWatch = sink;
    // alpha 实测修复（bug4）：chord Watch.start() 不允许二次调用，watcher 只能 start 一次；
    // 回调经 this.promptWatch 动态分发到当前 sink（闭包捕获首次 sink 会把后续轮事件送进旧流）。
    // 修复前同进程同獭第二次 invoke 必炸「Watch is already started」。
    if (!this.watcherStarted) {
      this.watcherStarted = true;
      watcher.start(async (call: { kind: string; value?: ConversationView; ops?: readonly unknown[] }) => {
        if (call.kind === "value" && call.value) {
          this.liveEdges.observe(call.value);
          const before = this.lastWatchedEntry;
          const ids = call.value.entries.map(entry => Number(entry.id));
          const newest = Math.max(0, ...ids);
          if (before !== undefined && (call.value.before === undefined || Number(call.value.before) < before)) {
            const missed = await this.conversation.entries({ minEntryId: (before + 1) as EntryId, order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT);
            await this.promptWatch?.apply({ ...call.value, entries: missed.items }, []);
          }
          this.lastWatchedEntry = Math.max(before ?? 0, newest);
          await this.promptWatch?.apply(call.value, call.ops);
        }
      });
    }
    this._state = "running";
    const readInbox = () => this.harness.snapshot(InboxDoc, this.conversation.id, BACKGROUND_CONTEXT);
    const waitSteer = new DurableWaitSteer(readInbox, this.options.logger);
    this.waitSteer = waitSteer;
    // 异常生命周期（同一边界）：submit/wait/waitForIdle/usage 任一阶段抛错，
    // running 状态与当前工具调用 id 都必须在 finally 清回——残留的 running
    // 会让 isStreaming 误报、残留的 toolCallId 会把后续非工具期动作误归属到旧调用。
    this.beginReplyCapture(invokeId, options);
    try {
    const submission = await this.admitPrompt(this.promptInput(text, options), context, invokeId, options?.replyInput);
    const settled = await submission.wait(context);
    // A final terminate boundary can place queued inputs and start a successor run.
    // Keep the current invoke/abort/tool ownership alive until durable has drained it .
    await this.conversation.waitForIdle(context);
    this._state = "idle";
    await sink.apply(watcher.value, []);
    // （dspro RESIDUAL-3）：回合结束即清除当前工具调用 id（置于 unanswered
    // 抛错之前——异常回合同样清除，非工具期 env 动作不误归属）。
    if (scope) scope.currentToolCallId = undefined;
    const after = await this.usage(BACKGROUND_CONTEXT);
    this.invocationTokens = this.measureInvocationUsage(before, after);
    if (settled.status === "unanswered") throw new Error(`Durable turn unanswered: ${settled.reason}${settled.detail ? ` (${JSON.stringify(settled.detail)})` : ""}`);
    } finally {
      this.replyEvidence.end(invokeId);
      waitSteer.clear();
      if (this.waitSteer === waitSteer) this.waitSteer = undefined;
      // 幂等收口：正常路径已在上方清理，异常路径在此兑付；重复清理无副作用。
      this._state = "idle";
      if (scope) scope.currentToolCallId = undefined;
    }
  }

  private beginReplyCapture(invokeId: string, options?: DurablePromptOptions): void {
    if (options?.suppressReplyEvidence || this.options.tools.readOnly) return;
    if (!this.options.room) { this.replyEvidence.begin(invokeId); return; }
    const attachment = this.roomAttachment;
    if (attachment) this.replyEvidence.begin(invokeId, roomReplySourceGate(attachment.replyScope,
      () => this.currentInvokeId === invokeId && this.conversation === attachment.conversation));
  }

  private async admitPrompt(input: ReturnType<DurableSession["promptInput"]>, context: Context, owner: string, source?: ReplyInput) {
    const result = this.roomAttachment && this.options.roomAssignmentKey
      ? await this.reacquireRoomSubmission(this.options.roomAssignmentKey, input, context)
      : { submission: await this.conversation.submit({ type: "input", content: input as never, whenBusy: "reject" }, context), fresh: true };
    if (result.fresh) this.replyEvidence.bind(owner, result.submission, source);
    return result.submission;
  }

  private async reacquireRoomSubmission(key: string, input: string | { content: Array<Record<string, unknown>> }, context: Context) {
    const { submissionId, fresh } = await this.roomAttachment!.claim(key, input, context);
    const submission = await this.harness.submission(submissionId, context);
    if (!submission) throw new Error(`Room claim has no submission: ${key}`);
    return { submission, fresh };
  }

  async acceptRoomAssignment(assignment: Omit<RoomAssignment, "from">, context: Context = BACKGROUND_CONTEXT) {
    if (!this.roomAttachment) throw new Error("Not attached to a room"); return this.roomAttachment.accept(assignment, context);
  }

  async recordRoomProgress(key: string, text: string, context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (!this.roomAttachment) throw new Error("Not attached to a room"); await this.roomAttachment.progress(key, text, context);
  }

  async settleRoomAssignment(key: string, projection: { entryId: string; text: string } | undefined, context: Context = BACKGROUND_CONTEXT): Promise<RoomResult | undefined> {
    if (!this.roomAttachment) throw new Error("Not attached to a room"); return this.roomAttachment.settle(key, projection, context);
  }

  get roomConversationId(): ConversationId | undefined { return this.roomAttachment?.conversation.id; }

  private measureInvocationUsage(
    before: Awaited<ReturnType<DurableSession["usage"]>>,
    after: Awaited<ReturnType<DurableSession["usage"]>>,
  ): Required<TokenUsage> {
    const invocationTokens: Required<TokenUsage> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const bucket of ["models", "tools"] as const) for (const [key, usage] of Object.entries(after?.[bucket] ?? {})) {
      const previous = before?.[bucket]?.[key] ?? emptyTokenUsage();
      const delta = diffTokenUsage(previous, usage) ?? emptyTokenUsage();
      accumulateTokenUsage(invocationTokens, delta);
      accumulateTokenUsage(this.totalTokens, delta);
    }
    return invocationTokens;
  }

  private promptInput(text: string, options?: DurablePromptOptions): string | { content: Array<Record<string, unknown>> } {
    if (!options?.images?.length) return text;
    return { content: [{ type: "text", text }, ...options.images] };
  }

  async steer(text: string, context: Context = BACKGROUND_CONTEXT, options?: { wakeWait?: boolean; replyInput?: ReplyInput }): Promise<void> {
    const owner = this.currentInvokeId;
    const scope = options?.wakeWait ? this.waitSteer : undefined;
    const admission = await this.conversation.submit({ type: "input", content: text, whenBusy: "steer", whenIdle: "reject" }, context);
    if (scope && scope === this.waitSteer) scope.accepted(admission.id);
    this.replyEvidence.bind(owner, admission, options?.replyInput);
  }

  async followUp(text: string, context: Context, replyInput?: ReplyInput): Promise<"queued"> {
    const owner = this.currentInvokeId;
    const admission = await this.conversation.submit({ type: "input", content: text, whenBusy: "followUp", whenIdle: "reject" }, context);
    this.replyEvidence.bind(owner, admission, replyInput);
    return "queued";
  }

  async abort(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    this.closeRequested = false;
    // Stop optional wakes before the SDK withdraws inputs and propagates the real abort.
    this.waitSteer?.clear();
    this.waitSteer = undefined;
    await this.conversation.abort(context);
    this._state = "idle";
  }

  async compact(instructions?: string): Promise<void> {
    const task = await this.conversation.compact(instructions, BACKGROUND_CONTEXT);
    await this.harness.waitForTask(task, BACKGROUND_CONTEXT);
  }

  async recoverAfterReopen(): Promise<void> {
    const pending = await this.harness.inspect(BACKGROUND_CONTEXT);
    const active = pending.tasks.filter(item => item.record.state.status !== "terminal" && item.record.state.status !== "completing");
    if (!active.length) return;
    this.options.logger.warn("durable checkpoint has unfinished tasks; aborting before a new otter invoke", { otterId: this.options.otterId, tasks: active.map(item => item.record.id) });
    await this.conversation.abort(BACKGROUND_CONTEXT, { background: true });
    await this.conversation.waitForIdle(BACKGROUND_CONTEXT);
  }

  setCwd(cwd: string, context: Context): Promise<void> { return this.conversation.configure({ cwd }, context); }
  dispose(): void { void this.close(BACKGROUND_CONTEXT).catch(error => this.options.logger.warn("durable dispose failed", { error: String(error) })); }
  get isStreaming(): boolean { return this._state === "running"; }
  get state(): DurableSessionState { return this._state; }
  get lastMessage() { return this.promptWatch?.lastMessage; }
  get turnText(): string { return this.promptWatch?.lastMessage?.content?.filter(b => b.type === "text").map(b => b.text as string).join("") ?? ""; }
  get tokenUsage() { return this.invocationTokens; }
  get lastStopReason(): string | undefined { return this.promptWatch?.lastMessage?.stopReason; }
  get ctxTokens(): number | undefined {
    const message = this.promptWatch?.lastMessage as { usage?: Parameters<typeof contextTokensFromUsage>[0] } | undefined;
    return contextTokensFromUsage(message?.usage);
  }
  async usage(context: Context) { return await this.harness.snapshot(UsageDoc, this.conversation.id, context); }
  async inspect(context: Context) { return this.harness.inspect(context); }
  async live(context: Context) { return this.harness.commit(tx => tx.doc(LiveDoc, this.conversation.id), context); }
  async rawContext(context: Context) { return this.conversation.context(context); }
  /** 只读视图：当前 durable agent 配置（model/cwd/thinkingLevel/tools）——测试与诊断用。 */
  async agentView(context: Context = BACKGROUND_CONTEXT) { return this.conversation.agent(context); }

  /** M-9af49d4a 换世根因修复：同库世代 reset——写 pi.reset entry + head 指针，
   *  模型上下文自此清零（前世 = reset 点之前的 entries，同库可审计）。
   *  档案仍由既有首注入链路交付（pendingIdentity），与 reset 解耦。
   * 守护：reset 落盘后校验边界真实存在（最新可见 entry 为 pi.reset 且 head 非空），
   * 不满足即抛错——式「静默空转」必须变成响亮失败，由 unifiedHandoff 向搭档显式报错。 */
  async resetForGeneration(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.isStreaming) {
      throw new Error(`durable generation reset refused while running (otter=${this.options.otterId})`);
    }
    await this.conversation.reset(undefined, context);
    const page = await this.conversation.entries({ order: "descending" }, 1, undefined, context);
    const newest = page.items[0];
    if (!newest || newest.kind !== "pi.reset" || newest.head == null) {
      // 审视复核澄清：abort **不撤回** queued write（上游 withdrawQueuedInputs 跳过
      // write 模式，reset 正是 queued write）——此处 abort 仅作活流收尾，残余 queued
      // reset 若在下一边界落盘，效果等同一次合法世代边界（无害）；守护的职责是
      // 响亮失败，不是补偿。busy 前置拒绝（pi.live.run 检查）归入 后续防御层。
      await this.conversation.abort(context).catch(() => undefined);
      throw new Error(`durable generation reset guard failed: no pi.reset head boundary after reset (otter=${this.options.otterId}, newest=${newest?.kind ?? "none"})`);
    }
  }

  async close(context: Context): Promise<void> {
    if (this.closeRequested) return;
    this.closeRequested = true;
    if (this.isStreaming) await this.abort(context).catch(() => undefined);
    await this.watcher?.stop();
    if (this.roomAttachment) await this.roomAttachment.release();
    else await this.harness.close(context);
    await this.options.mcp?.close();
    this._state = "closed";
  }
}
