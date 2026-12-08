import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { RoomPilotOwner } from "@frameworks/agent/room-pilot-owner";

/** Gate for effect-free synthetic formal tools only. No fallback to an ordinary or real tool registry. */
export async function runSyntheticFormalTool<T>(scope: {
  owner: RoomPilotOwner; actor: ConversationId; bound: ConversationId; current(): boolean;
}, context: Context, effect: () => Promise<T>): Promise<T> {
  if (scope.actor !== scope.bound || !await scope.owner.authorizeFormalTool(scope.actor, scope.current, context) || !scope.current()) {
    throw new Error("No current authorization for this formal tool");
  }
  return effect();
}
