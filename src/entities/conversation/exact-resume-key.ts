/** Work identity in the same recovery table, disjoint from UUID invoke IDs. */
export function exactResumeKey(conversationId: string, otterId: string, triggerEntryId: string): string {
  return `exact-resume:v1:${JSON.stringify([conversationId, otterId, triggerEntryId])}`;
}

export function isExactResumeKey(key: string): boolean {
  return key.startsWith('exact-resume:v1:');
}
