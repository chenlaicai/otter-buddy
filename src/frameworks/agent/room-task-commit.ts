import {
  SubmissionSettled, defineDoc, defineDocFamily, defineTask,
  type ConversationId, type EntryId, type SubmissionId, type TaskId, type Tx,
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

export type LegacyRoomAccepted = RoomAssignment & { taskId: TaskId; entryId: EntryId; originalAssignee?: ConversationId };
export type LegacyRoomAttempt = { key: string; submissionId: SubmissionId; hotInvokeId?: string; hotMode?: "queue" | "interrupt"; hotText?: string };
export type Workflow = {
  accepted: LegacyRoomAccepted | null;
  attempt: LegacyRoomAttempt | null;
  result?: RoomResult;
  // needs_review = settlement safety hold; stale_generation = tombstone for an
  // assignment whose acceptor-side generation was reset before any claim.
  hold?: "needs_review" | "stale_generation";
};
export type RoomResult = { key: string; answer: EntryId; entryId: EntryId; text: string; projected: boolean };
export type PermissionCheck = () => boolean;
export const RoomWorkflows = defineDocFamily<Workflow, null>({
  kind: "otter.room-workflow", scope: "session", version: 1, family: true,
  initial: () => ({ accepted: null, attempt: null }), checkpointWhen: () => true,
});

/** Historical formal claims. Keep the migration and data shape for old room stores. */
export const RoomFormalSlot = defineDoc<{ keys: string[] }>({
  kind: "otter.formal-slot", scope: "conversation", version: 2, history: "latest", fork: "initial",
  initial: () => ({ keys: [] }), checkpointWhen: () => true,
  migrate: (value, fromVersion): { keys: string[] } => {
    if (fromVersion >= 2) return value as { keys: string[] };
    const legacy = (value as { key?: unknown }).key;
    return { keys: typeof legacy === "string" && legacy ? [legacy] : [] };
  },
});

// Historical tasks must still be decodable. Their phase sleeps and never dispatches work.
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

export async function hasNaturalAnswer(tx: Tx, conversationId: ConversationId, answer: EntryId): Promise<boolean> {
  // Exact provenance lookup: pi-durable stamps byTaskId on generation-appended entries.
  // Paging terminal generations under a fixed page budget falsely returns false on long sessions.
  const entry = await tx.entry(answer);
  if (!entry || entry.conversationId !== conversationId || entry.byTaskId === undefined) return false;
  const task = await tx.task(entry.byTaskId);
  if (!task || task.kind !== "pi.generation" || task.conversationId !== conversationId || task.state.status !== "terminal") return false;
  const outcome = task.state.outcome;
  const result = outcome.status === "completed" && outcome.result;
  return !!(result && typeof result === "object" && !Array.isArray(result) && result.entryId === answer);
}

export const RoomRetirement = defineDoc<{ retired: boolean }>({
  scope: "session", kind: "otter.room-retirement", version: 1,
  initial: () => ({ retired: false }), checkpointWhen: () => true,
});

