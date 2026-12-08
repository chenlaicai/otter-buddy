import { setTimeout as delay } from "node:timers/promises";
import { lstat } from "node:fs/promises";
import type Database from "better-sqlite3";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { Harness, type Cursor, type HarnessOptions } from "@earendil-works/pi-durable";
import { openExistingDurableStorageReadOnly } from "@frameworks/agent/durable-slice-source";
import { RoomWorkflows } from "@frameworks/agent/room-task-commit";

export type DiscoveryHint = { room: string; key: string; kind: "claim" | "reconcile" };
type Registration = { room: string; file: string; cursor: string | null; version: number };

/** Synthetic host directory, never installed by normal app schema migration. File registration is host-only. */
export class RoomPilotDirectory {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS pilot_rooms (
      room TEXT PRIMARY KEY, file TEXT NOT NULL UNIQUE, cursor TEXT, version INTEGER NOT NULL DEFAULT 0,
      read_state TEXT NOT NULL DEFAULT 'unread');
    CREATE TABLE IF NOT EXISTS pilot_discovery (id INTEGER PRIMARY KEY CHECK (id = 1), after_room TEXT, version INTEGER NOT NULL);
    INSERT OR IGNORE INTO pilot_discovery VALUES (1, NULL, 0)`);
  }

  register(room: string, registeredFile: string) {
    this.db.prepare("INSERT INTO pilot_rooms (room, file) VALUES (?, ?)").run(room, registeredFile);
  }

  page(limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new Error("Invalid discovery limit");
    const scan = this.db.prepare("SELECT after_room AS after, version FROM pilot_discovery WHERE id = 1").get() as { after: string | null; version: number };
    const rooms = this.db.prepare("SELECT room, file, cursor, version FROM pilot_rooms WHERE room > COALESCE(?, '') ORDER BY room LIMIT ?")
      .all(scan.after, limit) as Registration[];
    return { rooms, version: scan.version, next: rooms.length === limit ? rooms.at(-1)!.room : null };
  }

  checkpoint(row: Registration, version: number, cursor: string | null, state: "read" | "retry") {
    return this.db.prepare(`UPDATE pilot_rooms SET cursor=?, read_state=?, version=version+1
      WHERE room=? AND version=? AND EXISTS (SELECT 1 FROM pilot_discovery WHERE id=1 AND version=?)`)
      .run(cursor, state, row.room, row.version, version).changes === 1;
  }

  advance(version: number, next: string | null) {
    this.db.prepare("UPDATE pilot_discovery SET after_room=?, version=version+1 WHERE id=1 AND version=?").run(next, version);
  }
}

async function openUnaliasedReader(file: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unregistered room file alias");
  return openExistingDurableStorageReadOnly(file);
}

async function readRoom(row: Registration, { models, registry }: ReaderOptions, context: Context) {
  const storage = await openUnaliasedReader(row.file);
  const reader = await Harness.open(storage, { models, registry, readOnly: true }, context).catch(async error => {
    await storage.close(BACKGROUND_CONTEXT);
    throw error;
  });
  try {
    const root = await reader.root(context);
    const cursor = row.cursor ? JSON.parse(row.cursor) as Cursor : undefined;
    const page = await root.entries({}, 64, cursor, context);
    const hints: DiscoveryHint[] = [];
    for (const entry of page.items) {
      const data = entry.data as { key?: string } | undefined;
      if (entry.kind !== "otter.assignment" || typeof data?.key !== "string") continue;
      const state = await reader.snapshot(RoomWorkflows, data.key, context);
      if (!state?.accepted || state.hold || state.result?.projected) continue;
      hints.push({ room: row.room, key: data.key, kind: state.attempt ? "reconcile" : "claim" });
    }
    return { hints, cursor: page.next };
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

type ReaderOptions = Pick<HarnessOptions, "models" | "registry">;

/** Opens only file-level readonly handles. A notice is a hint, not authority or proof of a successful claim. */
export async function discoverRoomPilotPage(directory: RoomPilotDirectory, options: ReaderOptions, limit: number,
  context: Context, notifyOwner: (hint: DiscoveryHint) => Promise<void>) {
  const page = directory.page(limit);
  for (const row of page.rooms) {
    try {
      const work = await readRoom(row, options, context);
      for (const hint of work.hints) await notifyOwner(hint);
      directory.checkpoint(row, page.version, work.cursor ? JSON.stringify(work.cursor) : null, "read");
    } catch {
      // Move through the directory even on read/notification failure; revisit this row on the next sweep.
      directory.checkpoint(row, page.version, row.cursor, "retry");
    }
  }
  directory.advance(page.version, page.next);
}

/** The synthetic host can start discovery without an opened room or a remembered task. */
export async function pollRoomPilotDirectory(directory: RoomPilotDirectory, options: ReaderOptions & {
  limit: number; intervalMs: number; signal: AbortSignal;
}, context: Context, notifyOwner: (hint: DiscoveryHint) => Promise<void>) {
  if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) throw new Error("Invalid discovery interval");
  while (!options.signal.aborted) {
    await discoverRoomPilotPage(directory, options, options.limit, context, notifyOwner);
    await delay(options.intervalMs, undefined, { signal: options.signal }).catch(error => {
      if (!options.signal.aborted || (error as Error).name !== "AbortError") throw error;
    });
  }
}
