import { DurableReplyEvidence, appendReplyCandidates, beginDurableReplyCapture } from "./durable-reply-evidence";
import { chooseReplyOrigin, SPEAK_REPLY_ORIGIN, type ReplyInput } from "@usecases/ports/reply-origin";
import { HostShutdownInterruption } from "@usecases/ports/host-shutdown-interruption";
import type { RoomUserAttempt } from '@usecases/conversation/entry-repository';
import { RoomUserAttemptObserver } from './room-user-attempt-observer';
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, SubmissionId, UserInput } from "@earendil-works/pi-durable";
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
import { settleDurablePromptOutcome } from "./durable-prompt-outcome";
import { admitPrompt as admitDurablePrompt } from "./durable-prompt-admission";
import { admitLegacyTeamInput as admitLegacyInput, isLiveTool as isLiveInput, readCommittedTeamInput as readCommittedInput } from "./durable-team-input";
import { RoomWorkflowTask } from "./room-task-commit";
import { buildDurableHarnessOptions } from "./durable-harness-options";
import { buildAgentChange } from "./durable-agent-change";
import { contextHandoffExtension, ContextHandoffStopController } from "./context-handoff-stop";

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
  private activePrompt?: { finished: Promise<RoomUserAttempt | undefined>; hostAborted: boolean };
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
  private readonly contextHandoffStop = new ContextHandoffStopController((error) => this.options.logger.warn("context-handoff afterTools failed, skip this round", { error: String(error) }));
  private toolSearchExtension?: ReturnType<typeof defineExtension>;
  private currentInvokeId?: string;
  private readonly replyEvidence = new DurableReplyEvidence();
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
    this.contextHandoffStop.setThreshold(options.contextHandoffThresholdTokens);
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
beforeRequest: async ({ messages }, api, context) => {
          const projected = await projectBeforeRequest(messages, api, context, () => this.conversation.context(context));
          const base = projected?.messages ?? messages;
          const proof = await this.replyEvidence.capture(this.harness, this.conversation, api, context);
          if (proof) return { messages: appendReplyCandidates(base, proof) };
          return projected;
        },
        afterTools: (assistant, _results, api, context) => this.contextHandoffStop.afterTools(assistant, this.conversation, this.ctxTokens, api, context),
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
    this.registry.install(contextHandoffExtension);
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
    }, tool.name === "speak" ? async (args, api, context) => {
      const proof = await this.replyEvidence.lookup(this.harness, this.conversation, api, context);
      const selection = args.replyToEntryId;
      const origin = chooseReplyOrigin(proof?.inputs ?? [], proof?.allKnown ?? false, selection);
      return { ...args, [SPEAK_REPLY_ORIGIN]: { origin, unsupportedSelection: selection != null && !origin } };
    } : undefined));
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
    }, tool, identity, args, signal);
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

  updateOptions(next: { currentInvokeId?: string; renderedPrompt?: string; contextHandoffThresholdTokens?: number }): void {
    this.currentInvokeId = next.currentInvokeId;
    this.hasBoundInvoke = true;
    if (next.renderedPrompt !== undefined) this.renderedPrompt = next.renderedPrompt;
    // Why 用 in 判断：池命中处只刷 currentInvokeId（省略该键=保持），而 invoke 入口
    // 显式传 undefined（如受限档）必须清掉池内上一轮的旧阈值。
    if ("contextHandoffThresholdTokens" in next) this.contextHandoffStop.setThreshold(next.contextHandoffThresholdTokens);
  }

  consumeContextHandoffSignal(): { ctxTokens: number; threshold: number } | undefined { return this.contextHandoffStop.consumeSignal(); }

  get mcpInstructions(): string {
    return this.options.mcp?.instructions() ?? "";
  }

  private async preparePrompt(options: DurablePromptOptions | undefined, stream: DurableEventStream, context: Context): Promise<PromptPreparation> {
    this.invocationTokens = undefined;
    this.contextHandoffStop.resetForPrompt();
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
    this.teamAttempt = randomUUID();
    this.explicitYieldExits = [];
    this.ordinaryRoomDispatch = !!options?.ordinaryRoomDispatch;
    this.roomTeamNaturalEnd = undefined;
    const observer = options?.observeRoomUserAttempt && this.roomAttachment
      ? new RoomUserAttemptObserver(invokeId, this.harness, this.conversation, context) : undefined;
    beginDurableReplyCapture(this.replyEvidence, invokeId, !options?.suppressReplyEvidence && !this.options.tools.readOnly, this.roomAttachment, () => this.currentInvokeId === invokeId && this.conversation === this.roomAttachment?.conversation);
    return { invokeId, scope, before, watch, waitSteer, observer };
  }

  private registerCurrentTeamInput(options: DurablePromptOptions | undefined, observer: RoomUserAttemptObserver | undefined, invokeId: string): void {
    const sourceId = options?.teamSourceId, teamRequest = this.teamRequest(options, observer);
    if (sourceId && teamRequest) this.currentTeamInputs!.set(sourceId, { holder: invokeId, requestId: teamRequest });
  }

  private teamRequest(options: DurablePromptOptions | undefined, observer?: RoomUserAttemptObserver): string | undefined {
    const sourceId = options?.serialYieldId ?? options?.teamSourceId;
    return !sourceId ? observer?.requestId : (observer?.requestId ?? `otter.team:${sourceId}:${this.conversation.id}`);
  }

  private async submitPrompt(text: string, options: DurablePromptOptions | undefined, prepared: PromptPreparation, context: Context): Promise<RoomUserAttempt | undefined> {
    const { invokeId, scope, before, watch, observer } = prepared;
    await observer?.start();
    this.roomUserObserver = observer;
    this.registerCurrentTeamInput(options, observer, invokeId);
    const teamRequest = this.teamRequest(options, observer);
    const submission = await this.admitPrompt(buildPromptInput(text, options), context, options, teamRequest);
    this.replyEvidence.bind(invokeId, submission, options?.replyInput);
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
      throw new Error(`Durable turn unanswered: ${settled.reason}${settled.detail ? ` (${JSON.stringify(settled.detail)})` : ""}`);
    }
    const outcome = await settleDurablePromptOutcome({
      harness: this.harness, conversation: this.conversation, context, settled,
      explicitExits: this.explicitYieldExits!, observer, roomAttachment: this.roomAttachment,
      currentTeamInputs: this.currentTeamInputs!, ordinaryRoomDispatch: this.ordinaryRoomDispatch, teamAttempt: this.teamAttempt,
    });
    this.roomTeamNaturalEnd = outcome.roomTeamNaturalEnd;
    return outcome.roomUserAttempt;
  }

  private cleanupPrompt(prepared: PromptPreparation): void {
    this.replyEvidence.end(prepared.invokeId);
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
    const active = { finished: this.submitPrompt(text, options, prepared, context), hostAborted: false };
    this.activePrompt = active;
    try { return await active.finished; }
    finally {
      if (this.activePrompt === active) this.activePrompt = undefined;
      this.cleanupPrompt(prepared);
    }
  }

  private async admitPrompt(input: UserInput, context: Context, options?: DurablePromptOptions, requestId?: string) {
    return admitDurablePrompt({
      harness: this.harness, conversation: this.conversation, logger: this.options.logger, invokeId: this.currentInvokeId,
    }, input, context, options, requestId);
  }

  private teamInputDeps() {
    return {
      harness: this.harness, conversation: this.conversation,
      isCurrentRoom: this.roomAttachment?.isCurrent,
      teamInputs: () => this.currentTeamInputs,
      writeInBinding: <T>(run: () => Promise<T>) => this.writeInBinding(run),
    };
  }

  async admitLegacyTeamInput(input: { yieldEntryId: string; mode: "queue" | "interrupt"; text: string; invokeId: string; replyInput?: ReplyInput }, owns: () => boolean): Promise<void> {
    const onAdmitted = (submissionId: SubmissionId) => this.replyEvidence.bindAdmitted(this.harness, BACKGROUND_CONTEXT, { owner: input.invokeId, submissionId, source: input.replyInput, stillCurrent: () => owns() && this.currentInvokeId === input.invokeId });
    return admitLegacyInput(this.teamInputDeps(), input, owns, input.replyInput ? onAdmitted : undefined);
  }

  async readCommittedTeamInput(yieldEntryId: string): Promise<string | undefined> {
    return readCommittedInput(this.teamInputDeps(), yieldEntryId);
  }

  get roomConversationId(): ConversationId | undefined { return this.roomAttachment?.conversation.id; }

  private writeInBinding<T>(run: () => Promise<T>): Promise<T> {
    const fence = this.options.room ? undefined : this.options.handoffWriteFence;
    return fence ? fence.write(this.options.file, run) : run();
  }

  async steer(text: string, context: Context = BACKGROUND_CONTEXT, options?: { wakeWait?: boolean; replyInput?: ReplyInput }): Promise<void> {
    const owner = this.currentInvokeId, scope = options?.wakeWait ? this.waitSteer : undefined;
    const admission = await this.writeInBinding(() => this.conversation.submit({ type: "input", content: text, whenBusy: "steer", whenIdle: "reject" }, context));
    if (scope && scope === this.waitSteer) scope.accepted(admission.id);
    this.replyEvidence.bind(owner, admission, options?.replyInput);
  }

  async steerRoomUser(text: string, owns: () => boolean, replyInput?: ReplyInput): Promise<boolean> {
    const scope = this.waitSteer;
    if (!scope || !this.roomAttachment) return false;
    const accepted = await this.roomAttachment.steerUser(text, () => scope === this.waitSteer && owns(), BACKGROUND_CONTEXT);
    if (accepted === undefined) return false;
    if (scope === this.waitSteer && owns()) scope.accepted(accepted);
    await this.replyEvidence.bindAdmitted(this.harness, BACKGROUND_CONTEXT, { owner: this.currentInvokeId ?? "", submissionId: accepted, source: replyInput, stillCurrent: () => scope === this.waitSteer && owns() });
    return true;
  }

  private async admitRoomFollowUp(input: { type: "input"; content: string; whenBusy: "followUp"; whenIdle: "reject" }, eligible: () => boolean, context: Context) {
    return this.harness.commit(async tx => {
      if (!eligible()) throw new Error("Room actor changed before followUp admission");
      const id = await this.conversation.admit(tx, input);
      if (!eligible()) throw new Error("Room actor changed during followUp admission");
      return id;
    }, context);
  }

  async followUp(text: string, context: Context, owns?: () => boolean, replyInput?: ReplyInput): Promise<"queued"> {
    const input = { type: "input", content: text, whenBusy: "followUp", whenIdle: "reject" } as const;
    const room = this.roomAttachment;
    if (!room) {
      const admission = await this.writeInBinding(() => this.conversation.submit(input, context));
      this.replyEvidence.bind(this.currentInvokeId, admission, replyInput);
      return "queued";
    }
    const eligible = () => room.isCurrent() && owns?.() !== false;
    const submissionId = await this.admitRoomFollowUp(input, eligible, context);
    await this.replyEvidence.bindAdmitted(this.harness, context, { owner: this.currentInvokeId ?? "", submissionId, source: replyInput, stillCurrent: () => room.isCurrent() });
    return "queued";
  }

  async abort(context: Context = BACKGROUND_CONTEXT): Promise<void> {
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
