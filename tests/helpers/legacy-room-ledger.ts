// Synthetic old writer used only to construct compatibility fixtures and offline evidence.
import type { Conversation, ConversationId, SubmissionId, Tx } from "@earendil-works/pi-durable";
import { RoomWorkflows, RoomWorkflowTask, RoomFormalSlot, type LegacyRoomAccepted, type LegacyRoomAttempt,
  type RoomAssignment, type Workflow, type PermissionCheck } from "../../src/frameworks/agent/room-task-commit.js";

type ClaimOptions = { current?: PermissionCheck; content?: unknown; freshYieldId?: string; mode?: "interrupt" };
function assertCurrent(check?: PermissionCheck): void {
  if (check && !check()) throw new Error("Current room authorization denied");
}

/** Called in an authenticated room owner's commit, with a key issued by the host. */
export async function acceptRoomAssignment(tx: Tx, anchor: ConversationId, assignment: RoomAssignment): Promise<LegacyRoomAccepted> {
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

async function existingSerialClaim(tx: Tx, target: Conversation, state: Workflow, requestId: string, current?: PermissionCheck): Promise<LegacyRoomAttempt> {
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
export async function claimRoomAssignment(tx: Tx, target: Conversation, key: string, options: ClaimOptions = {}): Promise<LegacyRoomAttempt> {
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

function sameHotAttempt(attempt: LegacyRoomAttempt | null, record: { id: SubmissionId } | undefined, input: { text: string; mode: "queue" | "interrupt" }): attempt is LegacyRoomAttempt & { hotInvokeId: string } {
  return !!attempt?.hotInvokeId && attempt.submissionId === record?.id && attempt.hotMode === input.mode && attempt.hotText === input.text;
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
