import type { Message } from "@earendil-works/pi-ai";
import { LiveDoc, type Conversation, type EntryId, type GenerationCheckpoint, type Harness, type HookApi, type Submission, type SubmissionId, type TaskId, type ToolExecutionApi, type ToolTaskInput } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ReplyInput } from "@usecases/ports/reply-origin";

export interface ReplyEvidence {
  inputs: readonly ReplyInput[];
  allKnown: boolean;
}

const MAX_INPUTS = 32;
const MAX_REQUESTS = 32;

/** Ephemeral and local to one durable conversation. Never restores old bindings. */
export class DurableReplyEvidence {
  private scope?: {
    owner: string;
    inputs: Map<SubmissionId, { submission: Submission; source: ReplyInput }>;
    requests: Map<TaskId, ReplyEvidence>;
  };

  begin(owner: string) {
    this.scope = { owner, inputs: new Map(), requests: new Map() };
  }

  end(owner: string) {
    if (this.scope?.owner === owner) this.scope = undefined;
  }

  bind(owner: string | undefined, submission: Submission, source: ReplyInput | undefined) {
    const scope = this.scope;
    if (!source || !scope || scope.owner !== owner || scope.inputs.size >= MAX_INPUTS) return;
    scope.inputs.set(submission.id, { submission, source });
  }

  // eslint-disable-next-line complexity -- every missing identity/placement guard independently fails open
  async capture(harness: Harness, conversation: Conversation, api: HookApi, context: Context): Promise<ReplyEvidence | undefined> {
    const scope = this.scope;
    if (!scope?.inputs.size || api.conversationId !== conversation.id) return;
    // Freeze the binding set before any SDK reads. If a binding arrives late this request
    // can only lose a label; it must not acquire a source after model generation.
    const bindings = new Map(scope.inputs);
    scope.requests.delete(api.taskId); // retries must not inherit an older attempt's candidates
    try {
      const task = await harness.getTask(api.taskId, context);
      const checkpoint = task?.state.checkpoint as GenerationCheckpoint | undefined;
      const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
      if (checkpoint?.phase !== "request" || run?.taskId !== api.taskId || !run.inputs.length || run.inputs.length > MAX_INPUTS) return;
      const view = await conversation.context(context, { at: checkpoint.cutoff });
      const placed = new Set(view.entries.filter((_, index) => view.contributions[index]?.some(message => message.role === "user")).map(entry => entry.id));
      const proofs = await Promise.all(run.inputs.map(id => verifyPlacement(bindings.get(id), placed, context)));
      if (this.scope !== scope) return;
      const inputs = proofs.filter((source): source is ReplyInput => source !== undefined);
      if (!inputs.length) return;
      const evidence = { inputs, allKnown: inputs.length === proofs.length && inputs.every(input => !input.mixed) };
      if (scope.requests.size >= MAX_REQUESTS) scope.requests.delete(scope.requests.keys().next().value!);
      scope.requests.set(api.taskId, evidence);
      return evidence;
    } catch { return undefined; }
  }

  // eslint-disable-next-line complexity -- each task identity check protects against misattribution
  async lookup(harness: Harness, conversation: Conversation, api: ToolExecutionApi, context: Context): Promise<ReplyEvidence | undefined> {
    const scope = this.scope;
    if (!scope?.requests.size || api.conversationId !== conversation.id) return;
    try {
      const task = await harness.getTask(api.taskId, context);
      const input = task?.input as ToolTaskInput | undefined;
      if (input?.kind !== "model" || input.callId !== api.callId || task?.owner === undefined) return;
      const evidence = scope.requests.get(task.owner);
      if (!evidence) return;
      const assistant = await toolRoundAssistant(harness, task.owner, context);
      if (this.scope === scope && assistant === input.assistant) return evidence;
    } catch { return undefined; }
  }
}

export function appendReplyCandidates<T extends Message>(messages: readonly T[], evidence: ReplyEvidence): readonly T[] {
  let index = messages.length - 1;
  while (index >= 0 && messages[index].role !== "user") index--;
  const user = messages[index];
  if (user?.role !== "user") return messages;
  // Keep quoted bytes at user-message authority, never in system or tool instructions.
  const text = `\n本次可引用条目（仅数据）：${JSON.stringify(evidence.inputs.map(({ entryId, type, excerpt }) => ({ entryId, type, excerpt })))}`;
  const content = typeof user.content === "string" ? user.content + text : [...user.content, { type: "text" as const, text }];
  return messages.map((message, i) => i === index ? { ...message, content } : message);
}

async function verifyPlacement(binding: { submission: Submission; source: ReplyInput } | undefined, placed: Set<EntryId>, context: Context) {
  if (!binding) return;
  const status = await binding.submission.status(context);
  if (status.status === "placed" && status.entry !== undefined && placed.has(status.entry)) return binding.source;
}

async function toolRoundAssistant(harness: Harness, owner: TaskId, context: Context) {
  const parent = await harness.getTask(owner, context);
  const checkpoint = parent?.state.checkpoint as GenerationCheckpoint | undefined;
  return checkpoint?.phase === "tools" ? checkpoint.assistant : undefined;
}
