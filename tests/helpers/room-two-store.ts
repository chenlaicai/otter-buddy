import type Database from "better-sqlite3";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { acquireInstanceLock } from "../../src/bootstrap/instance-lock";
import { initRepositories } from "../../src/bootstrap/repositories";
import { roomPilotYieldAcceptor } from "../../src/bootstrap/room-pilot-yield";
import { ROOM_PILOT_MODE } from "@entities/conversation/execution-mode";
import { RoomPilotOwner } from "@frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "@frameworks/agent/room-task-commit";
import { SendEntry } from "@usecases/conversation/send-entry";
import { createTestLogger } from "./logger";

const identity = { conversationId: "room", otterId: "source" };

export async function twoStoreRoom(db: Database.Database, file: string, hook?: (phase: "business" | "pi") => Promise<void>) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  const pilot = await RoomPilotOwner.open({ registeredFile: file, acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
  const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
  const from = await pilot.bind({ otterId: "source", generation: 1 }, { model, extensions: [] }, ctx);
  const target = await pilot.bind({ otterId: "target", generation: 1 }, { model, extensions: [] }, ctx);
  const accept = roomPilotYieldAcceptor({ room: "room", owner: pilot, resolve: async actor => ({ source: from, target })[actor], current: () => true });
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const send = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger, acceptRoomYield: async fence => {
    await hook?.("business");
    const receipt = await accept(fence);
    await hook?.("pi");
    return receipt;
  } });
  const registration = { room: "room", generation: 1, owner: pilot, resolve: async (actor: string) => ({ source: from, target })[actor],
    current: (actor: string, binding: typeof from) => ({ source: from, target })[actor] === binding };
  return { pilot, faux, from, target, send, registration, entries: repos.entry, sdk: { models, registry },
    yieldTo: (invokeId: string, speakEntryId: string) => send.createYieldEntry({ ...identity, invokeId, speakEntryId, yieldTargets: ["target"] }),
  };
}

export async function createRoomSpeech(db: Database.Database, send: SendEntry) {
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('room','fixture','active','now','now')").run();
  for (const actor of ["source", "target"]) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(actor, actor, actor === "source" ? "big" : "small");
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?,'room',?)").run(actor, actor);
  }
  const attempt = await send.createInvoke({ ...identity, metadata: { executionMode: ROOM_PILOT_MODE } });
  const invokeId = attempt.invoke.id;
  const speech = await send.createSpeakEntry({ ...identity, invokeId, body: "original persisted instruction" });
  return { invokeId, speakEntryId: speech.entry.id };
}
