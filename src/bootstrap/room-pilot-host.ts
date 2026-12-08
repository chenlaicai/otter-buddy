import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import type { RoomPilotOwner } from "@frameworks/agent/room-pilot-owner";
import { pollRoomPilotDirectory, type DiscoveryHint, type RoomPilotDirectory } from "./room-pilot-discovery";

type HostOptions = Pick<HarnessOptions, "models" | "registry"> & { intervalMs: number; limit: number; signal: AbortSignal };

/** The isolated host discovers work using only its persisted directory. It never creates missing registrations. */
export async function runSyntheticRoomHost(directory: RoomPilotDirectory, options: HostOptions, context: Context, host: {
  open: (file: string, context: Context) => Promise<RoomPilotOwner>;
  receive?: (hint: DiscoveryHint, owner: RoomPilotOwner, context: Context) => Promise<void>;
  execute: (hint: DiscoveryHint, owner: RoomPilotOwner, context: Context) => Promise<void>;
}) {
  const owners = new Map<string, Promise<RoomPilotOwner>>();
  const lifecycle = withAbortSignal(options.signal, context);
  try {
    await pollRoomPilotDirectory(directory, options, context, async (hint, signal) => {
      const row = directory.lookup(hint.room, hint.generation);
      if (!row) throw new Error("Room registration no longer exists");
      signal.throwIfAborted();
      options.signal.throwIfAborted();
      let opening = owners.get(row.file);
      if (!opening) {
        opening = host.open(row.file, lifecycle).catch(error => { owners.delete(row.file); throw error; });
        owners.set(row.file, opening);
      }
      const owner = await opening;
      signal.throwIfAborted();
      options.signal.throwIfAborted();
      const operation = withAbortSignal(signal, lifecycle);
      if (hint.kind === "receive") {
        if (!host.receive) throw new Error("No receiver recovery route registered");
        await host.receive(hint, owner, operation);
      } else await host.execute(hint, owner, operation);
    });
  } finally {
    await Promise.all([...owners.values()].map(opening => opening.then(owner => owner.close(), () => undefined)));
  }
}

/** A generation stays registered even after retirement. Failure to acquire it cannot select legacy execution. */
export async function routeSyntheticRoom<T>(directory: RoomPilotDirectory, identity: { room: string; generation: number }, handlers: {
  pilot(file: string): Promise<T>;
  legacy(): Promise<T>;
}) {
  const row = directory.lookup(identity.room, identity.generation);
  if (row) return handlers.pilot(row.file);
  if (directory.containsRoom(identity.room)) throw new Error("Unknown generation for a registered pilot room");
  return handlers.legacy();
}
