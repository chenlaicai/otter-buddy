import {
  ConversationBusy, InboxDoc, LiveDoc, SubmissionSettled, defineDoc, defineDocFamily, defineTask,
  type Cursor, type Conversation, type ConversationId, type EntryId, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";

export type RoomAssignment = {
  key: string;
  from: ConversationId;
  assignee: ConversationId;
  instruction: string;
  recipientId?: string;
  fromOtterId?: string;
  assigneeOtterId?: string;
  yieldEntryId?: string;
};

type Accepted = RoomAssignment & { taskId: TaskId; entryId: EntryId; originalAssignee?: ConversationId };
type FormalAttempt = { key: string; submissionId: SubmissionId };
type Workflow = { accepted: Accepted | null; attempt: FormalAttempt | null; result?: RoomResult; hold?: "needs_review" | "revoked"; cleanup?: "unclaimed" | "aborted" | "already_placed" | "settled" | "not_found"; attemptEpoch?: number; personWait?: { person: string; promptId: string; reply?: { id: string; text: string } }; receiverInvoke?: string; receiverHeld?: boolean; };
export type RoomResult = { key: string; answer: EntryId; entryId: EntryId; text: string; projected: boolean };
export type PermissionCheck = () => boolean;

function assertCurrent(check?: PermissionCheck): void {
  if (check && !check()) throw new Error("Current room authorization denied");
}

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
    if (accepted.from !== assignment.from || accepted.recipientId !== assignment.recipientId || (accepted.originalAssignee ?? accepted.assignee) !== assignment.assignee || accepted.instruction !== assignment.instruction) {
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

function assertAdmittable(state: Workflow) {
  if (state.hold) throw new Error("Assignment is held; no submission may be admitted");
  if (state.personWait && !state.personWait.reply) throw new Error("Assignment is waiting for an authorized reply");
}

function formalInput(state: Workflow, content?: unknown) {
  const original = content ?? state.accepted!.instruction;
  const reply = state.personWait?.reply;
  return (reply && typeof original === "string" ? `${original}\n\nReply to requested clarification:\n${reply.text}` : original) as string | { content: Array<Record<string, unknown>> };
}

function formalRequestId(key: string, epoch: number | undefined) {
  return epoch ? `otter.formal.replace:${JSON.stringify([key, epoch])}` : `otter.formal:${key}`;
}

/** A stable retry returns the existing claim without calling admit (which wakes the scheduler). */
export async function claimRoomAssignment(
  tx: Tx,
  target: Conversation,
  key: string,
  current?: PermissionCheck,
  content?: unknown,
): Promise<FormalAttempt> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.accepted || state.accepted.assignee !== target.id) throw new Error("Assignment is not bound to this conversation");
  const requestId = formalRequestId(key, state.attemptEpoch);
  assertAdmittable(state);
  if (state.attempt) {
    assertCurrent(current);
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
  assertCurrent(current);
  const submissionId = await target.admit(tx, { type: "input", content: formalInput(state, content) as never, whenBusy: "reject", requestId });
  state.attempt = { key, submissionId };
  slot.key = key;
  return { key, submissionId };
}

async function hasNaturalAnswer(tx: Tx, conversationId: ConversationId, answer: EntryId): Promise<boolean> {
  let cursor: Cursor | undefined;
  let matches = 0;
  // Bound the transaction; inability to prove uniqueness must not produce a result.
  for (let pageIndex = 0; pageIndex < 8; pageIndex++) {
    const page = await tx.scanTasks({ conversationId, kind: "pi.generation", status: "terminal" }, 64, cursor);
    for (const task of page.items) {
      const outcome = task.state.status === "terminal" && task.state.outcome;
      const result = outcome && outcome.status === "completed" && outcome.result;
      if (result && typeof result === "object" && !Array.isArray(result) && result.entryId === answer) matches++;
    }
    if (matches > 1) return false;
    cursor = page.next;
    if (!cursor) return matches === 1;
  }
  return false;
}

export async function savedAnswerText(tx: Tx, actor: ConversationId, id: EntryId): Promise<string | undefined> {
  const answer = await tx.entry(id);
  if (answer?.conversationId !== actor) return;
  return answer.model?.flatMap(message => message.role === "assistant" && message.stopReason === "stop"
    ? message.content.flatMap(block => block.type === "text" ? [block.text] : []) : []).join("\n");
}

async function settledAnswer(tx: Tx, actor: ConversationId, attempt: FormalAttempt): Promise<EntryId | undefined> {
  const submission = await tx.submission(attempt.submissionId);
  if (submission?.conversationId !== actor || submission.type !== "input" || submission.status !== "done") return;
  if ((await tx.doc(LiveDoc, actor)).run || (await tx.doc(InboxDoc, actor)).items.length) return;
  return submission.answer;
}

async function resultText(
  tx: Tx,
  actor: ConversationId,
  answer: EntryId,
  projection?: { entryId: string; text: string },
): Promise<{ natural: boolean; text?: string }> {
  const natural = await hasNaturalAnswer(tx, actor, answer);
  if (projection) return { natural, text: projection.text };
  return { natural, text: natural ? await savedAnswerText(tx, actor, answer) : undefined };
}

/** SDK completion alone is not a result. Materialize the exact answer and outbox atomically. */
export async function settleRoomAssignment(
  tx: Tx,
  anchor: ConversationId,
  key: string,
  current: PermissionCheck,
  projection?: { entryId: string; text: string },
): Promise<RoomResult | undefined> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (state.result) return { ...state.result };
  if (state.hold || !state.accepted || !state.attempt) return;
  const actor = state.accepted.assignee;
  const answer = await settledAnswer(tx, actor, state.attempt);
  if (!answer) return;
  const slot = await tx.doc(RoomFormalSlot, actor);
  if (slot.key !== key) throw new Error("Settled submission has no matching formal slot");
  const { natural, text } = await resultText(tx, actor, answer, projection);
  assertCurrent(current);
  if (!natural || !text?.trim()) {
    state.hold = "needs_review";
    await tx.appendEntry(anchor, { kind: "otter.result-held", data: { key, reason: "natural_answer_unproven", answer } });
    return;
  }
  const entry = await tx.appendEntry(anchor, { kind: "otter.result", data: { key, answer, text, ...(projection ? { applicationEntryId: projection.entryId } : {}) } });
  const result = { key, answer, entryId: entry.id, text, projected: projection !== undefined };
  state.result = result;
  slot.key = null;
  return result;
}

export async function confirmRoomResult(tx: Tx, key: string, id: EntryId): Promise<void> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.result || state.result.entryId !== id) throw new Error("Projection receipt is not for the committed room result");
  state.result.projected = true;
}

export async function recordRoomProgress(tx: Tx, anchor: ConversationId, key: string, text: string, current: PermissionCheck) {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.accepted) throw new Error("Room progress has no accepted assignment");
  if (!state.attempt) throw new Error("Room progress arrived before its formal claim committed");
  if (state.hold) throw new Error("Room progress is held for review");
  if (state.result) throw new Error("Room progress arrived after settlement");
  if (!text.trim()) throw new Error("Room progress requires non-empty text");
  assertCurrent(current);
  await tx.appendEntry(anchor, { kind: "otter.progress", data: { key, submissionId: state.attempt.submissionId, text } });
}

export const RoomRetirement = defineDoc<{ retired: boolean }>({
  scope: "session", kind: "otter.room-retirement", version: 1,
  initial: () => ({ retired: false }), checkpointWhen: () => true,
});

