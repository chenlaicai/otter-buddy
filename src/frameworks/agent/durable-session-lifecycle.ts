import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AgentChange, Conversation, Harness, UserInput } from "@earendil-works/pi-durable";
import type { Logger } from "@usecases/ports/logger";
import { accumulateTokenUsage, diffTokenUsage, emptyTokenUsage, type TokenUsage } from "@usecases/conversation/token-usage";
import type { DurablePromptOptions } from "./durable-session";

export async function reconcileToolsAfterReopen(conversation: Conversation, change: AgentChange, context: Context): Promise<void> {
  const before = await conversation.agent(context);
  const loadedDeferred = before.tools.filter(tool => tool.deferred === true);
  const tools = Array.isArray(change.tools) ? [...change.tools] : [];
  const modelToolsAdd = change.modelTools && "add" in change.modelTools ? [...(change.modelTools.add ?? [])] : [];
  for (const tool of loadedDeferred) {
    if (!tools.some(t => t.name === tool.name)) tools.push(tool);
    if (!modelToolsAdd.some(t => t.name === tool.name)) modelToolsAdd.push(tool);
  }
  await conversation.configure({
    model: change.model,
    ...(change.thinkingLevel ? { thinkingLevel: change.thinkingLevel } : {}),
    extensions: change.extensions,
    tools,
    modelTools: { add: modelToolsAdd },
    cwd: change.cwd,
  }, context);
}

type UsageSnapshot = { models?: Record<string, TokenUsage>; tools?: Record<string, TokenUsage> } | undefined;

export function measureInvocationUsage(before: UsageSnapshot, after: UsageSnapshot, totalTokens: Required<TokenUsage>): Required<TokenUsage> {
  const invocationTokens: Required<TokenUsage> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const bucket of ["models", "tools"] as const) for (const [key, usage] of Object.entries(after?.[bucket] ?? {})) {
    const previous = before?.[bucket]?.[key] ?? emptyTokenUsage();
    const delta = diffTokenUsage(previous, usage) ?? emptyTokenUsage();
    accumulateTokenUsage(invocationTokens, delta);
    accumulateTokenUsage(totalTokens, delta);
  }
  return invocationTokens;
}

export function promptInput(text: string, options?: DurablePromptOptions): UserInput {
  if (!options?.images?.length) return text;
  return [{ type: "text", text }, ...options.images];
}

export async function resetForGeneration(input: {
  conversation: Conversation;
  isStreaming: boolean;
  otterId: string;
  writeInBinding<T>(run: () => Promise<T>): Promise<T>;
}, context: Context): Promise<void> {
  if (input.isStreaming) throw new Error(`durable generation reset refused while running (otter=${input.otterId})`);
  await input.writeInBinding(() => input.conversation.reset(undefined, context));
  const page = await input.conversation.entries({ order: "descending" }, 1, undefined, context);
  const newest = page.items[0];
  if (!newest || newest.kind !== "pi.reset" || newest.head == null) {
    // Abort does not withdraw an already queued reset; it only closes the live stream.
    await input.conversation.abort(context).catch(() => undefined);
    throw new Error(`durable generation reset guard failed: no pi.reset head boundary after reset (otter=${input.otterId}, newest=${newest?.kind ?? "none"})`);
  }
}

export async function recoverAfterReopen(input: { harness: Harness; conversation: Conversation; logger: Logger; otterId: string }): Promise<void> {
  const pending = await input.harness.inspect(BACKGROUND_CONTEXT);
  const active = pending.tasks.filter(item => item.record.state.status !== "terminal" && item.record.state.status !== "completing");
  if (!active.length) return;
  input.logger.warn("durable checkpoint has unfinished tasks; aborting before a new otter invoke", { otterId: input.otterId, tasks: active.map(item => item.record.id) });
  await input.conversation.abort(BACKGROUND_CONTEXT, { background: true });
  await input.conversation.waitForIdle(BACKGROUND_CONTEXT);
}
