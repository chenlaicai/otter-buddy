import { pilotActorAllowed } from "./room-pilot-permissions";
import type { Context } from "@earendil-works/chord/context";
import type { AgentChange, ConversationId, Extension } from "@earendil-works/pi-durable";
import type { RoomPilotOwner } from "@frameworks/agent/room-pilot-owner";

/** An execution binding represents an immutable permission generation, not mutable tool-provided identity. */
const actorOwners = new WeakMap<SyntheticActor, RoomPilotOwner>();
type SyntheticActor = Readonly<{ id: ConversationId; otterId: string }>;

export async function bindSyntheticActor(owner: RoomPilotOwner, identity: { otterId: string; generation: number; profile: "restricted" | "standard" },
  agent: Omit<AgentChange, "extensions">, tools: { safe: readonly Extension[]; privileged: readonly Extension[] }, context: Context) {
  const extensions = identity.profile === "restricted" ? tools.safe : [...tools.safe, ...tools.privileged];
  const bound = Object.freeze({ otterId: identity.otterId, id: await owner.bind(identity, { ...agent, extensions }, context) });
  actorOwners.set(bound, owner);
  return bound;
}

/** Room identity is the capability owner, not the database-local SDK conversation number. */
export async function sendSyntheticActorInput(owner: RoomPilotOwner, actor: SyntheticActor, input: {
  content: string; requestId: string; current(): boolean;
}, context: Context) {
  if (actorOwners.get(actor) !== owner) throw new Error("Actor binding belongs to a different room owner");
  return owner.ordinary(actor.id, input.content, input.requestId, () => pilotActorAllowed(actor.otterId, input.current), context);
}
