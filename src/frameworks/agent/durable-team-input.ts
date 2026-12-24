import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationIdle, LiveDoc, type Conversation, type Harness, type SubmissionId } from "@earendil-works/pi-durable";
import type { DurableToolIdentity } from "./durable-tool-registry";

type TeamInputs = Map<string, { requestId: string; holder: string }>;
type TeamInput = { yieldEntryId: string; mode: "queue" | "interrupt"; text: string; invokeId?: string };
type Deps = {
  harness: Harness;
  conversation: Conversation;
  isCurrentRoom?: () => boolean;
  teamInputs(): TeamInputs | undefined;
  writeInBinding<T>(run: () => Promise<T>): Promise<T>;
};

export async function verifyPlacedTeamInput(deps: Deps, yieldId: string, invokeId: string, currentInvokeId?: string): Promise<boolean> {
  const scope = deps.teamInputs();
  const binding = scope?.get(yieldId);
  if (!binding || binding.holder !== invokeId || currentInvokeId !== invokeId) return false;
  const record = await deps.harness.commit(tx => tx.submissionByRequest(deps.conversation.id, binding.requestId), BACKGROUND_CONTEXT);
  return scope === deps.teamInputs() && currentInvokeId === invokeId &&
    record?.type === "input" && (record.status === "placed" || record.status === "done");
}

export async function isLiveTool(deps: Deps, identity: DurableToolIdentity): Promise<boolean> {
  const scope = deps.teamInputs();
  if (!scope || identity.conversationId !== deps.conversation.id) return false;
  const tool = await deps.harness.getTask(identity.taskId, BACKGROUND_CONTEXT);
  const run = (await deps.harness.snapshot(LiveDoc, deps.conversation.id, BACKGROUND_CONTEXT))?.run;
  if (!run || tool?.conversationId !== deps.conversation.id || tool.owner !== run.taskId) return false;
  return scope === deps.teamInputs();
}

export async function isLiveTeamTool(deps: Deps, identity: DurableToolIdentity, yieldId: string, invokeId?: string): Promise<boolean> {
  if (!invokeId || !await isLiveTool(deps, identity)) return false;
  return verifyPlacedTeamInput(deps, yieldId, invokeId, invokeId);
}

export async function admitLegacyTeamInput(deps: Deps, input: TeamInput & { invokeId: string }, owns: () => boolean, onAdmitted?: (submissionId: SubmissionId) => Promise<void>): Promise<void> {
  let admittedId: SubmissionId | undefined;
  const scope = deps.teamInputs();
  if (!scope) throw new ConversationIdle(deps.conversation.id);
  const requestId = `otter.team:${input.yieldEntryId}:${deps.conversation.id}`;
  await deps.writeInBinding(() => deps.harness.commit(async tx => {
    const isCurrent = () => scope === deps.teamInputs() && owns() && deps.isCurrentRoom?.() !== false;
    if (!isCurrent()) throw new Error("Active prompt changed before admission");
    if (await tx.submissionByRequest(deps.conversation.id, requestId)) {
      if (scope.get(input.yieldEntryId)?.requestId === requestId) return;
      throw new Error("Work has a prior submission of unverified ownership");
    }
    admittedId = await deps.conversation.admit(tx, { type: "input", content: input.text, requestId,
      whenBusy: input.mode === "interrupt" ? "steer" : "followUp", whenIdle: "reject" });
    if (deps.isCurrentRoom && !isCurrent()) throw new Error("Room actor changed during admission");
  }, BACKGROUND_CONTEXT));
  if (admittedId && onAdmitted) await onAdmitted(admittedId);
  scope.set(input.yieldEntryId, { requestId, holder: input.invokeId });
}

export async function readCommittedTeamInput(deps: Deps, yieldEntryId: string): Promise<string | undefined> {
  const requestId = `otter.team:${yieldEntryId}:${deps.conversation.id}`;
  const record = await deps.harness.commit(tx => tx.submissionByRequest(deps.conversation.id, requestId), BACKGROUND_CONTEXT);
  if (!record) return;
  const binding = deps.teamInputs()?.get(yieldEntryId);
  if (!binding || binding.requestId !== record.requestId) throw new Error("Prior SDK submission has no verified owner");
  return binding.holder;
}
