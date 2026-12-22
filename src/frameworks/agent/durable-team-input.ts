import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationIdle, LiveDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";
import type { DurableToolIdentity } from "./durable-tool-registry";
import type { RoomSessionAttachment } from "./room-runtime";

type TeamInputs = Map<string, { requestId: string; holder: string }>;
type TeamInput = { yieldEntryId: string; mode: "queue" | "interrupt"; text: string; invokeId?: string; roomAssignmentKey?: string };
type Deps = {
  harness: Harness;
  conversation: Conversation;
  roomAttachment?: RoomSessionAttachment;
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

export async function admitLegacyTeamInput(deps: Deps, input: TeamInput & { invokeId: string }, owns: () => boolean): Promise<void> {
  const scope = deps.teamInputs();
  if (!scope) throw new ConversationIdle(deps.conversation.id);
  const requestId = `otter.team:${input.yieldEntryId}:${deps.conversation.id}`;
  await deps.writeInBinding(() => deps.harness.commit(async tx => {
    if (scope !== deps.teamInputs() || !owns()) throw new Error("Active prompt changed before admission");
    if (await tx.submissionByRequest(deps.conversation.id, requestId)) {
      if (scope.get(input.yieldEntryId)?.requestId === requestId) return;
      throw new Error("Work has a prior submission of unverified ownership");
    }
    await deps.conversation.admit(tx, { type: "input", content: input.text, requestId,
      whenBusy: input.mode === "interrupt" ? "steer" : "followUp", whenIdle: "reject" });
  }, BACKGROUND_CONTEXT));
  scope.set(input.yieldEntryId, { requestId, holder: input.invokeId });
}

export async function readCommittedTeamInput(deps: Deps, input: TeamInput): Promise<string | undefined> {
  if (input.roomAssignmentKey) {
    if (!deps.roomAttachment) throw new Error("Room work is not bound to this SDK conversation");
    return deps.roomAttachment.readHot({ ...input, key: input.roomAssignmentKey }, BACKGROUND_CONTEXT);
  }
  const requestId = `otter.team:${input.yieldEntryId}:${deps.conversation.id}`;
  const record = await deps.harness.commit(tx => tx.submissionByRequest(deps.conversation.id, requestId), BACKGROUND_CONTEXT);
  if (!record) return;
  const binding = deps.teamInputs()?.get(input.yieldEntryId);
  if (!binding || binding.requestId !== record.requestId) throw new Error("Prior SDK submission has no verified owner");
  return binding.holder;
}

export async function admitHotRoomAssignment(deps: Deps, input: Parameters<RoomSessionAttachment["admitHot"]>[0], owns: () => boolean): Promise<string> {
  if (!deps.roomAttachment) throw new Error("Not attached to a room");
  const scope = deps.teamInputs();
  if (!scope) throw new ConversationIdle(deps.conversation.id);
  const owner = await deps.roomAttachment.admitHot(input, () => scope === deps.teamInputs() && owns(), BACKGROUND_CONTEXT);
  if (owner === input.invokeId) scope.set(input.yieldEntryId, { requestId: `otter.formal:${input.key}`, holder: owner });
  return owner;
}
