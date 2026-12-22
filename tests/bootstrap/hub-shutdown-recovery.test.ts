
import fs from "node:fs";
import os from "node:os";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { buildApp, type BuiltApp } from "../../src/app";
import { loadConfig } from "@frameworks/config";
import { ModelPool } from "@frameworks/llm/model-pool";
import { initFauxModels } from "@frameworks/llm/models-factory";
import { registerModelSource } from "@frameworks/agent/durable-model-runtime";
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
    INSERT INTO otters(id,name,type) VALUES ('otter','Fixture','big');
    INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES ('participant','conv','otter');`);
  await app.agentGateway.create('otter', { systemPrompt: 'fixture only' });
}

const speak = fauxAssistantMessage(fauxToolCall("speak", { body: "fixture answer" }, { id: "fixture-speak" }), { stopReason: "toolUse" });
const yieldToUser = fauxAssistantMessage(fauxToolCall("yield", { to: ["user"] }, { id: "fixture-yield" }), { stopReason: "toolUse" });
const invoke = (app: BuiltApp) => app.agentInvoker.invokeConversation({
  otterId: "otter", conversationId: "conv", userMessageContent: "fixture turn", senderId: "system",
});

it.each(["shutdown", "ordinary-failure", "committed-yield", "natural-end"] as const)(
  "real app dispose and startup preserve the correct recovery eligibility: %s", { timeout: 25_000 }, async scenario => {
    const dir = fs.mkdtempSync(`${os.tmpdir()}/hub-shutdown-recovery-`);
    vi.stubEnv("OTTER_EMBEDDING", "off");
    let entered!: () => void;
    const modelEntered = new Promise<void>(resolve => { entered = resolve; });
    const paused: FauxResponseFactory = async (_context, options) => {
      entered();
      const signal = options?.signal;
      if (!signal) throw Error("faux model must have the SDK abort signal");
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return fauxAssistantMessage("shutdown fixture released");
    };
    const successful = [speak, yieldToUser, fauxAssistantMessage("done")];
    const responses = { shutdown: [paused], "ordinary-failure": [() => { throw Error("Session is closed"); }],
      "committed-yield": [speak, yieldToUser, paused], "natural-end": successful }[scenario];
    let app: BuiltApp | undefined;
    try {
      app = await boot(dir, responses);
      await seed(app);
      const turn = invoke(app);
      if (scenario === "shutdown" || scenario === "committed-yield") {
        expect(await Promise.race([modelEntered.then(() => true), turn.then(() => false)]), JSON.stringify(app.db.prepare("SELECT entry_type,body FROM entries").all())).toBe(true);
        if (scenario === "committed-yield") expect(app.db.prepare("SELECT count(*) n FROM entries WHERE entry_type='yield'").get()).toEqual({ n: 1 });
        await app.dispose();
        await turn;
      } else {
        await turn;
        const status = scenario === "ordinary-failure" ? "failed" : "completed";
        const entries = app.db.prepare("SELECT entry_type,body FROM entries").all() as Array<{ entry_type: string; body: string | null }>;
        expect(app.db.prepare("SELECT status FROM invokes").all(), JSON.stringify(entries)).toEqual([{ status }]);
        if (scenario === "ordinary-failure") {
          // 失败说明已迁系统消息通道（2026-12-22）：invoke_end body 置空，文案落 system 条目
          expect(entries).toContainEqual(expect.objectContaining({ entry_type: "system", body: expect.stringContaining("Session is closed") }));
          expect(entries.filter(e => e.entry_type === "invoke_end").every(e => !e.body || !e.body.includes("Session is closed"))).toBe(true);
        }
        await app.dispose();
      }
      app = undefined;
      let recoveryCalls = 0;
      const first: FauxResponseFactory = () => { recoveryCalls++; return speak; };
      app = await boot(dir, [first, yieldToUser, fauxAssistantMessage("done")], true);
      const expected = scenario === "shutdown";
      expect(await app.repos.resumePending.getPendingResumes()).toHaveLength(expected ? 1 : 0);
      if (expected) {
        await expect.poll(() => recoveryCalls, { timeout: 8_000 }).toBe(1);
        await expect.poll(() => app!.db.prepare("SELECT status FROM restart_pending_resumes").all(), { timeout: 6_000 }).toEqual([{ status: "done" }]);
      } else {
        expect(app.db.prepare("SELECT count(*) n FROM invokes").get()).toEqual({ n: 1 });
        expect(recoveryCalls).toBe(0);
      }
    } finally {
      if (app?.db.open) await app.dispose();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(release => { resolve = release; });
  return { promise, resolve };
}

it.each(["before-shutdown-abort", "while-sdk-aborted", "after-recovery-handoff"] as const)(
  "real stop acceptance and restart are consistent: %s", { timeout: 25_000 }, async timing => {
    const dir = fs.mkdtempSync(`${os.tmpdir()}/hub-shutdown-stop-`);
    vi.stubEnv("OTTER_EMBEDDING", "off");
    const entered = gate();
    const sdkAborted = gate();
    const sdkRelease = gate();
    const gatewayClosed = gate();
    const gatewayRelease = gate();
    const terminalEntered = gate();
    const terminalRelease = gate();
    const paused: FauxResponseFactory = async (_context, options) => {
      entered.resolve();
      const signal = options?.signal;
      if (!signal) throw Error("faux model must have the SDK abort signal");
      if (signal.aborted) sdkAborted.resolve();
      else signal.addEventListener("abort", () => sdkAborted.resolve(), { once: true });
      await sdkRelease.promise;
      return fauxAssistantMessage("SDK response after stop");
    };
    let app: BuiltApp | undefined;
    let closing: Promise<void> | undefined;
    try {
      const live = app = await boot(dir, [paused]);
      await seed(live);
      const turn = invoke(live);
      expect(await Promise.race([entered.promise.then(() => true), turn.then(() => false)])).toBe(true);
      const { id } = live.db.prepare("SELECT id FROM invokes").get() as { id: string };
      const http = new Hono();
      http.post("/api/invokes/:id/abort", ctx => live.controllers.invoke.abort(ctx));
      const stop = () => http.request(`/api/invokes/${id}/abort`, { method: "POST" });
      const close = live.agentGateway.close.bind(live.agentGateway);
      vi.spyOn(live.agentGateway, "close").mockImplementation(async () => {
        await close();
        gatewayClosed.resolve();
        await gatewayRelease.promise;
      });
      const recordEnd = live.usecases.sendEntry.createInvokeEndEntry.bind(live.usecases.sendEntry);
      vi.spyOn(live.usecases.sendEntry, "createInvokeEndEntry").mockImplementation(async (...args) => {
        terminalEntered.resolve();
        await terminalRelease.promise;
        return recordEnd(...args);
      });
      if (timing === "before-shutdown-abort") expect((await stop()).status).toBe(202);
      closing = live.dispose();
      await sdkAborted.promise;
      if (timing === "while-sdk-aborted") expect((await stop()).status).toBe(202);
      sdkRelease.resolve();
      if (timing === "after-recovery-handoff") {
        await turn; // typed host interruption passed the last cancellation decision.
        expect(live.db.prepare("SELECT status FROM invokes WHERE id=?").get(id)).toEqual({ status: "running" });
        const late = await stop();
        expect(late.status).toBe(503);
        expect(await late.json()).toMatchObject({ code: "invoke_stop_unavailable" });
        gatewayRelease.resolve();
      } else {
        await Promise.race([terminalEntered.promise, closing.then(() => { throw Error("DB closed before cancellation settlement"); })]);
        await gatewayClosed.promise;
        const drain = live.agentInvoker.drainAcceptedStops.bind(live.agentInvoker);
        const draining = gate();
        vi.spyOn(live.agentInvoker, "drainAcceptedStops").mockImplementation(async () => {
          const done = drain();
          draining.resolve();
          await done;
        });
        gatewayRelease.resolve();
        await draining.promise;
        expect(live.db.open).toBe(true);
        expect(live.db.prepare("SELECT status FROM invokes WHERE id=?").get(id)).toEqual({ status: "running" });
        terminalRelease.resolve();
      }
      await closing;
      await turn;
      let recoveryCalls = 0;
      const first: FauxResponseFactory = () => { recoveryCalls++; return speak; };
      app = await boot(dir, [first, yieldToUser, fauxAssistantMessage("done")], true);
      if (timing === "after-recovery-handoff") {
        expect(await app.repos.resumePending.getPendingResumes()).toHaveLength(1);
        await expect.poll(() => recoveryCalls, { timeout: 8_000 }).toBe(1);
        await expect.poll(() => app!.db.prepare("SELECT status FROM restart_pending_resumes").all(), { timeout: 6_000 }).toEqual([{ status: "done" }]);
      } else {
        expect(app.db.prepare("SELECT status FROM invokes WHERE id=?").get(id)).toEqual({ status: "aborted" });
        expect(app.db.prepare("SELECT body FROM entries WHERE entry_type='invoke_end' AND invoke_id=?").all(id))
          .toEqual([{ body: expect.stringContaining("中断") }]);
        expect(app.db.prepare("SELECT count(*) n FROM restart_pending_resumes").get()).toEqual({ n: 0 });
        expect(recoveryCalls).toBe(0);
      }
    } finally {
      sdkRelease.resolve();
      gatewayRelease.resolve();
      terminalRelease.resolve();
      await closing;
      if (app?.db.open) await app.dispose();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
