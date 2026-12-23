import type { JsonValue } from "@earendil-works/chord/json";
import {
  GenerationTask, InboxDoc, LiveDoc, SubmissionSettled, defineDoc, defineDocFamily, defineTask,
  type Cursor, type Conversation, type ConversationId, type EntryId, type LiveState, type SubmissionId, type TaskId, type TaskRecord, type Tx,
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
type FormalAttempt = { key: string; submissionId: SubmissionId; hotInvokeId?: string; hotMode?: "queue" | "interrupt"; hotText?: string };
export type Workflow = {
  accepted: Accepted | null;
  attempt: FormalAttempt | null;
  result?: RoomResult;
  // needs_review = settlement safety hold; stale_generation = tombstone for an
  // assignment whose acceptor-side generation was reset before any claim.
  hold?: "needs_review" | "stale_generation";
};
export type RoomResult = { key: string; answer: EntryId; entryId: EntryId; text: string; projected: boolean };
export type PermissionCheck = () => boolean;
type ClaimOptions = { current?: PermissionCheck; content?: unknown; freshYieldId?: string; mode?: "interrupt" };
type SettlementOptions = { current: PermissionCheck; projection?: { entryId: string; text: string }; requireReceipt?: boolean; expectedHotInvokeId?: string };

function assertCurrent(check?: PermissionCheck): void {
  if (check && !check()) throw new Error("Current room authorization denied");
}

export const RoomWorkflows = defineDocFamily<Workflow, null>({
  kind: "otter.room-workflow", scope: "session", version: 1, family: true,
  initial: () => ({ accepted: null, attempt: null }), checkpointWhen: () => true,
});

/** In-flight formal claims of one actor. v1 was a single-key mutex that rejected new claims while
 *  occupied (ConversationBusy); v2 is an observability set — admission exclusivity is delegated to
 *  the SDK's atomic admit (busy → steer/followUp, idle → new run), and ownership is anchored on
 *  the attempt's submissionId bound to `otter.formal:<key>` in the claiming transaction. */
export const RoomFormalSlot = defineDoc<{ keys: string[] }>({
  kind: "otter.formal-slot", scope: "conversation", version: 2, history: "latest", fork: "initial",
  initial: () => ({ keys: [] }), checkpointWhen: () => true,
  migrate: (value, fromVersion): { keys: string[] } => {
    if (fromVersion >= 2) return value as { keys: string[] };
    const legacy = (value as { key?: unknown }).key;
    return { keys: typeof legacy === "string" && legacy ? [legacy] : [] };
  },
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
}

async function existingSerialClaim(tx: Tx, target: Conversation, state: Workflow, requestId: string, current?: PermissionCheck): Promise<FormalAttempt> {
  if (state.attempt?.hotInvokeId) throw new Error("Hot work is already bound to its original invoke");
  assertCurrent(current);
  const submission = await tx.submission(state.attempt!.submissionId);
  if (submission?.conversationId !== target.id || submission.requestId !== requestId) throw new Error("Formal claim is missing its submission");
  return { ...state.attempt! };
}

/** A stable retry returns the existing claim without calling admit (which wakes the scheduler).
 *  Busy/idle arbitration is the SDK's atomic admit: a busy target steers (interrupt) or queues
 *  (followUp), an idle one starts a new run. The host never pre-checks occupancy — the slot set
 *  below is an observability record of in-flight claims, not a mutex. */
export async function claimRoomAssignment(tx: Tx, target: Conversation, key: string, options: ClaimOptions = {}): Promise<FormalAttempt> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.accepted || state.accepted.assignee !== target.id) throw new Error("Assignment is not bound to this conversation");
  const requestId = `otter.formal:${key}`;
  assertAdmittable(state);
  if (options.freshYieldId && (state.attempt || state.accepted.yieldEntryId !== options.freshYieldId)) throw new Error("Serial room work is already claimed or has a different source");
  if (state.attempt) return existingSerialClaim(tx, target, state, requestId, options.current);
  // A submission without its paired workflow state is inconsistent, not permission to adopt a Run.
  if (await tx.submissionByRequest(target.id, requestId)) throw new Error("Formal submission is missing its claim");
  // admit must precede the first SDK table write. Durable docs can be changed afterwards.
  assertCurrent(options.current);
  const submissionId = await target.admit(tx, {
    type: "input", content: (options.content ?? state.accepted.instruction) as never,
    whenBusy: options.mode === "interrupt" ? "steer" : "followUp", requestId,
  });
  state.attempt = { key, submissionId };
  const slot = await tx.doc(RoomFormalSlot, target.id);
  if (!slot.keys.includes(key)) slot.keys.push(key);
  return { key, submissionId };
}

function sameHotAttempt(attempt: FormalAttempt | null, record: { id: SubmissionId } | undefined, input: { text: string; mode: "queue" | "interrupt" }): attempt is FormalAttempt & { hotInvokeId: string } {
  return !!attempt?.hotInvokeId && attempt.submissionId === record?.id && attempt.hotMode === input.mode && attempt.hotText === input.text;
}

export async function readHotRoomAssignment(tx: Tx, target: Conversation, input: {
  key: string; yieldEntryId: string; text: string; mode: "queue" | "interrupt";
}, current: PermissionCheck): Promise<string | undefined> {
  assertCurrent(current);
  const state = await tx.doc(RoomWorkflows, input.key, null);
  if (state.accepted?.assignee !== target.id || state.accepted.yieldEntryId !== input.yieldEntryId) throw new Error("Unverified room work");
  const record = await tx.submissionByRequest(target.id, `otter.formal:${input.key}`);
  if (!state.attempt && !record && !state.hold && !state.result) return;
  if (!sameHotAttempt(state.attempt, record, input)) throw new Error("Room work has an incompatible prior admission");
  return state.attempt.hotInvokeId;
}

/** Read-back and commit share the stable key with cold/serial admission. Never move an existing claim. */
export async function admitHotRoomAssignment(tx: Tx, target: Conversation, input: {
  key: string; yieldEntryId: string; invokeId: string; text: string; mode: "queue" | "interrupt";
}, current: PermissionCheck): Promise<string> {
  const state = await tx.doc(RoomWorkflows, input.key, null);
  if (!state.accepted || state.accepted.assignee !== target.id || state.accepted.yieldEntryId !== input.yieldEntryId) {
    throw new Error("Hot work is not bound to this actor and yield");
  }
  assertAdmittable(state);
  const requestId = `otter.formal:${input.key}`;
  assertCurrent(current);
  const existing = await tx.submissionByRequest(target.id, requestId);
  if (state.attempt || existing) {
    if (!sameHotAttempt(state.attempt, existing, input)) throw new Error("Work already has a different admission");
    return state.attempt.hotInvokeId;
  }
  assertCurrent(current);
  const submissionId = await target.admit(tx, {
    type: "input", content: input.text, requestId, whenIdle: "reject", whenBusy: input.mode === "interrupt" ? "steer" : "followUp",
  });
  state.attempt = { key: input.key, submissionId, hotInvokeId: input.invokeId, hotMode: input.mode, hotText: input.text };
  return input.invokeId;
}

export async function hasNaturalAnswer(tx: Tx, conversationId: ConversationId, answer: EntryId): Promise<boolean> {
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
  explicitHot = false,
): Promise<{ natural: boolean; text?: string }> {
  // A bound explicit receipt is the result; it need not share a unique SDK answer with other hot work.
  const natural = explicitHot && projection ? true : await hasNaturalAnswer(tx, actor, answer);
  if (projection) return { natural, text: projection.text };
  return { natural, text: natural ? await savedAnswerText(tx, actor, answer) : undefined };
}

async function holdMissingReceipt(tx: Tx, anchor: ConversationId, key: string, state: Workflow, current: PermissionCheck): Promise<void> {
  assertCurrent(current);
  state.hold = "needs_review";
  if (!state.attempt?.hotInvokeId) {
    const slot = await tx.doc(RoomFormalSlot, state.accepted!.assignee);
    slot.keys = slot.keys.filter(k => k !== key);
  }
  await tx.appendEntry(anchor, { kind: "otter.result-held", data: { key, reason: "explicit_receipt_missing" } });
}

function assertSettlementOwner(state: Workflow, slotKeys: string[], key: string, expectedHotInvokeId?: string): void {
  const hotInvokeId = state.attempt?.hotInvokeId;
  if (hotInvokeId) {
    if (!expectedHotInvokeId || hotInvokeId !== expectedHotInvokeId) throw new Error("Hot result belongs to a different invoke");
    return;
  }
  if (!slotKeys.includes(key)) throw new Error("Settled submission has no matching formal claim");
}

function hasProvenText(natural: boolean, text: string | undefined): text is string {
  return natural && !!text?.trim();
}

/** SDK completion alone is not a result. Materialize the exact answer and outbox atomically. */
export async function settleRoomAssignment(tx: Tx, anchor: ConversationId, key: string, options: SettlementOptions): Promise<RoomResult | undefined> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (state.result) return { ...state.result };
  if (state.hold || !state.accepted || !state.attempt) return;
  const actor = state.accepted.assignee;
  const answer = await settledAnswer(tx, actor, state.attempt);
  if (!answer) return;
  const slot = await tx.doc(RoomFormalSlot, actor);
  assertSettlementOwner(state, slot.keys, key, options.expectedHotInvokeId);
  if (options.requireReceipt && !options.projection) {
    await holdMissingReceipt(tx, anchor, key, state, options.current);
    return;
  }
  const { natural, text } = await resultText(tx, actor, answer, options.projection, !!state.attempt.hotInvokeId);
  assertCurrent(options.current);
  if (!hasProvenText(natural, text)) {
    state.hold = "needs_review";
    await tx.appendEntry(anchor, { kind: "otter.result-held", data: { key, reason: "natural_answer_unproven", answer } });
    return;
  }
  const entry = await tx.appendEntry(anchor, { kind: "otter.result", data: { key, answer, text, ...(options.projection ? { applicationEntryId: options.projection.entryId } : {}) } });
  const result = { key, answer, entryId: entry.id, text, projected: options.projection !== undefined };
  state.result = result;
  if (!state.attempt.hotInvokeId) slot.keys = slot.keys.filter(k => k !== key);
  return result;
}


export type RoomModelFailure = { key: string; yieldEntryId: string; submissionId: SubmissionId };

function isInactiveRoomActor(live: LiveState): boolean {
  return !live.run && !live.generation && !live.tools && !live.nestedTools && !live.compactions?.length;
}

function isRecord(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unownedTask(task: TaskRecord<JsonValue, JsonValue, JsonValue>, conversation: ConversationId): boolean {
  return task.conversationId === conversation && !task.owner && !("abort" in task);
}

async function exactFailedGeneration(tx: Tx, actor: ConversationId, submissionId: SubmissionId) {
  const { runFailure } = await tx.doc(LiveDoc, actor);
  if (runFailure?.reason !== "model_error" || runFailure.inputs.length !== 1 || runFailure.inputs[0] !== submissionId) return;
  const task = await tx.task(runFailure.taskId);
  if (!task || !unownedTask(task, actor) || task.background || task.kind !== GenerationTask.definition.name ||
      task.version !== GenerationTask.definition.version) return;
  return endedByModelError(task) ? task.id : undefined;
}

function endedByModelError(task: TaskRecord<JsonValue, JsonValue, JsonValue>): boolean {
  if (task.state.status !== "terminal" || task.state.outcome.status !== "failed") return false;
  const detail = task.state.outcome.error.detail;
  return isRecord(detail) && detail.reason === "model_error";
}

async function isInertWorkflow(tx: Tx, anchor: ConversationId, task: TaskRecord<JsonValue, JsonValue, JsonValue>): Promise<boolean> {
  if (!unownedTask(task, anchor) || !task.background || task.kind !== RoomWorkflowTask.definition.name ||
      task.version !== RoomWorkflowTask.definition.version) return false;
  const { checkpoint } = task.state;
  const { input } = task;
  if (!isRecord(checkpoint) || checkpoint.phase !== "awaitHost" || !isRecord(input) || typeof input.key !== "string") return false;
  return (await tx.doc(RoomWorkflows, input.key, null)).accepted?.taskId === task.id;
}

async function roomHasNoUnsettledEffects(tx: Tx, anchor: ConversationId, receiver: ConversationId): Promise<boolean> {
  // The cold-open invariant excludes unattached queued/placed records. On this writer, SDK admission and
  // boundaries write queued/inbox and placed/run-inputs together. Recheck all conversations, not just the failed actor.
  const rooms = await tx.scanConversations({}, 128);
  if (rooms.next) return false;
  for (const { id } of rooms.items) {
    if (!isInactiveRoomActor(await tx.doc(LiveDoc, id)) || (await tx.doc(InboxDoc, id)).items.length) return false;
    if (id !== receiver && (await tx.doc(RoomFormalSlot, id)).keys.length) return false;
  }
  // Only our inert, root-owned awaitHost tasks can survive the check. No other actor, child, hook, tool,
  // abort cleanup, or pending completion can be left to execute when a future admission wakes the room.
  for (const status of ["pending", "running", "waiting", "sleeping", "completing"] as const) {
    const page = await tx.scanTasks({ status }, 128);
    if (page.next) return false;
    for (const task of page.items) {
      if (!await isInertWorkflow(tx, anchor, task)) return false;
    }
  }
  return true;
}

function matchesFailedAttempt(state: Workflow, actor: ConversationId, failure: RoomModelFailure): boolean {
  const { accepted, attempt, hold, result } = state;
  return !hold && !result && accepted?.assignee === actor && accepted.yieldEntryId === failure.yieldEntryId &&
    attempt?.key === failure.key && !attempt.hotInvokeId && attempt.submissionId === failure.submissionId;
}

async function hasExactFailureSubmission(tx: Tx, actor: ConversationId, { key, submissionId }: RoomModelFailure): Promise<boolean> {
  const record = await tx.submissionByRequest(actor, `otter.formal:${key}`);
  return record?.id === submissionId && record.type === "input" && record.status === "unanswered" &&
    record.reason === "model_error" && record.entry !== undefined;
}

/** Only called on the writer that opened clean and admitted this fresh serial attempt. Never wakes scheduling. */
export async function settleRoomModelFailure(tx: Tx, anchor: ConversationId, actor: ConversationId, failure: RoomModelFailure, current: PermissionCheck): Promise<void> {
  const { key, submissionId } = failure;
  if (!current() || (await tx.doc(RoomRetirement)).retired) return;
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!matchesFailedAttempt(state, actor, failure)) return;
  const slot = await tx.doc(RoomFormalSlot, actor);
  if (!slot.keys.includes(key) || !await hasExactFailureSubmission(tx, actor, failure)) return;
  const taskId = await exactFailedGeneration(tx, actor, submissionId);
  if (taskId === undefined || !await roomHasNoUnsettledEffects(tx, anchor, actor) || !current()) return;
  await tx.appendEntry(anchor, { kind: "otter.result-held", data: { key, reason: "model_error", submissionId, taskId } });
  assertCurrent(current); // If authorization changed while staging the audit, roll back the entire commit.
  state.hold = "needs_review";
  slot.keys = slot.keys.filter(k => k !== key);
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

