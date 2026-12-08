import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { RoomPilotOwner } from "@frameworks/agent/room-pilot-owner";
import type { RoomYieldFence, RoomYieldReceipt } from "@usecases/conversation/entry-repository";

export type RoomPilotRegistration = {
  room: string;
  owner: RoomPilotOwner;
  resolve: (otter: string) => Promise<ConversationId | undefined>;
};

/** Explicitly injected by the isolated host fixture; no environment or ordinary app fallback. */
export function roomPilotYieldAcceptor(registration: RoomPilotRegistration) {
  return async (fence: RoomYieldFence): Promise<RoomYieldReceipt> => {
    if (fence.endEntry.conversationId !== registration.room) throw new Error("Room is not registered for this execution owner");
    // Reconciliation is read-only and keyed to the original authorization, not today's actor generation.
    const existing = await registration.owner.readAssignment(fence.key, BACKGROUND_CONTEXT);
    if (existing) return { key: existing.key, taskId: String(existing.taskId), entryId: String(existing.entryId) };
    const target = fence.yieldEntry.yieldTargets?.[0];
    if (!target || fence.yieldEntry.metadata?.assignmentRole) throw new Error("This fixture does not execute delegated roles");
    const [from, assignee] = await Promise.all([registration.resolve(fence.otterId), registration.resolve(target)]);
    if (!from || !assignee) throw new Error("Current room actor binding unavailable");
    const accepted = await registration.owner.accept({ key: fence.key, from, assignee, instruction: fence.instruction }, BACKGROUND_CONTEXT);
    return { key: accepted.key, taskId: String(accepted.taskId), entryId: String(accepted.entryId) };
  };
}

/** Check current host membership/generation before asking the executor to acquire a formal slot. */
export async function claimRegisteredAssignment(registration: RoomPilotRegistration, actorId: string, key: string, context: Context) {
  if (!(key.startsWith(`${JSON.stringify([registration.room]).slice(0, -1)},`))) throw new Error("Dispatch does not belong to this room");
  const actor = await registration.resolve(actorId);
  if (!actor) throw new Error("Current room actor binding unavailable");
  return registration.owner.claim(actor, key, context);
}
