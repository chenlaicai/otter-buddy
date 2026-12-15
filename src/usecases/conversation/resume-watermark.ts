import { randomUUID } from "node:crypto";
import type { Entry } from "@entities/conversation/entry";
import { isCommittedSelfYield } from "@entities/conversation/exact-resume-key";
import type { Logger } from "@usecases/ports/logger";
import type { ConversationRepository } from "./conversation-repository";
import type { DispatchChainEngine, InvokeFn } from "./dispatch-chain-engine";
import type { EntryRepository } from "./entry-repository";
import type { InvokeRepository } from "./invoke-repository";
import type { ResumePendingRepository } from "./resume-pending-repository";

export interface ExactWatermarkDispatcher {
  ownsKey(key: string): boolean;
  invoke(params: Parameters<InvokeFn>[0], claim: { key: string; token: string }): ReturnType<InvokeFn>;
}

interface Dependencies {
  conversationRepo: ConversationRepository;
  entryRepo: EntryRepository;
  invokeRepo: InvokeRepository;
  resumePendingRepo: ResumePendingRepository;
  dispatchChainEngine: DispatchChainEngine;
  invokeFn: InvokeFn;
  logger: Logger;
}
interface WorkAddress {
  conversationId: string;
  otterId: string;
  triggerEntryId: string | null;
  invokeId: string;
}

async function getSelfYield(deps: Dependencies, item: WorkAddress): Promise<Entry | null> {
  if (!item.triggerEntryId) return null;
  const entry = await deps.entryRepo.getEntryById(item.triggerEntryId);
  if (!entry?.invokeId) return null;
  const owner = await deps.invokeRepo.getInvokeById(entry.invokeId);
  return isCommittedSelfYield(entry, owner, item.conversationId, item.otterId) ? entry : null;
}

async function getSourceSpeech(deps: Dependencies, entry: Entry, otterId: string): Promise<Entry | null> {
  const anchor = entry.metadata?.yieldSpeakEntryId;
  const speech = typeof anchor === "string" ? await deps.entryRepo.getEntryById(anchor) : null;
  return speech && isSourceSpeech(speech, entry, otterId) ? speech : null;
}

function isSourceSpeech(speech: Entry, entry: Entry, otterId: string): boolean {
  return speech.entryType === "speak" && speech.status === "completed" && !!speech.body?.trim()
    && speech.invokeId === entry.invokeId && speech.conversationId === entry.conversationId
    && speech.senderType === "otter" && speech.senderId === otterId && speech.sequenceNum < entry.sequenceNum;
}

/** Exact watermark recovery is a first dispatch, not a retry of the old completed invoke. */
export async function resumeWatermark(deps: Dependencies, exact: ExactWatermarkDispatcher, item: WorkAddress,
  claim: (token: string) => Promise<"claimed" | "skipped">): Promise<"done" | "skipped" | "failed"> {
  if (!exact.ownsKey(item.invokeId)) return "skipped";
  const entry = await getSelfYield(deps, item);
  if (!entry) return "skipped";
  const speech = await getSourceSpeech(deps, entry, item.otterId);
  const participant = await deps.conversationRepo.getParticipant(item.conversationId, item.otterId);
  if (!speech || participant?.status !== "active") return "skipped";
  const token = randomUUID();
  if (await claim(token) !== "claimed") return "skipped";
  await dispatchOriginalYield(deps, exact, item, { entry, speech, token });
  // Registration is the only successful settlement. Never append or infer from a newer invoke.
  const row = await deps.resumePendingRepo.getByInvokeId(item.invokeId);
  if (row?.status === "done" && row.recoveryInvokeId) return "done";
  deps.logger.warn("Exact watermark dispatch did not register an invoke", { key: item.invokeId, otterId: item.otterId });
  return "failed";
}

async function dispatchOriginalYield(deps: Dependencies, exact: ExactWatermarkDispatcher, item: WorkAddress,
  { entry, speech, token }: { entry: Entry; speech: Entry; token: string }) {
  let first = true;
  await deps.dispatchChainEngine.executeChain({
    conversationId: item.conversationId,
    initialTargets: [item.otterId],
    initialYieldEntryId: entry.id,
    initialSerialYield: true,
    excludeMessageIds: new Set([speech.id]),
    triggerMessageId: entry.id,
    triggerSenderType: "system",
    senderId: "system", // A failed dispatch must not become an unclaimed failure-return hop to itself.
    userMessageContent: `交棒 ${entry.id} 的原发言（来源：${speech.senderName ?? item.otterId}）：\n${speech.body}`,
    invokeFn: params => {
      if (!first) return deps.invokeFn(params);
      first = false;
      return exact.invoke({ ...params, assignmentRole: entry.metadata?.assignmentRole === "reviewer" ? "reviewer" : undefined },
        { key: item.invokeId, token });
    },
  });
}
