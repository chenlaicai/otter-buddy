
import fs from "node:fs";
import os from "node:os";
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
        const entries = app.db.prepare("SELECT entry_type,body FROM entries").all();
        expect(app.db.prepare("SELECT status FROM invokes").all(), JSON.stringify(entries)).toEqual([{ status }]);
        if (scenario === "ordinary-failure") expect(entries).toContainEqual(expect.objectContaining({ entry_type: "invoke_end", body: expect.stringContaining("Session is closed") }));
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
