/* global process, setInterval */
import { writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { acquireInstanceLock } from "../../dist/src/bootstrap/instance-lock.js";
import { acceptRoomAssignment, claimRoomAssignment, RoomWorkflowTask } from "../../dist/src/frameworks/agent/room-task-commit.js";

const [file, marker, boundary] = process.argv.slice(2);
const lock = await acquireInstanceLock(file);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const registry = createRegistry();
registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, ctx);
const root = await harness.root(ctx);
const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
const actor = () => harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model, extensions: [] } }, ctx);
const source = await actor();
const target = await actor();
const assignment = { key: "same-dispatch", from: source.id, assignee: target.id, instruction: "synthetic" };
const paused = async data => {
  writeFileSync(marker, JSON.stringify({ assignment, ...data }));
  setInterval(() => { void lock; }, 60_000);
  return new Promise(() => {});
};
const accepted = await harness.commit(async tx => {
  const result = await acceptRoomAssignment(tx, root.id, assignment);
  if (boundary === "before-accept") await paused({});
  return result;
}, ctx);
if (boundary === "after-accept") await paused({ accepted });
const attempt = await harness.commit(async tx => {
  const claim = await claimRoomAssignment(tx, target, assignment.key);
  if (boundary === "before-claim") await paused({ accepted });
  return claim;
}, ctx);
await paused({ accepted, attempt });
