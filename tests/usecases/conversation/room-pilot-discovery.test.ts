import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { expect, it, vi } from "vitest";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { discoverRoomPilotPage, pollRoomPilotDirectory, RoomPilotDirectory, type DiscoveryHint } from "../../../src/bootstrap/room-pilot-discovery";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";

it("persists discovery across empty rooms and retries a missing room without blocking later work", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "otter-directory-"));
  const file = (room: string) => join(tmp, `${room}.sqlite`);
  let db = new Database(file("directory"));
  let directory = new RoomPilotDirectory(db);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  const sdk = { models, registry };
  const open = (room: string) => RoomPilotOwner.open({ registeredFile: file(room), acquireLocalLock: acquireInstanceLock, harness: sdk }, ctx);
  const agent = { model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [] };
  async function seed(room: string) {
    const owner = await open(room);
    try {
      const from = await owner.bind({ otterId: "source", generation: 1 }, agent, ctx);
      const assignee = await owner.bind({ otterId: "target", generation: 1 }, agent, ctx);
      return await owner.accept({ key: JSON.stringify([room, "invoke", "speak"]), from, assignee, instruction: "cold fixture" }, ctx);
    } finally { await owner.close(); }
  }
  try {
    for (const room of ["a", "b", "missing", "z"]) directory.register(room, file(room));
    for (const room of ["a", "b"]) await (await open(room)).close();
    const accepted = await seed("z");
    const hints: DiscoveryHint[] = [];
    const scan = () => discoverRoomPilotPage(directory, sdk, 2, ctx, async hint => { hints.push(hint); });
    await scan();
    expect(hints).toEqual([]);
    db.close();
    db = new Database(file("directory"));
    directory = new RoomPilotDirectory(db);
    const before = await readFile(file("z"));
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 5000);
    try {
      await pollRoomPilotDirectory(directory, { ...sdk, limit: 2, intervalMs: 20, signal: stop.signal }, ctx,
        async hint => { hints.push(hint); stop.abort(); });
    } finally { clearTimeout(timer); }
    expect(await readFile(file("z"))).toEqual(before);
    expect(hints).toEqual([{ room: "z", generation: 1, key: accepted.key, kind: "claim" }]);
    expect(faux.state.callCount).toBe(0);
    const versioned = new Database(file("z"));
    const future = CURRENT_SQLITE_SCHEMA_VERSION + 1;
    versioned.prepare("UPDATE durable_schema SET version=? WHERE singleton=1").run(future);
    for (let page = 0; page < 3; page++) await scan();
    expect(db.prepare("SELECT read_state FROM pilot_rooms WHERE room='z'").get()).toEqual({ read_state: "retry" });
    expect(versioned.prepare("SELECT MAX(version) AS version FROM durable_schema").get()).toEqual({ version: future });
    versioned.prepare("UPDATE durable_schema SET version=? WHERE singleton=1").run(CURRENT_SQLITE_SCHEMA_VERSION);
    versioned.close();
    const next = await seed("missing");
    for (let page = 0; page < 3; page++) await scan();
    expect(hints).toContainEqual({ room: "missing", generation: 1, key: next.key, kind: "claim" });

    const secondDb = new Database(":memory:");
    const firstSweep = new RoomPilotDirectory(secondDb);
    firstSweep.register("renamed-last", file("a"));
    firstSweep.register("notify", file("z"));
    firstSweep.register("slow-read", file("slow"));
    firstSweep.register("already-registered", file("missing"));
    const watermark = firstSweep.page(1);
    firstSweep.advance(watermark.version, watermark.next);
    firstSweep.register("renamed-last", file("new-generation"), 2);
    const nextGeneration = await seed("new-generation");
    const seen: string[] = [];
    const { openExistingDurableStorageReadOnly } = await import("../../../src/frameworks/agent/durable-slice-source");
    await discoverRoomPilotPage(firstSweep, { ...sdk, budgetMs: 80, openStorage: filename => {
      if (filename === file("slow")) return new Promise(() => {});
      return openExistingDurableStorageReadOnly(filename);
    } }, 64, ctx, async ({ room }, signal) => {
      if (room === "notify") await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      else seen.push(room);
    });
    expect(seen).toEqual(["already-registered"]);
    expect(firstSweep.page(64).rooms.at(-1)).toMatchObject({ room: "renamed-last", generation: 2 });
    const following: DiscoveryHint[] = [];
    await discoverRoomPilotPage(firstSweep, sdk, 64, ctx, async hint => { following.push(hint); });
    expect(following).toContainEqual({ room: "renamed-last", key: nextGeneration.key, generation: 2, kind: "claim" });
    secondDb.close();

    // Host notification rechecks the room and actor; the scanner never receives this execution capability.
    faux.setResponses([fauxAssistantMessage("once")]);
    const owner = await open(hints[0].room);
    try {
      const assignment = (await owner.readAssignment(hints[0].key, ctx))!;
      const [first, duplicate] = await Promise.all([1, 2].map(() => owner.claim(assignment.assignee, assignment.key, ctx, () => true)));
      expect(duplicate).toEqual(first);
      await vi.waitFor(async () => expect(await owner.submissionStatus(first.submissionId, ctx)).toBe("done"));
      expect(faux.state.callCount).toBe(1);
    } finally { await owner.close(); }
  } finally {
    db.close();
    await rm(tmp, { recursive: true });
  }
});
