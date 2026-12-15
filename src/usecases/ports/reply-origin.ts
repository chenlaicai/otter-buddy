import type { ReplyOriginDTO } from "@contract/api/entry";

export type ReplyOrigin = ReplyOriginDTO;

/** Host-verified identity; never take this structure from tool arguments. */
export type ReplyInput = { entryId: string; type: "user" | "handoff"; excerpt: string; conversationId: string; mixed?: boolean; roomEligible?: boolean };

export function chooseReplyOrigin(inputs: readonly ReplyInput[], allKnown: boolean, selection: unknown): ReplyOrigin | undefined {
  if (selection !== undefined) {
    const match = typeof selection === "string" ? inputs.find(input => input.entryId === selection) : undefined;
    if (match) return { entryId: match.entryId, kind: match.type === "handoff" ? "handoff" : "declared_reply" };
    return;
  }
  const input = allKnown && inputs.length === 1 ? inputs[0] : undefined;
  if (input) return { entryId: input.entryId, kind: input.type === "handoff" ? "handoff" : "direct_input" };
}

/** Symbol-keyed host evidence cannot be supplied by model JSON. */
export const SPEAK_REPLY_ORIGIN = Symbol("host speak reply origin");
export type SpeakReplyProof = { origin?: ReplyOrigin; unsupportedSelection?: boolean };
