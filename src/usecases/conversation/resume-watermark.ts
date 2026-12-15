import { randomUUID } from "node:crypto";
import type { Entry } from "@entities/conversation/entry";
import { isCommittedSelfYield } from "@entities/conversation/exact-resume-key";
import type { Logger } from "@usecases/ports/logger";
import type { DispatchChainEngine, InvokeFn } from "./dispatch-chain-engine";
import type { EntryRepository } from "./entry-repository";
import type { InvokeRepository } from "./invoke-repository";
import type { ResumePendingRepository } from "./resume-pending-repository";

export interface ExactWatermarkDispatcher {
  ownsKey(key: string): boolean;
  settleUnauthorized?(otterId: string, claim: { key: string; token: string }): Promise<boolean>;
  invoke(params: Parameters<InvokeFn>[0], claim: { key: string; token: string }): ReturnType<InvokeFn>;
}

interface Dependencies {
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
  if (!speech) return "skipped";
  const token = randomUUID();
  if (await claim(token) !== "claimed") return "skipped";
  const address = { key: item.invokeId, token };
  if (await exact.settleUnauthorized?.(item.otterId, address)) return "skipped";
  try {
    await dispatchOriginalYield(deps, exact, item, { entry, speech, token });
  } finally {
    await settleStillOwned(deps.resumePendingRepo, exact, item, token);
  }
  const outcome = await terminalOutcome(deps.resumePendingRepo, item.invokeId);
  if (outcome) return outcome;
  deps.logger.warn("Exact watermark dispatch did not register an invoke", { key: item.invokeId, otterId: item.otterId });
  return "failed";
}

async function terminalOutcome(repo: ResumePendingRepository, key: string): Promise<"done" | "skipped" | undefined> {
  const row = await repo.getByInvokeId(key);
  if (row?.status === "done" && row.recoveryInvokeId) return "done";
  if (row?.status === "failed" && !row.recoveryInvokeId) return "skipped";
}

async function settleStillOwned(repo: ResumePendingRepository, exact: ExactWatermarkDispatcher, item: WorkAddress, token: string) {
  const current = await repo.getByInvokeId(item.invokeId);
  if (current?.status === "pending" && current.claimToken === token) {
    await exact.settleUnauthorized?.(item.otterId, { key: item.invokeId, token });
  }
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
