/* global process, setInterval, setTimeout */
import { writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { acquireInstanceLock } from "../../dist/src/bootstrap/instance-lock.js";
import { RoomPilotOwner } from "../../dist/src/frameworks/agent/room-pilot-owner.js";
import { RoomWorkflowTask } from "../../dist/src/frameworks/agent/room-task-commit.js";

const [registeredFile, marker, mode] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const registry = createRegistry();
const extension = defineExtension({ name: "crash-probe", tools: [defineTool({
  name: "crash_probe", description: "Only writes a marker in the temporary fixture", parameters: { type: "object" },
  execute: async () => {
    if (mode === "answered") return { output: [{ type: "text", text: "synthetic tool result" }] };
    writeFileSync(marker, JSON.stringify({ from, assignee, accepted }));
    await new Promise(() => {});
  },
})] });
registry.install(extension);
registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
const owner = await RoomPilotOwner.open({ registeredFile, acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
const from = await owner.bind({ otterId: "source", generation: 1 }, { model, extensions: [] }, ctx);
const assignee = await owner.bind({ otterId: "old-target", generation: 1 }, { model, extensions: [extension] }, ctx);
const key = mode === "answered" ? JSON.stringify(["room", "invoke", "speak"]) : "killed";
const accepted = await owner.accept({ key, from, assignee, ...(mode === "answered" ? { recipientId: "source" } : {}), instruction: "crash fixture" }, ctx);
faux.setResponses([fauxAssistantMessage(fauxToolCall("crash_probe", {}), { stopReason: "toolUse" }),
  ...(mode === "answered" ? [fauxAssistantMessage("persisted final answer")] : [])]);
const attempt = await owner.claim(assignee, key, ctx);
if (mode === "answered") {
  while (await owner.submissionStatus(attempt.submissionId, ctx) !== "done") await new Promise(resolve => setTimeout(resolve, 20));
  writeFileSync(marker, JSON.stringify({ from, assignee, key }));
}
setInterval(() => {}, 60_000);
