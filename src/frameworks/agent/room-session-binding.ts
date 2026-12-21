import type { Context } from "@earendil-works/chord/context";
import { defineDocFamily, type AgentChange, type Conversation, type ConversationId, type Harness } from "@earendil-works/pi-durable";

type RoomActor = { otterId: string; generation: string; profile?: "restricted" | "standard" };

const Bindings = defineDocFamily<{ conversationId: ConversationId | null; profile?: RoomActor["profile"] }, null>({
  scope: "session", family: true, kind: "otter.actor-binding", version: 1,
  initial: () => ({ conversationId: null }), checkpointWhen: () => true,
});

class BindingCreatedConcurrently extends Error {}

export async function readRoomActorBinding(harness: Awaited<ReturnType<typeof Harness.open>>,
  actor: RoomActor, context: Context): Promise<ConversationId | undefined> {
  const binding = await harness.snapshot(Bindings, JSON.stringify([actor.otterId, actor.generation]), context);
  if (!binding?.conversationId) return undefined;
  if (binding.profile !== actor.profile) throw new Error("Room actor profile cannot change within a generation");
  return binding.conversationId;
}

/** Within the room's sole owner, bind a host-verified actor to a non-root conversation. */
export async function bindRoomSession(
  harness: Awaited<ReturnType<typeof Harness.open>>,
  actor: RoomActor,
  agent: AgentChange,
  context: Context,
): Promise<Conversation> {
  const key = JSON.stringify([actor.otterId, actor.generation]);
  const readBinding = async () => {
    const id = await readRoomActorBinding(harness, actor, context);
    if (id == null) return undefined;
    const conversation = await harness.conversation(id, context);
    if (!conversation) throw new Error("Room actor binding points to a missing conversation");
    return conversation;
  };
  const existing = await readBinding();
  if (existing) return existing;
  try {
    return await harness.createConversation({
      ownership: { kind: "ownerless" }, agent,
      init: async (tx, id) => {
        const binding = await tx.doc(Bindings, key, null);
        // A concurrent duplicate must roll back the conversation creation, not leave an unbound context.
        if (binding.conversationId !== null) throw new BindingCreatedConcurrently();
        binding.conversationId = id;
        if (actor.profile) binding.profile = actor.profile;
      },
    }, context);
  } catch (error) {
    if (!(error instanceof BindingCreatedConcurrently)) throw error;
    const created = await readBinding();
    if (!created) throw error;
    return created;
  }
}
