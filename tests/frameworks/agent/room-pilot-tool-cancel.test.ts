import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it, vi } from "vitest";

it.each([true, false])("keeps SDK termination distinct from an external cleanup receipt (%s)", async acknowledged => {
  const dir = await mkdtemp(join(tmpdir(), "otter-cancel-receipt-"));
  const provider = fauxProvider();
  const models = createModels();
  models.setProvider(provider.provider);
  const registry = createRegistry();
  const record: string[] = [];
  const receipt = new Set<string>();
  const ext = defineExtension({ name: "parked-cleanup-fixture", tools: [defineTool({
    name: "parked_probe", description: "Suspend synthetic external work", parameters: { type: "object" },
    execute: async () => {
      record.push("normal execution");
      return { kind: "sleep", until: Date.now() + 60_000, checkpoint: "effect-1" };
    },
    cancel: async (_args, api) => {
      record.push("cleanup invoked");
      expect(api.checkpoint).toBe("effect-1");
      if (!acknowledged) throw new Error("synthetic provider returned no receipt");
      receipt.add("effect-1");
    },
  })] });
  registry.install(ext);
  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "room.sqlite")), { models, registry }, ctx);
  try {
    const model = provider.getModel();
    const actor = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: {
      model: { provider: model.provider, modelId: model.id }, extensions: [ext],
    } }, ctx);
    provider.setResponses([fauxAssistantMessage(fauxToolCall("parked_probe", {}), { stopReason: "toolUse" })]);
    const submission = await actor.submit({ type: "input", content: "park" }, ctx);
    await vi.waitFor(async () => expect((await harness.inspect(ctx)).tasks.some(t => t.record.kind === "pi.tool" && t.record.state.status === "sleeping")).toBe(true));
    await actor.abort(ctx);
    expect(await submission.wait(ctx)).toMatchObject({ status: "unanswered" });
    expect(record).toEqual(["normal execution", "cleanup invoked"]);
    expect([...receipt]).toEqual(acknowledged ? ["effect-1"] : []);
    expect(provider.state.callCount).toBe(1);
  } finally { await harness.close(ctx); await rm(dir, { recursive: true }); }
});
