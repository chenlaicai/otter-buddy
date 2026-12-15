import type { Entry } from "./entry";
import type { Invoke } from "./invoke";

/** Work identity in the same recovery table, disjoint from UUID invoke IDs. */
export function exactResumeKey(conversationId: string, otterId: string, triggerEntryId: string): string {
  return `exact-resume:v1:${JSON.stringify([conversationId, otterId, triggerEntryId])}`;
}

export function isExactResumeKey(key: string): boolean {
  return key.startsWith('exact-resume:v1:');
}

/** Yield projections have null sender columns. The committed invoke is the source. */
export function isCommittedSelfYield(entry: Entry, owner: Invoke | null | undefined, conversationId: string, otterId: string): boolean {
  return !!owner && entry.entryType === "yield" && entry.status === "completed" && entry.conversationId === conversationId
    && entry.yieldTargets?.includes(otterId) === true && owner.id === entry.invokeId
    && owner.status === "completed" && owner.conversationId === conversationId && owner.otterId === otterId
    && owner.metadata?.externalProfile !== "restricted";
}
