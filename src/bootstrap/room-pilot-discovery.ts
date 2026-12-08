import { setTimeout as delay } from "node:timers/promises";
import { lstat } from "node:fs/promises";
import type Database from "better-sqlite3";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { Harness, type Cursor, type HarnessOptions } from "@earendil-works/pi-durable";
import { openExistingDurableStorageReadOnly } from "@frameworks/agent/durable-slice-source";
import { RoomRetirement, RoomWorkflows } from "@frameworks/agent/room-task-commit";

export type DiscoveryHint = { room: string; generation: number; key: string; kind: "claim" | "reconcile" | "receive" };
type Registration = { seq: number; room: string; generation: number; file: string; cursor: string | null; version: number };

/** Synthetic host directory, never installed by normal app schema migration. File registration is host-only. */
export class RoomPilotDirectory {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS pilot_rooms (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, generation INTEGER NOT NULL,
      file TEXT NOT NULL UNIQUE, cursor TEXT, version INTEGER NOT NULL DEFAULT 0,
      read_state TEXT NOT NULL DEFAULT 'unread', UNIQUE(room,generation));
    CREATE TABLE IF NOT EXISTS pilot_discovery (id INTEGER PRIMARY KEY CHECK (id = 1), after_seq INTEGER NOT NULL, upper_seq INTEGER, version INTEGER NOT NULL);
    INSERT OR IGNORE INTO pilot_discovery VALUES (1, 0, NULL, 0)`);
  }

  register(room: string, registeredFile: string, generation = 1) {
    if (!room || !Number.isSafeInteger(generation) || generation < 1) throw new Error("Invalid room registration");
    this.db.prepare("INSERT INTO pilot_rooms (room, file, generation) VALUES (?, ?, ?)").run(room, registeredFile, generation);
  }

  lookup(room: string, generation: number) {
    return this.db.prepare("SELECT seq, room, generation, file, cursor, version FROM pilot_rooms WHERE room=? AND generation=?")
      .get(room, generation) as Registration | undefined;
  }

  containsRoom(room: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM pilot_rooms WHERE room=? LIMIT 1").get(room);
  }

  page(limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new Error("Invalid discovery limit");
    return this.db.transaction(() => {
      this.db.prepare(`UPDATE pilot_discovery SET upper_seq=(SELECT COALESCE(MAX(seq),0) FROM pilot_rooms)
        WHERE id=1 AND upper_seq IS NULL`).run();
      const scan = this.db.prepare("SELECT after_seq AS after, upper_seq AS upper, version FROM pilot_discovery WHERE id=1")
        .get() as { after: number; upper: number; version: number };
      const rooms = this.db.prepare("SELECT seq, room, generation, file, cursor, version FROM pilot_rooms WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?")
        .all(scan.after, scan.upper, limit) as Registration[];
      const last = rooms.at(-1);
      return { rooms, version: scan.version, next: rooms.length === limit && last!.seq < scan.upper ? last!.seq : null };
    }).immediate();
  }

  checkpoint(row: Registration, version: number, cursor: string | null, state: "read" | "retry") {
    return this.db.prepare(`UPDATE pilot_rooms SET cursor=?, read_state=?, version=version+1
      WHERE seq=? AND version=? AND EXISTS (SELECT 1 FROM pilot_discovery WHERE id=1 AND version=?)`)
      .run(cursor, state, row.seq, row.version, version).changes === 1;
  }

  advance(version: number, next: number | null) {
    this.db.prepare(`UPDATE pilot_discovery SET after_seq=COALESCE(@next,0),
      upper_seq=CASE WHEN @next IS NULL THEN NULL ELSE upper_seq END, version=version+1 WHERE id=1 AND version=@version`)
      .run({ next, version });
  }
}

async function openUnaliasedReader(file: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unregistered room file alias");
  return openExistingDurableStorageReadOnly(file);
}

function assignmentKey(entry: { kind: string; data?: unknown }): string | undefined {
  const data = entry.data as { key?: unknown } | undefined;
  return entry.kind === "otter.assignment" && typeof data?.key === "string" ? data.key : undefined;
}

function isWaiting(state: NonNullable<Awaited<ReturnType<typeof snapshotWorkflow>>>) {
  return state.personWait !== undefined && state.personWait.reply === undefined;
}

function reportHint(state: NonNullable<Awaited<ReturnType<typeof snapshotWorkflow>>>): DiscoveryHint["kind"] | undefined {
  if (state.receiverHeld || state.receiverInvoke) return;
  return state.result?.projected ? "receive" : "reconcile";
}

function discoveryKind(state: Awaited<ReturnType<typeof snapshotWorkflow>>): DiscoveryHint["kind"] | undefined {
  if (!state?.accepted || state.hold === "needs_review") return;
  if (state.result) return reportHint(state);
  if (state.hold === "revoked") return state.cleanup === "settled" || state.cleanup === "aborted" || state.cleanup === "unclaimed" ? undefined : "reconcile";
  if (isWaiting(state)) return;
  return state.attempt ? "reconcile" : "claim";
}

function snapshotWorkflow(reader: Awaited<ReturnType<typeof Harness.open>>, key: string, context: Context) {
  return reader.snapshot(RoomWorkflows, key, context);
}

async function readRoom(row: Registration, { models, registry, openStorage = openUnaliasedReader }: ReaderOptions, context: Context) {
  const storage = await openStorage(row.file);
  const reader = await Harness.open(storage, { models, registry, readOnly: true }, context).catch(async error => {
    await storage.close(BACKGROUND_CONTEXT);
    throw error;
  });
  try {
    if ((await reader.snapshot(RoomRetirement, context))?.retired) return { hints: [], cursor: undefined };
    const root = await reader.root(context);
    const cursor = row.cursor ? JSON.parse(row.cursor) as Cursor : undefined;
    const page = await root.entries({}, 64, cursor, context);
    const hints: DiscoveryHint[] = [];
    for (const entry of page.items) {
      const key = assignmentKey(entry);
      if (!key) continue;
      const state = await snapshotWorkflow(reader, key, context);
      const kind = discoveryKind(state);
      if (kind) hints.push({ room: row.room, generation: row.generation, key, kind });
    }
    return { hints, cursor: page.next };
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

type ReaderOptions = Pick<HarnessOptions, "models" | "registry"> & {
  budgetMs?: number;
  /** Synthetic failure-injection seam for reads; caller does not acquire a writable room handle. */
  openStorage?: typeof openUnaliasedReader;
};
type Notify = (hint: DiscoveryHint, signal: AbortSignal) => Promise<void>;

function bounded<T>(context: Context, milliseconds: number, operation: (child: Context, signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const reason = new Error("Room discovery budget exceeded");
      abort.abort(reason);
      reject(reason);
    }, milliseconds);
    void Promise.resolve().then(() => operation(withAbortSignal(abort.signal, context), abort.signal)).then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

const reading = new Set<string>();
const notifying = new Set<string>();

async function oneFlight<T>(pending: Set<string>, key: string, operation: () => Promise<T>): Promise<T> {
  if (pending.has(key)) throw new Error("Previous room discovery operation is pending");
  pending.add(key);
  try { return await operation(); } finally { pending.delete(key); }
}


/** Opens only file-level readonly handles. A notice is a hint, not authority or proof of a successful claim. */
export async function discoverRoomPilotPage(directory: RoomPilotDirectory, options: ReaderOptions, limit: number,
  context: Context, notifyOwner: Notify) {
  const budget = options.budgetMs ?? 250;
  if (!Number.isSafeInteger(budget) || budget <= 0) throw new Error("Invalid room discovery budget");
  const page = directory.page(limit);
  for (const row of page.rooms) {
    try {
      const work = await bounded(context, budget, child => oneFlight(reading, row.file, () => readRoom(row, options, child)));
      await bounded(context, budget, (_child, signal) => oneFlight(notifying, row.file, async () => {
        for (const hint of work.hints) {
          signal.throwIfAborted();
          await notifyOwner(hint, signal);
        }
      }));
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
}, context: Context, notifyOwner: Notify) {
  if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) throw new Error("Invalid discovery interval");
  while (!options.signal.aborted) {
    await discoverRoomPilotPage(directory, options, options.limit, withAbortSignal(options.signal, context), notifyOwner);
    await delay(options.intervalMs, undefined, { signal: options.signal }).catch(error => {
      if (!options.signal.aborted || (error as Error).name !== "AbortError") throw error;
    });
  }
}
