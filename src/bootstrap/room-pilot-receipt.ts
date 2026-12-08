import type Database from "better-sqlite3";
import type { Context } from "@earendil-works/chord/context";
import type { RoomPilotRegistration } from "./room-pilot-yield";
import { ROOM_PILOT_MODE } from "@entities/conversation/execution-mode";
import type { RoomResult } from "@frameworks/agent/room-task-commit";

/** Reading a projection is not acknowledgement: require an exact host-owned receiving invoke's durable terminal. */
export async function confirmSyntheticReceiver(db: Database.Database, registration: RoomPilotRegistration, result: RoomResult,
  receiver: { invokeId: string; otterId: string; current(): boolean }, context: Context) {
  const original = await registration.owner.readAssignment(result.key, context);
  const actor = await registration.resolve(receiver.otterId);
  if (!actor || actor !== original?.from) throw new Error("Receiver is not bound to the original report recipient");
  const verify = db.prepare(`SELECT 1 FROM invokes i
    JOIN entries receipt ON receipt.id = i.trigger_entry_id AND receipt.conversation_id = i.conversation_id
    JOIN entries terminal ON terminal.invoke_id = i.id AND terminal.conversation_id = i.conversation_id AND terminal.entry_type = 'invoke_end'
    WHERE i.id = @invoke AND i.otter_id = @actor AND i.conversation_id = @room AND i.status = 'completed'
      AND terminal.sender_id = i.otter_id AND terminal.status = 'completed' AND terminal.sequence_num > receipt.sequence_num
      AND i.ended_at IS NOT NULL AND json_extract(i.metadata,'$.executionMode') = @mode
      AND json_extract(receipt.metadata,'$.eventType') = 'room_result' AND json_extract(receipt.metadata,'$.roomResultId') = @result
      AND json_extract(receipt.metadata,'$.key') = @key`);
  await registration.owner.confirmReceiver(result.key, result.entryId, receiver.invokeId, () => registration.current(receiver.otterId, actor) && receiver.current() && !!verify.get({
    invoke: receiver.invokeId, actor: receiver.otterId, room: registration.room, mode: ROOM_PILOT_MODE, result: result.entryId, key: result.key,
  }), context);
}
