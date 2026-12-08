/** Host-owned invoke metadata. Never derive from tool parameters or a timeline projection. */
export const ROOM_PILOT_MODE = "room-pilot-v1";

export function isRoomPilotInvoke(invoke: { metadata?: Record<string, unknown> | null }): boolean {
  return invoke.metadata?.executionMode === ROOM_PILOT_MODE;
}
