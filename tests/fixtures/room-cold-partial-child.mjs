/* global process, setInterval */
import { appendFileSync, writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { acquireInstanceLock } from "../../dist/src/bootstrap/instance-lock.js";
import { RoomPilotOwner } from "../../dist/src/frameworks/agent/room-pilot-owner.js";
import { acceptRoomAssignment, claimRoomAssignment, RoomWorkflowTask } from "../../dist/src/frameworks/agent/room-task-commit.js";

const [file, marker, mode, effects] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const registry = createRegistry();
const extension = defineExtension({ name: "cold-test", tools: [defineTool({
  name: "probe", description: "Only records synthetic invocations", parameters: { type: "object" },
  execute: async (_input, api) => {
    appendFileSync(effects, `${mode}:${api.conversationId}\n`);
    return new Promise(() => {});
  },
})] });
registry.install(extension);
registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
if (mode === "first-mark") {
  await RoomPilotOwner.open({ registeredFile: file, acquireLocalLock: acquireInstanceLock, harness: { models, registry },
    afterColdMark: async mark => {
      let lateOwnerDenied = false;
      try {
        await RoomPilotOwner.open({ registeredFile: file, acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
      } catch (error) { lateOwnerDenied = /single-writer guarantee/.test(String(error)); }
      writeFileSync(marker, JSON.stringify({ mark, calls: faux.state.callCount, lateOwnerDenied }));
      setInterval(() => {}, 60_000);
      await new Promise(() => {});
    },
  }, ctx);
} else {
  const lock = await acquireInstanceLock(file);
  setInterval(() => { void lock; }, 60_000);
  const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, ctx);
  const root = await harness.root(ctx);
  const actor = (extensions = []) => harness.createConversation({ ownership: { kind: "ownerless" }, agent: {
    model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions,
  } }, ctx);
  const source = await actor();
  const owned = await actor([extension]);
  const unknown = await actor([extension]);
  const assignment = { key: "owned", from: source.id, assignee: owned.id, instruction: "owned formal" };
  await harness.commit(tx => acceptRoomAssignment(tx, root.id, assignment), ctx);
  faux.setResponses([1, 2].map(() => fauxAssistantMessage(fauxToolCall("probe", {}), { stopReason: "toolUse" })));
  await harness.commit(tx => claimRoomAssignment(tx, owned, assignment.key), ctx);
  await unknown.submit({ type: "input", content: "no formal attribution" }, ctx);
  writeFileSync(marker, JSON.stringify({ owned: owned.id, unknown: unknown.id }));
}
