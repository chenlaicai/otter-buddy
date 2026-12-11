import type { InvokeFnParams } from "@usecases/conversation/dispatch-chain-engine";

/** For scheduler-only unit tests. End-to-end coverage uses the actual tool and SQLite. */
export function committedYieldFixture() {
  const entries = new Map<string, {
    id: string; conversationId: string; invokeId: string; entryType: "yield"; status: "completed";
    senderId: null; yieldTargets: string[]; metadata: Record<string, unknown> | null;
  }>();
  const owners = new Map<string, { id: string; conversationId: string; otterId: string; status: "completed"; talkingStonePassedTo: null; endedAt: null }>();
  return {
    entry: async (id: string) => entries.get(id) ?? null,
    owner: async (id: string) => owners.get(id) ?? null,
    publish(params: InvokeFnParams, invokeId: string, targets: string[], assignmentRole?: "reviewer", extraMetadata?: Record<string, unknown>) {
      const { conversationId, otterId } = params;
      const id = `yield-fixture-${entries.size + 1}`;
      entries.set(id, {
        id, conversationId, invokeId, entryType: "yield", status: "completed", senderId: null,
        yieldTargets: targets, metadata: assignmentRole || extraMetadata ? { ...(assignmentRole && { assignmentRole }), ...extraMetadata } : null,
      });
      owners.set(invokeId, { id: invokeId, conversationId, otterId, status: "completed", talkingStonePassedTo: null, endedAt: null });
      params.onYieldCommitted(id, invokeId);
      return id;
    },
  };
}
