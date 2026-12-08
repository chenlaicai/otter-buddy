import type { Context } from "@earendil-works/chord/context";
import type { EntryRepository } from "@usecases/conversation/entry-repository";
import type { RoomPilotRegistration } from "./room-pilot-yield";

/** The synthetic ingress consumes existing authorized message-entry IDs, never supplied identity or message text. */
export async function acceptSyntheticWaitingReply(registration: RoomPilotRegistration, entries: Pick<EntryRepository, "getEntryById">,
  input: { key: string; messageId: string; promptId: string; authenticatedPerson: string; current(): boolean }, context: Context) {
  const [message, prompt] = await Promise.all([entries.getEntryById(input.messageId), entries.getEntryById(input.promptId)]);
  if (!message?.body || message.entryType !== "user" || message.senderType !== "user" || message.status !== "completed"
    || message.senderId !== input.authenticatedPerson || message.conversationId !== registration.room) {
    throw new Error("Reply is not an authorized persisted user message");
  }
  if (prompt?.conversationId !== registration.room || prompt.sequenceNum >= message.sequenceNum) {
    throw new Error("Reply has no valid preceding room prompt");
  }
  return registration.owner.reply(input.key, { person: message.senderId, promptId: prompt.id, id: message.id, text: message.body }, input.current, context);
}
