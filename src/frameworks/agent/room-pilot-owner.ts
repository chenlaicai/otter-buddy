import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { Harness, type ConversationId, type EntryId, type Cursor, type HarnessOptions, type SubmissionRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { markColdTask, readColdInventory, type ColdMark } from "./room-cold-open";
import { bindRoomSession } from "./room-session-binding";
import { acceptRoomAssignment, admitOrdinaryRoomInput, acknowledgeToolCleanup, recordRoomProgress, registerToolEffect, type EffectIdentity, drainOrdinaryRoomInput, recordRevocationCleanup, reassignClosedRoomAttempt, reassignUnclaimedRoomTask, claimRoomAssignment, confirmRoomResult, markRoomRevoked, settleRoomAssignment, waitRoomForPerson, resumeRoomAfterReply, type PermissionCheck, type RoomResult, RoomFormalSlot, RoomRetirement, RoomWorkflows, RoomWorkflowTask, confirmReceiverEnd, holdRoomReceiver, hasUndrainedRoomInputs, savedAnswerText, type RoomAssignment } from "./room-task-commit";

type Lock = { release(): void };
type OpenHarness = Awaited<ReturnType<typeof Harness.open>>;
type OpenOptions = {
  /** Issued only by the host's registered synthetic room directory, not by any tool. */
  registeredFile: string;
  acquireLocalLock(file: string): Promise<Lock>;
  harness: Pick<HarnessOptions, "models" | "registry">;
  /** Synthetic crash fixture observes a completed mark; receives no execution capability. */
  afterColdInventory?(): Promise<void>;
  afterColdMark?(mark: ColdMark): Promise<void>;
};

/** Sole local execution capability for the synthetic room. Never exports SDK handles. */
export class RoomPilotOwner {
  #state: "open" | "retiring" | "closing" | "closed" = "open";
  #pending = new Set<Promise<unknown>>();
  #closing?: Promise<void>;
  #harness: OpenHarness;
  #lock: Lock;

  private constructor(harness: OpenHarness, lock: Lock) {
    this.#harness = harness;
    this.#lock = lock;
  }

  static async open(options: OpenOptions, context: Context): Promise<RoomPilotOwner> {
    const file = join(await realpath(dirname(options.registeredFile)), basename(options.registeredFile));
    const lock = await options.acquireLocalLock(file);
    let writable: OpenHarness | undefined;
    try {
      const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Room store must be a regular, unaliased file");
      const unknown = stat ? await readColdInventory(file, options.harness, context) : [];
      await options.afterColdInventory?.();
      const { models, registry } = options.harness;
      const storage = await openNodeSqliteStorage(file);
      writable = await Harness.open(storage, { models, registry, readOnly: false }, context).catch(async error => {
        await storage.close(BACKGROUND_CONTEXT);
        throw error;
      });
      await writable.root(context);
      for (const finding of unknown) {
        const mark = await markColdTask(writable, finding, context);
        await options.afterColdMark?.(mark);
      }
      if ((await writable.inspect(context)).scheduling !== "paused") {
        throw new Error("Room scheduler started before cold-open verification finished");
      }
      return new RoomPilotOwner(writable, lock);
    } catch (error) {
      // If closing fails, retain the lock. A second writer is more dangerous than refusing the room.
      if (writable) await writable.close(BACKGROUND_CONTEXT);
      lock.release();
      throw error;
    }
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#state !== "open") return Promise.reject(new Error("Room execution owner is closed"));
    const pending = operation().finally(() => this.#pending.delete(pending));
    this.#pending.add(pending);
    return pending;
  }

  bind(actor: Parameters<typeof bindRoomSession>[1], agent: Parameters<typeof bindRoomSession>[2], context: Context) {
    return this.#run(async () => (await bindRoomSession(this.#harness, actor, agent, context)).id);
  }

  /** Host boundary: caller must first authenticate the invoke and resolve target and dispatch key. */
  accept(assignment: RoomAssignment, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      return this.#harness.commit(tx => acceptRoomAssignment(tx, root.id, assignment), context);
    });
  }

  readAssignment(key: string, context: Context) {
    return this.#run(() => this.#harness.snapshot(RoomWorkflows, key, context).then(state => state?.accepted ?? null));
  }

  readWait(key: string, context: Context) {
    return this.#run(async () => (await this.#harness.snapshot(RoomWorkflows, key, context))?.personWait);
  }

  waitForPerson(key: string, person: string, promptId: string, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      return this.#harness.commit(tx => waitRoomForPerson(tx, root.id, key, { person, promptId }, current), context);
    });
  }

  reply(key: string, reply: Parameters<typeof resumeRoomAfterReply>[3], current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      return this.#harness.commit(tx => resumeRoomAfterReply(tx, root.id, key, reply, current), context);
    });
  }

  readResult(key: string, context: Context) {
    return this.#run(async () => (await this.#harness.snapshot(RoomWorkflows, key, context))?.result);
  }

  readAttempt(key: string, context: Context) {
    return this.#run(async () => {
      const state = await this.#harness.snapshot(RoomWorkflows, key, context);
      return state?.attempt ? { ...state.attempt, hold: state.hold } : undefined;
    });
  }

  claim(assignee: RoomAssignment["assignee"], key: string, context: Context, current?: PermissionCheck) {
    return this.#run(async () => {
      const target = await this.#harness.conversation(assignee, context);
      if (!target) throw new Error("Assignment target conversation is missing");
      return this.#harness.commit(tx => claimRoomAssignment(tx, target, key, current), context);
    });
  }

  authorizeFormalTool(actor: ConversationId, current: PermissionCheck, context: Context) {
    return this.#run(() => this.#harness.commit(async tx => {
      const key = (await tx.doc(RoomFormalSlot, actor)).key;
      if (!key) return false;
      const state = await tx.doc(RoomWorkflows, key, null);
      if (state.accepted?.assignee !== actor || !state.attempt || state.hold || state.result) return false;
      const attempt = await tx.submission(state.attempt.submissionId);
      return attempt?.status === "placed" && attempt.conversationId === actor && current();
    }, context));
  }

  reassignUnclaimed(key: string, next: ConversationId, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      return this.#harness.commit(tx => reassignUnclaimedRoomTask(tx, root.id, key, next, current), context);
    });
  }

  ordinary(actor: ConversationId, content: string, requestId: string, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const target = await this.#harness.conversation(actor, context);
      if (!target) throw new Error("Ordinary target conversation is missing");
      return this.#harness.commit(tx => admitOrdinaryRoomInput(tx, target, { content, requestId }, current), context);
    });
  }

  progress(key: string, text: string, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      await this.#harness.commit(tx => recordRoomProgress(tx, root.id, key, text, current), context);
    });
  }

  recordEffect(identity: EffectIdentity, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      await this.#harness.commit(tx => registerToolEffect(tx, root.id, identity, current), context);
    });
  }

  recordCleanup(report: EffectIdentity & { receipt: string }, verify: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      await this.#harness.commit(tx => acknowledgeToolCleanup(tx, root.id, report, verify), context);
    });
  }

  stopActor(actor: ConversationId, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const target = await this.#harness.conversation(actor, context);
      const root = await this.#harness.root(context);
      if (!target || target.id === root.id || !current()) throw new Error("Actor stop is not authorized");
      await target.abort(context);
    });
  }

  drainOrdinary(actor: ConversationId, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const target = await this.#harness.conversation(actor, context);
      if (!target) return;
      return this.#harness.commit(tx => drainOrdinaryRoomInput(tx, target, current), context);
    });
  }

  revoke(key: string, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      await this.#harness.commit(tx => markRoomRevoked(tx, root.id, key, current), context);
      return this.#cleanRevocation(key, context);
    });
  }

  reconcileRevocation(key: string, context: Context) {
    return this.#run(() => this.#cleanRevocation(key, context));
  }

  async #cleanRevocation(key: string, context: Context) {
    const state = await this.#harness.snapshot(RoomWorkflows, key, context);
    if (state?.hold !== "revoked") return;
    if (state.cleanup === "settled" || state.cleanup === "aborted" || state.cleanup === "unclaimed") return state.cleanup;
    const attempt = state.attempt;
    const outcome = attempt ? await this.#harness.abortSubmission(attempt.submissionId, context, state.accepted?.assignee) : "unclaimed";
    const root = await this.#harness.root(context);
    await this.#harness.commit(tx => recordRevocationCleanup(tx, root.id, key, attempt, outcome), context);
    return outcome;
  }

  reassignClosed(key: string, next: ConversationId, cleared: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      return this.#harness.commit(tx => reassignClosedRoomAttempt(tx, root.id, key, next, cleared), context);
    });
  }

  settle(key: string, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      return this.#harness.commit(tx => settleRoomAssignment(tx, root.id, key, current), context);
    });
  }

  confirm(result: RoomResult, context: Context) {
    return this.#run(() => this.#harness.commit(tx => confirmRoomResult(tx, result.key, result.entryId), context));
  }

  receiverRecovery(key: string, context: Context) {
    return this.#run(async () => {
      const state = await this.#harness.snapshot(RoomWorkflows, key, context);
      return { done: Boolean(state?.receiverInvoke), held: Boolean(state?.receiverHeld) };
    });
  }

  holdReceiver(key: string, invokeId: string, reason: string, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      await this.#harness.commit(tx => holdRoomReceiver(tx, root.id, key, invokeId, reason), context);
    });
  }

  startReceiverInput(actor: ConversationId, input: { content: string; requestId: string }, current: PermissionCheck, context: Context) {
    return this.#run(async () => {
      const target = await this.#harness.conversation(actor, context);
      if (!target) throw new Error("Receiver conversation is missing");
      return this.#harness.commit(tx => admitOrdinaryRoomInput(tx, target, { ...input, allowQueue: false }, current), context);
    });
  }

  receiverInputStatus(actor: ConversationId, request: string, context: Context) {
    return this.#run(() => this.#harness.commit(async tx => (await tx.submissionByRequest(actor, `otter.ordinary:${request}`))?.status, context));
  }

  confirmReceiver(key: string, result: EntryId, invokeId: string, verify: () => boolean, context: Context) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      await this.#harness.commit(tx => confirmReceiverEnd(tx, root.id, key, { expected: result, invokeId }, verify), context);
    });
  }

  async #blocker(key: string, context: Context) {
    const state = await this.#harness.snapshot(RoomWorkflows, key, context);
    if (!state?.accepted) return "task_unverified";
    if (state.hold) return state.hold;
    if (state.personWait && !state.personWait.reply) return "waiting_person";
    if (!state.result) return "workflow_unsettled";
    if (!state.result.projected) return "result_unprojected";
    if (state.receiverHeld && !state.receiverInvoke) return "receiver_needs_review";
    if (!state.receiverInvoke) return "receiver_unverified";
  }

  retirementBlocker(key: string, context: Context) {
    return this.#run(() => this.#blocker(key, context));
  }

  /** No conversion: the file remains readable, while this generation becomes permanently non-executable. */
  async retire(current: PermissionCheck, context: Context): Promise<void> {
    if (this.#state !== "open" || this.#pending.size) throw new Error("Room has operations in flight");
    this.#state = "retiring";
    try {
      const root = await this.#harness.root(context);
      let cursor: Cursor | undefined;
      do {
        const page = await root.entries({}, 64, cursor, context);
        for (const entry of page.items) await this.#verifyRetirementEntry(entry, context);
        cursor = page.next;
      } while (cursor);
      const inventory = await this.#harness.inspect(context);
      if (inventory.tasks.some(({ record }) => record.kind !== RoomWorkflowTask.definition.name) || inventory.submissions.length) {
        throw new Error("Room has active SDK work");
      }
      await this.#harness.commit(async tx => {
        if (await hasUndrainedRoomInputs(tx)) throw new Error("Room has undrained inputs");
        if (!current()) throw new Error("Current room authorization denied");
        (await tx.doc(RoomRetirement)).retired = true;
        await tx.appendEntry(root.id, { kind: "otter.room-retired" });
      }, context);
    } catch (error) {
      this.#state = "open";
      throw error;
    }
    this.#state = "closing";
    await this.close();
  }

  async #verifyRetirementEntry(entry: { kind: string; data?: unknown }, context: Context) {
    if (entry.kind === "otter.cold-open-held") throw new Error("Room has unconfirmed cold-open cleanup");
    if (entry.kind !== "otter.assignment") return;
    const key = (entry.data as { key?: string } | undefined)?.key;
    const blocker = key ? await this.#blocker(key, context) : "task_unverified";
    if (blocker) throw new Error(`Room retirement blocked: ${blocker}`);
  }

  workflowPage(context: Context, cursor?: Cursor) {
    return this.#run(async () => {
      const root = await this.#harness.root(context);
      const page = await root.entries({}, 64, cursor, context);
      return { keys: page.items.flatMap(({ kind, data }) => {
        if (kind !== "otter.assignment" || !data || typeof data !== "object" || Array.isArray(data)) return [];
        return typeof data.key === "string" ? [data.key] : [];
      }), cursor: page.next };
    });
  }

  readOrdinaryAnswer(actor: ConversationId, request: string, context: Context) {
    return this.#run(() => this.#harness.commit(async tx => {
      const submission = await tx.submissionByRequest(actor, `otter.ordinary:${request}`);
      if (submission?.type !== "input" || submission.status !== "done" || submission.conversationId !== actor) return;
      return savedAnswerText(tx, actor, submission.answer);
    }, context));
  }

  submissionStatus(id: SubmissionRecord["id"], context: Context) {
    return this.#run(() => this.#harness.commit(async tx => (await tx.submission(id))?.status, context));
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    if (this.#state === "retiring") return Promise.reject(new Error("Room retirement is in progress"));
    this.#state = "closing";
    return this.#closing = (async () => {
      await Promise.allSettled([...this.#pending]);
      await this.#harness.close(BACKGROUND_CONTEXT);
      this.#lock.release();
      this.#state = "closed";
    })();
  }
}
