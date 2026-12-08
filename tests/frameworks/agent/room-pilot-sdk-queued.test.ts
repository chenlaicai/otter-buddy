import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, InboxDoc, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it } from "vitest";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it("withdraws a genuinely queued SDK input without withdrawing its neighbor or attaching it to the Run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-real-sdk-queued-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const entered = gate();
  const finish = gate();
  const extension = defineExtension({ name: "queue-fixture", tools: [defineTool({
    name: "hold", description: "Park the synthetic Run", parameters: { type: "object" },
    execute: async () => { entered.release(); await finish.promise; return { output: [] }; },
  })] });
  registry.install(extension);
  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "sdk.sqlite")), { models, registry }, ctx);
  try {
    const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
    const actor = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model, extensions: [extension] } }, ctx);
    faux.setResponses([fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("original finished"), fauxAssistantMessage("neighbor finished")]);
    const first = await actor.submit({ type: "input", content: "occupy" }, ctx);
    await entered.promise;
    // Adjacent SDK behavior only; the pilot's formal idle/reject admission remains unchanged.
    const withdrawn = await actor.submit({ type: "input", content: "must not enter", whenBusy: "followUp" }, ctx);
    const neighbor = await actor.submit({ type: "input", content: "keep this input", whenBusy: "followUp" }, ctx);
    const inbox = async () => (await harness.snapshot(InboxDoc, actor.id, ctx))?.items;
    expect(await inbox()).toHaveLength(2);
    expect((await harness.inspect(ctx)).submissions.find(s => s.id === withdrawn.id)?.status).toBe("queued");
    expect(await withdrawn.abort(ctx)).toBe("aborted");
    expect(await withdrawn.wait(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
    expect(await inbox()).toHaveLength(1);
    expect((await harness.inspect(ctx)).submissions.find(s => s.id === neighbor.id)?.status).toBe("queued");
    finish.release();
    expect(await first.wait(ctx)).toMatchObject({ status: "done" });
    expect(await neighbor.wait(ctx)).toMatchObject({ status: "done" });
    const transcript = (await actor.context(ctx)).entries.flatMap(e => e.model ?? []);
    expect(transcript.filter(m => m.role === "user").map(m => m.content)).toEqual(["occupy", "keep this input"]);
  } finally {
    finish.release();
    await harness.close(ctx);
    await rm(dir, { recursive: true });
  }
});
