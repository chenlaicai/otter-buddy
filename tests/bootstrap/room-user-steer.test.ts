import fs from "node:fs";
import os from "node:os";
import { expect, it, vi } from "vitest";
import { buildApp, type BuiltApp } from "../../src/app";
import { loadConfig } from "@frameworks/config";
import { ModelPool } from "@frameworks/llm/model-pool";
import { initFauxModels } from "@frameworks/llm/models-factory";
import { registerModelSource } from "@frameworks/agent/durable-model-runtime";
import { DurableSession } from "@frameworks/agent/durable-session";
import { DurableWaitSteer } from "@frameworks/agent/durable-wait-steer";
import { SignalRouter, type SignalRouterSessionFactory } from "@usecases/conversation/signal-router";
import type { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createCapturingLogger } from "../helpers/logger";

vi.mock("@frameworks/execution/hub-connector-supervisor", () => ({
  HubConnectorSupervisor: class { async start() {} async stop() {} },
}));

type Responses = Parameters<typeof initFauxModels>[0];
async function boot(dir: string, responses: Responses, startResume = false): Promise<BuiltApp> {
  const logger = createCapturingLogger();
  const configPath = `${dir}/config.yaml`;
  fs.writeFileSync(configPath, `llm:\n  models:\n    - alias: faux\n      provider: openai\n      model: faux-model\n      handoffThresholdTokens: 40000\ndatabase:\n  path: ${dir}/test.sqlite\nserver:\n  port: 0\n`);
  const config = loadConfig(logger, configPath);
  const { model, models } = await initFauxModels(responses);
  const modelPool = new ModelPool(config.llm.default, new Map(config.llm.models.map(entry => [entry.alias, { config: entry, model }])));
  registerModelSource(modelPool, models);
  return buildApp({ config, configPath, models: { model, modelPool }, logger, rootDir: dir,
    dataDir: `${dir}/data`, sessionDir: `${dir}/sessions`, staticRoot: false, syncAuth: false,
    startScheduler: false, startRhiWorker: false, enableDelayedReconcile: false, startResume });
}

async function seed(app: BuiltApp): Promise<void> {
  app.db.exec(`INSERT INTO conversations(id,title) VALUES ('conv','fixture');
    INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('conv','room',1);
    INSERT INTO otters(id,name,type) VALUES ('otter','Fixture','big');
    INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES ('participant','conv','otter');`);
  app.db.exec(`INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES ('generation','otter','active',datetime('now'))`);
  await app.agentGateway.create('otter', { systemPrompt: 'fixture only' });
}

function waitGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it.each([
  { text: "合入2251", scenario: "accepted" }, { text: "2251合入", scenario: "accepted" },
  { text: "room-uncertain", scenario: "unknown" }, { text: "room-excluded", scenario: "excluded" },
] as const)("trusted room Steer handles $scenario: $text", { timeout: 15_000 }, async ({ text, scenario }) => {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/room-user-steer-`);
  vi.stubEnv("OTTER_EMBEDDING", "off");
  const waiting = waitGate();
  let modelInput = "";
  const runWait = DurableWaitSteer.prototype.run;
  const wait = vi.spyOn(DurableWaitSteer.prototype, "run").mockImplementation(function (this: DurableWaitSteer, ...args) {
    const running = runWait.apply(this, args);
    waiting.resolve();
    return running;
  });
  let app: BuiltApp | undefined;
  let original: Promise<unknown> | undefined;
  try {
    const reply: FauxResponseFactory = ({ messages }) => { modelInput = JSON.stringify(messages); return fauxAssistantMessage("fixture answer"); };
    const live = app = await boot(dir, [
      fauxAssistantMessage(fauxToolCall("wait", { seconds: 300 }, { id: "room-wait" }), { stopReason: "toolUse" }),
      reply,
    ]);
    await seed(live);
    original = live.agentInvoker.invokeConversation({ otterId: "otter", conversationId: "conv", userMessageContent: "initial", senderId: "user",
      yieldHolderExcluded: scenario === "excluded" });
    expect(await Promise.race([waiting.promise.then(() => "waiting"), original.then(() => "ended")])).toBe("waiting");
    const invokes = () => live.db.prepare("SELECT id FROM invokes").all();
    const before = invokes();
    expect(before).toHaveLength(1);
    if (scenario !== "excluded") await verifyRoomSteerRefusals(live);
    const fallback = vi.fn(async () => ({ invokeId: "unexpected-fallback", messageId: "unexpected-fallback", duration: 0 }));
    const chain = { executeChain: async () => { await fallback(); } } as unknown as DispatchChainEngine;
    const router = new SignalRouter({ factory: live.agentGateway satisfies SignalRouterSessionFactory,
      conversationRepo: live.repos.conversation, entryRepo: live.repos.entry,
      queryOtter: live.usecases.queryOtter, dispatchChainEngine: chain, invokeFn: fallback, logger: createCapturingLogger() });
    const { entry } = await live.usecases.sendEntry.sendUserEntry({ conversationId: "conv", senderId: "user", body: text,
      source: "web", injectionMode: "steer", talkingStonePassedTo: ["otter"] });
    if (scenario === "unknown") {
      const steer = DurableSession.prototype.steerRoomUser;
      vi.spyOn(DurableSession.prototype, "steerRoomUser").mockImplementationOnce(async function (this: DurableSession, ...args) {
        if (!await steer.apply(this, args)) throw Error("fixture did not admit the steer");
        throw Error("fixture lost the acknowledgement after admitting");
      });
    }
    const [result] = await router.routeSignals("conv", { triggerMessageId: entry.id });
    if (scenario === "excluded") {
      expect(result?.action).toBe("invoked");
      expect(modelInput).toBe("");
      expect(invokes()).toEqual(before);
      return;
    }
    expect(result?.action).toBe(scenario === "unknown" ? "skipped_steer_unconfirmed" : "steered");
    await original;
    expect(modelInput.split(text)).toHaveLength(2);
    expect(modelInput).toContain("因插话提前结束等待。");
    expect(invokes()).toEqual(before);
    expect(fallback).not.toHaveBeenCalled();
    expect(await live.agentGateway.steerSession("otter", "after settlement", { wakeWaitInConversationId: "conv" })).toBe(false);
  } finally {
    await app?.dispose();
    await original?.catch(() => {});
    wait.mockRestore();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function verifyRoomSteerRefusals(live: BuiltApp) {
  const gateway = live.agentGateway;
  live.db.exec(`INSERT INTO conversations(id,title) VALUES ('other','other');
    INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('other','room',1);`);
  const same = { wakeWaitInConversationId: "conv" };
  await expect(gateway.steerSession("otter", "without provenance")).resolves.toBe(false);
  await expect(gateway.followUp("otter", "explicit followup")).resolves.toBe(false);
  await expect(gateway.steerSession("otter", "wrong room", { wakeWaitInConversationId: "other" })).resolves.toBe(false);
  await expect(gateway.steerSession("different-otter", "wrong target", same)).resolves.toBe(false);
  live.db.exec("UPDATE conversation_runtime_routes SET epoch=2 WHERE conversation_id='conv'");
  await expect(gateway.steerSession("otter", "stale route", same)).resolves.toBe(false);
  live.db.exec("UPDATE conversation_runtime_routes SET epoch=1 WHERE conversation_id='conv'");
  live.db.exec("DELETE FROM conversation_runtime_routes WHERE conversation_id='conv'");
  await expect(gateway.steerSession("otter", "detached route", same)).resolves.toBe(false);
  live.db.exec("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('conv','room',1)");
  live.db.exec("UPDATE conversation_participants SET status='left' WHERE id='participant'");
  await expect(gateway.steerSession("otter", "lost membership", same)).resolves.toBe(false);
  live.db.exec("UPDATE conversation_participants SET status='active' WHERE id='participant'");
}
