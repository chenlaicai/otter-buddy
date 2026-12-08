import { withPilotHalt } from "../../helpers/room-pilot-halt";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { RoomPilotDirectory } from "../../../src/bootstrap/room-pilot-discovery";
import { routeSyntheticRoom } from "../../../src/bootstrap/room-pilot-host";
import { closeSyntheticReceiver, confirmSyntheticReceiver } from "../../../src/bootstrap/room-pilot-receipt";
import { ROOM_PILOT_MODE } from "../../../src/entities/conversation/execution-mode";
import { openExistingDurableStorageReadOnly } from "../../../src/frameworks/agent/durable-slice-source";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { recoverRoomResultPage, type RoomPilotRegistration } from "../../../src/bootstrap/room-pilot-yield";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";
import { SqliteEntryRepository } from "../../../src/frameworks/db/conversation/sqlite-entry-repository";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { SendEntry } from "../../../src/usecases/conversation/send-entry";
import { createTestLogger } from "../../helpers/logger";
import { createTestDb } from "../../helpers/db";

function restartRegistry() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const replay = vi.fn();
  registry.install(defineExtension({ name: "crash-probe", tools: [defineTool({
    name: "crash_probe", description: "Detect any replay of the synthetic tool", parameters: { type: "object" },
    execute: async () => { replay(); return { output: [] }; },
  })] }));
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  return { models, registry, faux, replay };
}

it("fails closed when a pilot receiver tries the existing closeInvoke path without a pilot terminal route", async () => {
  const db = createTestDb();
  try {
    db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('room','synthetic','active','now','now')").run();
    db.prepare("INSERT INTO otters (id,name,type,created_at) VALUES ('source','source','big','now')").run();
    const logger = createTestLogger();
    const repos = initRepositories(db, logger);
    const send = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
    const identity = { conversationId: "room", otterId: "source" };
    const created = await send.createInvoke({ ...identity, metadata: { executionMode: ROOM_PILOT_MODE } });
    const params = { ...identity, invokeId: created.invoke.id };
    const spoken = await send.createSpeakEntry({ ...params, body: "I received the synthetic report" });
    await expect(send.closeInvoke({ ...params, speakEntryId: spoken.entry.id, closedWith: ["user"] })).rejects.toThrow("当前回合不能终结");
    expect((await repos.invoke.getInvokeById(created.invoke.id))?.status).toBe("running");
    expect(db.prepare("SELECT 1 FROM entries WHERE invoke_id=? AND entry_type='invoke_end'").get(created.invoke.id)).toBeUndefined();
  } finally { db.close(); }
});

async function acknowledgeReceiver(db: ReturnType<typeof createTestDb>, registration: RoomPilotRegistration, key: string, fixture: { faux: ReturnType<typeof fauxProvider>; old: ConversationId }) {
  const { faux, old: previousBinding } = fixture;
  const { owner } = registration;
  const result = (await owner.readResult(key, ctx))!;
  const receipt = db.prepare("SELECT id FROM entries WHERE json_extract(metadata,'$.eventType')='room_result'").get() as { id: string };
  db.prepare("INSERT INTO otters (id,name,type,created_at) VALUES ('source','source','big','now')").run();
  db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES ('source','room','source')").run();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const send = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  const common = { conversationId: registration.room, otterId: "source" };
  const actor = (await registration.resolve("source"))!;
  const start = () => send.createInvoke({ ...common, triggerEntryId: receipt.id, metadata: { executionMode: ROOM_PILOT_MODE, roomGeneration: 1, roomRecipientBinding: String(actor) } });
  const receiver = await start();
  const acknowledge = () => confirmSyntheticReceiver(db, registration, result, { invokeId: receiver.invoke.id, otterId: "source", binding: actor, current: () => true }, ctx);
  await expect(acknowledge()).rejects.toThrow("completion is unverified");
  await expect(owner.retire(() => true, ctx)).rejects.toThrow("receiver_unverified");
  faux.setResponses([fauxAssistantMessage("received the original report")]);
  await owner.ordinary(actor, result.text, `receive:${receipt.id}`, () => true, ctx);
  let answer: string | undefined;
  await vi.waitFor(async () => {
    answer = await owner.readOrdinaryAnswer(actor, `receive:${receipt.id}`, ctx);
    expect(answer).toBe("received the original report");
  });
  const params = { ...common, invokeId: receiver.invoke.id };
  const speech = await send.createSpeakEntry({ ...params, body: answer! });
  const close = (speakEntryId: string, current = () => true) => closeSyntheticReceiver(send, { ...registration, generation: 1 }, { ...params, key, binding: actor, speakEntryId, current }, ctx);
  const withdrawn = await start();
  const cancelled = { ...common, invokeId: withdrawn.invoke.id };
  const old = await send.createSpeakEntry({ ...cancelled, body: "cancelled receiver" });
  await send.createInvokeEndEntry({ ...cancelled, status: "aborted" });
  await expect(closeSyntheticReceiver(send, { ...registration, generation: 1 }, { ...cancelled, key, binding: actor, speakEntryId: old.entry.id, current: () => true }, ctx)).rejects.toThrow("接收轮已变化");
  await expect(close(speech.entry.id, () => false)).rejects.toThrow("接收轮已变化");
  db.prepare("UPDATE conversation_participants SET status='left' WHERE otter_id='source'").run();
  await expect(close(speech.entry.id)).rejects.toThrow("接收轮已变化");
  db.prepare("UPDATE conversation_participants SET status='active' WHERE otter_id='source'").run();
  await expect(closeSyntheticReceiver(send, { ...registration, generation: 2 }, { ...params, key, binding: actor, speakEntryId: speech.entry.id, current: () => true }, ctx)).rejects.toThrow("接收轮已变化");
  await expect(closeSyntheticReceiver(send, { ...registration, generation: 1 }, { ...params, key, binding: previousBinding, speakEntryId: speech.entry.id, current: () => true }, ctx)).rejects.toThrow("original report recipient");
  const latest = await send.createSpeakEntry({ ...params, body: answer! });
  await expect(close(speech.entry.id)).rejects.toThrow("接收轮已变化");
  await withPilotHalt("source", async () => { await expect(close(latest.entry.id)).rejects.toThrow("接收轮已变化"); });
  await close(latest.entry.id);
  const duplicate = await start();
  const duplicateParams = { ...common, invokeId: duplicate.invoke.id };
  const repeat = await send.createSpeakEntry({ ...duplicateParams, body: "duplicate" });
  await expect(closeSyntheticReceiver(send, { ...registration, generation: 1 }, { ...duplicateParams, key, binding: actor, speakEntryId: repeat.entry.id, current: () => true }, ctx)).rejects.toThrow("接收轮已变化");
  await withPilotHalt("source", async () => { await expect(acknowledge()).rejects.toThrow("completion is unverified"); });
  await acknowledge();
  await acknowledge();
  expect((await repos.invoke.getInvokeById(receiver.invoke.id))?.status).toBe("completed");
  expect(db.prepare("SELECT id FROM entries WHERE invoke_id=? AND entry_type='invoke_end'").all(receiver.invoke.id)).toHaveLength(1);
  return { result, invokeId: receiver.invoke.id };
}

it("restores a completed answer after SIGKILL and confirms one business report despite a lost projection receipt", async () => {
  await access(resolve("dist/src/frameworks/agent/room-pilot-owner.js"));
  const dir = await mkdtemp(join(tmpdir(), "otter-room-result-kill-"));
  const registeredFile = join(dir, "room.sqlite");
  const marker = join(dir, "answer.json");
  const child = spawn(process.execPath, [resolve("tests/fixtures/room-owner-crash-child.mjs"), registeredFile, marker, "answered"], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", data => { stderr += String(data); });
  const db = createTestDb();
  db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('room','synthetic','active','now','now')").run();
  const repo = new SqliteEntryRepository(db);
  let owner: RoomPilotOwner | undefined;
  try {
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      await access(marker);
    }, { timeout: 5000 });
    const { from, assignee, key } = JSON.parse(await readFile(marker, "utf8")) as { from: ConversationId; assignee: ConversationId; key: string };
    expect(child.kill("SIGKILL")).toBe(true);
    expect((await exited)[1]).toBe("SIGKILL");
    const { models, registry, faux, replay } = restartRegistry();
    owner = await RoomPilotOwner.open({ registeredFile, acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
    let active = false;
    const ready = await owner.bind({ otterId: "source", generation: 2 }, {
      model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [],
    }, ctx);
    expect(ready).not.toBe(from);
    const other = await owner.bind({ otterId: "same-name", generation: 1 }, {
      model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [],
    }, ctx);
    const registration: RoomPilotRegistration = { room: "room", owner, resolve: async actor => new Map([["source", ready], ["same-name", other]]).get(actor), current: (actor, bound) => (actor === "source" && bound === ready) || (actor === "same-name" && bound === other),
      resultCurrent: (_key, source, target) => active && source === from && target === assignee };
    const reports = () => db.prepare("SELECT body FROM entries WHERE json_extract(metadata,'$.eventType')='room_result'").all();
    expect(reports()).toEqual([]);
    const project = repo.projectRoomResult.bind(repo);
    await recoverRoomResultPage(registration, project, ctx);
    expect(reports()).toEqual([]);
    expect(await owner.retirementBlocker(key, ctx)).toBe("workflow_unsettled");
    active = true;
    await expect(recoverRoomResultPage(registration, async (entry, current) => {
      expect(await owner?.retirementBlocker(key, ctx)).toBe("result_unprojected");
      await expect(owner?.retire(() => true, ctx)).rejects.toThrow("result_unprojected");
      await project(entry, current);
      throw new Error("lost projection receipt");
    }, ctx)).rejects.toThrow("lost projection receipt");
    expect(reports()).toEqual([{ body: "persisted final answer" }]);
    await Promise.all([recoverRoomResultPage(registration, project, ctx), recoverRoomResultPage(registration, project, ctx)]);
    expect(reports()).toEqual([{ body: "persisted final answer" }]);
    expect(faux.state.callCount).toBe(0);
    expect(replay).not.toHaveBeenCalled();
    expect(await owner.retirementBlocker(key, ctx)).toBe("receiver_unverified");
    const projected = (await owner.readResult(key, ctx))!;
    const wrong = { invokeId: "wrong", current: () => true };
    await expect(confirmSyntheticReceiver(db, registration, projected, { ...wrong, otterId: "source", binding: from }, ctx)).rejects.toThrow("original report recipient");
    await expect(confirmSyntheticReceiver(db, registration, projected, { ...wrong, otterId: "same-name", binding: other }, ctx)).rejects.toThrow("original report recipient");
    const confirmation = await acknowledgeReceiver(db, registration, key, { faux, old: from });
    await owner.close();
    owner = await RoomPilotOwner.open({ registeredFile, acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
    await confirmSyntheticReceiver(db, { ...registration, owner }, confirmation.result, { invokeId: confirmation.invokeId, otterId: "source", binding: ready, current: () => true }, ctx);
    await expect(owner.retire(() => false, ctx)).rejects.toThrow("authorization denied");
    await owner.retire(() => true, ctx);
    await expect(owner.accept({ key: "late", from, assignee, instruction: "late" }, ctx)).rejects.toThrow("owner is closed");
    const options = { registeredFile, acquireLocalLock: acquireInstanceLock, harness: { models, registry } };
    const directory = new RoomPilotDirectory(db);
    directory.register("room", registeredFile);
    const handlers = { pilot: async (file: string) => RoomPilotOwner.open({ ...options, registeredFile: file }, ctx), legacy: async () => "legacy" };
    await expect(routeSyntheticRoom<RoomPilotOwner | string>(directory, { room: "room", generation: 1 }, handlers)).rejects.toThrow("historical reads only");
    await expect(routeSyntheticRoom<RoomPilotOwner | string>(directory, { room: "room", generation: 2 }, handlers)).rejects.toThrow("Unknown generation");
    await expect(routeSyntheticRoom<RoomPilotOwner | string>(directory, { room: "legacy", generation: 1 }, handlers)).resolves.toBe("legacy");
    const history = await Harness.open(await openExistingDurableStorageReadOnly(registeredFile), { models, registry, readOnly: true }, ctx);
    try {
      const entries = (await (await history.root(ctx)).entries({}, 16, undefined, ctx)).items;
      expect(entries.filter(entry => entry.kind === "otter.receiver-ended")).toHaveLength(1);
      expect(entries.filter(entry => entry.kind === "otter.assignment")).toHaveLength(1);
      expect(entries.map(entry => entry.kind)).toEqual(expect.arrayContaining(["otter.assignment", "otter.result", "otter.receiver-ended", "otter.room-retired"]));
    } finally { await history.close(ctx); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await owner?.close();
    db.close();
    await rm(dir, { recursive: true });
  }
}, 15_000);
