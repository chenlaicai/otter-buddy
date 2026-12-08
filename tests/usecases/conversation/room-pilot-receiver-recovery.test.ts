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
import { createTestDb } from "../../helpers/db";
import { twoStoreRoom } from "../../helpers/room-two-store";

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
