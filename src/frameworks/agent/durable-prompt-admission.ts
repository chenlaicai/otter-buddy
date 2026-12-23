import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, UserInput } from "@earendil-works/pi-durable";
import type { Logger } from "@usecases/ports/logger";
import type { RoomSessionAttachment } from "./room-runtime";
import type { DurablePromptOptions } from "./durable-session";

type AdmissionDeps = {
  harness: Harness;
  conversation: Conversation;
  roomAttachment?: RoomSessionAttachment;
  roomAssignmentKey?: string;
  logger: Logger;
  invokeId?: string;
};

async function reacquireRoomSubmission(deps: AdmissionDeps, input: UserInput, context: Context, options?: DurablePromptOptions) {
  const key = deps.roomAssignmentKey!;
  const recovery = options?.roomRecovery;
  const invokeId = deps.invokeId;
  if (recovery && !invokeId) throw new Error("Room recovery has no receiving invoke");
  const submissionId = await deps.roomAttachment!.claim(key, input, context, recovery?.yieldEntryId ?? options?.teamSourceId, options?.roomYieldMode);
  // This counts only a new claim: the fresh-yield check forbids re-reading an old one.
  if (recovery && invokeId) recovery.onClaimed(key, invokeId);
  const submission = await deps.harness.submission(submissionId, context);
  if (!submission) throw new Error(`Room claim has no submission: ${key}`);
  return submission;
}

async function admitSerial(deps: AdmissionDeps, input: UserInput, context: Context, requestId: string) {
  const id = await deps.harness.commit(async tx => {
    if (await tx.submissionByRequest(deps.conversation.id, requestId)) throw new Error("Serial work is already claimed");
    // 忙闲判定交给 SDK 原子 admit：目标忙碌时 followUp 入队（多点 FIFO），空闲开新回合。
    // 不再 reject——獭间回棒不存在「忙则报错」语义。
    return deps.conversation.admit(tx, { type: "input", content: input, requestId, whenBusy: "followUp" });
  }, context);
  const submission = await deps.harness.submission(id, context);
  if (!submission) throw new Error("Serial work admission has no SDK submission");
  return submission;
}

export async function admitPrompt(deps: AdmissionDeps, input: UserInput, context: Context, options?: DurablePromptOptions, requestId?: string) {
  if (options?.beforeSubmit) {
    deps.logger.debug("Submitting exact input to durable conversation", { invokeId: deps.invokeId });
    options.beforeSubmit();
  }
  if (deps.roomAttachment && deps.roomAssignmentKey) return reacquireRoomSubmission(deps, input, context, options);
  if (options?.roomRecovery) throw new Error("Room recovery has no formal assignment binding");
  if (options?.teamSourceId && requestId) return admitSerial(deps, input, context, requestId);
  return deps.conversation.submit({ type: "input", content: input, whenBusy: "reject", ...(requestId && {requestId}) }, context);
}
