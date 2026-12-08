import { withPilotHalt } from "../../helpers/room-pilot-halt";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { bindSyntheticActor, sendSyntheticActorInput } from "../../../src/bootstrap/room-pilot-actor";
import { openExistingDurableStorageReadOnly } from "../../../src/frameworks/agent/durable-slice-source";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";

it("keeps the same actor confined to each room and disallows calls to tools absent from its restricted binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-two-rooms-"));
  const models = createModels();
  const standard = fauxProvider({ provider: "standard" });
  const restricted = fauxProvider({ provider: "restricted" });
  models.setProvider(standard.provider);
  models.setProvider(restricted.provider);
  const registry = createRegistry();
  const effects: string[] = [];
  const privileged = defineExtension({ name: "privileged-fixture", tools: [defineTool({
    name: "privileged_probe", description: "Record a synthetic high-privilege tool call", parameters: { type: "object" },
    execute: async (_args, api) => { effects.push(String(api.conversationId)); return { output: [] }; },
  })] });
  registry.install(privileged);
  const options = { acquireLocalLock: acquireInstanceLock, harness: { models, registry } };
  const a = await RoomPilotOwner.open({ ...options, registeredFile: join(dir, "a.sqlite") }, ctx);
  const b = await RoomPilotOwner.open({ ...options, registeredFile: join(dir, "b.sqlite") }, ctx);
  try {
    const binding = (owner: RoomPilotOwner, profile: "standard" | "restricted") => {
      const model = (profile === "standard" ? standard : restricted).getModel();
      return bindSyntheticActor(owner, { otterId: "same-otter", generation: 1, profile }, { model: { provider: model.provider, modelId: model.id } }, { safe: [], privileged: [privileged] }, ctx);
    };
    const [high, low] = await Promise.all([binding(a, "standard"), binding(b, "restricted")]);
    await expect(binding(a, "restricted")).rejects.toThrow("profile cannot change within a generation");
    expect(high.id).toBe(low.id); // The SDK number alone is not a room-qualified identity.
    const call = fauxAssistantMessage(fauxToolCall("privileged_probe", {}), { stopReason: "toolUse" });
    const reader = await Harness.open(await openExistingDurableStorageReadOnly(join(dir, "b.sqlite")), { models, registry, readOnly: true }, ctx);
    try {
      const actor = await reader.conversation(low.id, ctx);
      expect((await actor?.agent(ctx))?.extensions).toEqual([]);
    } finally { await reader.close(ctx); }
    standard.setResponses([call, fauxAssistantMessage("standard private answer")]);
    const said = await sendSyntheticActorInput(a, high, { content: "private instruction", requestId: "same", current: () => true }, ctx);
    await vi.waitFor(async () => expect(await a.submissionStatus(said.submissionId!, ctx)).toBe("done"));
    expect(effects).toEqual([String(high.id)]);
    const oldCallback = () => sendSyntheticActorInput(a, high, { content: "stale callback", requestId: "next", current: () => true }, ctx);
    await a.close();
    const replacement = await RoomPilotOwner.open({ ...options, registeredFile: join(dir, "a.sqlite"), afterColdInventory: async () => {
      await expect(oldCallback()).rejects.toThrow("owner is closed");
      expect(standard.state.callCount).toBe(2);
    } }, ctx);
    await replacement.close();
    await expect(sendSyntheticActorInput(b, high, { content: "cross-room", requestId: "next", current: () => true }, ctx)).rejects.toThrow("different room owner");
    restricted.setResponses([transcript => {

      expect(JSON.stringify(transcript.messages)).not.toContain("standard private answer");
      return call;
    }, fauxAssistantMessage("restricted still running")]);
    await withPilotHalt("same-otter", async () => {
      await expect(sendSyntheticActorInput(b, low, { content: "denied", requestId: "pause", current: () => true }, ctx)).rejects.toThrow("authorization denied");
      expect(restricted.state.callCount).toBe(0);
    });
    const next = await sendSyntheticActorInput(b, low, { content: "keeps running", requestId: "same", current: () => true }, ctx);
    await vi.waitFor(async () => expect(await b.submissionStatus(next.submissionId!, ctx)).toBe("done"));
    expect(await b.readOrdinaryAnswer(low.id, "same", ctx)).toBe("restricted still running");
    expect(effects).toEqual([String(high.id)]);
  } finally { await Promise.all([a.close(), b.close()]); await rm(dir, { recursive: true }); }
});
