import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextView, HookApi } from "@earendil-works/pi-durable";
import { stripEmptyAssistantText, aggregateFragmentedToolCalls } from "./assistant-message-sanitizer";
import { externalizeHistoricalImages } from "./image-externalizer";
import { externalizeHistoricalToolResults } from "./toolresult-externalizer";
import { hasProjectionCandidate, resolveHistoricalPredicate } from "./durable-history-projection";

/** Sanitize protocol-invalid assistant output first, then project only settled history. */
export async function projectBeforeRequest(messages: readonly Message[], api: HookApi, context: Context, viewReader: () => Promise<ContextView>): Promise<{ messages: readonly Message[] } | undefined> {
  const aggregated = aggregateFragmentedToolCalls(messages);
  const cleaned = stripEmptyAssistantText(aggregated ?? messages);
  const stage = cleaned ?? aggregated ?? messages;
  let projected: readonly Message[] = stage;
  if (hasProjectionCandidate(stage)) {
    const isHist = await resolveHistoricalPredicate(api, context, stage, viewReader);
    if (isHist) projected = externalizeHistoricalToolResults(externalizeHistoricalImages(stage as any[], isHist), isHist) as readonly Message[];
  }
  return projected === messages ? undefined : { messages: projected };
}
