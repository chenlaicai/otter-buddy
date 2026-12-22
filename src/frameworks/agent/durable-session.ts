import { HostShutdownInterruption } from "@usecases/ports/host-shutdown-interruption";
import type { RoomUserAttempt } from '@usecases/conversation/entry-repository';
import { RoomUserAttemptObserver } from './room-user-attempt-observer';
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, UserInput } from "@earendil-works/pi-durable";
import {
  Harness, GenerationTask, InboxDoc, LiveDoc, ToolTask, UsageDoc, createRegistry,
  defineExtension, hook, section, type AgentChange, type Conversation,
  type Registry, type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { createMachineScopedCodingTools } from "./machine-scoped-coding-tools";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Api, Model } from "@earendil-works/pi-ai";
import { projectBeforeRequest } from "./durable-request-projection";
import { otterInvokeStorage } from "./model-runtime-registry";
import { beforeDurableTool } from "./durable-tool-guard";
import { DurableWaitSteer } from "./durable-wait-steer";
import { toDurableTool, type DurableToolIdentity, type LegacyTool } from "./durable-tool-registry";
import { contextTokensFromUsage, type DurableEventStream } from "./durable-event-stream";
import { DurableConversationWatcher } from "./durable-conversation-watcher";
import { DurableToolSearch } from "./durable-tool-search";
import type { TokenUsage } from "@usecases/conversation/token-usage";
import { measureInvocationUsage as measureUsage, promptInput as buildPromptInput, recoverAfterReopen as recoverSession, reconcileToolsAfterReopen as reconcileTools, resetForGeneration as resetGeneration } from "./durable-session-lifecycle";
import type { RoomSessionAttachment } from "./room-runtime";
import type { YieldExitWitness } from "./yield-exit-evidence";
import { executeDurableYield } from "./durable-yield-execution";
import { settleDurablePromptOutcome, settleFormalModelFailure } from "./durable-prompt-outcome";
import { admitPrompt as admitDurablePrompt } from "./durable-prompt-admission";
import { admitHotRoomAssignment as admitHotTeamInput, admitLegacyTeamInput as admitLegacyInput, isLiveTeamTool as isLiveTeamInput, isLiveTool as isLiveInput, readCommittedTeamInput as readCommittedInput, verifyPlacedTeamInput as verifyPlacedInput } from "./durable-team-input";
import { RoomWorkflowTask, type RoomAssignment, type RoomResult } from "./room-task-commit";
import { buildDurableHarnessOptions } from "./durable-harness-options";
import { buildAgentChange } from "./durable-agent-change";

import type { DurablePromptOptions, DurableSessionOptions, DurableSessionState } from "./durable-session-types";
export type { DurablePromptOptions, DurableSessionOptions, DurableSessionState, DurableToolBundle } from "./durable-session-types";

type PromptPreparation = {
  invokeId: string;
  scope: ReturnType<typeof otterInvokeStorage.getStore>;
  before: Awaited<ReturnType<DurableSession["usage"]>>;
  watch: Awaited<ReturnType<DurableConversationWatcher["start"]>>;
  waitSteer: DurableWaitSteer;
  observer?: RoomUserAttemptObserver;
};

/** One per-otter store/writer. Never share a conversation across otters. */
export class DurableSession {
  private activePrompt?: { finished: Promise<RoomUserAttempt | undefined>; hostAborted: boolean; interrupted: boolean };
  private aborting = 0;
  private harness!: Harness;
  private conversation!: Conversation;
  private conversationWatcher?: DurableConversationWatcher;
  private _state: DurableSessionState = "idle";
  private closeRequested = false;
  private promptWatch?: DurableEventStream;
  private waitSteer?: DurableWaitSteer;
  private teamAttempt?: string;
  private explicitYieldExits?: YieldExitWitness[];
  private ordinaryRoomDispatch = false;
  roomTeamNaturalEnd?: string;
  private currentTeamInputs?: Map<string, { requestId: string; holder: string }>;
  private teamInputsForSettlement?: Map<string, { requestId: string; holder: string }>;

  async verifyPlacedTeamInput(yieldId: string, invokeId: string): Promise<boolean> {
    return verifyPlacedInput(this.teamInputDeps(), yieldId, invokeId, this.currentInvokeId);
  }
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
  private hasBoundInvoke = false;
  private renderedPrompt = "";
  private extraTools: ToolRegistration[] = [];
  private roomUserObserver?: RoomUserAttemptObserver;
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
        beforeRequest: ({ messages }, api, context) => projectBeforeRequest(messages, api, context, () => this.conversation.context(context)),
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
    const fence = options.room ? undefined : options.handoffWriteFence;
    if (fence) return fence.write(options.file, () => this.openUnchecked(options));
    return this.openUnchecked(options);
  }

  private static async openUnchecked(options: DurableSessionOptions): Promise<DurableSession> {
    const session = new DurableSession(options);
    await session.ensureDir();
    if (!options.room) {
      const storage = await openNodeSqliteStorage(options.file);
      session.harness = await Harness.open(options.handoffWriteFence?.wrap(options.file, storage) ?? storage, buildDurableHarnessOptions({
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

  private async reconcileToolsAfterReopen(change: AgentChange, context: Context): Promise<void> {
    return reconcileTools(this.conversation, change, context);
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
    return buildAgentChange({
      options: this.options, codingExtension: this.codingExtension, otterExtension: this.otterExtension,
      toolSearchExtension: this.toolSearchExtension, codingTools: this.codingTools,
      customTools: this.customToolRegistrations(), extraTools: this.extraTools,
    });
  }

  private customToolRegistrations(): ToolRegistration[] {
    return this.options.tools.customTools.map(tool => toDurableTool(tool.name === "yield" ? {...tool, executeWithDurableIdentity: (identity,args,signal) =>
      this.executeYieldTool(tool, identity, args, signal)
    } : tool.name !== "wait" ? tool : {
      ...tool,
      execute: (id, args, signal) => {
        const scope = this.waitSteer;
        return scope ? scope.run(waitSignal => tool.execute(id, args, waitSignal), signal, args.until) : tool.execute(id, args, signal);
      },
    }));
  }

  private executeYieldTool(tool: LegacyTool, identity: DurableToolIdentity, args: Record<string, unknown>, signal?: AbortSignal): ReturnType<LegacyTool["execute"]> {
    const invokeId = this.currentInvokeId;
    const witnessList = this.explicitYieldExits;
    const teamInputs = this.currentTeamInputs;
    const observer = this.roomUserObserver;
    return executeDurableYield({
      harness: this.harness, conversation: this.conversation, invokeId, witnessList,
      currentTeamInputs: teamInputs, teamAttempt: this.teamAttempt,
      ordinaryRoomDispatch: this.ordinaryRoomDispatch, roomUserObserver: observer,
      isCurrent: (expectedInvoke, expectedWitnesses) => expectedInvoke === this.currentInvokeId &&
        expectedWitnesses === this.explicitYieldExits && teamInputs === this.currentTeamInputs && observer === this.roomUserObserver,
      isLiveTool: id => this.isLiveTool(id),
      isLiveTeamTool: (id, yieldId) => this.isLiveTeamTool(id, yieldId),
    }, tool, identity, args, signal);
  }

  private async isLiveTeamTool(identity: DurableToolIdentity, yieldId: string): Promise<boolean> {
    return isLiveTeamInput(this.teamInputDeps(), identity, yieldId, this.currentInvokeId);
  }

  private async isLiveTool(identity: DurableToolIdentity): Promise<boolean> {
    return isLiveInput(this.teamInputDeps(), identity);
  }

  /** tool_search 检索候选：deferred customTools + deferred MCP extraTools（与 SDK candidates=agent.deferred 对齐）。 */
  private toolSearchCandidates(): Array<{ name: string; description?: string; parameters?: unknown }> {
    return [
      ...this.options.tools.customTools.filter(t => this.deferredTools.includes(t.name)),
      ...this.extraTools.filter(t => t.deferred === true).map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
    ];
  }

  private async beforeTool(call: { name: string; arguments: Record<string, unknown>; id: string }): Promise<{ block: string } | undefined> {
    return beforeDurableTool(call, this.currentInvokeId, this.options.haltRegistry);
  }

  // Multicast event bus: guards (circuit breaker, output guard, orchestration check)
  // and future consumers each own their subscription; emitting to the current
  // DurableEventStream outlet replaces the single-listener override the SDK had.
  private readonly listeners = new Set<(event: unknown) => void>();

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

  private async preparePrompt(options: DurablePromptOptions | undefined, stream: DurableEventStream, context: Context): Promise<PromptPreparation> {
    this.invocationTokens = undefined;
    const scope = otterInvokeStorage.getStore();
    const invokeId = this.hasBoundInvoke ? this.currentInvokeId : (this.options.invokeId ?? this.options.register.currentInvokeId);
    if (!invokeId) throw new Error("Durable prompt requires currentInvokeId");
    this.currentInvokeId = invokeId;
    if (scope) scope.currentInvokeId = invokeId;
    const before = await this.usage(BACKGROUND_CONTEXT);
    this.conversationWatcher ??= new DurableConversationWatcher(this.conversation, event => this.emit(event));
    const watch = await this.conversationWatcher.start(stream);
    this.promptWatch = watch.sink;
    this._state = "running";
    const readInbox = () => this.harness.snapshot(InboxDoc, this.conversation.id, BACKGROUND_CONTEXT);
    const waitSteer = new DurableWaitSteer(readInbox, this.options.logger);
    this.waitSteer = waitSteer;
    this.currentTeamInputs = new Map();
    this.teamInputsForSettlement = undefined;
    this.teamAttempt = randomUUID();
    this.explicitYieldExits = [];
    this.ordinaryRoomDispatch = !!options?.ordinaryRoomDispatch;
    this.roomTeamNaturalEnd = undefined;
    const observer = options?.observeRoomUserAttempt && this.roomAttachment && !this.options.roomAssignmentKey
      ? new RoomUserAttemptObserver(invokeId, this.harness, this.conversation, context) : undefined;
    return { invokeId, scope, before, watch, waitSteer, observer };
  }

  private teamRequest(options: DurablePromptOptions | undefined, observer?: RoomUserAttemptObserver): string | undefined {
    const sourceId = options?.teamSourceId;
    if (!sourceId) return observer?.requestId;
    const request = this.options.roomAssignmentKey ? `otter.formal:${this.options.roomAssignmentKey}` : `otter.team:${sourceId}:${this.conversation.id}`;
    return observer?.requestId ?? request;
  }

  private async submitPrompt(text: string, options: DurablePromptOptions | undefined, prepared: PromptPreparation, context: Context): Promise<RoomUserAttempt | undefined> {
    const { invokeId, scope, before, watch, observer } = prepared;
    await observer?.start();
    this.roomUserObserver = observer;
    const sourceId = options?.teamSourceId;
    const teamRequest = this.teamRequest(options, observer);
    const assignmentKey = this.options.roomAssignmentKey;
    const active = this.activePrompt;
    if (sourceId && teamRequest) this.currentTeamInputs!.set(sourceId, { holder: invokeId, requestId: teamRequest });
    const submission = await this.admitPrompt(buildPromptInput(text, options), context, options, teamRequest);
    const settled = await submission.wait(context);
    if (this.activePrompt?.hostAborted && settled.status === "unanswered" && settled.reason === "aborted") {
      throw new HostShutdownInterruption();
    }
    // A final terminate boundary can place queued inputs and start a successor run.
    // Keep the current invoke/abort/tool ownership alive until durable has drained it.
    await this.conversation.waitForIdle(context);
    this._state = "idle";
    await watch.sink.apply(watch.watcher.value, []);
    if (scope) scope.currentToolCallId = undefined;
    this.invocationTokens = measureUsage(before, await this.usage(BACKGROUND_CONTEXT), this.totalTokens);
    if (settled.status === "unanswered") {
      const uninterrupted = () => this.activePrompt === active && active?.interrupted === false && !this.closeRequested;
      await settleFormalModelFailure({ key: assignmentKey, settled, options, room: this.roomAttachment, uninterrupted, logger: this.options.logger, context });
      throw new Error(`Durable turn unanswered: ${settled.reason}${settled.detail ? ` (${JSON.stringify(settled.detail)})` : ""}`);
    }
    const outcome = await settleDurablePromptOutcome({
      harness: this.harness, conversation: this.conversation, context, settled,
      explicitExits: this.explicitYieldExits!, observer, roomAttachment: this.roomAttachment,
      currentTeamInputs: this.currentTeamInputs!, ordinaryRoomDispatch: this.ordinaryRoomDispatch, teamAttempt: this.teamAttempt,
    });
    this.roomTeamNaturalEnd = outcome.roomTeamNaturalEnd;
    this.teamInputsForSettlement = new Map(this.currentTeamInputs!);
    return outcome.roomUserAttempt;
  }

  private cleanupPrompt(prepared: PromptPreparation): void {
    const { scope, waitSteer, observer } = prepared;
    observer?.close();
    if (this.roomUserObserver === observer) this.roomUserObserver = undefined;
    waitSteer.clear();
    if (this.waitSteer === waitSteer) {
      this.waitSteer = undefined;
      this.currentTeamInputs = undefined;
      this.teamAttempt = undefined;
      this.explicitYieldExits = undefined;
      this.ordinaryRoomDispatch = false;
    }
    this._state = "idle";
    if (scope) scope.currentToolCallId = undefined;
  }

  // A turn owns watch, admission, settlement and usage accounting as one boundary.
  async prompt(text: string, options: DurablePromptOptions | undefined, stream: DurableEventStream, context: Context): Promise<RoomUserAttempt | undefined> {
    const prepared = await this.preparePrompt(options, stream, context);
    const active = { finished: this.submitPrompt(text, options, prepared, context), hostAborted: false, interrupted: false };
    this.activePrompt = active;
    try { return await active.finished; }
    finally {
      if (this.activePrompt === active) this.activePrompt = undefined;
      this.cleanupPrompt(prepared);
    }
  }

  private async admitPrompt(input: UserInput, context: Context, options?: DurablePromptOptions, requestId?: string) {
    return admitDurablePrompt({
      harness: this.harness, conversation: this.conversation, roomAttachment: this.roomAttachment,
      roomAssignmentKey: this.options.roomAssignmentKey, logger: this.options.logger, invokeId: this.currentInvokeId,
    }, input, context, options, requestId);
  }

  private teamInputDeps() {
    return {
      harness: this.harness, conversation: this.conversation, roomAttachment: this.roomAttachment,
      teamInputs: () => this.currentTeamInputs,
      writeInBinding: <T>(run: () => Promise<T>) => this.writeInBinding(run),
    };
  }

  async admitLegacyTeamInput(input: { yieldEntryId: string; mode: "queue" | "interrupt"; text: string; invokeId: string }, owns: () => boolean): Promise<void> {
    return admitLegacyInput(this.teamInputDeps(), input, owns);
  }

  async readCommittedTeamInput(input: { yieldEntryId: string; mode: "queue" | "interrupt"; text: string; roomAssignmentKey?: string }): Promise<string | undefined> {
    return readCommittedInput(this.teamInputDeps(), input);
  }

  async admitHotRoomAssignment(input: Parameters<RoomSessionAttachment["admitHot"]>[0], owns: () => boolean): Promise<string> {
    return admitHotTeamInput(this.teamInputDeps(), input, owns);
  }

  async acceptRoomAssignment(assignment: Omit<RoomAssignment, "from">, context: Context = BACKGROUND_CONTEXT) {
    if (!this.roomAttachment) throw new Error("Not attached to a room"); return this.roomAttachment.accept(assignment, context);
  }

  async recordRoomProgress(key: string, text: string, context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (!this.roomAttachment) throw new Error("Not attached to a room"); await this.roomAttachment.progress(key, text, context);
  }

  async settleRoomAssignment(key: string, projection: { entryId: string; text: string } | undefined, context: Context = BACKGROUND_CONTEXT, requireReceipt = false, expectedHotInvokeId?: string): Promise<RoomResult | undefined> {
    if (!this.roomAttachment) throw new Error("Not attached to a room");
    return this.roomAttachment.settle(key, projection, context, requireReceipt, expectedHotInvokeId);
  }

  async settleHotRoomAssignments(projection: (yieldEntryId: string) => { entryId: string; text: string } | undefined): Promise<RoomResult[]> {
    const results: RoomResult[] = [];
    for (const [yieldEntryId, binding] of this.teamInputsForSettlement ?? []) {
      if (!binding.requestId.startsWith("otter.formal:")) continue;
      const key = binding.requestId.slice("otter.formal:".length);
      const result = await this.settleRoomAssignment(key, projection(yieldEntryId), BACKGROUND_CONTEXT, true, this.currentInvokeId);
      if (result) results.push(result);
    }
    return results;
  }

  get roomConversationId(): ConversationId | undefined { return this.roomAttachment?.conversation.id; }

  private writeInBinding<T>(run: () => Promise<T>): Promise<T> {
    const fence = this.options.room ? undefined : this.options.handoffWriteFence;
    return fence ? fence.write(this.options.file, run) : run();
  }

  async steer(text: string, context: Context = BACKGROUND_CONTEXT, options?: { wakeWait?: boolean }): Promise<void> {
    const scope = options?.wakeWait ? this.waitSteer : undefined;
    const admission = await this.writeInBinding(() => this.conversation.submit({ type: "input", content: text, whenBusy: "steer", whenIdle: "reject" }, context));
    if (scope && scope === this.waitSteer) scope.accepted(admission.id);
  }

  async steerRoomUser(text: string, owns: () => boolean): Promise<boolean> {
    const scope = this.waitSteer;
    if (!scope || !this.roomAttachment) return false;
    const accepted = await this.roomAttachment.steerUser(text, () => scope === this.waitSteer && owns(), BACKGROUND_CONTEXT);
    if (accepted === undefined) return false;
    if (scope === this.waitSteer && owns()) scope.accepted(accepted);
    return true;
  }

  async followUp(text: string, context: Context): Promise<"queued"> {
    await this.writeInBinding(() => this.conversation.submit({ type: "input", content: text, whenBusy: "followUp", whenIdle: "reject" }, context));
    return "queued";
  }

  async abort(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.activePrompt) this.activePrompt.interrupted = true;
    this.closeRequested = false;
    // Stop optional wakes before the SDK withdraws inputs and propagates the real abort.
    this.waitSteer?.clear();
    this.waitSteer = undefined;
    this.aborting++;
    try {
      await this.conversation.abort(context);
      this._state = "idle";
    } finally { this.aborting--; }
  }

  async compact(instructions?: string): Promise<void> {
    const task = await this.conversation.compact(instructions, BACKGROUND_CONTEXT);
    await this.harness.waitForTask(task, BACKGROUND_CONTEXT);
  }

  async recoverAfterReopen(): Promise<void> {
    return recoverSession({ harness: this.harness, conversation: this.conversation, logger: this.options.logger, otterId: this.options.otterId });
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

  /** Reset writes a generation boundary and proves its head before returning. */
  async resetForGeneration(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    return resetGeneration({ conversation: this.conversation, isStreaming: this.isStreaming,
      otterId: this.options.otterId, writeInBinding: run => this.writeInBinding(run) }, context);
  }

  async closeForHostShutdown(context: Context): Promise<void> {
    const active = this.activePrompt;
    if (!this.roomAttachment && this.isStreaming && active && this.aborting === 0) {
      active.hostAborted = true;
      // Let the SDK return the real settlement before closing its storage. An already
      // answered prompt (or a different failure) still follows the normal terminal path.
      const aborted = await this.abort(context).then(() => true, () => false);
      if (aborted) await active.finished.catch(() => undefined);
    }
    await this.close(context);
  }

  async close(context: Context): Promise<void> {
    if (this.activePrompt) this.activePrompt.interrupted = true;
    if (this.closeRequested) return;
    this.closeRequested = true;
    if (this.isStreaming) await this.abort(context).catch(() => undefined);
    await this.conversationWatcher?.close();
    if (this.roomAttachment) await this.roomAttachment.release();
    else await this.harness.close(context);
    await this.options.mcp?.close();
    this._state = "closed";
  }
}
