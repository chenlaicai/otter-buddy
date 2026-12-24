import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { ModelPool } from "@frameworks/llm/model-pool";
import { DurableSession } from "@frameworks/agent/durable-session";
import { registerModelSource } from "@frameworks/agent/durable-model-runtime";
import { Hono } from "hono";
import { InvokeController } from "@interface-adapters/http/controllers/invoke-controller";
import type { InvokeEpoch } from "@frameworks/agent/invoke-epoch";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createTestExecutionMachineRegistry, inlineNodeMachine } from "../../helpers/execution-machine";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { buildOtterToolClient } from "../../../src/bootstrap/clients";
import { initRepositories } from "../../../src/bootstrap/repositories";
import type { UseCases } from "../../../src/bootstrap/types";
import { AgentInvoker } from "@interface-adapters/agent-runtime/agent-invoker";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import { PiSessionFactory } from "@frameworks/agent/pi-session-factory";
import { buildCustomTools, createInvokeRegister, resetInvokeRegister } from "@frameworks/agent/tool-builder";
import { invokeEpochStorage } from "@frameworks/agent/invoke-epoch";
import { SqliteOtterConfigProvider } from "@frameworks/db/otter/sqlite-otter-config-provider";
import { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import { ManageParticipant } from "@usecases/conversation/manage-participant";
import { QueryMessage } from "@usecases/conversation/query-message";
import { SendEntry } from "@usecases/conversation/send-entry";
import { QueryOtter } from "@usecases/otter/query-otter";
import type { ManageSession } from "@usecases/otter/manage-session";
import { WorkLedgerBinder } from "@usecases/health/work-ledger-binder";
import { getTraceContext, runWithTrace } from "@usecases/ports/trace-context";
import type { SdkInvokePort } from "@usecases/ports/sdk-invoke-port";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {}, contextQuality: { sdkOverflowReserveTokens: 50_000 } }) }));
vi.setConfig({ testTimeout: 20_000 });

type InvokeOptions = NonNullable<Parameters<SdkInvokePort["invoke"]>[2]>;

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function pauseAtOtterLookup<K extends "createYieldEntry">(client: ReturnType<typeof buildOtterToolClient>, otterRepo: ReturnType<typeof initRepositories>["otter"], method: K) {
  const entered = gate();
  const resume = gate();
  const original = client.conversation.entry[method];
  const lookup = otterRepo.getById.bind(otterRepo);
  client.conversation.entry[method] = ((...args: never[]) => {
    client.conversation.entry[method] = original;
    vi.spyOn(otterRepo, "getById").mockImplementationOnce(async (otterId) => {
      entered.resolve();
      await resume.promise;
      return lookup(otterId);
    });
    return (original as (...args: never[]) => unknown)(...args);
  }) as typeof original;
  return { entered, resume };
}

function recordPresentedEnd(event: { event: string; data: Record<string, unknown> }, ends: Array<{ id: string; status: string }>) {
  const id = event.data.invokeEndEntryId;
  if (typeof id !== "string") return;
  if (event.event === "entry.yield") ends.push({ id, status: "completed" });
  else if (event.event === "invoke.end" && typeof event.data.status === "string") ends.push({ id, status: event.data.status });
}

interface Scenario {
  abortBeforeYield?: boolean;
  abortAfterYield?: "C" | "user";
  noYield?: boolean;
  ordinaryFailure?: boolean;
  senderId?: string;
  userOrigin?: boolean;
  restricted?: boolean;
  sameTarget?: boolean;
  displayFailure?: boolean;
  duplicateNotice?: boolean;
  cycle?: boolean;
  reviewer?: boolean;
  omitPublisher?: boolean;
  holdRecipient?: boolean;
  rejectAfterCommit?: boolean;
  atSelfYieldLimit?: boolean;
  tailSpeak?: boolean;
  closeQueuedTurn?: boolean;
  rejectTerminalInsert?: boolean;
  routedRace?: "host-first" | "aborted-first" | "failed-first" | "rollback" | "duplicate" | "l2-host-first" | "l2-after-commit";
  closeRace?: "abort-before-commit" | "abort-after-commit" | "failure-before-close" | "host-abort-delay" | "http-abort-continuation" | "http-abort-running";
}

function hasDrainingSender({ abortBeforeYield, noYield, ordinaryFailure, restricted, omitPublisher, closeRace, routedRace }: Scenario): boolean {
  return !abortBeforeYield && !noYield && !ordinaryFailure && !restricted && !omitPublisher && closeRace !== "http-abort-running" && (!routedRace || routedRace === "duplicate");
}

async function seedSelfYieldHistory(enabled: boolean | undefined, repos: ReturnType<typeof initRepositories>, sendEntry: SendEntry, now: string) {
  if (!enabled) return;
  for (let n = 1; n <= 4; n++) {
    const id = `historical-a-${n}`;
    await repos.invoke.createInvoke({
      id, conversationId: "conv", otterId: "a", status: "running", triggerEntryId: null, talkingStonePassedTo: null,
      startedAt: now, endedAt: null, pid: null, metadata: null, toolCallCount: 0, ctxWindowUsed: null,
      tokenUsageInput: null, tokenUsageOutput: null, tokenUsageCacheRead: null, tokenUsageCacheWrite: null,
    });
    const { entry } = await sendEntry.createSpeakEntry({ conversationId: "conv", otterId: "a", invokeId: id, body: `self ${n}` });
    await sendEntry.createYieldEntry({ conversationId: "conv", otterId: "a", invokeId: id, yieldTargets: ["a"], speakEntryId: entry.id });
    await sendEntry.completeYieldedInvoke({ conversationId: "conv", otterId: "a", invokeId: id }, "A");
  }
}

const OTHER_INVOKE_ID = "historical-a-http";

async function seedOtherInvoke(repos: ReturnType<typeof initRepositories>, sendEntry: SendEntry, liveInvokeId: string) {
  // Same otter, completed + qualifying speak, but not the live invoke.
  const other = await repos.invoke.getInvokeById(liveInvokeId);
  const anchor = { conversationId: "conv", otterId: "a", invokeId: OTHER_INVOKE_ID };
  await repos.invoke.createInvoke({ ...other!, id: OTHER_INVOKE_ID, status: "running" });
  const { entry } = await sendEntry.createSpeakEntry({ ...anchor, body: "历史首棒" });
  await sendEntry.createYieldEntry({ ...anchor, yieldTargets: ["c"], speakEntryId: entry.id });
  await sendEntry.completeYieldedInvoke(anchor, "A");
  await sendEntry.createSpeakEntry({ ...anchor, body: "旧续轮" });
}

function makeStopEndpoint(repos: ReturnType<typeof initRepositories>, logger: ReturnType<typeof createTestLogger>, invoker: AgentInvoker) {
  const controller = new InvokeController(repos.invoke, logger, invoker);
  const http = new Hono();
  http.post("/api/invokes/:id/abort", (ctx) => controller.abort(ctx));
  const httpStatuses: number[] = [];
  const stop = async (id: string) => {
    const response = await http.request(`/api/invokes/${id}/abort`, { method: "POST" });
    httpStatuses.push(response.status);
    return response.status;
  };
  return { stop, httpStatuses };
}

async function closeQueuedWork(race: Scenario["closeRace"], fixture: {
  close(signal: AbortSignal): Promise<void>;
  pause(): ReturnType<typeof pauseAtOtterLookup>;
  abortHost(): void;
  abortHttp(): Promise<number>;
  afterCommit(): Promise<number>;
}) {
  const controller = new AbortController();
  if (race === "abort-before-commit" || race === "host-abort-delay" || race === "http-abort-continuation") {
    const { entered, resume } = fixture.pause();
    const ending = fixture.close(controller.signal);
    let stopped = true;
    try {
      await Promise.race([entered.promise, ending]);
      if (race === "http-abort-continuation") stopped = (await fixture.abortHttp()) === 202;
      else {
        fixture.abortHost();
        // For the host-delay case, don't manually synchronize the SDK signal.
        if (race === "abort-before-commit") controller.abort();
      }
    } finally { resume.resolve(); }
    await ending;
    if (!stopped) return;
  } else {
    await fixture.close(controller.signal);
    if (race !== "abort-after-commit") return;
    await fixture.afterCommit();
    fixture.abortHost();
  }
  throw new Error("Request was aborted");
}

function seedParticipants(db: ReturnType<typeof createTestDb>, scenario: Scenario) {
  const now = new Date().toISOString();
  db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('conv', '交棒复现', 'active', ?, ?)").run(now, now);
  const otterType = (id: string) => id === "a" && scenario.closeQueuedTurn ? "big" : "small";
  for (const id of ["a", "c", "p4"]) {
    db.prepare("INSERT INTO otters (id, name, type, status, created_at) VALUES (?, ?, ?, 'active', ?)")
      .run(id, id.toUpperCase(), otterType(id), now);
    db.prepare("INSERT INTO conversation_participants (id, conversation_id, otter_id, status, created_at) VALUES (?, 'conv', ?, 'active', ?)").run(`p-${id}`, id, now);
  }
  if (scenario.rejectTerminalInsert) {
    db.exec(`CREATE TRIGGER reject_end_fixture BEFORE INSERT ON entries
      WHEN NEW.entry_type = 'invoke_end'
      BEGIN SELECT RAISE(ABORT, 'fixture: end insert failed'); END`);
  }
  if (scenario.routedRace === "rollback") {
    db.exec(`CREATE TRIGGER reject_routed_end BEFORE INSERT ON entries
      WHEN NEW.entry_type = 'yield'
      BEGIN SELECT RAISE(ABORT, 'fixture: yield insert failed'); END`);
  }
  if (scenario.restricted) db.prepare("UPDATE conversations SET kind = 'external' WHERE id = 'conv'").run();
  return { now, otterType };
}

function toolsFor(id: string, options: InvokeOptions, deps: {
  otterType: string;
  client: ReturnType<typeof buildOtterToolClient>;
  logger: ReturnType<typeof createTestLogger>;
  workLedgerBinder: WorkLedgerBinder;
  matterRepo: ReturnType<typeof initRepositories>["matter"];
}) {
  const register = createInvokeRegister();
  const tools = buildCustomTools({
    otterId: id, otterType: deps.otterType,
    conversationId: "conv", allowedNames: ["speak", "yield"],
    register, otterToolClient: deps.client, createTools, logger: deps.logger, workLedgerBinder: deps.workLedgerBinder, matterRepo: deps.matterRepo,
    externalRestricted: options.externalProfile === "restricted",
  });
  resetInvokeRegister(register, options.messageId, { ...options, currentConversationId: "conv" });
  return { ...tools, register };
}

async function raceRoutedYield(scenario: NonNullable<Scenario["routedRace"]>, run: {
  pause(): ReturnType<typeof pauseAtOtterLookup>;
  yield(l2?: boolean): Promise<void>;
  hostStop(): void;
  writeEnd(status: "aborted" | "failed"): Promise<unknown>;
}) {
  if (scenario === "rollback") {
    await run.yield();
    throw new Error("fixture routed insertion rollback");
  }
  if (scenario === "l2-after-commit") {
    await run.yield(true);
    run.hostStop();
    throw new Error("Request was aborted");
  }
  const { entered, resume } = run.pause();
  const ending = run.yield(scenario === "l2-host-first");
  try {
    await Promise.race([entered.promise, ending]);
    if (scenario === "host-first" || scenario === "l2-host-first") run.hostStop();
    else await run.writeEnd(scenario === "aborted-first" ? "aborted" : "failed");
  } finally { resume.resolve(); }
  await ending;
  throw new Error("fixture: attempt interrupted or ended");
}

function makeSpeakAndYield(id: string, scenario: Scenario, { tools, toolContext, results }: {
  tools: ReturnType<typeof toolsFor>["tools"];
  toolContext: ReturnType<typeof toolsFor>["toolContext"];
  results: Array<{ id: string; error: unknown }>;
}) {
  const speak = tools.find((tool) => tool.name === "speak")!;
  const handoff = tools.find((tool) => tool.name === "yield")!;
  return async function speakAndYield(body: string, target: string | null, assignmentRole?: "reviewer", signal?: AbortSignal, l2?: boolean) {
    const spoke = await speak.execute(`speak-${body}`, { body });
    if (spoke.details?.__isError) throw new Error(JSON.stringify(spoke.content));
    if (target === null && scenario.closeRace === "failure-before-close") throw new Error("fixture queue failure after speak");
    if (scenario.tailSpeak && id === "a" && target === null) return;
    const anchor = toolContext.lastSpeakMessageId;
    const args = {
      ...(target === null ? { to: ["user"] } : { to: [target] }),
      ...(target === "user" && { expects_partner_decision: true, reason: "请确认是否继续。" }),
      ...(assignmentRole && { assignmentRole }),
      ...(l2 && { expects_partner_decision: true }),
    };
    const result = await handoff.execute(`yield-${body}`, args, signal);

    results.push({ id, error: result.details?.__isError ?? false });
    if (id === "a" && target === "C" && scenario.routedRace === "duplicate" && body === "A 的第一棒") {
      toolContext.lastSpeakMessageId = anchor;
      const duplicate = await handoff.execute("repeat-yield", args);
      results.push({ id, error: duplicate.details?.__isError ?? false });
    }
  };
}

async function runDrainScenario(scenario: Scenario = {}) {
  const { abortBeforeYield, abortAfterYield, noYield, ordinaryFailure, senderId, restricted, sameTarget, displayFailure, duplicateNotice, cycle, reviewer, omitPublisher, holdRecipient, rejectAfterCommit } = scenario;
  const drain = hasDrainingSender(scenario);
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const { now, otterType } = seedParticipants(db, scenario);
  const queryOtter = new QueryOtter(repos.otter);
  const sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  const { entry: trigger } = await sendEntry.createSystemEntry({ conversationId: "conv", body: "原触发锚" });
  await seedSelfYieldHistory(scenario.atSelfYieldLimit, repos, sendEntry, now);
  const workLedgerBinder = new WorkLedgerBinder(repos.workLedger, logger);
  const client = buildOtterToolClient({
    sendEntry, queryOtter,
    manageParticipant: new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke }),
  } as UseCases);
  const factory = new PiSessionFactory({
    executionMachines: createTestExecutionMachineRegistry(), db, sessionDir: ":memory:",
    otterToolClient: client, model: null as never, createTools,
    otterConfigProvider: new SqliteOtterConfigProvider(db), otterRepo: repos.otter, healingRepo: repos.healingEvent,
  }, logger);
  const boundary = factory as unknown as {
    activeSessions: Map<string, { epoch?: InvokeEpoch; abort: () => Promise<void>; toolCallCount: number }>;
    poolMeta: Map<string, unknown>;
    pool: { adopt: (id: string, session: AgentSession) => void; stop: () => void };
    _invokeInternal: SdkInvokePort["invoke"];
  };
  const invoker = new AgentInvoker(
    factory, new QueryMessage(repos.conversation, repos.entry),
    { getActiveSession: async () => null } as unknown as ManageSession, queryOtter, logger,
    undefined, undefined, undefined, undefined, undefined, repos.conversation, undefined, undefined,
    undefined, undefined, undefined, sendEntry, repos.invoke,
  );
  const { stop, httpStatuses } = makeStopEndpoint(repos, logger, invoker);
  const engine = new DispatchChainEngine({
    conversationRepo: repos.conversation, queryOtter, logger, entryRepo: repos.entry, invokeRepo: repos.invoke,
    selfYieldEntryRepo: repos.entry, healingRepo: repos.healingEvent,
    isRunning: (id) => restricted || factory.isRunning(id),
    followUp: async (id, text) => {
      delegated.push(id);
      return factory.followUp(id, text, { delegated: true });
    },
  });

  const delegated: string[] = [];
  const release = gate();
  const firstYield = gate();
  const releaseRecipient = gate();
  const senderFinished = gate();
  const queue: string[] = [];
  const starts: string[] = [];
  const epochs: Array<ReturnType<typeof invokeEpochStorage.getStore>> = [];
  const profiles: Array<InvokeOptions["externalProfile"]> = [];
  let workId: string | undefined;
  let displayFailures = 0;
  let recipientStartDisplayFailures = 0;
  let chainSettled = false;
  const sourceEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
  const results: Array<{ id: string; error: unknown }> = [], presentedEnds: Array<{ id: string; status: string }> = [];
  const terminalEvents: string[] = [];
  const abortSession = vi.fn(async () => undefined);
  const session = {
    isStreaming: true,
    abort: abortSession,
    followUp: async (text: string) => { queue.push(text); return "queued"; },
    getSessionStats: () => ({ tokens: { input: 0, output: 0 } }),
  } as unknown as AgentSession;

  // eslint-disable-next-line complexity -- scripted SDK protocol: each branch models a distinct terminal outcome
  boundary._invokeInternal = async (id, _text, options) => {
    if (!options) throw new Error("没有 invoke options");
    starts.push(id);
    epochs.push(invokeEpochStorage.getStore());
    profiles.push(options.externalProfile);
    const invokeId = options.currentInvokeId!;
    const epoch = invokeEpochStorage.getStore();
    const sessionKey = `${id}:${invokeId}`;
    // The scripted SDK replaces _invokeInternal, so model its real exact-key registration.
    boundary.activeSessions.set(sessionKey, { epoch, abort: abortSession, toolCallCount: 0 });
    const { tools, toolContext, register } = toolsFor(id, options, { otterType: otterType(id), client, logger, workLedgerBinder, matterRepo: repos.matter });
    const speakAndYield = makeSpeakAndYield(id, scenario, { tools, toolContext, results });
    function abort() {
      invoker.abort(id, options!.currentInvokeId!);
      throw new Error("Request was aborted");
    }
    if (id === "a" && scenario.closeRace === "http-abort-running") {
      await stop(invokeId);
      throw new Error("Request was aborted");
    }
    if (id === "a" && scenario.routedRace && scenario.routedRace !== "duplicate") {
      await raceRoutedYield(scenario.routedRace, {
        pause: () => pauseAtOtterLookup(client, repos.otter, "createYieldEntry"),
        yield: l2 => speakAndYield(l2 ? "请确认是否继续。" : "测试派工", l2 ? "user" : "C", l2 ? undefined : "reviewer", undefined, l2),
        hostStop: () => invoker.abort(id, invokeId),
        writeEnd: status => sendEntry.createInvokeEndEntry({ conversationId: "conv", invokeId, otterId: id, status }),
      });
    }
    if (id === "a" && abortBeforeYield) abort();
    if (id === "a" && noYield) return { text: "没有调用工具" };
    if (id === "a" && ordinaryFailure) throw new Error("fixture SDK failure");
    if (restricted) {
      await speakAndYield("受限档拒绝内部派工", "C");
      abort();
    }
    if (id === "a" && starts.filter(target => target === "a").length === 1) {
      boundary.poolMeta.set(id, { session, toolContext, register, otterType: toolContext.otterType, epoch: invokeEpochStorage.getStore() });
      boundary.pool.adopt(id, session);
      if (reviewer) {
        const work = await workLedgerBinder.start({ conversationId: "conv", otterId: "a", traceId: getTraceContext().traceId!, title: "交棒工作", anchoredEntryId: trigger.id });
        workId = work.id;
      }
      if (!await factory.followUp(id, "已接纳的旧任务")) throw new Error("followUp 未接纳");
      await speakAndYield(abortAfterYield === "user" ? "请确认是否继续。" : "A 的第一棒", abortAfterYield ?? (scenario.atSelfYieldLimit ? "A" : "C"), reviewer ? "reviewer" : undefined);
      firstYield.resolve();
      await release.promise;
      if (!abortAfterYield) {
        if (scenario.closeQueuedTurn) await closeQueuedWork(scenario.closeRace, {
          close: (signal) => speakAndYield(queue.shift()!, null, undefined, signal),
          pause: () => pauseAtOtterLookup(client, repos.otter, "createYieldEntry"),
          abortHost: () => invoker.abort(id, invokeId),
          abortHttp: async () => {
            await seedOtherInvoke(repos, sendEntry, invokeId);
            await stop(OTHER_INVOKE_ID);
            return stop(invokeId);
          },
          afterCommit: () => stop(invokeId),
        });
        else await speakAndYield(queue.shift()!, sameTarget ? "C" : "P4");
      }
      Object.defineProperty(session, "isStreaming", { value: false });
      if (abortAfterYield) abort();
    } else {
      if (id === "c" && holdRecipient) await releaseRecipient.promise;
      const firstC = id === "c" && starts.filter(target => target === "c").length === 1;
      await speakAndYield(cycle && firstC ? "C 回交 A" : `${id} 开始后交回搭档，请确认是否继续。`, cycle && firstC ? "A" : "user");
    }
    return { text: "done" };
  };

  const scriptedInvoke = boundary._invokeInternal;
  boundary._invokeInternal = async (id, text, options) => {
    try { return await scriptedInvoke(id, text, options); }
    finally { boundary.activeSessions.delete(`${id}:${options?.currentInvokeId}`); }
  };

  const chain = engine.executeChain({
    conversationId: "conv", userMessageContent: "同一条链", senderId: senderId ?? (abortBeforeYield || abortAfterYield || noYield || ordinaryFailure || restricted ? "p4" : "user"),
    initialTargets: ["a"], triggerMessageId: trigger.id, triggerSenderType: scenario.userOrigin ? "user" : "system", requiredExecutionMachineIds: ["original-machine"],
    invokeFn: async (params) => {
      const result = await invoker.invokeConversation({
        ...params,
        onYieldCommitted: omitPublisher ? undefined : (entryId, invokeId) => {
          params.onYieldCommitted(entryId, invokeId);
          if (duplicateNotice) params.onYieldCommitted(entryId, invokeId);
        },
        onSSEEvent: (event) => {
          if (params.otterId === "a") sourceEvents.push(event);
          recordPresentedEnd(event, presentedEnds);
          if (event.event === "invoke.end" || event.event === "entry.failed") terminalEvents.push(event.event);
          if (!displayFailure) return;
          if (event.event === "invoke.start" && event.data.otterId === "c") {
            recipientStartDisplayFailures++;
            throw new Error("SSE collector unavailable at recipient start");
          }
          if (event.event === "entry.yield") {
            displayFailures++;
            throw new Error("SSE unavailable");
          }
        },
      });
      if (params.otterId === "a") {
        senderFinished.resolve();
        if (rejectAfterCommit) throw new Error("sender rejected after committing handoffs");
      }
      return result;
    },
  }).finally(() => { chainSettled = true; });
  try {
    if (omitPublisher) await expect(chain).rejects.toThrow("missing its committed-yield publisher");
    else if (!drain) await chain;
    else await Promise.race([firstYield.promise, chain.then(() => { throw new Error("A 未执行到第一次交棒"); })]);
    const committedBeforeRelease = await repos.entry.getEntries("conv", { entryType: "yield" });
    // Give independently dispatched work a turn before opening the old queue gate.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const sender = committedBeforeRelease.find(e => e.senderName === "A" && !e.invokeId?.startsWith("historical-a-"));
    const snapshot = {
      sourceEvents, beforeRelease: [...sourceEvents],
      runningSender: sender?.invokeId ? await repos.invoke.getInvokeById(sender.invokeId) : null,
      prematureEnds: (await repos.entry.getEntries("conv", { entryType: "invoke_end" })).filter(e => e.invokeId === sender?.invokeId),
      startsBeforeRelease: [...starts],
      targetsBeforeRelease: committedBeforeRelease.map((entry) => entry.yieldTargets),
      oldWorkPending: factory.isRunning("a") && queue.length === 1,
      peerReturnedBeforeRelease: (await repos.entry.getEntries("conv", { entryType: "yield" })).some(e => e.senderName === "C" && e.yieldTargets?.includes("a")),
    };
    release.resolve();
    let recipientStillPending = false;
    if (holdRecipient) {
      await Promise.race([senderFinished.promise, chain]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      recipientStillPending = !chainSettled && starts.includes("c");
      releaseRecipient.resolve();
    }
    if (!omitPublisher) await chain;
    const speaks = await repos.entry.getEntries("conv", { entryType: "speak" });
    const invokes = await repos.invoke.getInvokes("conv", { limit: 30 });
    const entries = await repos.entry.getEntries("conv", { entryType: "yield" });
    const sourceInvoke = invokes.filter(row => row.otterId === "a" && row.id !== OTHER_INVOKE_ID).at(-1);
    const sourceYields = entries.filter(entry => entry.senderName === "A" && !entry.invokeId?.startsWith("historical-a-")).reverse();
    const sourceEnds = (await repos.entry.getEntries("conv", { entryType: "invoke_end" })).filter(entry => entry.invokeId === sourceInvoke?.id);
    const reviewRounds = workId ? (await repos.workLedger.getWorkById(workId))?.reviewRounds : [];
    const guardEvents = await repos.healingEvent.findByConversation("conv");
    return {
      ...snapshot, abortCalls: abortSession.mock.calls.length, guardEvents, starts, results, sourceInvoke, sourceYields, invokes, reviewRounds, trigger: trigger.id, displayFailures, epochs, profiles, delegated, recipientStillPending, recipientStartDisplayFailures,
      httpStatuses, terminalEvents, presentedEnds, sourceEnds, matters: await repos.matter.findByConversation("conv"), sourceTargets: sourceYields.map(entry => entry.yieldTargets), speaks: speaks.map(entry => entry.body),
    };
  } finally {
    release.resolve();
    releaseRecipient.resolve();
    await chain.catch(() => undefined);
    boundary.pool.stop();
    db.close();
  }
}

describe("已提交交棒与旧队列排空独立", () => {
  it("第一棒已落账且旧任务尚未释放时，C 实际开始", async () => {
    const result = await runDrainScenario();
    expect(result.runningSender).toMatchObject({ status: "running", endedAt: null, talkingStonePassedTo: ["c"] });
    expect(result.prematureEnds).toEqual([]);
    expect(result.beforeRelease.map(e => e.event)).not.toContain("invoke.end");
    expect(result.beforeRelease.find(e => e.event === "entry.yield")?.data).not.toHaveProperty("invokeEndEntryId");
    expect(result.targetsBeforeRelease).toContainEqual(["c"]);
    expect(result.oldWorkPending).toBe(true);
    expect(result.startsBeforeRelease).toEqual(["a", "c"]);
  });

  it("旧任务确实完成并发出第二棒，两条已落账交棒各实际派发一次", async () => {
    const result = await runDrainScenario();
    expect(result.speaks).toContain("已接纳的旧任务");
    expect(result.sourceTargets).toEqual([["c"], ["p4"]]);
    expect(result.results.filter(({ id }) => id === "a")).toEqual([{ id: "a", error: false }, { id: "a", error: false }]);
    expect([...result.starts].sort()).toEqual(["a", "c", "p4"]);
  });
});

it("交棒后有尾随发言，停手不再要求第二棒，真实结束只发布一次", async () => {
  const result = await runDrainScenario({ closeQueuedTurn: true, tailSpeak: true });
  expect(result.starts).toEqual(["a", "c"]);
  expect(result.sourceTargets).toEqual([["c"]]);
  expect(result.speaks).toContain("已接纳的旧任务");
  expect(result.sourceInvoke).toMatchObject({ status: "completed", endedAt: expect.any(String) });
  expect(result.sourceEnds).toHaveLength(1);
  const [end] = result.sourceEnds;
  expect(result.sourceEvents.filter(e => e.event === "invoke.end").map(e => e.data)).toEqual([
    expect.objectContaining({ status: "completed", invokeEndEntryId: end!.id, endBody: end!.body }),
  ]);
  expect(result.sourceEvents.filter(e => e.event === "turn.complete")).toHaveLength(1);
  expect(result.sourceEvents.map(e => e.event)).not.toContain("entry.retry");
});

it("已接纳旧任务仅收尾：同一 invoke 保存首棒，接棒方不被重复唤醒", async () => {
  const result = await runDrainScenario({ closeQueuedTurn: true });
  expect(result.oldWorkPending).toBe(true);
  expect(result.startsBeforeRelease).toEqual(["a", "c"]);
  expect(result.starts).toEqual(["a", "c"]);
  // 收尾已并入普通交回：同一 invoke 先派工给 c，再交回搭档
  expect(result.sourceTargets).toEqual([["c"], ["user"]]);
  expect(result.sourceInvoke).toMatchObject({ status: "completed" });
  // 收尾也落一棒：终态只保留最后一个目标，旧首棒不被重复唤醒
  expect(result.sourceInvoke?.talkingStonePassedTo).toHaveLength(1);
  expect(result.speaks).toContain("已接纳的旧任务");
  expect(result.sourceEnds).toHaveLength(1);
});

it.each([
  { closeRace: "abort-before-commit", status: "aborted" },
  { closeRace: "abort-after-commit", status: "aborted", httpStatuses: [202] },
  { closeRace: "host-abort-delay", status: "aborted" },
  { closeRace: "http-abort-continuation", status: "aborted", httpStatuses: [409, 202] },
  { closeRace: "failure-before-close", status: "failed" },
] as const)("复用同一 invoke 的 $closeRace 只记录一个续轮终态", async ({ closeRace, status, httpStatuses = [] }) => {
  const result = await runDrainScenario({ closeQueuedTurn: true, closeRace });
  expect(result.starts).toEqual(["a", "c"]);
  // 首棒必是 c；收尾那一棒只有在成功提交后才有（中止/失败场景不落）
  expect(result.sourceTargets[0]).toEqual(["c"]);
  expect(result.sourceTargets.length === 1 || result.sourceTargets[1]?.[0] === "user").toBe(true);
  expect(result.httpStatuses).toEqual(httpStatuses);
  expect(result.sourceInvoke).toMatchObject({ status });
  expect(result.sourceInvoke?.talkingStonePassedTo).toHaveLength(1);
  expect(result.sourceEnds).toHaveLength(1);
  const terminal = result.sourceEnds[0]!;
  expect(terminal.metadata?.invokeStatus ?? "completed").toBe(status);
  expect(result.presentedEnds.filter(e => e.id === terminal.id)).toEqual([{ id: terminal.id, status }]);
  expect(result.presentedEnds.filter(e => result.sourceEnds.some(end => end.id === e.id))).toHaveLength(1);
});

it("真实 HTTP 中断运行中的 invoke，终态与展示同源", async () => {
  const result = await runDrainScenario({ closeRace: "http-abort-running" });
  expect(result.httpStatuses).toEqual([202]);
  expect(result.sourceInvoke?.status).toBe("aborted");
  const [end] = result.sourceEnds;
  expect(result.sourceEnds).toHaveLength(1);
  expect(result.presentedEnds).toEqual([{ id: end!.id, status: "aborted" }]);
});

it("成功终态写入失败不重派、不发假终态，保留已提交的交棒", async () => {
  const result = await runDrainScenario({ rejectTerminalInsert: true });
  expect(result.starts).toEqual(["a", "c", "p4"]);
  expect(result.sourceTargets).toEqual([["c"], ["p4"]]);
  expect(result.sourceInvoke).toMatchObject({ status: "running", endedAt: null });
  expect(result.sourceEnds).toEqual([]);
  expect(result.terminalEvents).toEqual([]);
});

it.each([
  { abortBeforeYield: true },
  { ordinaryFailure: true },
  { noYield: true },
])("SQLite 拒绝异常结束条目时，不发 SSE 假终态 (%j)", async (scenario) => {
  const result = await runDrainScenario({ ...scenario, rejectTerminalInsert: true });
  expect(result.sourceInvoke?.status).toBe("running");
  expect(result.sourceEnds).toEqual([]);
  expect(result.terminalEvents).toEqual([]);
});

it.each([
  ["host-first", "aborted"], ["aborted-first", "aborted"], ["failed-first", "failed"],
  ["rollback", "failed"], ["l2-host-first", "aborted"],
] as const)("有目标交棒未提交：%s 不派发、不留下假成功", async (routedRace, status) => {
  const result = await runDrainScenario({ routedRace });
  expect(result.starts).toEqual(["a"]);
  expect(result.sourceTargets).toEqual([]);
  expect(result.matters).toEqual([]);
  expect(result.results).toEqual([{ id: "a", error: true }]);
  expect(result.sourceInvoke?.status).toBe(status);
  expect(result.sourceInvoke?.metadata).not.toHaveProperty("yieldAssignmentRole");
  expect(result.sourceInvoke?.talkingStonePassedTo ?? []).not.toContain("c");
  expect(result.sourceEnds.map(e => e.metadata?.invokeStatus)).toEqual([status]);
  expect(result.presentedEnds.every(end => end.status !== "completed")).toBe(true);
});

it("真实 L2 交棒后运行中取消：保留目标和事项，终态仅一次中断", async () => {
  const result = await runDrainScenario({ routedRace: "l2-after-commit" });
  expect(result.starts).toEqual(["a"]);
  expect(result.sourceTargets).toEqual([["user"]]);
  expect(result.matters).toHaveLength(1);
  expect(result.matters[0]).toMatchObject({ state: "WAITING_PARTNER" });
  expect(result.sourceInvoke?.status).toBe("aborted");
  const [end] = result.sourceEnds;
  expect(result.sourceEnds).toHaveLength(1);
  expect(result.presentedEnds).toEqual([{ id: end!.id, status: "aborted" }]);
});

it("同一发言只提交一棒，新发言可复用同一 invoke 继续派", async () => {
  const result = await runDrainScenario({ routedRace: "duplicate" });
  expect(result.sourceTargets).toEqual([["c"], ["p4"]]);
  expect(result.starts).toEqual(["a", "c", "p4"]);
  expect(result.sourceEnds).toHaveLength(1);
  expect(result.results.filter(r => r.id === "a").map(r => r.error)).toEqual([false, true, false]);
});

it("第五次自投只停止新自续；旧执行不被取消，仍完成已接纳工作并交给另一位", async () => {
  const result = await runDrainScenario({ atSelfYieldLimit: true });
  expect(result.oldWorkPending).toBe(true);
  expect(result.abortCalls).toBe(0);
  expect(result.speaks).toContain("已接纳的旧任务");
  expect(result.sourceTargets).toEqual([["a"], ["p4"]]);
  expect(result.starts).toEqual(["a", "p4"]);
  expect(result.guardEvents).toEqual([expect.objectContaining({
    messageId: result.sourceYields[0]!.invokeId,
    context: expect.objectContaining({ selfYieldCount: 5, yieldEntryId: result.sourceYields[0]!.id }),
  })]);
});

// Baseline contract probe for the scheduler rollback path with an active otter task owner.
it("旧契约探针：无 yield 的取消也会实际唤醒在场的任务属主", async () => {
  const result = await runDrainScenario({ abortBeforeYield: true });
  expect(result.sourceInvoke?.status).toBe("aborted");
  expect(result.sourceTargets).toEqual([]);
  expect(result.sourceInvoke?.talkingStonePassedTo).toEqual(["p4"]);
  expect(result.starts).toEqual(["a", "p4"]);
  expect(result.speaks).toContain("p4 开始后交回搭档，请确认是否继续。");
});


it("无 yield 重试耗尽只回传给真实属主一次，且不继承 reviewer", async () => {
  const result = await runDrainScenario({ noYield: true });
  expect(result.sourceInvoke?.status).toBe("failed");
  expect(result.sourceTargets).toEqual([]);
  expect(result.starts).toEqual(["a", "a", "p4"]);
  expect(result.invokes.find(row => row.otterId === "p4")?.metadata?.assignmentRole).toBeUndefined();
});

it.each([
  { abortAfterYield: "C", expected: ["a", "c"] },
  { abortAfterYield: "user", expected: ["a"] },
] as const)("已交给 $abortAfterYield 后取消不再额外唤醒属主", async ({ abortAfterYield, expected }) => {
  const result = await runDrainScenario({ abortAfterYield });
  expect(result.sourceInvoke?.status).toBe("aborted");
  expect(result.sourceTargets).toEqual([[abortAfterYield.toLowerCase()]]);
  expect(result.speaks).not.toContain("已接纳的旧任务");
  expect(result.starts).toEqual(expected);
});

it.each(["user", "system", "not-in-conversation"])("发前取消不会派给 %s", async (senderId) => {
  const result = await runDrainScenario({ abortBeforeYield: true, senderId });
  expect(result.sourceInvoke?.status).toBe("aborted");
  expect(result.sourceTargets).toEqual([]);
  expect(result.starts).toEqual(["a"]);
});

it("用户消息携带与活跃海獭相同的 sender 字符串，也不会收到失败回传", async () => {
  const result = await runDrainScenario({ abortBeforeYield: true, senderId: "p4", userOrigin: true });
  expect(result.sourceInvoke?.status).toBe("aborted");
  expect(result.starts).toEqual(["a"]);
});

it("受限对话档由对话本身触发：不委托普通池、不向属主失败回传，也不能交棒给海獭", async () => {
  const result = await runDrainScenario({ restricted: true });
  expect(result.profiles).toEqual(["restricted"]);
  expect(result.delegated).toEqual([]);
  expect(result.sourceInvoke?.status).toBe("aborted");
  expect(result.results).toEqual([{ id: "a", error: true }]);
  expect(result.sourceTargets).toEqual([]);
  expect(result.starts).toEqual(["a"]);
});

it("普通失败不回传，链式包装器漏接也不运行模型", async () => {
  const failure = await runDrainScenario({ ordinaryFailure: true });
  expect(failure.sourceInvoke?.status).toBe("failed");
  expect(failure.starts).toEqual(["a"]);
  const droppedPublisher = await runDrainScenario({ omitPublisher: true });
  expect(droppedPublisher.invokes).toEqual([]);
  expect(droppedPublisher.starts).toEqual([]);
});

it("C 回交 A 时不抢锁、不塞入旧队列；A 排空后重新拿锁接棒", async () => {
  const result = await runDrainScenario({ cycle: true });
  expect(result.peerReturnedBeforeRelease).toBe(true);
  expect(result.startsBeforeRelease).toEqual(["a", "c"]);
  expect(result.oldWorkPending).toBe(true);
  expect(result.delegated).toEqual([]);
  expect(result.starts.filter(id => id === "a")).toHaveLength(2);
  expect(new Set(result.epochs).size).toBe(4);
  expect(result.speaks).toContain("已接纳的旧任务");
  expect(result.speaks).toContain("a 开始后交回搭档，请确认是否继续。");
});

it("展示抛错不撤销提交：重复通知不重派，不同条目即使同目标也各起一次", async () => {
  const result = await runDrainScenario({ duplicateNotice: true, displayFailure: true, sameTarget: true, reviewer: true });
  expect(result.sourceTargets).toEqual([["c"], ["c"]]);
  expect(result.startsBeforeRelease).toEqual(["a", "c"]);
  expect(result.starts).toEqual(["a", "c", "c"]);
  expect(result.displayFailures).toBe(4);
  expect(result.recipientStartDisplayFailures).toBe(2);
  expect(result.results.every(({ error }) => !error)).toBe(true);
  const targets = result.invokes.filter(row => row.otterId === "c").reverse();
  expect(targets.map(row => row.triggerEntryId)).toEqual([result.trigger, result.trigger]);
  expect(targets.map(row => row.metadata?.yieldEntryId)).toEqual(result.sourceYields.map(entry => entry.id));
  expect(targets.map(row => row.metadata?.assignmentRole)).toEqual(["reviewer", undefined]);
  expect(targets.map(row => row.metadata?.requiredExecutionMachineIds)).toEqual([["original-machine"], ["original-machine"]]);
  expect(new Set(result.invokes.map(row => row.metadata?.traceId)).size).toBe(1);
  expect(result.reviewRounds?.map(row => [row.reviewerOtterId, row.completedInvokeId])).toEqual([["c", targets[0]!.id]]);
});


it("发送者提交后以 rejected 结算也不撤销接棒，链等待接棒者实际结算", async () => {
  const result = await runDrainScenario({ holdRecipient: true, rejectAfterCommit: true });
  expect(result.startsBeforeRelease).toEqual(["a", "c"]);
  expect(result.recipientStillPending).toBe(true);
  expect(result.speaks).toContain("c 开始后交回搭档，请确认是否继续。");
  expect([...result.starts].sort()).toEqual(["a", "c", "p4"]);
});


const liveYieldScenarios = ["queue", "interrupt", "bookkeeping", "idle-before-admit", "throw-before-write", "throw-after-write", "explicit-machine", "direct-holder", "legacy-unanchored", "bound-direct-holder"] as const;

function expectedOwnerStarts(scenario: typeof liveYieldScenarios[number]): number {
  if (scenario === "explicit-machine") return 2;
  if (scenario === "idle-before-admit" || scenario === "bound-direct-holder") return 3;
  return 1;
}

function expectLiveYieldAdmissions(scenario: typeof liveYieldScenarios[number], admits: Array<{ mode: string; state: string; holder?: string }>, ownerId: string) {
  if (scenario === "explicit-machine") { expect(admits).toEqual([]); return; }
  expect(admits.map(a => a.mode)).toEqual([scenario === "interrupt" ? "interrupt" : "queue", "queue"]);
  if (scenario === "idle-before-admit" || scenario === "bound-direct-holder") {
    expect(admits.map(a => a.state)).toEqual(["not-accepted", "not-accepted"]);
    return;
  }
  expect(admits.map(a => a.state)).toEqual([scenario === "throw-before-write" ? "unknown" : "accepted", "accepted"]);
  expect(admits.map(a => a.holder)).toEqual([ownerId, ownerId]);
}

async function startFixtureDirectHolder(scenario: typeof liveYieldScenarios[number], invoker: AgentInvoker, entered: Promise<void>, machine: string) {
  if (scenario !== "direct-holder" && scenario !== "bound-direct-holder") return {};
  const directHolder = runWithTrace({ traceId: "fixture-direct-holder", source: "direct" }, () => invoker.invokeConversation({
    conversationId: "conv", otterId: "a", userMessageContent: "独立直连原任务", senderId: "user", onYieldCommitted: () => {},
    ...(scenario === "bound-direct-holder" && { requiredExecutionMachineIds: [machine] }),
  }));
  await entered;
  return { directHolder };
}

async function verifyActualSteerEntryPoints(factory: PiSessionFactory, input: Parameters<PiSessionFactory["admitCommittedYield"]>[0]) {
  expect(await factory.admitCommittedYield({ ...input, conversationId: "other-conversation" })).toEqual({ state: "not-accepted" });
  const steer = vi.spyOn(DurableSession.prototype, "steer");
  try {
    steer.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    await expect(factory.steerSession(input.otterId, "探测外会话权限", { wakeWaitInConversationId: "other-conversation" })).resolves.toBe(true);
    await expect(factory.steerSession(input.otterId, "探测同会话权限", { wakeWaitInConversationId: input.conversationId })).resolves.toBe(true);
    expect(steer.mock.calls.map(([text, , options]) => ({ text, wakeWait: options?.wakeWait }))).toEqual([
      { text: "探测外会话权限", wakeWait: false },
      { text: "探测同会话权限", wakeWait: true },
    ]);
    const result = await factory.admitCommittedYield(input);
    return result;
  } finally {
    steer.mockRestore();
  }
}

function recordOwnerAttribution(targetId: string, yieldEntryId: string | undefined, attributions: Array<string | undefined>) {
  if (targetId === "a") attributions.push(yieldEntryId);
}

async function checkConsumedReplyOrigins(scenario: typeof liveYieldScenarios[number], repo: ReturnType<typeof initRepositories>["entry"], reports: string[], speaks: Awaited<ReturnType<typeof repo.getEntries>>, selected: Map<string, string>) {
  if (scenario !== "queue" && scenario !== "interrupt") return;
  const source = await repo.getEntries("conv", { entryType: "speak" });
  for (const report of reports) {
    const original = source.find(row => row.body === report);
    const answer = speaks.find(row => row.body === `已处理 ${report}`);
    expect(answer).toBeDefined();
    if (scenario === "interrupt" && !selected.has(report)) {
      expect(answer?.replyOrigin).toBeUndefined();
    } else {
      expect(answer?.replyOrigin).toEqual({ entryId: original?.id, kind: "handoff" });
    }
  }
  if (scenario === "interrupt") expect(selected.size).toBeGreaterThan(0);
}

it.each(liveYieldScenarios)("真实 SQLite SDK：同链两条错峰回执 (%s)", async scenario => {
  const dir = await mkdtemp(join(tmpdir(), "otter-live-yield-"));
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const { now } = seedParticipants(db, { closeQueuedTurn: true });
  db.prepare("INSERT INTO otters(id,name,type,status,created_at) VALUES ('barrier','Barrier','small','active',?)").run(now);
  db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status,created_at) VALUES ('p-barrier','conv','barrier','active',?)").run(now);
  for (const id of ["a", "c", "p4"]) db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,'active',?)").run(`gen-${id}`, id, now);
  const entered = gate(), release = gate(), idle = gate(), settle = gate(), p4Entered = gate();
  const workerSettled = [gate(), gate()];
  const mode = scenario === "interrupt" || scenario === "explicit-machine" ? "interrupt" : "queue";
  const machine = "test-node";
  const reports = ["回执-甲-原始内容", "回执-乙-原始内容"];
  const received: string[] = [];
  const selected = new Map<string, string>();
  const owner = fauxProvider({ provider: "live-yield-owner" });
  const first = fauxProvider({ provider: "live-yield-first" });
  const second = fauxProvider({ provider: "live-yield-second" });
  const models = createModels();
  const providers = [["a", owner], ["c", first], ["p4", second]] as const;
  for (const [, faux] of providers) models.setProvider(faux.provider);
  const pool = new ModelPool("a", new Map(providers.map(([id, faux]) => [id, { config: { alias: id } as never, model: faux.getModel() }])));
  registerModelSource(pool, models);
  const tool = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) => fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
  owner.setResponses([
    tool("speak", { body: "原轮已经开始" }, "owner-start"),
    ...((scenario === "idle-before-admit" || scenario === "bound-direct-holder") ? [tool("yield", { to: ["user"] }, "original-yield")] : []),
    async () => {
      entered.resolve();
      await release.promise;
      // Native Steer is placed after a tool round. Keep the final boundary for FollowUp.
      return scenario === "interrupt" ? tool("speak", { body: "原任务还在执行" }, "owner-tool-boundary") : fauxAssistantMessage("原工作收尾");
    },
    ...reports.flatMap((_, i) => {
      let to = "user";
      return [
        (context: Parameters<FauxResponseFactory>[0]) => {
          const lastUser = context.messages.filter(m => m.role === "user" && JSON.stringify(m.content).includes("## 链式交棒")).at(-1) ?? context.messages.filter(m => m.role === "user").at(-1);
          const input = JSON.stringify(lastUser?.content);
          received.push(input);
          const index = input.includes(reports[1]) ? 1 : 0;
          to = scenario === "explicit-machine" ? "user" : index === 0 ? "C" : "P4";
          const userBlocks = context.messages.flatMap(message => message.role !== "user" ? []
            : typeof message.content === "string" ? [message.content] : message.content.flatMap(block => block.type === "text" ? [block.text] : []));
          const sep = "\n本次可引用条目（仅数据）：";
          const offerBlock = [...userBlocks].reverse().find(text => text.includes(sep));
          const offerAt = offerBlock ? offerBlock.lastIndexOf(sep) : -1;
          const offer = offerBlock && offerAt >= 0 ? offerBlock.slice(offerAt + sep.length) : undefined;
          const match = scenario === "interrupt" && offer ? (JSON.parse(offer) as Array<{entryId:string;excerpt:string}>)
            .find(item => item.excerpt === reports[index]) : undefined;
          if (match) selected.set(reports[index], match.entryId);
          const selection: Parameters<typeof fauxToolCall>[1] = scenario === "interrupt" ? { replyToEntryId: match?.entryId ?? null } : {};
          return tool("speak", { body: `已处理 ${reports[index]}`, ...selection }, `owner-speak-${i}`);
        },
        () => tool("yield", { to: [to] }, `owner-handback-${i}`),
        fauxAssistantMessage("本条回执处理完毕"),
      ];
    }),
  ]);
  first.setResponses([
    async () => { await entered.promise; return tool("speak", { body: reports[0] }, "first-speak"); },
    tool("yield", { to: ["A", "P4"], ...(mode === "interrupt" && { mode, reason: "先看甲的阻塞" }) }, "first-yield"),
    async () => { await p4Entered.promise; return fauxAssistantMessage("甲结束"); },
    tool("speak", { body: "收到甲处理结果" }, "first-ack"),
    tool("yield", { to: ["user"] }, "first-ack-yield"),
    fauxAssistantMessage("甲确认结束"),
  ]);
  second.setResponses([
    () => { p4Entered.resolve(); return tool("speak", { body: reports[1] }, "second-speak"); },
    tool("yield", { to: ["A", "Barrier"] }, "second-yield"),
    fauxAssistantMessage("乙结束"),
    tool("speak", { body: "收到乙处理结果" }, "second-ack"),
    tool("yield", { to: ["user"] }, "second-ack-yield"),
    fauxAssistantMessage("乙确认结束"),
  ]);
  const sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  const queryOtter = new QueryOtter(repos.otter);
  const client = buildOtterToolClient({ sendEntry, queryOtter, manageParticipant: new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke }) } as UseCases);
  const factory = new PiSessionFactory({
    executionMachines: createTestExecutionMachineRegistry(inlineNodeMachine(machine)), db, sessionDir: join(dir, "sessions"),
    otterToolClient: client, model: owner.getModel(), modelPool: pool, createTools,
    otterConfigProvider: new SqliteOtterConfigProvider(db), otterRepo: repos.otter,
    healingRepo: repos.healingEvent,
    dataDir: dir, identityPromptDir: join(process.cwd(), "prompts", "identity"), promptAssetRoot: process.cwd(),
  }, logger);
  const originalPrompt = DurableSession.prototype.prompt;
  const originalAdmission = DurableSession.prototype.admitLegacyTeamInput;
  let heldIdle = false;
  const admissionExceptions: string[] = [];
  vi.spyOn(DurableSession.prototype, "prompt").mockImplementation(async function (this: DurableSession, ...args) {
    const result = await originalPrompt.apply(this, args);
    if (scenario === "idle-before-admit" && this.model.provider === owner.getModel().provider && !heldIdle) {
      heldIdle = true;
      idle.resolve();
      await settle.promise;
    }
    return result;
  });
  vi.spyOn(DurableSession.prototype, "admitLegacyTeamInput").mockImplementation(async function (this: DurableSession, ...args) {
    if (args[0].text.includes(reports[0]) && scenario === "throw-before-write") throw new Error("fixture: admission outcome unavailable");
    const result = await originalAdmission.apply(this, args).catch((error: Error) => {
      admissionExceptions.push(error.name);
      throw error;
    });
    if (args[0].text.includes(reports[0]) && scenario === "throw-after-write") throw new Error("fixture: admission outcome unavailable");
    return result;
  });
  const acceptanceLogs: unknown[] = [];
  logger.info = (message, context) => {
    if (message !== "Committed yield admitted") return;
    acceptanceLogs.push(context);
    if (scenario === "bookkeeping") throw new Error("fixture: admission info logger unavailable");
  };
  try {
    await factory.warmup();
    for (const [id] of providers) await factory.create(id, { systemPrompt: id, modelAlias: id, context: { otterType: id === "a" ? "big" : "small" } });
    const invoker = new AgentInvoker(
      factory, new QueryMessage(repos.conversation, repos.entry),
      { getActiveSession: async () => null } as unknown as ManageSession, queryOtter, logger,
      undefined, undefined, undefined, undefined, undefined, repos.conversation, undefined, undefined,
      undefined, undefined, undefined, sendEntry, repos.invoke,
    );
    const admissions: Array<{ mode: string; state: string; holder?: string }> = [];
    const engine = new DispatchChainEngine({
      conversationRepo: repos.conversation, queryOtter, logger, entryRepo: repos.entry, invokeRepo: repos.invoke,
      isRunning: (id, conversationId) => factory.isRunning(id, conversationId),
      followUp: (id, text, options) => factory.followUp(id, text, { delegated: true, delegatedOptions: options }),
      systemEntryRepo: sendEntry,
      admitCommittedYield: async input => {
        if (input.otterId !== "a") return factory.admitCommittedYield(input);
        if (scenario === "idle-before-admit") { release.resolve(); await idle.promise; }
        const result = input.mode === "interrupt" ? await verifyActualSteerEntryPoints(factory, input) : await factory.admitCommittedYield(input);
        admissions.push({ mode: input.mode, state: result.state, holder: "holderInvokeId" in result ? result.holderInvokeId : undefined });
        return result;
      },
    });
    const workerStarts = { c: 0, p4: 0 };
    const ownerAttributions: Array<string | undefined> = [];
    const { directHolder } = await startFixtureDirectHolder(scenario, invoker, entered.promise, machine);
    await engine.executeChain({
      conversationId: "conv", userMessageContent: "开始真实交棒", senderId: "user", initialTargets: directHolder ? ["c"] : ["a", "c"],
      ...(scenario === "explicit-machine" && { requiredExecutionMachineIds: [machine] }),
      invokeFn: params => {
        // Both committed return routes were processed before this independent target starts.
        if (params.otterId === "barrier") {
          return Promise.all(workerSettled.map(gate => gate.promise)).then(() => {
            release.resolve(); settle.resolve(); return { messageId: "barrier" };
          });
        }
        recordOwnerAttribution(params.otterId, params.yieldEntryId, ownerAttributions);
        const worker = params.otterId === "c" ? 0 : params.otterId === "p4" ? 1 : undefined;
        const first = worker === 0 ? ++workerStarts.c === 1 : worker === 1 ? ++workerStarts.p4 === 1 : false;
        return invoker.invokeConversation({ ...params, onYieldCommitted: (yieldEntryId, invokeId, speechId) => {
          if (scenario === "legacy-unanchored") {
            db.prepare("UPDATE entries SET metadata = json_remove(metadata, '$.yieldSpeakEntryId') WHERE id = ?").run(yieldEntryId);
            speechId = undefined;
          }
          params.onYieldCommitted(yieldEntryId, invokeId, speechId);
          if (params.otterId === "c") params.onYieldCommitted(yieldEntryId, invokeId, speechId);
        } }).finally(() => { if (worker !== undefined && first) workerSettled[worker].resolve(); });
      },
    });
    await directHolder;
    const invokes = db.prepare("SELECT id FROM invokes WHERE otter_id='a' ORDER BY rowid").all() as Array<{ id: string }>;
    expect(invokes).toHaveLength(expectedOwnerStarts(scenario));
    const yields = await repos.entry.getEntries("conv", { entryType: "yield" });
    expectLiveYieldAdmissions(scenario, admissions, invokes[0].id);
    if (scenario === "explicit-machine") {
      const latest = [...yields].filter(row => row.yieldTargets?.includes("a")).sort((a, b) => b.sequenceNum! - a.sequenceNum!)[0];
      expect(ownerAttributions).toEqual([undefined, latest.id]);
      return;
    }
    expect(admissionExceptions).toEqual(scenario === "idle-before-admit" ? ["ConversationIdle", "ConversationIdle"] : []);
    const seenReports = scenario === "throw-before-write" ? reports.slice(1) : reports;
    expect(received).toHaveLength(seenReports.length);
    for (const [i, report] of seenReports.entries()) {
      expect(received[i]).toContain(report);
      expect(received[i]).not.toContain(reports.find(candidate => candidate !== report));
      // 投递文本只带归因与原话引用，不含「speak 结果再 yield 交还」命令——命令式交还把回传当成新派工，形成自续环
      expect(received[i]).not.toContain("yield 交还");
    }
    if (scenario === "interrupt") expect(received[0]).toContain("打断理由：先看甲的阻塞");
    const ownerYields = yields.filter(row => invokes.some(invoke => row.invokeId === invoke.id) && (expectedOwnerStarts(scenario) === 1 || row.invokeId !== invokes[0].id));
    const speaks = (await repos.entry.getEntries("conv", { entryType: "speak" })).filter(row => invokes.some(invoke => row.invokeId === invoke.id));
    expect(speaks.map(row => row.body)).toEqual(expect.arrayContaining(seenReports.map(report => `已处理 ${report}`)));
    await checkConsumedReplyOrigins(scenario, repos.entry, reports, speaks, selected);
    expect(ownerYields.map(row => row.yieldTargets)).toEqual(expect.arrayContaining(seenReports.map(report => [report === reports[0] ? "c" : "p4"])));
    expect(ownerYields).toHaveLength(seenReports.length);
    if (scenario === "throw-before-write") {
      const sender = db.prepare("SELECT id FROM invokes WHERE otter_id='c' ORDER BY rowid").get() as { id: string };
      const sourceYield = yields.find(row => row.invokeId === sender.id && row.yieldTargets?.includes("a"));
      const notices = await repos.entry.getEntries("conv", { entryType: "system" });
      expect(notices.filter(row => row.body?.includes("接纳状态不明")).map(row => row.body)).toEqual([
        expect.stringContaining(`${sourceYield!.id}）接纳状态不明，接收运行：${invokes[0].id}`),
      ]);
    }
    if (["queue", "interrupt", "bookkeeping"].includes(scenario)) {
      const returns = yields.filter(row => row.yieldTargets?.includes("a")).sort((a, b) => a.sequenceNum! - b.sequenceNum!);
      expect(returns).toHaveLength(2);
      expect(acceptanceLogs).toEqual(returns.map((row, i) => ({
        conversationId: "conv", otterId: "a", yieldEntryId: row.id, holderInvokeId: invokes[0].id,
        mode: i === 0 && scenario === "interrupt" ? "interrupt" : "queue",
      })));
      const healing = await repos.healingEvent.findByConversation("conv");
      expect(healing.filter(event => event.otterId === "a" && event.messageId === invokes[0].id)).toEqual([]);
    }
  } finally {
    release.resolve(); settle.resolve(); p4Entered.resolve();
    vi.restoreAllMocks();
    await factory.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
