import { haltRegistry } from "@usecases/signal/halt-registry";

export async function withPilotHalt<T>(actor: string, operation: () => Promise<T>) {
  haltRegistry.mark({ id: `fixture-halt:${actor}`, targetOtterId: actor, fromOtterId: "fixture-supervisor",
    fromOtterName: "fixture-supervisor", conversationId: "synthetic", reason: "synthetic pause", issuedAt: new Date().toISOString() });
  try { return await operation(); } finally { haltRegistry.clear(actor); }
}
