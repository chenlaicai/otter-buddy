import { randomUUID } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import { AssistantEntry, GenerationTask, LiveDoc, type Conversation, type EntryId, type Harness, type LiveRun, type SubmissionRecord, type TaskId, type SettledSubmissionRecord } from '@earendil-works/pi-durable';
import type { RoomUserAttempt } from '@usecases/conversation/entry-repository';
import type { DurableToolIdentity } from './durable-tool-registry';

type SubmissionFacts = SubmissionRecord | undefined;
type TaskRecord = Awaited<ReturnType<Harness['getTask']>>;

function sameOriginal(original: SettledSubmissionRecord, bound: RoomUserAttempt, requestId: string, actor: Conversation): boolean {
  return original.status === 'done' && original.requestId === requestId && String(original.id) === bound.submission &&
    String(original.entry) === bound.run && original.conversationId === actor.id;
}

function completedAnswer(task: TaskRecord, actor: Conversation, answer: EntryId): boolean {
  if (task?.kind !== GenerationTask.definition.name || task.conversationId !== actor.id || task.state.status !== 'terminal' || task.state.outcome.status !== 'completed') return false;
  return (task.state.outcome.result as { entryId?: EntryId } | undefined)?.entryId === answer;
}

export class RoomUserAttemptObserver {
  readonly requestId = randomUUID();
  private readonly generations = new Map<EntryId, Set<TaskId>>();
  private attachment: Awaited<ReturnType<Harness['observeDoc']>> | undefined;
  private healthy = true;
  private bound?: RoomUserAttempt;

  constructor(readonly invokeId: string, private sdk: Harness, private actor: Conversation, private ctx: Context) {}

  async start() {
    this.attachment = await this.sdk.observeDoc(LiveDoc, this.actor.id, {advance: (call) => {
      if (call.kind !== "value") { this.healthy=false; return; }
      const run = call.value?.run;
      if (!run?.first) return;
      const paths = this.generations.get(run.first) ?? new Set<TaskId>();
      paths.add(run.taskId);
      this.generations.set(run.first,paths);
    },end: () => { this.healthy = false; }}, this.ctx);
  }

  close() { this.healthy = false; this.attachment?.detach(); }

  private async originalSubmissions(run: LiveRun): Promise<SubmissionFacts[]> {
    return Promise.all(run.inputs.map(async id => (await this.sdk.submission(id,this.ctx))?.status(this.ctx)));
  }

  private ownsOriginal(facts: SubmissionFacts[], first: EntryId): SubmissionRecord[] {
    return facts.filter((s): s is SubmissionRecord => s?.requestId === this.requestId && s.conversationId === this.actor.id && s.status === 'placed' && s.entry === first);
  }

  private bind(original: SubmissionRecord, first: EntryId): RoomUserAttempt | undefined {
    const candidate = {token:this.requestId,sdkActor:String(this.actor.id),submission:String(original.id),run:String(first)};
    if (this.bound && JSON.stringify(this.bound) !== JSON.stringify(candidate)) return;
    this.bound = candidate;
    return candidate;
  }

  private ownsToolRun(tool: TaskRecord, run: LiveRun): boolean {
    return tool?.conversationId === this.actor.id && tool.owner === run.taskId &&
      !!run.first && !!this.generations.get(run.first)?.has(run.taskId);
  }

  private ownsGeneration(task: TaskRecord): boolean {
    return task?.kind === GenerationTask.definition.name && task.conversationId === this.actor.id;
  }

  async identify(identity: DurableToolIdentity): Promise<RoomUserAttempt | undefined> {
    if (!this.healthy || identity.conversationId !== this.actor.id) return;
    const tool = await this.sdk.getTask(identity.taskId,this.ctx);
    const run = (await this.sdk.snapshot(LiveDoc,this.actor.id,this.ctx))?.run;
    if (!run?.first || !this.ownsToolRun(tool, run)) return;
    if (!this.ownsGeneration(await this.sdk.getTask(run.taskId,this.ctx))) return;
    const originals = this.ownsOriginal(await this.originalSubmissions(run), run.first);
    if (!this.healthy || originals.length !== 1 || !originals[0]) return;
    return this.bind(originals[0], run.first);
  }

  // Only the live host may use this: it first verifies the exact terminating SDK tool round.
  explicit(original: SettledSubmissionRecord): RoomUserAttempt | undefined {
    if (this.bound && this.healthy && sameOriginal(original, this.bound, this.requestId, this.actor)) return this.bound;
  }

  private async hasSingleCompletion(original: SettledSubmissionRecord & { answer: EntryId }): Promise<boolean> {
    const ids=this.generations.get(original.entry!);
    if (!ids?.size) return false;
    const records=await Promise.all([...ids].map(id=>this.sdk.getTask(id,this.ctx)));
    return records.filter(task => completedAnswer(task, this.actor, original.answer)).length === 1;
  }

  private async hasStoppedAssistant(answerId: EntryId): Promise<boolean> {
    const items=await this.actor.entries({minEntryId:answerId,maxEntryId:answerId},2,undefined,this.ctx);
    const answer=items.items.find(e=>e.id===answerId);
    return !!AssistantEntry.is(answer) && !!answer.model?.some(m=>m.role==='assistant' && m.stopReason==='stop');
  }

  async natural(original: SettledSubmissionRecord): Promise<RoomUserAttempt | undefined> {
    const bound=this.bound;
    if (!bound || !this.healthy || !sameOriginal(original, bound, this.requestId, this.actor) || !original.answer || !original.entry) return;
    if (!await this.hasSingleCompletion(original as SettledSubmissionRecord & { answer: EntryId })) return;
    if (!await this.hasStoppedAssistant(original.answer)) return;
    if (String((await this.sdk.snapshot(LiveDoc,this.actor.id,this.ctx))?.run?.first)===bound.run || !this.healthy) return;
    return bound;
  }
}
