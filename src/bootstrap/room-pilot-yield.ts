import { pilotActorAllowed } from "./room-pilot-permissions";
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { RoomPilotOwner } from "@frameworks/agent/room-pilot-owner";
import type { PermissionCheck, RoomResult } from "@frameworks/agent/room-task-commit";
import type { Entry } from "@entities/conversation/entry";
import type { RoomYieldFence, RoomYieldReceipt } from "@usecases/conversation/entry-repository";

export type RoomPilotRegistration = {
  room: string;
  owner: RoomPilotOwner;
  resolve: (otter: string) => Promise<ConversationId | undefined>;
  current: (otter: string, conversation: ConversationId) => boolean;
  resultCurrent?: (key: string, from: ConversationId, assignee: ConversationId) => boolean;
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
    const accepted = await registration.owner.accept({ key: fence.key, from, assignee, recipientId: fence.otterId, instruction: fence.instruction }, BACKGROUND_CONTEXT);
    return { key: accepted.key, taskId: String(accepted.taskId), entryId: String(accepted.entryId) };
  };
}

/** Check current host membership/generation before asking the executor to acquire a formal slot. */
export async function claimRegisteredAssignment(registration: RoomPilotRegistration, actorId: string, key: string, context: Context) {
  if (!(key.startsWith(`${JSON.stringify([registration.room]).slice(0, -1)},`))) throw new Error("Dispatch does not belong to this room");
  const actor = await registration.resolve(actorId);
  if (!actor) throw new Error("Current room actor binding unavailable");
  return registration.owner.claim(actor, key, context, () => pilotActorAllowed(actorId, () => registration.current(actorId, actor)));
}

type ResultProjection = (entry: Entry, current: PermissionCheck) => Promise<void>;

function projection(room: string, result: RoomResult): Entry {
  const id = createHash("sha256").update(JSON.stringify([room, result.entryId])).digest("hex");
  const at = new Date().toISOString();
  return { id: `room-result:${id}`, conversationId: room, sequenceNum: 0, entryType: "system",
    senderType: "system", senderId: null, body: result.text, invokeId: null, yieldTargets: null,
    status: "completed", source: null, metadata: { eventType: "room_result", roomResultId: result.entryId, key: result.key },
    senderName: "系统", senderColor: null, contextTokens: null, contextTokensMax: null, createdAt: at, completedAt: at };
}

/** One bounded recovery page, callable without any user entering the room. Does not claim or submit. */
export async function recoverRoomResultPage(registration: RoomPilotRegistration, publish: ResultProjection, context: Context,
  cursor?: Parameters<RoomPilotOwner["workflowPage"]>[1]) {
  const page = await registration.owner.workflowPage(context, cursor);
  for (const key of page.keys) await recoverRoomResult(registration, key, publish, context);
  return page.cursor;
}

async function recoverRoomResult(registration: RoomPilotRegistration, key: string, publish: ResultProjection, context: Context) {
  const accepted = await registration.owner.readAssignment(key, context);
  const parts: unknown = JSON.parse(key);
  if (!accepted || !Array.isArray(parts) || parts[0] !== registration.room) return;
  await registration.owner.reconcileRevocation(key, context);
  const current = () => registration.resultCurrent?.(key, accepted.from, accepted.assignee) === true;
  if (!current()) return;
  const result = await registration.owner.settle(key, current, context);
  if (!result || result.projected) return;
  await publish(projection(registration.room, result), current);
  await registration.owner.confirm(result, context);
}

/** Host tick; actor enumeration comes from the registered synthetic room's current bindings. */
export async function advanceRegisteredOrdinaryPage(registration: RoomPilotRegistration, actors: readonly string[], context: Context) {
  if (actors.length > 64) throw new Error("Too many actors for one room tick");
  const admitted = [];
  for (const actorId of actors) {
    const actor = await registration.resolve(actorId);
    if (actor && registration.current(actorId, actor)) {
      const result = await registration.owner.drainOrdinary(actor, () => pilotActorAllowed(actorId, () => registration.current(actorId, actor)), context);
      if (result?.submissionId) admitted.push(result.submissionId);
    }
  }
  return admitted;
}
