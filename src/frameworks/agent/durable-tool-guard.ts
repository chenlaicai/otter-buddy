import { bashGuardGate, haltToolCallGuard, loopBlockGuard, otterInvokeStorage } from "./model-runtime-registry";

/** Physical gates run before execution; behavioral guards consume the event stream instead. */
export async function beforeDurableTool(call: { name: string; arguments: Record<string, unknown>; id: string }, currentInvokeId?: string, haltRegistry?: unknown): Promise<{ block: string } | undefined> {
  const ctx = otterInvokeStorage.getStore();
  if (!currentInvokeId) return { block: "Durable tool execution requires currentInvokeId; refusing side effect." };
  const halt = haltToolCallGuard(ctx, haltRegistry as never, call.name);
  const guard = await halt ?? loopBlockGuard(ctx, call.name, call.arguments) ?? bashGuardGate(ctx, call.name, call.arguments);
  if (guard) return { block: guard.reason };
  // Rejected calls must not leak their identity into the next non-tool action.
  if (ctx) ctx.currentToolCallId = call.id;
  return undefined;
}
