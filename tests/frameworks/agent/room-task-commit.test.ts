import { acceptRoomAssignment, claimRoomAssignment } from "../../helpers/legacy-room-ledger";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, expect, it, vi } from "vitest";
import { bindRoomSession } from "../../../src/frameworks/agent/room-session-binding";
import { RoomFormalSlot, RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";

vi.setConfig({ testTimeout: 20_000 });
const dirs = new Set<string>();
const sessions = new Set<Awaited<ReturnType<typeof Harness.open>>>();

afterEach(async () => {
  for (const harness of sessions) await harness.close(ctx);
  sessions.clear();
  for (const dir of dirs) await rm(dir, { recursive: true });
  dirs.clear();
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-task-"));
  dirs.add(dir);
  const file = join(dir, "room.sqlite");
  const sourceModel = fauxProvider({ provider: "room-source" });
  const targetModel = fauxProvider({ provider: "room-target" });
  const models = createModels();
  models.setProvider(sourceModel.provider);
  models.setProvider(targetModel.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  const extension = (actor: string) => defineExtension({ name: actor, tools: [defineTool({
    name: "actor_identity", description: "Return the synthetic actor identity", parameters: { type: "object" },
    execute: async () => ({ output: [{ type: "text", text: actor }] }),
  })] });
  const sourceExtension = extension("source");
  const targetExtension = extension("target");
  registry.install(sourceExtension);
  registry.install(targetExtension);
  const open = async () => {
    const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, ctx);
    sessions.add(harness);
    return harness;
  };
  const harness = await open();
  const root = await harness.root(ctx);
  const bind = (owner: typeof harness, actor: "source" | "target", generation = "1") => {
    const isSource = actor === "source";
    const model = (isSource ? sourceModel : targetModel).getModel();
    return bindRoomSession(owner, { otterId: actor, generation }, {
      model: { provider: model.provider, modelId: model.id }, extensions: [isSource ? sourceExtension : targetExtension],
    }, ctx);
  };
  const [from, target] = await Promise.all([bind(harness, "source"), bind(harness, "target")]);
  return { open, harness, root, from, target, bind, sourceModel, targetModel };
}

it("rolls back the assignment and the formal claim separately, then reopens the exact committed submission", async () => {
  const { open, harness, root, from, target, bind, targetModel } = await fixture();
  const assignment = { key: "dispatch-1", from: from.id, assignee: target.id, instruction: "inspect a synthetic result" };
  const accept = () => harness.commit(tx => acceptRoomAssignment(tx, root.id, assignment), ctx);
  await expect(harness.commit(async tx => {
    await acceptRoomAssignment(tx, root.id, assignment);
    throw new Error("before accept commit");
  }, ctx)).rejects.toThrow("before accept commit");
  expect((await root.entries({}, 10, undefined, ctx)).items).toEqual([]);
  expect((await harness.inspect(ctx)).tasks).toEqual([]);

  const accepted = await accept();
  expect(await accept()).toEqual(accepted);
  expect((await harness.getTask(accepted.taskId, ctx))?.conversationId).toBe(root.id);
  expect((await root.entries({}, 10, undefined, ctx)).items.map(entry => entry.id)).toEqual([accepted.entryId]);
  await expect(harness.commit(tx => claimRoomAssignment(tx, from, assignment.key), ctx)).rejects.toThrow("not bound");
  await expect(harness.commit(async tx => {
    await claimRoomAssignment(tx, target, assignment.key);
    throw new Error("before claim commit");
  }, ctx)).rejects.toThrow("before claim commit");
  expect((await harness.snapshot(RoomFormalSlot, target.id, ctx))?.keys ?? []).toEqual([]);
  expect(await harness.commit(tx => tx.submissionByRequest(target.id, "otter.formal:dispatch-1"), ctx)).toBeUndefined();
  expect(targetModel.state.callCount).toBe(0);

  targetModel.setResponses([fauxAssistantMessage("done")]);
  const [claim, duplicate] = await Promise.all([1, 2].map(() => harness.commit(tx => claimRoomAssignment(tx, target, assignment.key), ctx)));
  expect(duplicate).toEqual(claim);
  expect((await harness.snapshot(RoomFormalSlot, target.id, ctx))?.keys).toEqual([assignment.key]);
  await (await harness.submission(claim.submissionId, ctx))!.wait(ctx);
  await harness.close(ctx);
  sessions.delete(harness);

  const reopened = await open();
  const originalTarget = await bind(reopened, "target");
  expect(originalTarget.id).toBe(target.id);
  expect((await bind(reopened, "source")).id).toBe(from.id);
  expect(await reopened.commit(tx => acceptRoomAssignment(tx, root.id, assignment), ctx)).toEqual(accepted);
  expect(await reopened.commit(tx => claimRoomAssignment(tx, originalTarget, assignment.key), ctx)).toEqual(claim);
  expect((await reopened.inspect(ctx)).scheduling).toBe("paused");
  expect(await reopened.commit(tx => tx.submission(claim.submissionId), ctx)).toMatchObject({ conversationId: target.id, status: "done" });
  expect(targetModel.state.callCount).toBe(1);
});

it("routes same-named tools to each conversation's configured actor and keeps their transcripts separate", async () => {
  const { harness, root, from, target, bind, sourceModel, targetModel } = await fixture();
  expect(new Set([root.id, from.id, target.id]).size).toBe(3);
  const [newGeneration, duplicate] = await Promise.all([bind(harness, "target", "2"), bind(harness, "target", "2")]);
  expect(newGeneration.id).not.toBe(target.id);
  expect(duplicate.id).toBe(newGeneration.id);
  expect((await harness.commit(tx => tx.scanConversations({}, 10), ctx)).items).toHaveLength(4);
  for (const model of [sourceModel, targetModel]) model.setResponses([
    fauxAssistantMessage(fauxToolCall("actor_identity", {}), { stopReason: "toolUse" }), fauxAssistantMessage("done"),
  ]);
  await Promise.all([from, target].map(async (actor, index) => {
    const submission = await actor.submit({ type: "input", content: `private input ${index}` }, ctx);
    expect(await submission.wait(ctx)).toMatchObject({ status: "done" });
  }));
  for (const [actor, own, input, provider] of [[from, "source", 0, "room-source"], [target, "target", 1, "room-target"]] as const) {
    const { entries } = await actor.context(ctx);
    const messages = entries.flatMap(entry => entry.model ?? []);
    expect(messages.filter(message => message.role === "toolResult").map(message => message.content)).toEqual([[{ type: "text", text: own }]]);
    expect(messages.filter(message => message.role === "user").map(message => message.content)).toEqual([`private input ${input}`]);
    expect((await actor.agent(ctx)).model?.provider).toBe(provider);
  }
});
