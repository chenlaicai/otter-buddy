import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { expect, it, vi } from "vitest";
import { RoomPilotDirectory, discoverRoomPilotPage } from "../../../src/bootstrap/room-pilot-discovery";
import { runSyntheticRoomHost } from "../../../src/bootstrap/room-pilot-host";
import { recoverSyntheticReceiver } from "../../../src/bootstrap/room-pilot-receiver-recovery";
import { recoverRoomResultPage } from "../../../src/bootstrap/room-pilot-yield";
import { SqliteEntryRepository } from "../../../src/frameworks/db/conversation/sqlite-entry-repository";
import { createTestDb } from "../../helpers/db";
import { createRoomSpeech, twoStoreRoom } from "../../helpers/room-two-store";

it.each(["projected", "invoke-created", "running", "terminal"] as const)("recovers a projected receiver by original key after SIGKILL at %s", async boundary => {
  const dir = await mkdtemp(join(tmpdir(), "otter-receiver-two-store-"));
  const business = join(dir, "business.sqlite");
  const file = join(dir, "room.sqlite");
  const marker = join(dir, "boundary.json");
  const child = spawn(process.execPath, [resolve("tests/fixtures/room-receiver-crash-child.mjs"), business, file, marker, boundary], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", data => { stderr += String(data); });
  try {
    const saved = await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      return JSON.parse(await readFile(marker, "utf8")) as { key: string; receipt: string };
    }, { timeout: 4500 });
    child.kill("SIGKILL");
    expect((await exited)[1]).toBe("SIGKILL");
    const db = createTestDb(business);
    const room = await twoStoreRoom(db, file);
    try {
      const directory = new RoomPilotDirectory(db);
      directory.register("room", file);
      const discovered: string[] = [];
      const unexpected: string[] = [];
      const stop = new AbortController();
      room.faux.setResponses([fauxAssistantMessage("receiver started once after recovery")]);
      const expected = { done: boundary !== "running", held: boundary === "running" };
      const poll = runSyntheticRoomHost(directory, { ...room.sdk, limit: 8, intervalMs: 20, signal: stop.signal }, ctx, {
        open: async registered => {
          if (registered !== file) throw new Error("Unexpected registered file");
          return room.pilot;
        },
        execute: async hint => { unexpected.push(hint.kind); },
        receive: async (hint, owner, context) => {
          expect(hint.room).toBe("room");
          expect(hint.generation).toBe(1);
          discovered.push(hint.key);
          await recoverSyntheticReceiver(db, room.send, { ...room.registration, owner }, hint.key, context);
        },
      });
      try {
        await vi.waitFor(async () => expect(await room.pilot.receiverRecovery(saved.key, ctx)).toEqual(expected), { timeout: 4000 });
        expect(await room.pilot.retirementBlocker(saved.key, ctx)).toBe(boundary === "running" ? "receiver_needs_review" : undefined);
        expect((await room.pilot.workflowPage(ctx)).keys).toEqual([saved.key]);
      } finally { stop.abort(); await poll; }
      const after = discovered.length;
      await discoverRoomPilotPage(directory, room.sdk, 8, ctx, async hint => { discovered.push(hint.key); });
      expect(discovered.length).toBe(after);
      expect(new Set(discovered)).toEqual(new Set([saved.key]));
      expect(unexpected).toEqual([]);
      expect(room.faux.state.callCount).toBe(boundary === "projected" || boundary === "invoke-created" ? 1 : 0);
      expect(db.prepare("SELECT id FROM invokes WHERE trigger_entry_id=?").all(saved.receipt)).toHaveLength(1);
    } finally { await room.pilot.close(); db.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await rm(dir, { recursive: true });
  }
}, 20_000);

it("persists an SDK unanswered receiver before restart and never retries it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-receiver-unanswered-"));
  const business = join(dir, "business.sqlite");
  const file = join(dir, "room.sqlite");
  try {
    const db = createTestDb(business);
    const room = await twoStoreRoom(db, file);
    let key: string;
    let receipt: { id: string };
    try {
      const speech = await createRoomSpeech(db, room.send);
      key = JSON.stringify(["room", speech.invokeId, speech.speakEntryId]);
      await room.yieldTo(speech.invokeId, speech.speakEntryId);
      room.faux.setResponses([fauxAssistantMessage("original work result")]);
      const claim = await room.pilot.claim(room.target, key, ctx, () => true);
      await vi.waitFor(async () => expect(await room.pilot.submissionStatus(claim.submissionId!, ctx)).toBe("done"));
      const entries = new SqliteEntryRepository(db);
      await recoverRoomResultPage({ ...room.registration, resultCurrent: () => true }, entries.projectRoomResult.bind(entries), ctx);
      receipt = db.prepare("SELECT id FROM entries WHERE json_extract(metadata,'$.eventType')='room_result'").get() as { id: string };
      const directory = new RoomPilotDirectory(db);
      directory.register("room", file);
      const scan = () => discoverRoomPilotPage(directory, room.sdk, 8, ctx,
        hint => recoverSyntheticReceiver(db, room.send, room.registration, hint.key, ctx));
      const originalCalls = room.faux.state.callCount;
      room.faux.setResponses([fauxAssistantMessage("synthetic invalid model request", { stopReason: "error", errorMessage: "invalid request" })]);
      await scan();
      await vi.waitFor(async () => expect(await room.pilot.receiverInputStatus(room.from, `receive:${receipt.id}`, ctx)).toBe("unanswered"));
      await scan();
      expect(await room.pilot.receiverRecovery(key, ctx)).toEqual({ done: false, held: true });
      expect(room.faux.state.callCount - originalCalls).toBe(1);
      await expectHeldReceiver(db, room, key, receipt.id);
      expect(room.faux.state.callCount - originalCalls).toBe(1);
    } finally { await room.pilot.close(); db.close(); }

    const reopenedDb = createTestDb(business);
    const reopened = await twoStoreRoom(reopenedDb, file);
    try {
      await expectHeldReceiver(reopenedDb, reopened, key, receipt.id);
      expect(await reopened.pilot.receiverInputStatus(reopened.from, `receive:${receipt.id}`, ctx)).toBe("unanswered");
      expect(reopened.faux.state.callCount).toBe(0);
    } finally { await reopened.pilot.close(); reopenedDb.close(); }
  } finally { await rm(dir, { recursive: true }); }
});

async function expectHeldReceiver(db: ReturnType<typeof createTestDb>, room: Awaited<ReturnType<typeof twoStoreRoom>>, key: string, receipt: string) {
  const directory = new RoomPilotDirectory(db);
  const hinted = vi.fn();
  for (let i = 0; i < 3; i++) await discoverRoomPilotPage(directory, room.sdk, 8, ctx, hinted);
  expect(hinted).not.toHaveBeenCalled();
  const invokes = db.prepare("SELECT id, status FROM invokes WHERE trigger_entry_id=?").all(receipt) as { id: string; status: string }[];
  expect(invokes).toHaveLength(1);
  expect(invokes[0].status).not.toBe("completed");
  expect(db.prepare("SELECT id FROM entries WHERE invoke_id=? AND entry_type='speak'").all(invokes[0].id)).toHaveLength(0);
  expect(await room.pilot.receiverRecovery(key, ctx)).toEqual({ done: false, held: true });
  expect(await room.pilot.retirementBlocker(key, ctx)).toBe("receiver_needs_review");
}
