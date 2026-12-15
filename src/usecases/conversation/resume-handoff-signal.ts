import { ExactSignalReservationConflict } from "./invoke-repository";
import { randomUUID } from "node:crypto";
import type { PendingResume } from "@entities/conversation/pending-resume";
import type { ConversationRepository } from "./conversation-repository";
import type { ResumePendingRepository } from "./resume-pending-repository";

type SignalResult = "done" | "skipped" | "failed" | "retry";
type SignalAddress = Pick<PendingResume, "invokeId" | "conversationId" | "otterId" | "triggerEntryId">;


export interface ExactSignalDispatcher {
  ready(key: string): boolean;
  dispatch(item: SignalAddress, token: string): Promise<void>;
}

/** Per-target order inside the existing consumer; SQLite still owns every claim. */
export class SerializeExactSignal {
  private readonly tails = new Map<string, Promise<unknown>>();

  run(target: string, resume: () => Promise<SignalResult>): Promise<SignalResult> {
    const work = Promise.resolve(this.tails.get(target)).catch(() => {}).then(resume);
    this.tails.set(target, work);
    return work.finally(() => {
      if (this.tails.get(target) === work) this.tails.delete(target);
    });
  }
}

export async function resumeExactSignal(deps: {
  exactSignal?: ExactSignalDispatcher;
  conversationRepo: ConversationRepository;
  resumePendingRepo: ResumePendingRepository;
}, item: SignalAddress, claim: (token: string) => Promise<"claimed" | "skipped">): Promise<SignalResult> {
  const exact = deps.exactSignal;
  if (!exact?.ready(item.invokeId)) return "skipped";
  const participant = await deps.conversationRepo.getParticipant(item.conversationId, item.otterId);
  const token = randomUUID();
  if (await claim(token) !== "claimed") return "skipped";
  if (participant?.status !== "active") {
    await deps.resumePendingRepo.finishUnenteredSignalClaim?.(item.invokeId, token, "failed");
    return "skipped";
  }
  return dispatchClaim(deps.resumePendingRepo, exact, item, token);
}

async function dispatchClaim(repo: ResumePendingRepository, exact: ExactSignalDispatcher, item: SignalAddress, token: string): Promise<SignalResult> {
  let transient = false;
  try { await exact.dispatch(item, token); }
  catch (error) {
    transient = error instanceof ExactSignalReservationConflict;
    const outcome = transient ? "retry" : "failed";
    if (await repo.finishUnenteredSignalClaim?.(item.invokeId, token, outcome)) {
      if (transient) return "retry";
      throw error;
    }
  }
  const row = await repo.getByInvokeId(item.invokeId);
  if (row?.status === "done" && row.recoveryInvokeId) return "done";
  if (!transient) await repo.finishUnenteredSignalClaim?.(item.invokeId, token, "failed");
  return "failed";
}
