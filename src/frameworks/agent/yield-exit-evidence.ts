import type { Context } from "@earendil-works/chord/context";
import {
  GenerationTask, LiveDoc, ToolTask, type Conversation, type EntryId, type Harness,
  type LiveRun, type LiveState, type SettledSubmissionRecord, type TaskId, type ToolTaskInput, type ToolTaskResult,
} from "@earendil-works/pi-durable";
import type { DurableToolIdentity } from "./durable-tool-registry";

export type YieldExitWitness = Readonly<{
  first: EntryId;
  assistant: EntryId;
  generation: TaskId;
  tool: TaskId;
  slots: readonly { callId: string; taskId?: TaskId }[];
}>;

type TaskRecord = Awaited<ReturnType<Harness["getTask"]>>;
type Slot = YieldExitWitness["slots"][number];

function currentRun(live: LiveState | undefined): LiveRun | undefined {
  return live?.run;
}

function matchesIdentity(tool: TaskRecord, actor: Conversation, run: LiveRun | undefined, input: ToolTaskInput | undefined, identity: DurableToolIdentity): boolean {
  return tool?.kind === ToolTask.definition.name && tool.conversationId === actor.id && tool.owner === run?.taskId &&
    input?.kind === "model" && input.callId === identity.callId;
}

function hasIdentitySlot(slots: readonly Slot[] | undefined, identity: DurableToolIdentity): boolean {
  return !!slots?.some(slot => slot.callId === identity.callId && slot.taskId === identity.taskId);
}

/** Captured only while handling the actual SDK tool dispatch; never reconstructed on restart. */
export async function captureYieldExit(sdk: Harness, actor: Conversation, identity: DurableToolIdentity, context: Context): Promise<YieldExitWitness | undefined> {
  if (identity.conversationId !== actor.id) return;
  const tool = await sdk.getTask(identity.taskId, context);
  const input = tool?.input as ToolTaskInput | undefined;
  const run = currentRun(await sdk.snapshot(LiveDoc, actor.id, context));
  if (!run?.first || input?.kind !== "model" || !matchesIdentity(tool, actor, run, input, identity)) return;
  const slots = (await sdk.snapshot(LiveDoc, actor.id, context))?.tools?.map(({callId, taskId}) => ({ callId, taskId }));
  if (!slots || !hasIdentitySlot(slots, identity)) return;
  return { first: run.first, assistant: input.assistant, tool: identity.taskId, generation: run.taskId, slots };
}

function matchesOriginal(original: SettledSubmissionRecord, actor: Conversation, witness: YieldExitWitness, liveFirst: EntryId | undefined): boolean {
  return original.type === "input" && original.status === "done" && original.conversationId === actor.id &&
    original.entry === witness.first && original.answer === witness.assistant && liveFirst !== witness.first;
}

function completedEntry(task: TaskRecord, actor: Conversation, kind: string, entry: EntryId): boolean {
  if (task?.kind !== kind || task.conversationId !== actor.id || task.state.status !== "terminal" || task.state.outcome.status !== "completed") return false;
  return (task.state.outcome.result as { entryId?: EntryId } | undefined)?.entryId === entry;
}

function matchesSlotTask(task: TaskRecord, actor: Conversation, witness: YieldExitWitness, slot: Slot, input: ToolTaskInput | undefined): boolean {
  return task?.kind === ToolTask.definition.name && task.conversationId === actor.id && task.owner === witness.generation &&
    input?.kind === "model" && input.assistant === witness.assistant && input.callId === slot.callId;
}

function terminatedResult(task: NonNullable<TaskRecord>): boolean {
  if (task.state.status !== "terminal" || task.state.outcome.status !== "completed") return false;
  const result = task.state.outcome.result as ToolTaskResult;
  return result.kind === "model" && result.control?.terminate === true;
}

async function verifySlot(sdk: Harness, actor: Conversation, witness: YieldExitWitness, slot: Slot, context: Context): Promise<boolean> {
  if (slot.taskId === undefined) return false; // Unmaterialized sequential/orphan slot cannot prove all requested termination.
  const task = await sdk.getTask(slot.taskId, context);
  const input = task?.input as ToolTaskInput | undefined;
  return matchesSlotTask(task, actor, witness, slot, input) && !!task && terminatedResult(task);
}

/** SDK 1.10 endToolRound: all actual tool results must request termination, and the
 * settled original input must name that exact round as its answer. No cold-open caller. */
export async function verifyYieldExit(sdk: Harness, actor: Conversation, witness: YieldExitWitness, original: SettledSubmissionRecord, context: Context): Promise<boolean> {
  const liveFirst = currentRun(await sdk.snapshot(LiveDoc, actor.id, context))?.first;
  if (!matchesOriginal(original, actor, witness, liveFirst)) return false;
  const generation = await sdk.getTask(witness.generation, context);
  if (!completedEntry(generation, actor, GenerationTask.definition.name, witness.assistant)) return false;
  for (const slot of witness.slots) {
    if (!await verifySlot(sdk, actor, witness, slot, context)) return false;
  }
  return witness.slots.some(slot => slot.taskId === witness.tool);
}
