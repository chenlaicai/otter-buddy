import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import { twoStoreRoom } from "../../helpers/room-two-store";

it.each(["business", "pi", "timeline"] as const)("reconciles the original application dispatch after SIGKILL at the %s commit", async boundary => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-two-store-"));
  const business = join(dir, "business.sqlite");
  const file = join(dir, "room.sqlite");
  const marker = join(dir, "boundary.json");
  const child = spawn(process.execPath, [resolve("tests/fixtures/room-two-store-child.mjs"), business, file, marker, boundary], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", data => { stderr += String(data); });
  try {
    const saved = await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      return JSON.parse(await readFile(marker, "utf8")) as { invokeId: string; speakEntryId: string };
    }, { timeout: 4200 });
    child.kill("SIGKILL");
    expect((await exited)[1]).toBe("SIGKILL");
    const key = JSON.stringify(["room", saved.invokeId, saved.speakEntryId]);
    const before = new Database(business, { readonly: true, fileMustExist: true });
    try {
      expect(before.prepare("SELECT json_extract(metadata,'$.roomYieldFence.key') AS key FROM invokes WHERE id=?").get(saved.invokeId)).toEqual({ key });
      expect(before.prepare("SELECT id FROM entries WHERE entry_type='yield'").all()).toHaveLength(boundary === "timeline" ? 1 : 0);
    } finally { before.close(); }
    const db = createTestDb(business);
    const room = await twoStoreRoom(db, file);
    try {
      const existing = await room.pilot.readAssignment(key, ctx);
      expect(existing === null).toBe(boundary === "business");
      const first = await room.yieldTo(saved.invokeId, saved.speakEntryId);
      const second = await room.yieldTo(saved.invokeId, saved.speakEntryId);
      const accepted = await room.pilot.readAssignment(key, ctx);
      expect(accepted).toMatchObject({ recipientId: "source" });
      expect(first.yieldEntry.id).toBe(second.yieldEntry.id);
      expect(first.yieldEntry.metadata?.roomTaskId).toBe(String((existing ?? accepted)?.taskId));
      expect((await room.pilot.workflowPage(ctx)).keys).toEqual([key]);
      expect(db.prepare("SELECT id FROM entries WHERE entry_type='yield'").all()).toEqual([{ id: first.yieldEntry.id }]);
      expect(room.faux.state.callCount).toBe(0);
    } finally { await room.pilot.close(); db.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await rm(dir, { recursive: true });
  }
}, 15_000);
