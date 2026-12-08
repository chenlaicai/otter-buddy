import { withPilotHalt } from "../../helpers/room-pilot-halt";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverSyntheticCleanup } from "../../../src/bootstrap/room-pilot-cleanup";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { advanceRegisteredOrdinaryPage } from "../../../src/bootstrap/room-pilot-yield";
import { runSyntheticFormalTool } from "../../../src/bootstrap/room-pilot-tool";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask, type EffectIdentity } from "../../../src/frameworks/agent/room-task-commit";

function gate() {
  let resolveGate!: () => void;
  const promise = new Promise<void>(resolve => { resolveGate = resolve; });
  return { promise, resolve: resolveGate };
}

async function scopedFixture(run: (f: {
  owner: RoomPilotOwner; faux: ReturnType<typeof fauxProvider>; assign(key: string): ReturnType<RoomPilotOwner["accept"]>;
  start(key: string): ReturnType<RoomPilotOwner["claim"]>; toolStarted: Promise<void>; finish(): void; effects: string[]; actor: ConversationId; alternate: ConversationId; source: ConversationId; restartSource(): Promise<ConversationId>; track(key: string): void; providerFile: string; reopen(): Promise<RoomPilotOwner>;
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
  let recordKey: string | undefined;
  const extension = defineExtension({ name: "test-tool", tools: [defineTool({
    name: "fake_hold", description: "Wait inside a synthetic Run", parameters: { type: "object" },
    execute: async (_args, api, context) => runSyntheticFormalTool({ owner, otterId: "target", actor: api.conversationId, bound, current: () => true }, context, async () => {
      if (recordKey) {
        const attempt = (await owner.readAttempt(recordKey, context))!;
        await owner.recordEffect(asEffect(recordKey, attempt.submissionId), () => true, context);
      }
      effects.push("hold"); toolStarted.resolve(); await finishTool.promise; return { output: [] };
    }),
  }), defineTool({
    name: "fake_after", description: "Must not run after revocation", parameters: { type: "object" },
    execute: async (_args, api, context) => runSyntheticFormalTool({ owner, otterId: "target", actor: api.conversationId, bound, current: () => true }, context, async () => {
      effects.push("after"); return { output: [] };
    }),
  })] });
  registry.install(extension);
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  const open = () => RoomPilotOwner.open({ registeredFile: join(dir, "room.sqlite"), acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
  let owner = await open();
  try {
    const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
    const from = await owner.bind({ otterId: "origin", generation: 1 }, { model, extensions: [] }, ctx);
    const assignee = await owner.bind({ otterId: "target", generation: 1 }, { model, extensions: [extension] }, ctx);
    const alternate = await owner.bind({ otterId: "alternate", generation: 1 }, { model, extensions: [] }, ctx);
    bound = assignee;
    await run({ owner, faux, effects, actor: assignee, alternate, source: from,
      providerFile: join(dir, "provider-receipt.json"), reopen: async () => { await owner.close(); owner = await open(); return owner; },
      track: key => { recordKey = key; },
      restartSource: () => owner.bind({ otterId: "origin", generation: 2 }, { model, extensions: [] }, ctx), assign: key => owner.accept({ key, from, assignee, instruction: "synthetic" }, ctx),
      start: key => owner.claim(assignee, key, ctx, () => true), toolStarted: toolStarted.promise, finish: finishTool.resolve });
  } finally {
    finishTool.resolve();
    await owner.close();
    await rm(dir, { recursive: true });
  }
}

function asEffect(key: string, submissionId: EffectIdentity["submissionId"]): EffectIdentity {
  return { key, submissionId, call: "probe-1", provider: "synthetic-provider" };
}

it("rejects unauthorized revocation and marks an already placed attempt void before any late report", async () => {
  await scopedFixture(async ({ owner, faux, assign, start, toolStarted, finish, effects, alternate, actor, track, providerFile, reopen }) => {
    await assign("held");
    await expect(owner.revoke("held", () => false, ctx)).rejects.toThrow("authorization denied");
    faux.setResponses([fauxAssistantMessage(fauxToolCall("fake_hold", {}), { stopReason: "toolUse" }), fauxAssistantMessage(fauxToolCall("fake_after", {}), { stopReason: "toolUse" }), fauxAssistantMessage("late answer")]);
    track("held");
    const attempt = await start("held");
    await toolStarted;
    const effect = asEffect("held", attempt.submissionId);
    expect(await owner.revoke("held", () => true, ctx)).toBe("already_placed");
    finish();
    await vi.waitFor(async () => expect(await owner.submissionStatus(attempt.submissionId, ctx)).toBe("done"));
    expect(effects).toEqual(["hold"]);
    expect(faux.state.callCount).toBe(3);
    expect(await owner.settle("held", () => true, ctx)).toBeUndefined();
    expect(await owner.retirementBlocker("held", ctx)).toBe("revoked");
    await expect(start("held")).rejects.toThrow("held");
    await expect(owner.reassignClosed("held", alternate, () => true, ctx)).rejects.toThrow("cleanup is unverified");
    expect(await owner.reconcileRevocation("held", ctx)).toBe("settled");
    await expect(owner.reassignClosed("held", alternate, () => true, ctx)).rejects.toThrow("External cleanup receipt is unverified");
    const receipt = { ...effect, receipt: "cancel-receipt-1" };
    await expect(owner.recordCleanup({ ...receipt, submissionId: 0 as EffectIdentity["submissionId"] }, () => true, ctx)).rejects.toThrow("does not match");
    await expect(owner.recordCleanup({ ...receipt, call: "wrong-call" }, () => true, ctx)).rejects.toThrow("does not match");
    await expect(owner.recordCleanup(receipt, () => false, ctx)).rejects.toThrow("no provider proof");
    await expect(owner.recordCleanup({ ...receipt, receipt: "" }, () => true, ctx)).rejects.toThrow("no provider proof");
    const provider = { file: providerFile, id: receipt.provider };
    expect(await recoverSyntheticCleanup(owner, provider, effect, ctx)).toBe(false);
    await writeFile(providerFile, JSON.stringify(receipt), { flag: "wx" });
    const bytes = await readFile(providerFile);
    const recovered = await reopen();
    expect(await recoverSyntheticCleanup(recovered, provider, { ...effect, call: "no-receipt" }, ctx)).toBe(false);
    await expect(recovered.reassignClosed("held", alternate, () => true, ctx)).rejects.toThrow("External cleanup receipt is unverified");
    expect(await recoverSyntheticCleanup(recovered, provider, effect, ctx)).toBe(true);
    expect(await recoverSyntheticCleanup(recovered, provider, effect, ctx)).toBe(true);
    expect(await readFile(providerFile)).toEqual(bytes);
    expect(faux.state.callCount).toBe(3);
    await expect(recovered.retire(() => true, ctx)).rejects.toThrow("revoked");
    await expect(recovered.reassignClosed("held", alternate, () => false, ctx)).rejects.toThrow("authorization denied");
    await recovered.reassignClosed("held", alternate, () => true, ctx);
    expect(await recovered.settle("held", () => true, ctx)).toBeUndefined();
    await expect(recovered.claim(actor, "held", ctx, () => true)).rejects.toThrow("not bound");
    faux.setResponses([fauxAssistantMessage("replacement answer")]);
    const replacement = await recovered.claim(alternate, "held", ctx, () => true);
    expect(replacement.submissionId).not.toEqual(attempt.submissionId);
    await vi.waitFor(async () => expect(await recovered.settle("held", () => true, ctx)).toMatchObject({ text: "replacement answer" }));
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
    await expect(owner.retire(() => true, ctx)).rejects.toThrow("needs_review");
    await expect(start("empty-answer")).rejects.toThrow("held");
    expect(faux.state.callCount).toBe(1);
  });
});

it("keeps ordinary input out of a competing formal Run and admits it only after the slot clears", async () => {
  await scopedFixture(async ({ owner, faux, actor, assign, start }) => {
    await assign("formal");
    await assign("separate-pending");
    faux.setResponses([fauxAssistantMessage("formal answer"), fauxAssistantMessage("next ordinary")]);
    const ordinary = () => owner.ordinary(actor, "ordinary input", "one", () => true, ctx);
    const attempts = await Promise.allSettled([start("formal"), ordinary()]);
    expect(attempts[0].status).toBe("fulfilled");
    expect(attempts[1]).toEqual({ status: "fulfilled", value: { queued: true } });
    expect(await owner.revoke("separate-pending", () => true, ctx)).toBe("unclaimed");
    await expect(start("separate-pending")).rejects.toThrow("held");
    await vi.waitFor(async () => expect(await owner.settle("formal", () => true, ctx)).toMatchObject({ text: "formal answer" }));
    const registration = { room: "synthetic", owner, resolve: async () => actor, current: () => true };
    const admitted = await advanceRegisteredOrdinaryPage(registration, ["target"], ctx);
    expect(admitted).toHaveLength(1);
    await vi.waitFor(async () => expect(await owner.submissionStatus(admitted[0], ctx)).toBe("done"));
    expect(await advanceRegisteredOrdinaryPage(registration, ["target"], ctx)).toEqual([]);
    expect(faux.state.callCount).toBe(2);
  });
});

it("only a separately authorized reassignment can move unclaimed work without changing its identity", async () => {
  await scopedFixture(async ({ owner, faux, alternate, assign, start }) => {
    const old = await assign("move");
    await expect(owner.reassignUnclaimed("move", alternate, () => false, ctx)).rejects.toThrow("authorization denied");
    const moved = await owner.reassignUnclaimed("move", alternate, () => true, ctx);
    expect(moved).toMatchObject({ key: old.key, taskId: old.taskId, assignee: alternate, originalAssignee: old.assignee });
    expect(await assign("move")).toEqual(moved);
    await expect(start("move")).rejects.toThrow("not bound");
    faux.setResponses([fauxAssistantMessage("new assignee answer")]);
    const attempt = await owner.claim(alternate, "move", ctx, () => true);
    await vi.waitFor(async () => expect(await owner.submissionStatus(attempt.submissionId, ctx)).toBe("done"));
    await expect(owner.reassignUnclaimed("move", old.assignee, () => true, ctx)).rejects.toThrow("requires explicit resolution");
  });
});

it("withdraws unclaimed work without issuing any model request", async () => {
  await scopedFixture(async ({ owner, faux, assign, start }) => {
    await assign("not-started");
    expect(await owner.revoke("not-started", () => true, ctx)).toBe("unclaimed");
    await expect(start("not-started")).rejects.toThrow("held");
    expect(await owner.settle("not-started", () => true, ctx)).toBeUndefined();
    expect(faux.state.callCount).toBe(0);
  });
});

it("keeps previously dispatched work when the source stops and changes generation; progress is not a result", async () => {
  await scopedFixture(async ({ owner, source, restartSource, faux, assign, start, toolStarted, finish }) => {
    const task = await assign("persistent");
    await owner.stopActor(source, () => true, ctx);
    const nextSource = await restartSource();
    expect(nextSource).not.toBe(source);
    expect(await owner.readAssignment("persistent", ctx)).toEqual(task);
    faux.setResponses([fauxAssistantMessage(fauxToolCall("fake_hold", {}), { stopReason: "toolUse" }), fauxAssistantMessage("original assignee result")]);
    await start("persistent");
    await toolStarted;
    await owner.progress("persistent", "partial observation", () => true, ctx);
    expect(await owner.settle("persistent", () => true, ctx)).toBeUndefined();
    expect(await owner.readResult("persistent", ctx)).toBeUndefined();
    finish();
    await vi.waitFor(async () => expect(await owner.settle("persistent", () => true, ctx)).toMatchObject({ text: "original assignee result" }));
    expect((await owner.readAssignment("persistent", ctx))?.taskId).toBe(task.taskId);
  });
});

it("the existing halt rule denies a second tool boundary without needing to revoke the formal task", async () => {
  await scopedFixture(async ({ owner, assign, start, toolStarted, finish, effects, faux }) => {
    await assign("paused-tool");
    faux.setResponses([fauxAssistantMessage(fauxToolCall("fake_hold", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("fake_after", {}), { stopReason: "toolUse" }), fauxAssistantMessage("resumable task")]);
    const attempt = await start("paused-tool");
    await toolStarted;
    await withPilotHalt("target", async () => {
      finish();
      await vi.waitFor(async () => expect(await owner.submissionStatus(attempt.submissionId, ctx)).toBe("done"));
      expect(effects).toEqual(["hold"]);
    });
  });
});
