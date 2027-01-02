import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  Harness, createRegistry, defineExtension,
  type Conversation, type Harness as DurableHarness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasNaturalAnswer } from "../../../src/frameworks/agent/room-task-commit";
import { settleDurablePromptOutcome } from "../../../src/frameworks/agent/durable-prompt-outcome";
import { executeDurableYield } from "../../../src/frameworks/agent/durable-yield-execution";
import { toDurableTool, type DurableToolIdentity, type LegacyTool } from "../../../src/frameworks/agent/durable-tool-registry";
import type { YieldExitWitness } from "../../../src/frameworks/agent/yield-exit-evidence";
import { RoomUserAttemptObserver } from "../../../src/frameworks/agent/room-user-attempt-observer";

vi.setConfig({ testTimeout: 40_000 });

const dirs = new Set<string>();
const harnesses = new Set<DurableHarness>();

function textResponse(text: string, terminate = false) {
  return { content: [{ type: "text" as const, text }], details: {}, terminate };
}

function makeTools() {
  const noopTool: LegacyTool = {
    name: "noop", label: "noop", description: "noop tool", parameters: { type: "object" },
    execute: async () => textResponse("ok", false),
  };
  const yieldTool: LegacyTool = {
    name: "yield", label: "yield", description: "yield tool", parameters: {
      type: "object",
      properties: { to: { type: "array", items: { type: "string" } }, terminate: { type: "boolean" } },
    },
    execute: async (_callId, args) => textResponse("handover", args.terminate === true),
  };
  return { noopTool, yieldTool };
}

async function createFixture() {
  const dir = await mkdtemp(join(tmpdir(), "otter-prompt-outcome-"));
  dirs.add(dir);
  const model = fauxProvider({ provider: "outcome-test" });
  const models = createModels();
  models.setProvider(model.provider);
  const registry = createRegistry();
  const { noopTool, yieldTool } = makeTools();
  const noopRegistration = toDurableTool(noopTool);
  const baseExtension = defineExtension({ name: "outcome-base", tools: [noopRegistration] });
  registry.install(baseExtension);

  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "session.sqlite")), { models, registry }, ctx);
  harnesses.add(harness);
  const conversation = await harness.root(ctx);

  async function attachTools(target: Conversation, witnessList: YieldExitWitness[], invokeId: string) {
    // Mirrors DurableSession.customToolRegistrations + executeYieldTool wiring for yield.
    const host: Parameters<typeof executeDurableYield>[0] = {
      harness, conversation: target, invokeId, witnessList,
      currentTeamInputs: new Map(), ordinaryRoomDispatch: false,
      isCurrent: (expectedInvoke, expectedWitnesses) => expectedInvoke === invokeId && expectedWitnesses === witnessList,
      isLiveTool: async () => true,
    };
    const yieldReg = toDurableTool({
      ...yieldTool,
      executeWithDurableIdentity: (identity: DurableToolIdentity, args: Record<string, unknown>, signal?: AbortSignal) =>
        executeDurableYield(host, yieldTool, identity, args, signal),
    });
    const extension = defineExtension({ name: `outcome-tools-${invokeId}`, tools: [noopRegistration, yieldReg] });
    registry.install(extension);
    await target.configure({
      model: { provider: model.getModel().provider, modelId: model.getModel().id },
      extensions: [extension],
    }, ctx);
  }

  async function seedGenerations(rounds = 515) {
    await attachTools(conversation, [], "seed");
    model.setResponses([
      ...Array.from({ length: rounds }, () => fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" })),
      fauxAssistantMessage("seed finished"),
    ]);
    const seed = await conversation.submit({ type: "input", content: "seed history" }, ctx);
    const settled = await seed.wait(ctx);
    expect(settled.status).toBe("done");
  }

  return { harness, conversation, model, attachTools, seedGenerations };
}

afterEach(async () => {
  for (const harness of harnesses) {
    await harness.close(ctx);
    harnesses.delete(harness);
  }
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs.clear();
});

describe("hasNaturalAnswer", () => {
  it("verifies a completed answer beyond 512 historical generation tasks via exact provenance", async () => {
    const fixture = await createFixture();
    await fixture.seedGenerations(515);

    fixture.model.setResponses([fauxAssistantMessage("final natural answer")]);
    const submission = await fixture.conversation.submit({ type: "input", content: "now answer" }, ctx);
    const settled = await submission.wait(ctx);
    expect(settled.status).toBe("done");
    if (settled.type !== "input" || !settled.answer) throw new Error("expected settled input answer");

    const verified = await fixture.harness.commit(tx => hasNaturalAnswer(tx, fixture.conversation.id, settled.answer!), ctx);
    expect(verified).toBe(true);

    // Cross-conversation lookup must not accept this conversation's answer.
    const other = await fixture.harness.commit(tx => tx.createConversation({ ownership: { kind: "ownerless" } }), ctx);
    const cross = await fixture.harness.commit(tx => hasNaturalAnswer(tx, other.id, settled.answer!), ctx);
    expect(cross).toBe(false);
  });

  it("rejects entries that are not the completed answer of their producing generation task", async () => {
    const fixture = await createFixture();
    await fixture.attachTools(fixture.conversation, [], "neg-1");
    fixture.model.setResponses([
      fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("completed text"),
    ]);
    const submission = await fixture.conversation.submit({ type: "input", content: "run tools" }, ctx);
    const settled = await submission.wait(ctx);
    expect(settled.status).toBe("done");
    if (settled.type !== "input" || !settled.answer) throw new Error("expected settled input answer");

    const entries = await fixture.harness.commit(
      tx => tx.scanEntries({ conversationId: fixture.conversation.id }, 50), ctx,
    );
    const nonGenerationEntries = entries.items.filter(e => e.byTaskId !== undefined && e.id !== settled.answer);
    expect(nonGenerationEntries.length).toBeGreaterThan(0);

    const results = await fixture.harness.commit(async tx => ({
      inputEntry: await hasNaturalAnswer(tx, fixture.conversation.id, settled.entry),
      nonGeneration: await hasNaturalAnswer(tx, fixture.conversation.id, nonGenerationEntries[0]!.id),
      answer: await hasNaturalAnswer(tx, fixture.conversation.id, settled.answer!),
    }), ctx);
    expect(results).toEqual({ inputEntry: false, nonGeneration: false, answer: true });
  });
});

describe("settleDurablePromptOutcome", () => {
  it("does not reject a natural answer after a parallel terminate yield on a long session", async () => {
    const fixture = await createFixture();
    await fixture.seedGenerations(515);

    const witnesses: YieldExitWitness[] = [];
    const invokeId = "invoke-long-parallel";
    await fixture.attachTools(fixture.conversation, witnesses, invokeId);
    const observer = new RoomUserAttemptObserver(invokeId, fixture.harness, fixture.conversation, ctx);
    await observer.start();
    try {
      // Same parallel shape as inv=24fac7ce: yield(terminate:true) alongside another tool, then natural answer.
      fixture.model.setResponses([
        fauxAssistantMessage([
          fauxToolCall("yield", { to: ["user"], terminate: true }),
          fauxToolCall("noop", {}),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage("final natural answer after parallel yield"),
      ]);
      const submission = await fixture.conversation.submit({ type: "input", content: "handover then finish" }, ctx);
      const settled = await submission.wait(ctx);
      await fixture.conversation.waitForIdle(ctx);
      expect(settled).toMatchObject({ type: "input", status: "done" });
      expect(witnesses.length).toBeGreaterThan(0);

      const outcome = await settleDurablePromptOutcome({
        harness: fixture.harness, conversation: fixture.conversation, context: ctx, settled,
        explicitExits: witnesses, observer,
        currentTeamInputs: new Map(), ordinaryRoomDispatch: false,
      });
      expect(outcome).toBeDefined();
    } finally {
      observer.close();
    }
  });

  it("still reports explicit yield termination cleanly (regression guard)", async () => {
    const fixture = await createFixture();
    const witnesses: YieldExitWitness[] = [];
    const invokeId = "invoke-explicit-clean";
    await fixture.attachTools(fixture.conversation, witnesses, invokeId);

    fixture.model.setResponses([
      fauxAssistantMessage(fauxToolCall("yield", { to: ["user"], terminate: true }), { stopReason: "toolUse" }),
    ]);
    const submission = await fixture.conversation.submit({ type: "input", content: "yield now" }, ctx);
    const settled = await submission.wait(ctx);
    await fixture.conversation.waitForIdle(ctx);
    expect(settled).toMatchObject({ type: "input", status: "done" });
    expect(witnesses).toHaveLength(1);

    const outcome = await settleDurablePromptOutcome({
      harness: fixture.harness, conversation: fixture.conversation, context: ctx, settled,
      explicitExits: witnesses,
      currentTeamInputs: new Map(), ordinaryRoomDispatch: false,
    });
    expect(outcome).toEqual({});
  });

  it("does not reject a natural answer merely because explicitExits carries another run's witness", async () => {
    const fixture = await createFixture();
    await fixture.seedGenerations(515);

    const witnesses: YieldExitWitness[] = [];
    await fixture.attachTools(fixture.conversation, witnesses, "invoke-cross-witness-a");
    fixture.model.setResponses([
      fauxAssistantMessage(fauxToolCall("yield", { to: ["user"], terminate: true }), { stopReason: "toolUse" }),
    ]);
    const otherSubmission = await fixture.conversation.submit({ type: "input", content: "other run yield" }, ctx);
    const otherSettled = await otherSubmission.wait(ctx);
    expect(otherSettled).toMatchObject({ type: "input", status: "done" });
    expect(witnesses).toHaveLength(1);

    // Shared witness list containing another run's real witness, as DurableSession.explicitYieldExits holds.
    // Production mixes in successor-run witnesses after submission.wait; verification matches witnesses by
    // entry/answer/slot, so membership of a non-matching run's witness is equivalent regardless of ordering.
    await fixture.attachTools(fixture.conversation, witnesses, "invoke-cross-witness-b");
    fixture.model.setResponses([fauxAssistantMessage("original run natural answer")]);
    const submission = await fixture.conversation.submit({ type: "input", content: "original natural run" }, ctx);
    const settled = await submission.wait(ctx);
    await fixture.conversation.waitForIdle(ctx);
    expect(settled).toMatchObject({ type: "input", status: "done" });

    await expect(settleDurablePromptOutcome({
      harness: fixture.harness, conversation: fixture.conversation, context: ctx, settled,
      explicitExits: witnesses,
      currentTeamInputs: new Map(), ordinaryRoomDispatch: false,
    })).resolves.toBeDefined();
  });
});
