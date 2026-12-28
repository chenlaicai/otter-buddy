import { DurableReplyEvidence } from "@frameworks/agent/durable-reply-evidence";
import { chooseReplyOrigin } from "@usecases/ports/reply-origin";
import { it } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness, createRegistry, defineExtension, defineTool, hook, GenerationTask, ToolTask, type Conversation, type Submission, type GenerationCheckpoint, type ToolTaskInput, type EntryId, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
it("binds durable model requests to the exact placed entries despite late tools and reused call IDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-speak-evidence-"));
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const parked = deferred(), proceed = deferred();
  type RequestEvidence = { cutoff: EntryId; attempt: number; entries: EntryId[] };
  const evidence = new DurableReplyEvidence();
  evidence.begin("invoke");
  const requests = new Map<TaskId, RequestEvidence>();
  const calls: Array<{ label: string; owner: TaskId; assistant: EntryId; callId: string; request: RequestEvidence; lateLabel?: string }> = [];
  let harness: Harness | undefined;
  let conv: Conversation;
  let second: Submission | undefined;
  let lateBinding: Submission | undefined;
  const picked: Array<string | undefined> = [];
  const bind = (submission: Submission, entryId: string) => evidence.bind("invoke", submission, { entryId, excerpt: entryId, type: "user", conversationId: "test" });
  const speak = (label: string) => fauxAssistantMessage(
    fauxToolCall("probe_speak", { label }, { id: "reused-call" }), { stopReason: "toolUse" },
  );
  registry.install(defineExtension({
    name: "speak-origin-probe",
    tools: [defineTool({
      name: "probe_speak",
      description: "Record proof",
      parameters: Type.Object({ label: Type.String() }),
      execute: async ({ label }, api) => {
        const task = await harness?.getTask(api.taskId, ctx);
        assert.ok(task?.owner);
        const input = task.input as ToolTaskInput;
        assert.ok(input.kind === "model");
        assert.equal(input.callId, api.callId);
        const proof = await evidence.lookup(harness!, conv, api, ctx);
        picked.push(chooseReplyOrigin(proof?.inputs ?? [], proof?.allKnown ?? false, undefined)?.entryId);
        if (label === "B") assert.equal(chooseReplyOrigin(proof?.inputs ?? [], true, "A"), undefined);
        if (label === "Bprime") assert.equal(chooseReplyOrigin(proof?.inputs ?? [], true, "Bprime"), undefined);
        const request = requests.get(task.owner);
        assert.ok(request);
        const assistant = await conv.context(ctx, { at: input.assistant });
        assert.ok(assistant.entries.some(entry => entry.id === input.assistant));
        calls.push({
          label, assistant: input.assistant, callId: input.callId, owner: task.owner, request,
          lateLabel: second && (await second.status(ctx)).status,
        });
        return { output: [{ type: "text", text: "ok" }] };
      },
    })],
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api) => {
        await evidence.capture(harness!, conv, api, ctx);
        const task = await harness?.getTask(api.taskId, ctx);
        const checkpoint = task?.state.checkpoint as GenerationCheckpoint | undefined;
        assert.ok(checkpoint?.phase === "request");
        const view = await conv.context(ctx, { at: checkpoint.cutoff });
        assert.deepEqual(view.messages, messages);
        const entries = view.entries.filter((_, i) => view.contributions[i].some(message => message.role === "user"));
        requests.set(api.taskId, { cutoff: checkpoint.cutoff, attempt: checkpoint.attempt, entries: entries.map(e => e.id) });
      },
    }), hook(ToolTask, {
      beforeTool: async call => {
        if (call.arguments.label === "A") {
          parked.resolve();
          await proceed.promise;
        }
        if (call.arguments.label === "Bprime" && lateBinding) bind(lateBinding, "Bprime");
      },
    })],
  }));
  faux.setResponses([
    speak("A"), speak("C"), fauxAssistantMessage("finish C"),
    speak("B"), fauxAssistantMessage("finish B"), speak("Bprime"), fauxAssistantMessage("finish Bprime"),
  ]);
  try {
    harness = await Harness.open(await openNodeSqliteStorage(join(dir, "session.sqlite")), { models, registry }, ctx);
    const model = faux.getModel();
    conv = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id } } });
    const first = await conv.submit({ type: "input", content: "A" }, ctx);
    bind(first, "A");
    await parked.promise;
    second = await conv.submit({ type: "input", content: "same text", whenBusy: "followUp", whenIdle: "reject" }, ctx);
    bind(second, "B");
    const steer = await conv.submit({ type: "input", content: "late steer C", whenBusy: "steer", whenIdle: "reject" }, ctx);
    bind(steer, "C");
    assert.equal((await second.status(ctx)).status, "queued");
    const cancelled = await conv.submit({ type: "input", content: "cancelled", whenBusy: "followUp", whenIdle: "reject" }, ctx);
    assert.equal(await cancelled.abort(ctx), "aborted");
    const third = await conv.submit({ type: "input", content: "same text", whenBusy: "followUp", whenIdle: "reject" }, ctx);
    lateBinding = third;
    proceed.resolve();

    const settlements = await Promise.all([first, steer, second, third].map(submission => submission.wait(ctx)));
    const entries = settlements.map(settlement => {
      assert.ok(settlement.status === "done");
      return settlement.entry;
    });
    assert.deepEqual(calls.map(call => call.label), ["A", "C", "B", "Bprime"]);
    assert.equal(new Set(calls.map(call => call.callId)).size, 1);
    assert.equal(new Set(calls.map(call => call.owner)).size, 4);
    assert.equal(new Set(calls.map(call => call.assistant)).size, 4);
    assert.equal(new Set(entries).size, 4);
    assert.equal(calls[0].lateLabel, "queued");
    for (const [i, call] of calls.entries()) assert.deepEqual(call.request.entries, entries.slice(0, i + 1));
    const cancelledStatus = await cancelled.status(ctx);
    assert.equal(cancelledStatus.status, "unanswered");
    assert.equal(cancelledStatus.entry, undefined);
    // C shares a run with A, so implicit attribution is ambiguous. B is a fresh
    // SDK run; earlier A/C remain visible but are not candidates. Bprime is unbound.
    assert.deepEqual(picked, ["A", undefined, "B", undefined]);
  } finally {
    proceed.resolve();
    await harness?.close(ctx);
    await rm(dir, { recursive: true, force: true });
  }
});

it("uses a single authorized edge; null and an invalid choice never fall back", () => {
  const a = { type: "user" as const, entryId: "A", conversationId: "test", excerpt: "A" };
  const handoff = { ...a, entryId: "S", type: "handoff" as const };
  assert.deepEqual(chooseReplyOrigin([a], true, undefined), { entryId: "A", kind: "direct_input" });
  assert.equal(chooseReplyOrigin([a], false, undefined), undefined);
  assert.equal(chooseReplyOrigin([a], true, "history"), undefined);
  assert.equal(chooseReplyOrigin([a], true, null), undefined);
  assert.equal(chooseReplyOrigin([a, handoff], true, undefined), undefined);
  assert.deepEqual(chooseReplyOrigin([a, handoff], true, "A"), { entryId: "A", kind: "declared_reply" });
  assert.deepEqual(chooseReplyOrigin([a, handoff], true, "S"), { entryId: "S", kind: "handoff" });
});
