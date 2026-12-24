import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai";
import { PiSessionFactory } from "../../../src/frameworks/agent/pi-session-factory";
import { ModelPool } from "../../../src/frameworks/llm/model-pool";
import { registerModelSource } from "../../../src/frameworks/agent/durable-model-runtime";
import { SqliteOtterConfigProvider } from "../../../src/frameworks/db/otter/sqlite-otter-config-provider";
import { AgentInvoker } from "../../../src/interface-adapters/agent-runtime/agent-invoker";
import { createTools } from "../../../src/interface-adapters/agent-runtime/tools/tool-factory";
import { DispatchChainEngine } from "../../../src/usecases/conversation/dispatch-chain-engine";
import { SendEntry } from "../../../src/usecases/conversation/send-entry";
import { QueryMessage } from "../../../src/usecases/conversation/query-message";
import { QueryOtter } from "../../../src/usecases/otter/query-otter";
import { ManageParticipant } from "../../../src/usecases/conversation/manage-participant";
import type { ManageSession } from "../../../src/usecases/otter/manage-session";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { buildOtterToolClient } from "../../../src/bootstrap/clients";
import type { UseCases } from "../../../src/bootstrap/types";
import { createTestExecutionMachineRegistry, inlineNodeMachine } from "../../helpers/execution-machine";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { createBigResponses } from "./yield-teams-big-responder";
import { verifyTeamOutcome } from "./yield-teams-outcome";
import { installTeamObservation } from "./yield-teams-observation";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {}, contextQuality: { sdkOverflowReserveTokens: 50_000 } }) }));
vi.setConfig({ testTimeout: 20_000 });
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

function isPairScenario(scenario: string): boolean {
  return scenario === "busy-pair" || scenario === "unknown" || scenario === "wrong-reply" || scenario === "user-first" || scenario === "wrong-work";
}

const scenarios = (["legacy", "room"] as const).flatMap(mode =>
  (["idle", "idle-reply", "sender-pair", "explicit-end", "mixed-end", "busy-pair", "lost", "unknown", "wrong-reply", "user-first", "wrong-work", "wrong-invoke", "reviewer", "machine", "idle-race"] as const).map(scenario => [mode, scenario] as const));
it.each(scenarios)("%s %s: committed team work reaches the correct invoke", async (mode, scenario) => {
  const dir = await mkdtemp(join(tmpdir(), "otter-yield-parity-"));
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('conv','room','active',?,?)").run(now, now);
  if (mode === "room") db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('conv','room',1)").run();
  for (const [id, name, type] of [["big", "大獭", "big"], ["small", "甲", "small"], ["other", "乙", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,status,created_at) VALUES (?,?,?,'active',?)").run(id, name, type, now);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status,created_at,last_read_seq) VALUES (?, 'conv', ?, 'active', ?, 0)").run(`p-${id}`, id, now);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,'active',?)").run(`generation-${id}`, id, now);
  }
  const bigProvider = fauxProvider({ provider: `parity-${mode}-big` });
  const smallProvider = fauxProvider({ provider: `parity-${mode}-a` });
  const otherProvider = fauxProvider({ provider: `parity-${mode}-b` });
  const tool = (name: string, params: Parameters<typeof fauxToolCall>[1], id: string) =>
    fauxAssistantMessage(fauxToolCall(name, params, { id }), { stopReason: "toolUse" });
  const entered = gate();
  const release = gate();
  const requestBoundary = gate();
  const releasePrompt = gate();
  const busy = !(["idle", "idle-reply", "sender-pair", "wrong-invoke", "explicit-end", "mixed-end"] as string[]).includes(scenario);
  const pair = isPairScenario(scenario);
  let triggerForeignId: string;
  const tags = ["work-item-alpha-42", "work-item-beta-57"];
  const requests = { big: 0, small: 0, other: 0 };
  const placed: Array<{ tag: string; invoke: string | undefined; request: number }> = [];
  const wrong = { value: false };
  let wrongRecipientRejected = false;
  const modelUserInputs: Array<{ request:number; invoke?: string; tags:string[]; committedBlock:boolean; excerpt?:string }> = [];
  const currentBigInvoke = () => (db.prepare("SELECT id FROM invokes WHERE otter_id='big' ORDER BY rowid DESC LIMIT 1").get() as {id:string} | undefined)?.id;
  const response = (body: string) => fauxAssistantMessage(body);
  bigProvider.setResponses(createBigResponses({
    scenario, tags, busy, pair, requests, placed, modelUserInputs, currentBigInvoke, entered, release,
    foreignId: () => triggerForeignId, wrong,
  }));
  const recipientInputs: Array<{ id: string; text: string }> = [];
  for (const [index, provider] of [smallProvider, otherProvider].entries()) {
    const id = index ? "other" : "small";
    if (scenario === "sender-pair") {
      provider.setResponses([
        context => { ++requests[id];
          const text = context.messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)).join("\n");
          recipientInputs.push({ id, text });
          return tool("speak", { body: `接到${id}` }, `${id}-received`); },
        () => { ++requests[id]; return tool("yield", {to:["user"]}, `${id}-yield`); },
        () => { ++requests[id]; return response("接收方自然结束"); },
      ]);
      continue;
    }
    provider.setResponses([
      async () => { ++requests[id]; if (busy) await entered.promise; return tool("speak", { body: tags[index] }, `${id}-speak`); },
      () => {
        ++requests[id];
        return tool("yield", { to: ["大獭"], ...(index === 1 && { mode: "interrupt", reason: "合成紧急情况" }),
          ...(scenario === "reviewer" && { assignmentRole: "reviewer" }) }, `${id}-yield`);
      },
      () => { ++requests[id]; return response("派工方自然结束"); },
      context => {
        const text = context.messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)).join("\n");
        recipientInputs.push({ id, text });
        return tool("speak", { body: `${id}已收到回执` }, `receipt-speak-${id}`);
      },
      () => tool("yield", { to: ["user"] }, `receipt-yield-${id}`),
      () => response("回执自然结束"),
    ]);
  }
  const models = createModels();
  const modelPool = new ModelPool("big-model", new Map(
    ([["big-model", bigProvider], ["small-model", smallProvider], ["other-model", otherProvider]] as const).map(([alias, provider]) => {
      models.setProvider(provider.provider);
      return [alias, { config: { alias } as never, model: provider.getModel() }];
    }),
  ));
  registerModelSource(modelPool, models);
  const configProvider = new SqliteOtterConfigProvider(db);
  const sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, {
    logger,
  });
  const queryOtter = new QueryOtter(repos.otter);
  const client = buildOtterToolClient({
    sendEntry, queryOtter,
    manageParticipant: new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke }),
  } as UseCases);
  const factory = new PiSessionFactory({
    executionMachines: createTestExecutionMachineRegistry(inlineNodeMachine()), db, sessionDir: join(dir, "sessions"),
    otterToolClient: client, model: bigProvider.getModel(), modelPool, createTools,
    otterConfigProvider: configProvider, otterRepo: repos.otter, healingRepo: repos.healingEvent,
    dataDir: dir, identityPromptDir: join(process.cwd(), "prompts", "identity"), promptAssetRoot: process.cwd(),
  }, logger);
  const { followUp, steer, readBack, legacyAdmission, sdkAdmissions } =
    installTeamObservation(scenario, bigProvider, requestBoundary, releasePrompt);
  try {
    await factory.warmup();
    await factory.create("big", { systemPrompt: "你是大獭", modelAlias: "big-model", context: { otterType: "big" } });
    await factory.create("small", { systemPrompt: "你是甲", modelAlias: "small-model", context: { otterType: "small" } });
    await factory.create("other", { systemPrompt: "你是乙", modelAlias: "other-model", context: { otterType: "small" } });
    const invoker = new AgentInvoker(
      factory, new QueryMessage(repos.conversation, repos.entry),
      { getActiveSession: async () => null } as unknown as ManageSession, queryOtter, logger,
      undefined, undefined, undefined, undefined, undefined, repos.conversation, undefined, undefined,
      undefined, undefined, undefined, sendEntry, repos.invoke,
    );
    const dispositions: Array<{ id: string; mode: string; state: string }> = [];
    const published = new Set<string>();
    const engine = new DispatchChainEngine({
      conversationRepo: repos.conversation, queryOtter, logger, entryRepo: repos.entry, invokeRepo: repos.invoke,
      readCommittedYieldIds: repos.entry.getCommittedYieldIds?.bind(repos.entry),
      isRunning: (id, conversationId) => factory.isRunning(id, conversationId),
      admitCommittedYield: async input => {
        const result = await factory.admitCommittedYield(input);
        dispositions.push({ id: input.yieldEntryId, mode: input.mode, state: result.state });
        return result;
      },
      followUp: (id, text, options) => factory.followUp(id, text, { ...options, delegated: true as const, delegatedOptions: options }),
    });
    // Observe the real router after it processes notices, rather than letting timing decide busy versus idle.
    const routed = engine as unknown as { acceptCommittedRoutes(...args: unknown[]): Promise<void> };
    const accept = routed.acceptCommittedRoutes.bind(engine);
    const routedIds = new Set<string>();
    vi.spyOn(routed, "acceptCommittedRoutes").mockImplementation(async (...args) => {
      const { entryId } = args[1] as { entryId: string };
      const race = scenario === "idle-race" && published.has(entryId);
      if (race) { release.resolve(); await requestBoundary.promise; }
      try { await accept(...args); }
      finally {
        if (race) releasePrompt.resolve();
        if (published.has(entryId)) routedIds.add(entryId);
        if (routedIds.size === (pair ? 2 : 1)) release.resolve();
      }
    });
    const { entry: trigger } = await sendEntry.createSystemEntry({ conversationId: "conv", body: "开始合成验收" });
    const starts: Array<{ id: string; source?: string; reviewer?: string; machine?: string[] }> = [];
    const notifications: Array<{ id: string; forwarded: number }> = [];
    const originalSpeak = sendEntry.createSpeakEntry.bind(sendEntry);
    const bigSpeech = new Set<string>();
    vi.spyOn(sendEntry, "createSpeakEntry").mockImplementation(async input => {
      if (input.otterId === "big" && input.invokeId) bigSpeech.add(input.invokeId);
      return originalSpeak(input);
    });
    if (scenario === "wrong-work") {
      db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('foreign','foreign','active',?,?)").run(now, now);
      triggerForeignId = (await sendEntry.createSystemEntry({conversationId: "foreign", body: "不是此轮工作"})).entry.id;
    }
    await engine.executeChain({
      conversationId: "conv", userMessageContent: "合成输入", senderId: "user",
      initialTargets: busy ? (pair ? ["big", "small", "other"] : ["big", "small"]) : scenario === "sender-pair" || scenario === "explicit-end" || scenario === "mixed-end" ? ["big"] : ["small"],
      ...(scenario === "machine" && { requiredExecutionMachineIds: ["test-node"] }),
      triggerMessageId: trigger.id, triggerSenderType: "user",
      invokeFn: params => {
        starts.push({ id: params.otterId, source: params.yieldEntryId, reviewer: params.assignmentRole, machine: params.requiredExecutionMachineIds });
        return invoker.invokeConversation({ ...params, onYieldCommitted: (id, invoke, speech) => {
          if (params.otterId === "big") return params.onYieldCommitted(id, invoke, speech);
          const forwarded = scenario === "lost" ? 0 : 2;
          notifications.push({ id, forwarded });
          if (forwarded) published.add(id);
          for (let n = 0; n < forwarded; ++n) params.onYieldCommitted(id, invoke, speech);
        } }).finally(() => {
          if (params.otterId !== "big" && (scenario === "lost" || !notifications.length)) release.resolve();
        });
      },
    });
    if (scenario === "wrong-invoke") {
      const source = (await repos.entry.getEntries("conv", {})).find(e => e.entryType === "yield" && e.yieldTargets?.includes("big"));
      expect(source?.id).toBeDefined();
      bigProvider.setResponses([
        () => tool("speak", {body:"这是另一个 invoke 的发言"}, "wrong-invoke-speak"),
        () => tool("yield", {to:["甲"], replyToYield:source!.id}, "wrong-invoke-reply"),
        context => {
          wrongRecipientRejected = JSON.stringify(context.messages.at(-1)).includes("[错误]");
          return tool("yield", {to:["user"]}, "wrong-invoke-user");
        },
        () => response("自然结束"),
      ]);
      const fresh = await sendEntry.createSystemEntry({conversationId: "conv", body:"真正独立的新执行"});
      await engine.executeChain({ conversationId: "conv", userMessageContent:"不是新派工", senderId:"user", initialTargets:["big"],
        triggerMessageId:fresh.entry.id, triggerSenderType:"user", invokeFn: params => invoker.invokeConversation(params) });
    }
    const ordered = (await repos.entry.getEntries("conv", {})).sort((a, b) => a.sequenceNum - b.sequenceNum);
    const committed = ordered.filter(e => e.entryType === "yield" && e.yieldTargets?.includes("big"));
    const bigInvokes = db.prepare("SELECT id, status, metadata FROM invokes WHERE otter_id='big' ORDER BY rowid").all() as Array<{ id: string; status: string; metadata: string }>;
    const receipts = ordered.filter(e => e.entryType === "yield" && e.metadata?.replyToYield);
    const admissions = legacyAdmission.mock.calls.map(([input]) => ({ id: input.yieldEntryId, mode: input.mode }));
    const evidence = { receipts: receipts.map(r => ({ source: r.metadata?.replyToYield, to: r.yieldTargets })), admissions, mode, scenario, committed: committed.map(e => e.id), notifications, dispositions, starts,
      bigInvokes: bigInvokes.map(({id, status}) => ({id,status})), placed, requests, bigSpeech: [...bigSpeech],
      modelUserInputs,
      steerCalls: steer.mock.calls.filter(([text]) => tags.some(k => text.includes(k))).length,
      followUpCalls: followUp.mock.calls.filter(([text]) => tags.some(k => text.includes(k))).length };
    console.log("TEAM_TRACE " + JSON.stringify({ ...evidence,
      outgoing: ordered.filter(e => e.entryType === "yield" && e.invokeId === bigInvokes[0]?.id && !e.metadata?.replyToYield)
        .map(e => ({ id: e.id, to: e.yieldTargets, sequence: e.sequenceNum })),
      terminal: ordered.filter(e => e.entryType === "invoke_end" && e.invokeId === bigInvokes[0]?.id).map(e => e.sequenceNum),
      recipientInputs: recipientInputs.map(({id, text}) => ({ id, workIds: [...text.matchAll(/工作号：([^（]+)/g)].map(m => m[1]) })),
    }));
    if (scenario === "busy-pair") {
      expect(sdkAdmissions).toHaveLength(2);
      expect(sdkAdmissions).toEqual(expect.arrayContaining([
        expect.objectContaining({ whenBusy: "followUp", requestId: expect.stringMatching(/^otter\.team:/), content: expect.stringContaining(tags[0]) }),
        expect.objectContaining({ whenBusy: "steer", requestId: expect.stringMatching(/^otter\.team:/), content: expect.stringContaining(tags[1]) }),
      ]));
    }
    verifyTeamOutcome({
      mode, scenario, ordered, committed, bigInvokes, receipts, admissions, starts, requests, placed, modelUserInputs, dispositions,
      invokeOwners: (db.prepare("SELECT id, otter_id FROM invokes").all() as Array<{id: string; otter_id: string}>).map(({id, otter_id}) => ({id, otterId: otter_id})),
      invokeStatuses: (db.prepare("SELECT status FROM invokes").all() as Array<{status: string}>).map(row => row.status),
      readBackIds: readBack.mock.calls.map(([id]) => id),
      wrong: wrong.value, wrongRecipientRejected,
      followUpCallCount: followUp.mock.calls.length, steerCallCount: steer.mock.calls.length,
      recipientInputs, tags,
    });
  } finally {
    release.resolve(); releasePrompt.resolve(); entered.resolve();
    vi.restoreAllMocks();
    await factory.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
