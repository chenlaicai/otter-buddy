import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { runSyntheticFormalTool } from "../../../src/bootstrap/room-pilot-tool";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";

function gate() {
  let resolveGate!: () => void;
  const promise = new Promise<void>(resolve => { resolveGate = resolve; });
  return { promise, resolve: resolveGate };
}

async function scopedFixture(run: (f: {
  owner: RoomPilotOwner; faux: ReturnType<typeof fauxProvider>; assign(key: string): ReturnType<RoomPilotOwner["accept"]>;
  start(key: string): ReturnType<RoomPilotOwner["claim"]>; toolStarted: Promise<void>; finish(): void; effects: string[];
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-negative-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const toolStarted = gate();
  const finishTool = gate();
  const effects: string[] = [];
  let bound: ConversationId;
  const extension = defineExtension({ name: "test-tool", tools: [defineTool({
    name: "fake_hold", description: "Wait inside a synthetic Run", parameters: { type: "object" },
    execute: async (_args, api, context) => runSyntheticFormalTool({ owner, actor: api.conversationId, bound, current: () => true }, context, async () => {
      effects.push("hold"); toolStarted.resolve(); await finishTool.promise; return { output: [] };
    }),
  }), defineTool({
    name: "fake_after", description: "Must not run after revocation", parameters: { type: "object" },
    execute: async (_args, api, context) => runSyntheticFormalTool({ owner, actor: api.conversationId, bound, current: () => true }, context, async () => {
      effects.push("after"); return { output: [] };
    }),
  })] });
  registry.install(extension);
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  const owner = await RoomPilotOwner.open({ registeredFile: join(dir, "room.sqlite"), acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
  try {
    const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
    const from = await owner.bind({ otterId: "origin", generation: 1 }, { model, extensions: [] }, ctx);
    const assignee = await owner.bind({ otterId: "target", generation: 1 }, { model, extensions: [extension] }, ctx);
    bound = assignee;
    await run({ owner, faux, effects, assign: key => owner.accept({ key, from, assignee, instruction: "synthetic" }, ctx),
      start: key => owner.claim(assignee, key, ctx, () => true), toolStarted: toolStarted.promise, finish: finishTool.resolve });
  } finally {
    finishTool.resolve();
    await owner.close();
    await rm(dir, { recursive: true });
  }
}

it("rejects unauthorized revocation and marks an already placed attempt void before any late report", async () => {
  await scopedFixture(async ({ owner, faux, assign, start, toolStarted, finish, effects }) => {
    await assign("held");
    await expect(owner.revoke("held", () => false, ctx)).rejects.toThrow("authorization denied");
    faux.setResponses([fauxAssistantMessage(fauxToolCall("fake_hold", {}), { stopReason: "toolUse" }), fauxAssistantMessage(fauxToolCall("fake_after", {}), { stopReason: "toolUse" }), fauxAssistantMessage("late answer")]);
    const attempt = await start("held");
    await toolStarted;
    expect(await owner.revoke("held", () => true, ctx)).toBe("already_placed");
    finish();
    await vi.waitFor(async () => expect(await owner.submissionStatus(attempt.submissionId, ctx)).toBe("done"));
    expect(effects).toEqual(["hold"]);
    expect(faux.state.callCount).toBe(3);
    expect(await owner.settle("held", () => true, ctx)).toBeUndefined();
    expect(await owner.retirementBlocker("held", ctx)).toBe("revoked");
    await expect(start("held")).rejects.toThrow("held");
  });
});

it("persists a review hold for a done submission without a reportable natural answer", async () => {
  await scopedFixture(async ({ owner, faux, assign, start }) => {
    await assign("empty-answer");
    faux.setResponses([fauxAssistantMessage("   ")]);
    const attempt = await start("empty-answer");
    await vi.waitFor(async () => expect(await owner.submissionStatus(attempt.submissionId, ctx)).toBe("done"));
    expect(await owner.settle("empty-answer", () => true, ctx)).toBeUndefined();
    expect(await owner.retirementBlocker("empty-answer", ctx)).toBe("needs_review");
    await expect(start("empty-answer")).rejects.toThrow("held");
    expect(faux.state.callCount).toBe(1);
  });
});
