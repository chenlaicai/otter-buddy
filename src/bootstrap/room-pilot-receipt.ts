import { pilotActorAllowed } from "./room-pilot-permissions";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { SendEntry } from "@usecases/conversation/send-entry";
import type Database from "better-sqlite3";
import type { Context } from "@earendil-works/chord/context";
import type { RoomPilotRegistration } from "./room-pilot-yield";
import { ROOM_PILOT_MODE } from "@entities/conversation/execution-mode";
import type { RoomResult } from "@frameworks/agent/room-task-commit";

type ReceiverIdentity = { otterId: string; binding: ConversationId; current(): boolean };

async function authorizedBinding(registration: RoomPilotRegistration, key: string, receiver: ReceiverIdentity, context: Context) {
  const original = await registration.owner.readAssignment(key, context);
  const bound = await registration.resolve(receiver.otterId);
  const matchesRecipient = original?.recipientId ? original.recipientId === receiver.otterId : original?.from === bound;
  if (!bound || receiver.binding !== bound || !matchesRecipient) throw new Error("Receiver is not bound to the original report recipient");
  return bound;
}

/** Reading a projection is not acknowledgement: require an exact host-owned receiving invoke's durable terminal. */
export async function confirmSyntheticReceiver(db: Database.Database, registration: RoomPilotRegistration, result: RoomResult,
  receiver: ReceiverIdentity & { invokeId: string }, context: Context) {
  const actor = await authorizedBinding(registration, result.key, receiver, context);
  const verify = db.prepare(`SELECT 1 FROM invokes i
    JOIN entries receipt ON receipt.id = i.trigger_entry_id AND receipt.conversation_id = i.conversation_id
    JOIN entries terminal ON terminal.invoke_id = i.id AND terminal.conversation_id = i.conversation_id AND terminal.entry_type = 'invoke_end'
    WHERE i.id = @invoke AND i.otter_id = @actor AND i.conversation_id = @room AND i.status = 'completed'
      AND terminal.sender_id = i.otter_id AND terminal.status = 'completed' AND terminal.sequence_num > receipt.sequence_num
      AND json_extract(terminal.metadata,'$.roomReceiver.generation') = json_extract(i.metadata,'$.roomGeneration')
      AND json_extract(terminal.metadata,'$.roomReceiver.key') = @key
      AND json_extract(terminal.metadata,'$.roomReceiver.resultId') = @result
      AND CAST(json_extract(i.metadata,'$.roomRecipientBinding') AS TEXT) = @binding
      AND i.ended_at IS NOT NULL AND json_extract(i.metadata,'$.executionMode') = @mode
      AND json_extract(receipt.metadata,'$.eventType') = 'room_result' AND CAST(json_extract(receipt.metadata,'$.roomResultId') AS TEXT) = @result
      AND json_extract(receipt.metadata,'$.key') = @key`);
  await registration.owner.confirmReceiver(result.key, result.entryId, receiver.invokeId, () => pilotActorAllowed(receiver.otterId, () => registration.current(receiver.otterId, actor) && receiver.current()) && !!verify.get({
    invoke: receiver.invokeId, actor: receiver.otterId, room: registration.room, mode: ROOM_PILOT_MODE, result: String(result.entryId), binding: String(actor), key: result.key,
  }), context);
}

/** Only a registered synthetic host can supply the owner, generation and live principal check. */
export async function closeSyntheticReceiver(send: Pick<SendEntry, "closeRoomReceiver">, registration: RoomPilotRegistration & { generation: number },
  input: ReceiverIdentity & { key: string; invokeId: string; speakEntryId: string }, context: Context) {
  const [result, actor] = await Promise.all([
    registration.owner.readResult(input.key, context), authorizedBinding(registration, input.key, input, context),
  ]);
  if (!result?.projected) throw new Error("Receiver is not bound to the projected report");
  return send.closeRoomReceiver({ ...input, conversationId: registration.room }, { key: result.key, resultId: String(result.entryId),
    generation: registration.generation, binding: String(actor), current: () => pilotActorAllowed(input.otterId, () => registration.current(input.otterId, actor) && input.current()),
  });
}
