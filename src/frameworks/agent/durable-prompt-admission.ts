import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, UserInput } from "@earendil-works/pi-durable";
import type { Logger } from "@usecases/ports/logger";
import type { DurablePromptOptions } from "./durable-session";

type AdmissionDeps = {
  harness: Harness;
  conversation: Conversation;
  logger: Logger;
  invokeId?: string;
};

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
  if ((options?.serialYieldId || options?.teamSourceId) && requestId) return admitSerial(deps, input, context, requestId);
  return deps.conversation.submit({ type: "input", content: input, whenBusy: "followUp", ...(requestId && {requestId}) }, context);
}
