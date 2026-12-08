import {
  ConversationBusy, InboxDoc, LiveDoc, SubmissionSettled, defineDoc, defineDocFamily, defineTask,
  type Conversation, type ConversationId, type EntryId, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";

export type RoomAssignment = {
  key: string;
  from: ConversationId;
  assignee: ConversationId;
  instruction: string;
};

type Accepted = RoomAssignment & { taskId: TaskId; entryId: EntryId };
type FormalAttempt = { key: string; submissionId: SubmissionId };
type Workflow = { accepted: Accepted | null; attempt: FormalAttempt | null };

export const RoomWorkflows = defineDocFamily<Workflow, null>({
  kind: "otter.room-workflow", scope: "session", version: 1, family: true,
  initial: () => ({ accepted: null, attempt: null }), checkpointWhen: () => true,
});

export const RoomFormalSlot = defineDoc<{ key: string | null }>({
  kind: "otter.formal-slot", scope: "conversation", version: 1, history: "latest", fork: "initial",
  initial: () => ({ key: null }), checkpointWhen: () => true,
});

// The SDK task belongs to the room. The host authorizes claims, not the SDK scheduler.
export const RoomWorkflowTask = defineTask<{ key: string }, { phase: "awaitHost" }, null>({
  name: "otter.room-workflow", version: 1,
  initial: () => ({ phase: "awaitHost" }),
  phases: {
    awaitHost: (_task, runtime, context) => runtime.commit(() => ({
      status: "sleeping", signals: [SubmissionSettled.key("formal")], checkpoint: { phase: "awaitHost" },
    }), context),
  },
  abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Called in an authenticated room owner's commit, with a key issued by the host. */
export async function acceptRoomAssignment(tx: Tx, anchor: ConversationId, assignment: RoomAssignment): Promise<Accepted> {
  if (assignment.from === anchor || assignment.assignee === anchor) throw new Error("The workflow anchor is not an actor");
  const state = await tx.doc(RoomWorkflows, assignment.key, null);
  if (state.accepted) {
    const { accepted } = state;
    if (accepted.from !== assignment.from || accepted.assignee !== assignment.assignee || accepted.instruction !== assignment.instruction) {
      throw new Error("Assignment key already identifies different work");
    }
    return { ...accepted };
  }
  const entry = await tx.appendEntry(anchor, { kind: "otter.assignment", data: assignment });
  const taskId = await tx.createTask(RoomWorkflowTask, { key: assignment.key }, {
    ownership: { kind: "conversation" }, conversationId: anchor, background: true,
  });
  const accepted = { ...assignment, entryId: entry.id, taskId };
  state.accepted = accepted;
  return accepted;
}

/** A stable retry returns the existing claim without calling admit (which wakes the scheduler). */
export async function claimRoomAssignment(tx: Tx, target: Conversation, key: string): Promise<FormalAttempt> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.accepted || state.accepted.assignee !== target.id) throw new Error("Assignment is not bound to this conversation");
  const requestId = `otter.formal:${key}`;
  if (state.attempt) {
    const submission = await tx.submission(state.attempt.submissionId);
    if (submission?.conversationId !== target.id || submission.requestId !== requestId) throw new Error("Formal claim is missing its submission");
    return { ...state.attempt };
  }
  const slot = await tx.doc(RoomFormalSlot, target.id);
  // SDK reject mode sees active Runs, not a residual inbox on its own.
  if (slot.key !== null || (await tx.doc(LiveDoc, target.id)).run || (await tx.doc(InboxDoc, target.id)).items.length) {
    throw new ConversationBusy(target.id);
  }
  // A submission without its paired workflow state is inconsistent, not permission to adopt a Run.
  if (await tx.submissionByRequest(target.id, requestId)) throw new Error("Formal submission is missing its claim");
  // admit must precede the first SDK table write. Durable docs can be changed afterwards.
  const submissionId = await target.admit(tx, { type: "input", content: state.accepted.instruction, whenBusy: "reject", requestId });
  state.attempt = { key, submissionId };
  slot.key = key;
  return { key, submissionId };
}
