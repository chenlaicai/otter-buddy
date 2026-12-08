/** Host-owned invoke metadata. Routing never comes from model/tool parameters. */
export const ROOM_EXECUTION_MODE = "room-v1";

export function isRoomInvoke(invoke: { metadata?: Record<string, unknown> | null }): boolean {
  return invoke.metadata?.executionMode === ROOM_EXECUTION_MODE;
}

export function roomYieldKey(conversationId: string, invokeId: string, speakEntryId: string): string {
  return JSON.stringify([conversationId, invokeId, speakEntryId]);
}

export function roomAssignmentKey(yieldKey: string, otterId: string): string {
  return JSON.stringify([yieldKey, otterId]);
}
