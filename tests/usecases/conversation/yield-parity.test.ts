import { otterInvokeStorage } from "@entities/execution/otter-invoke-context";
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
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {}, contextQuality: { sdkOverflowReserveTokens: 50_000 } }) }));
vi.setConfig({ testTimeout: 20_000 });
it.each(["legacy", "room"] as const)("%s: one invoke dispatches multiple separately anchored yields", async mode => {
  const dir = await mkdtemp(join(tmpdir(), "otter-yield-parity-"));
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('conv','room','active',?,?)").run(now, now);
  if (mode === "room") db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('conv','room',1)").run();
  for (const [id, name, type] of [["big", "大獭", "big"], ["small", "甲", "small"], ["other", "乙", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,status,created_at) VALUES (?,?,?,'active',?)").run(id, name, type, now);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status,created_at) VALUES (?, 'conv', ?, 'active', ?)").run(`p-${id}`, id, now);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,'active',?)").run(`generation-${id}`, id, now);
  }
  const bigProvider = fauxProvider({ provider: `parity-${mode}-big` });
  const smallProvider = fauxProvider({ provider: `parity-${mode}-a` });
  const otherProvider = fauxProvider({ provider: `parity-${mode}-b` });
  const tool = (name: string, params: Parameters<typeof fauxToolCall>[1], id: string) =>
    fauxAssistantMessage(fauxToolCall(name, params, { id }), { stopReason: "toolUse" });
  bigProvider.setResponses([
    tool("speak", { body: "合成任务甲" }, "big-speak-1"),
    tool("yield", { to: ["甲"] }, "big-yield-1"),
    tool("speak", { body: "合成任务乙" }, "big-speak-2"),
    tool("yield", { to: ["乙"] }, "big-yield-2"),
    tool("speak", { body: "交棒后仍可发言" }, "after-yields"),
    fauxAssistantMessage("发出两条后自然停手"),
  ]);
  const received: string[] = [];
  for (const [marker, provider] of [["甲", smallProvider], ["乙", otherProvider]] as const) {
    provider.setResponses([
      context => {
        const lastUser = context.messages.filter(message => message.role === "user").at(-1);
        received.push(`${marker}:${JSON.stringify(lastUser?.content)}`);
        return tool("speak", { body: `${marker}已收到` }, `speak-${marker}`);
      },
      tool("yield", { to: ["user"] }, `yield-${marker}`),
      fauxAssistantMessage("接收结束"),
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
    logger, acceptRoomYield: fence => factory.acceptRoomYield(fence),
    recordRoomProgress: input => factory.recordRoomProgress(input),
  });
  const scopes: Array<[string, string | undefined, boolean]> = [];
  const originalSpeak = sendEntry.createSpeakEntry.bind(sendEntry);
  sendEntry.createSpeakEntry = async input => {
    const scope = otterInvokeStorage.getStore();
    scopes.push([input.otterId, scope?.otterId, input.invokeId === scope?.currentInvokeId]);
    return originalSpeak(input);
  };
  const queryOtter = new QueryOtter(repos.otter);
  const client = buildOtterToolClient({
    sendEntry, queryOtter,
    manageParticipant: new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke }),
  } as UseCases);
  const factory = new PiSessionFactory({
    executionMachines: createTestExecutionMachineRegistry(), db, sessionDir: join(dir, "sessions"),
    otterToolClient: client, model: bigProvider.getModel(), modelPool, createTools,
    otterConfigProvider: configProvider, otterRepo: repos.otter, healingRepo: repos.healingEvent,
    dataDir: dir, identityPromptDir: join(process.cwd(), "prompts", "identity"), promptAssetRoot: process.cwd(),
  }, logger);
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
    const engine = new DispatchChainEngine({
      conversationRepo: repos.conversation, queryOtter, logger, entryRepo: repos.entry, invokeRepo: repos.invoke,
      isRoom: conversationId => factory.getExecutionRoute(conversationId) !== undefined,
      admitCommittedYield: input => factory.admitCommittedYield(input),
      followUp: (id, text, options) => factory.followUp(id, text, { ...options, delegated: true as const }),
    });
    const { entry: trigger } = await sendEntry.createSystemEntry({ conversationId: "conv", body: "开始合成验收" });
    await engine.executeChain({
      conversationId: "conv", userMessageContent: "发出甲乙两条任务", senderId: "user",
      initialTargets: ["big"], triggerMessageId: trigger.id, triggerSenderType: "user",
      invokeFn: params => invoker.invokeConversation(params),
    });
    const ordered = (await repos.entry.getEntries("conv", {})).sort((a, b) => a.sequenceNum - b.sequenceNum);
    const owner = ordered.find(entry => entry.body === "合成任务甲")?.invokeId;
    expect(owner).toBeTruthy();
    const sender = ordered.filter(entry => entry.invokeId === owner);
    const yields = sender.filter(entry => entry.entryType === "yield");
    console.log({ mode, scopes });
    expect({
      targets: yields.map(entry => entry.yieldTargets),
      anchors: yields.map(entry => ordered.find(speech => speech.id === entry.metadata?.yieldSpeakEntryId)?.body ??
        // Old room projection persists its anchor in the authorization fence, not the yield entry.
        sender.filter(speech => speech.entryType === "speak" && speech.sequenceNum < entry.sequenceNum).at(-1)?.body),
      speech: sender.filter(entry => entry.entryType === "speak").map(entry => entry.body),
      received: received.map(line => [line.at(0), line.includes(`合成任务${line.at(0)}`)]).sort(),
    }).toEqual({
      targets: [["small"], ["other"]], anchors: ["合成任务甲", "合成任务乙"],
      speech: ["合成任务甲", "合成任务乙", "交棒后仍可发言"], received: [["乙", true], ["甲", true]],
    });
  } finally {
    await factory.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
