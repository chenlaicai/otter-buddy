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
};

type Accepted = RoomAssignment & { taskId: TaskId; entryId: EntryId; originalAssignee?: ConversationId };
type FormalAttempt = { key: string; submissionId: SubmissionId };
type Workflow = { accepted: Accepted | null; attempt: FormalAttempt | null; result?: RoomResult; hold?: "needs_review" | "revoked"; cleanup?: Cleanup; attemptEpoch?: number; personWait?: PersonWait; receiverInvoke?: string; receiverHeld?: boolean; effects?: Record<string, CleanupEffect>; };
type CleanupEffect = { submissionId: SubmissionId; provider: string; receipt?: string };
export type EffectIdentity = { key: string; submissionId: SubmissionId; call: string; provider: string };
export type PersonWait = { person: string; promptId: string; reply?: { id: string; text: string } };
export type Cleanup = "unclaimed" | "aborted" | "already_placed" | "settled" | "not_found";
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

function formalInput(state: Workflow): string {
  const original = state.accepted!.instruction;
  const reply = state.personWait?.reply;
  return reply ? `${original}\n\nReply to requested clarification:\n${reply.text}` : original;
}

function formalRequestId(key: string, epoch: number | undefined) {
  return epoch ? `otter.formal.replace:${JSON.stringify([key, epoch])}` : `otter.formal:${key}`;
}

/** A stable retry returns the existing claim without calling admit (which wakes the scheduler). */
export async function claimRoomAssignment(tx: Tx, target: Conversation, key: string, current?: PermissionCheck): Promise<FormalAttempt> {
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
  const submissionId = await target.admit(tx, { type: "input", content: formalInput(state), whenBusy: "reject", requestId });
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

/** SDK completion alone is not a result. Materialize the exact answer and outbox atomically. */
export async function settleRoomAssignment(tx: Tx, anchor: ConversationId, key: string, current: PermissionCheck): Promise<RoomResult | undefined> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (state.result) return { ...state.result };
  if (state.hold || !state.accepted || !state.attempt) return;
  const actor = state.accepted.assignee;
  const answer = await settledAnswer(tx, actor, state.attempt);
  if (!answer) return;
  const slot = await tx.doc(RoomFormalSlot, actor);
  if (slot.key !== key) throw new Error("Settled submission has no matching formal slot");
  const text = await hasNaturalAnswer(tx, actor, answer) ? await savedAnswerText(tx, actor, answer) : undefined;
  assertCurrent(current);
  if (!text?.trim()) {
    state.hold = "needs_review";
    await tx.appendEntry(anchor, { kind: "otter.result-held", data: { key, reason: "natural_answer_unproven", answer } });
    return;
  }
  const entry = await tx.appendEntry(anchor, { kind: "otter.result", data: { key, answer, text } });
  const result = { key, answer, entryId: entry.id, text, projected: false };
  state.result = result;
  slot.key = null;
  return result;
}

export async function confirmRoomResult(tx: Tx, key: string, id: EntryId): Promise<void> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.result || state.result.entryId !== id) throw new Error("Projection receipt is not for the committed room result");
  state.result.projected = true;
}

export async function markRoomRevoked(tx: Tx, anchor: ConversationId, key: string, current: PermissionCheck): Promise<FormalAttempt | null> {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.accepted || state.result || state.hold === "needs_review") throw new Error("Assignment cannot be revoked in this state");
  assertCurrent(current);
  if (!state.hold) {
    state.hold = "revoked";
    await tx.appendEntry(anchor, { kind: "otter.assignment-revoked", data: { key } });
  }
  return state.attempt && { ...state.attempt };
}

export async function recordRevocationCleanup(tx: Tx, anchor: ConversationId, key: string, attempt: FormalAttempt | null, outcome: Cleanup) {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (state.hold !== "revoked" || state.attempt?.submissionId !== attempt?.submissionId) return;
  if (state.cleanup === outcome || state.cleanup === "aborted" || state.cleanup === "settled") return;
  await tx.appendEntry(anchor, { kind: "otter.revocation-cleanup", data: { key, submissionId: attempt?.submissionId ?? null, outcome } });
  state.cleanup = outcome;
}

export async function drainOrdinaryRoomInput(tx: Tx, target: Conversation, current: PermissionCheck) {
  const first = (await tx.doc(Ordinary, target.id)).items[0];
  if (!first || await ordinaryBusy(tx, target.id)) return;
  return admitOrdinaryRoomInput(tx, target, first, current);
}

type OrdinaryQueue = { items: Array<{ requestId: string; content: string }> };
const Ordinary = defineDoc<OrdinaryQueue>({
  kind: "otter.ordinary-queue", scope: "conversation", version: 1, history: "latest", fork: "initial",
  initial: () => ({ items: [] }), checkpointWhen: () => true,
});

async function ordinaryBusy(tx: Tx, actor: ConversationId): Promise<boolean> {
  return (await tx.doc(RoomFormalSlot, actor)).key !== null || (await tx.doc(LiveDoc, actor)).run !== undefined
    || (await tx.doc(InboxDoc, actor)).items.length > 0;
}

/** Waiting ordinary inputs are durable but outside the SDK inbox of a formal Run. */
export async function admitOrdinaryRoomInput(tx: Tx, target: Conversation, input: { content: string; requestId: string; allowQueue?: boolean }, current: PermissionCheck) {
  const { content, requestId, allowQueue } = input;
  const id = await tx.submissionByRequest(target.id, `otter.ordinary:${requestId}`);
  if (id?.type === "input") { assertCurrent(current); return { submissionId: id.id }; }
  const queue = await tx.doc(Ordinary, target.id);
  const existing = queue.items.find(item => item.requestId === requestId);
  if (existing && existing.content !== content) throw new Error("Ordinary request content conflict");
  const busy = await ordinaryBusy(tx, target.id);
  assertCurrent(current);
  if (busy || (queue.items.length && queue.items[0].requestId !== requestId)) {
    // The receiver already has a durable discovery hint; an ordinary queue must never run it later.
    if (allowQueue === false) throw new ConversationBusy(target.id);
    if (!existing) {
      if (queue.items.length >= 64) throw new Error("Room ordinary queue is full");
      queue.items.push({ requestId, content });
    }
    return { queued: true as const };
  }
  const submissionId = await target.admit(tx, { type: "input", content, requestId: `otter.ordinary:${requestId}`, whenBusy: "reject" });
  if (existing) queue.items.shift();
  return { submissionId };
}

/** The former claimant has no submission to inherit. A new target remains on the original work key. */
export async function reassignUnclaimedRoomTask(tx: Tx, anchor: ConversationId, key: string, next: ConversationId, current: PermissionCheck) {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.accepted || state.attempt || state.hold || state.result) throw new Error("Assignment requires explicit resolution before reassignment");
  const prior = state.accepted.assignee;
  if (next === anchor || next === state.accepted.from || !await tx.conversation(next)) throw new Error("Invalid reassignment target");
  assertCurrent(current);
  if (prior !== next) {
    await tx.appendEntry(anchor, { kind: "otter.reassignment", data: { key, prior, next } });
    state.accepted = { ...state.accepted, assignee: next, originalAssignee: state.accepted.originalAssignee ?? prior };
  }
  return { ...state.accepted };
}

/** A host decision may replace a verified closed attempt. An unknown effect is not clearance. */
export async function reassignClosedRoomAttempt(tx: Tx, anchor: ConversationId, key: string, next: ConversationId, cleared: PermissionCheck) {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.attempt || state.hold !== "revoked" || !state.accepted) throw new Error("No revoked attempt to replace");
  if (state.cleanup !== "settled" && state.cleanup !== "aborted") throw new Error("Previous attempt cleanup is unverified");
  assertEffectsConfirmed(state);
  const previous = state.attempt.submissionId;
  const actor = state.accepted.assignee;
  const slot = await tx.doc(RoomFormalSlot, actor);
  if (next === actor || slot.key !== key || (await tx.doc(LiveDoc, actor)).run || (await tx.doc(InboxDoc, actor)).items.length) {
    throw new Error("Previous attempt is not isolated and idle");
  }
  assertCurrent(cleared);
  const cleanup = state.cleanup;
  slot.key = null;
  delete state.hold;
  delete state.cleanup;
  delete state.effects;
  state.attempt = null;
  state.attemptEpoch = (state.attemptEpoch ?? 0) + 1;
  const reassigned = await reassignUnclaimedRoomTask(tx, anchor, key, next, cleared);
  await tx.appendEntry(anchor, { kind: "otter.closed-attempt", data: { key, previous, actor, cleanup } });
  return reassigned;
}

/** Explicit pre-admission waiting. Does not reinterpret or replay a placed SDK Run. */
export async function waitRoomForPerson(tx: Tx, anchor: ConversationId, key: string, { person, promptId }: Pick<PersonWait, "person" | "promptId">, current: PermissionCheck) {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.accepted || state.attempt || state.result || state.hold) throw new Error("Assignment cannot enter waiting");
  assertCurrent(current);
  if (!person || !promptId) throw new Error("Waiting requires a person and message anchor");
  if (state.personWait) {
    if (state.personWait.person !== person || state.personWait.promptId !== promptId) throw new Error("Assignment already has a different wait");
    const { reply, ...identity } = state.personWait;
    return reply ? { ...identity, reply: { ...reply } } : identity;
  }
  await tx.appendEntry(anchor, { kind: "otter.waiting-person", data: { key, person, promptId } });
  state.personWait = { person, promptId };
  return { person, promptId };
}

export async function resumeRoomAfterReply(tx: Tx, anchor: ConversationId, key: string, reply: {
  person: string; promptId: string; id: string; text: string;
}, current: PermissionCheck) {
  const state = await tx.doc(RoomWorkflows, key, null);
  const waiting = state.personWait;
  if (!waiting || waiting.person !== reply.person || waiting.promptId !== reply.promptId) throw new Error("Reply does not match the waiting person and message");
  assertCurrent(current);
  if (!reply.id || !reply.text.trim()) throw new Error("Reply is missing its identity or content");
  if (waiting.reply) {
    if (waiting.reply.id !== reply.id || waiting.reply.text !== reply.text) throw new Error("Wait already has a different reply");
    return waiting.reply.id;
  }
  if (state.hold || state.attempt || state.result) throw new Error("Assignment is no longer eligible for a reply");
  await tx.appendEntry(anchor, { kind: "otter.waiting-resumed", data: { key, promptId: reply.promptId, replyId: reply.id } });
  waiting.reply = { id: reply.id, text: reply.text };
  return reply.id;
}

export const RoomRetirement = defineDoc<{ retired: boolean }>({
  scope: "session", kind: "otter.room-retirement", version: 1,
  initial: () => ({ retired: false }), checkpointWhen: () => true,
});

export async function confirmReceiverEnd(tx: Tx, anchor: ConversationId, key: string, { expected, invokeId }: { expected: EntryId; invokeId: string }, verify: () => boolean) {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.result?.projected || state.result.entryId !== expected || !invokeId || !verify()) throw new Error("Receiver completion is unverified");
  if (state.receiverInvoke === invokeId) return;
  if (state.receiverInvoke) throw new Error("A different receiver already acknowledged this result");
  await tx.appendEntry(anchor, { kind: "otter.receiver-ended", data: { key, result: expected, invokeId } });
  state.receiverInvoke = invokeId;
}

export async function hasUndrainedRoomInputs(tx: Tx): Promise<boolean> {
  let cursor: Cursor | undefined;
  do {
    const actors = await tx.scanConversations({}, 64, cursor);
    for (const actor of actors.items) {
      if ((await tx.doc(Ordinary, actor.id)).items.length > 0 || await ordinaryBusy(tx, actor.id)) return true;
    }
    cursor = actors.next;
  } while (cursor);
  return false;
}

function effectKey(identity: EffectIdentity) { return JSON.stringify([identity.submissionId, identity.call, identity.provider]); }

function assertEffectsConfirmed(state: Workflow) {
  if (Object.values(state.effects ?? {}).some(effect => !effect.receipt)) throw new Error("External cleanup receipt is unverified");
}

async function verifyEffectSubmission(tx: Tx, identity: EffectIdentity, actor: ConversationId | undefined) {
  const submitted = await tx.submission(identity.submissionId);
  if (!identity.call || !identity.provider || submitted?.status !== "placed" || submitted.conversationId !== actor) {
    throw new Error("Effect is not part of an executing formal submission");
  }
}

/** Registered before a synthetic tool starts; the SDK task id is not a provider receipt. */
export async function registerToolEffect(tx: Tx, anchor: ConversationId, identity: EffectIdentity, current: PermissionCheck) {
  const state = await tx.doc(RoomWorkflows, identity.key, null);
  if (!state.attempt || state.attempt.submissionId !== identity.submissionId || state.hold || state.result) throw new Error("Effect does not belong to the live attempt");
  await verifyEffectSubmission(tx, identity, state.accepted?.assignee);
  assertCurrent(current);
  const key = effectKey(identity);
  if (!state.effects) state.effects = {};
  if (state.effects[key]) throw new Error("Effect started before; no replay authorization");
  state.effects[key] = { submissionId: identity.submissionId, provider: identity.provider };
  await tx.appendEntry(anchor, { kind: "otter.tool-effect", data: identity });
}

export async function acknowledgeToolCleanup(tx: Tx, anchor: ConversationId, report: EffectIdentity & { receipt: string }, verify: PermissionCheck) {
  const state = await tx.doc(RoomWorkflows, report.key, null);
  const effect = state.effects?.[effectKey(report)];
  if (!state.hold || !state.attempt || effect?.submissionId !== state.attempt.submissionId) throw new Error("Cleanup receipt does not match the original tool attempt");
  if (!report.receipt.trim() || !verify()) throw new Error("Cleanup receipt has no provider proof");
  if (effect.receipt === report.receipt) return;
  if (effect.receipt) throw new Error("Cleanup receipt conflicts with the previous confirmation");
  effect.receipt = report.receipt;
  await tx.appendEntry(anchor, { kind: "otter.tool-cleanup-receipt", data: report });
}

export async function recordRoomProgress(tx: Tx, anchor: ConversationId, key: string, text: string, current: PermissionCheck) {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.attempt || state.hold || state.result || !text.trim()) throw new Error("No live task for this progress");
  assertCurrent(current);
  await tx.appendEntry(anchor, { kind: "otter.progress", data: { key, submissionId: state.attempt.submissionId, text } });
}

export async function holdRoomReceiver(tx: Tx, anchor: ConversationId, key: string, invokeId: string, reason: string) {
  const state = await tx.doc(RoomWorkflows, key, null);
  if (!state.result?.projected || state.receiverInvoke || state.receiverHeld) return;
  state.receiverHeld = true;
  await tx.appendEntry(anchor, { kind: "otter.receiver-held", data: { key, invokeId, reason } });
}
