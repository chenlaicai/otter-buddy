import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  Harness, createRegistry, defineExtension, type AgentChange, type Conversation,
  type ConversationId, type HarnessOptions, type Registry, type SubmissionId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type Database from "better-sqlite3";
import type { Logger } from "@usecases/ports/logger";
import type { Models } from "@earendil-works/pi-ai";
import { bindRoomSession, readRoomActorBinding } from "./room-session-binding";
import { isRootWorkflowTask, markColdTask, readColdInventory } from "./room-cold-open";
import { RoomWorkflows, RoomWorkflowTask, type PermissionCheck } from "./room-task-commit";

const ROOM_STEER_STALE = new Error("Room Steer owner changed during admission");

type OpenHarness = Awaited<ReturnType<typeof Harness.open>>;
type RuntimeEntry = { harness: OpenHarness; registry: Registry; refs: number; cleanOpen: boolean; closing?: Promise<void>; sweptAttachments?: Set<string> };

export interface RoomSessionAttachment {
  readonly harness: OpenHarness;
  readonly conversation: Conversation;
  isCurrent(): boolean;
  steerUser(text: string, owns: PermissionCheck, context: Context): Promise<SubmissionId | undefined>;
  readonly appConversationId: string;
  release(): Promise<void>;
}

/**
 * Owns one writable Harness per application room. Every attached otter gets a
 * separate ownerless Conversation and keeps its own registry/model configuration.
 */
export class RoomRuntimeManager {
  readonly #entries = new Map<string, Promise<RuntimeEntry>>();

  constructor(
    private readonly db: Database.Database,
    private readonly roomFile: (conversationId: string) => string,
    private readonly models: Models,
    private readonly logger: Logger,
  ) {}

  route(conversationId: string | undefined): { mode: "room"; epoch: number } | undefined {
    if (!conversationId) return undefined;
    const row = this.db.prepare(
      "SELECT epoch FROM conversation_runtime_routes WHERE conversation_id = ? AND mode = 'room'",
    ).get(conversationId) as { epoch?: number } | undefined;
    return row?.epoch === undefined ? undefined : { mode: "room", epoch: row.epoch };
  }

  isRoom(conversationId: string | undefined): boolean {
    return this.route(conversationId) !== undefined;
  }

  async attach(input: {
    conversationId: string;
    otterId: string;
    generation: string;
    harness: Pick<HarnessOptions, "registry" | "env" | "settings">;
    agent: AgentChange;
    context: Context;
  }): Promise<RoomSessionAttachment> {
    const routeEpoch = this.route(input.conversationId)?.epoch, file = this.roomFile(input.conversationId);
    const entry = await this.#acquire(file, input);
    try {
      this.#installActor(entry.registry, input.agent);
      const conversation = await bindRoomSession(entry.harness, {
        otterId: input.otterId, generation: input.generation,
      }, input.agent, input.context);
      // 换世在驻留期即产生新 stale 绑定，冷开墓碑化每段驻留只跑一次——对「本驻留期首见的 獭:世代」补扫。
      await this.#sweepStaleOnNewAttachment(entry, input);
      const current = this.#authorization(input.conversationId, input.otterId, input.generation);
      let released = false;
      const sameRoute = () => routeEpoch !== undefined && this.route(input.conversationId)?.epoch === routeEpoch;
      return {
        harness: entry.harness,
        conversation,
        appConversationId: input.conversationId,
        isCurrent: () => !released && !entry.closing && sameRoute() && current(),
        steerUser: (text, owns, context) => this.#run(entry, () => entry.harness.commit(async tx => {
          const eligible = () => routeEpoch !== undefined && this.route(input.conversationId)?.epoch === routeEpoch && current() && owns();
          if (!eligible()) return;
          const accepted = await conversation.admit(tx, { type: "input", content: text, whenBusy: "steer", whenIdle: "reject" });
          // Roll back the SDK write if the holder changed across its async admission.
          if (!eligible()) throw ROOM_STEER_STALE;
          return accepted;
        }, context)).catch((error: unknown) => {
          if (error === ROOM_STEER_STALE) return undefined;
          throw error;
        }),
        release: () => { released = true; return this.#release(file, entry); },
      };
    } catch (error) {
      await this.#release(file, entry);
      throw error;
    }
  }

  /** 本驻留期首见的「獭:世代」补扫一次墓碑化；失败不记账，下次 attach 重试（成败均留日志）。 */
  async #sweepStaleOnNewAttachment(entry: RuntimeEntry, input: { otterId: string; generation: string; context: Context }): Promise<void> {
    if (!entry.cleanOpen) return;
    const seen = (entry.sweptAttachments ??= new Set<string>());
    const attachmentKey = `${input.otterId}:${input.generation}`;
    if (seen.has(attachmentKey)) return;
    try {
      const root = await entry.harness.root(input.context);
      const tombstoned = await this.#tombstoneStaleBindings(entry.harness, root.id, input.context);
      seen.add(attachmentKey);
      if (tombstoned.length > 0) {
        this.logger.info("Room attachment sweep tombstoned stale-generation assignments", { otterId: input.otterId, keys: tombstoned });
      }
    } catch (error) {
      this.logger.warn("Room attachment sweep failed; will retry on next attach", { otterId: input.otterId, error: String(error) });
    }
  }

  #authorization(conversationId: string, otterId: string, generation: string): PermissionCheck {
    return () => this.db.prepare(`SELECT 1 FROM conversation_participants p
      JOIN otters o ON o.id = p.otter_id AND o.status = 'active'
      JOIN conversations c ON c.id = p.conversation_id AND c.status = 'active'
      JOIN otter_sessions s ON s.otter_id = p.otter_id AND s.status = 'active' AND s.id = ?
      WHERE p.conversation_id = ? AND p.otter_id = ? AND p.status = 'active'`)
      .get(generation, conversationId, otterId) !== undefined;
  }

  async #acquire(file: string, input: {
    harness: Pick<HarnessOptions, "registry" | "env" | "settings">;
    agent: AgentChange;
    context: Context;
  }): Promise<RuntimeEntry> {
    for (;;) {
      let opening = this.#entries.get(file);
      if (!opening) {
        opening = this.#open(file, input);
        this.#entries.set(file, opening);
      }
      let entry: RuntimeEntry;
      try {
        entry = await opening;
      } catch (error) {
        if (this.#entries.get(file) === opening) this.#entries.delete(file);
        throw error;
      }
      if (entry.closing) {
        await entry.closing;
        continue;
      }
      entry.refs++;
      return entry;
    }
  }

  #installActor(registry: Registry, agent: AgentChange): void {
    const extensions = Array.isArray(agent.extensions)
      ? agent.extensions
      : agent.extensions && "add" in agent.extensions ? agent.extensions.add ?? [] : [];
    for (const extension of extensions) registry.install(extension);
  }

  async #open(file: string, input: {
    harness: Pick<HarnessOptions, "registry" | "env" | "settings">;
    agent: AgentChange;
    context: Context;
  }): Promise<RuntimeEntry> {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
    this.#installActor(registry, input.agent);
    const canonical = join(await realpath(dirname(file)), basename(file));
    const stat = await lstat(canonical).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Room store must be a regular, unaliased file");
    const unknown = stat ? await readColdInventory(canonical, {
      models: this.models, registry,
    }, input.context) : [];
    const storage = await openNodeSqliteStorage(canonical);
    let harness: OpenHarness | undefined;
    try {
      harness = await Harness.open(storage, {
        models: this.models, ...input.harness, registry, readOnly: false,
      }, input.context);
      const root = await harness.root(input.context, { agent: input.agent });
      for (const finding of unknown) await markColdTask(harness, finding, input.context);
      const tombstoned = await this.#tombstoneStaleBindings(harness, root.id, input.context);
      if (tombstoned.length) {
        this.logger.info("Room cold-open tombstoned stale-generation assignments", { file: canonical, keys: tombstoned });
      }
      const inventory = await harness.inspect(input.context);
      if (inventory.scheduling !== "paused") {
        throw new Error("Room scheduler started before cold-open verification finished");
      }
      this.logger.info("Room harness opened", { file: canonical, coldFindings: unknown.length });
      // Before sharing the writer, certify that no legacy input lacks its SDK run/inbox mapping.
      // A cold mark is not cleanup; even an already-aborted finding disqualifies this writer.
      const cleanOpen = unknown.length === 0 && inventory.submissions.length === 0 &&
        inventory.tasks.every(({ record }) => isRootWorkflowTask(record, root.id) && !("abort" in record));
      return { harness, registry, refs: 0, cleanOpen };
    } catch (error) {
      if (harness) await harness.close(BACKGROUND_CONTEXT);
      else await storage.close(BACKGROUND_CONTEXT);
      throw error;
    }
  }

  async #run<T>(entry: RuntimeEntry, operation: () => Promise<T>): Promise<T> {
    if (entry.closing) throw new Error("Room execution owner is closed");
    return operation();
  }

  async #release(file: string, entry: RuntimeEntry): Promise<void> {
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs > 0 || entry.closing) return entry.closing;
    entry.closing = entry.harness.close(BACKGROUND_CONTEXT).finally(() => {
      if (this.#entries.get(file)) this.#entries.delete(file);
    });
    await entry.closing;
  }

  async close(): Promise<void> {
    const entries = await Promise.allSettled([...this.#entries.values()]);
    await Promise.allSettled(entries.flatMap(result => result.status === "fulfilled"
      ? [result.value.closing ?? result.value.harness.close(BACKGROUND_CONTEXT)] : []));
    this.#entries.clear();
  }

  #activeGeneration(otterId: string): string | undefined {
    const row = this.db.prepare("SELECT id FROM otter_sessions WHERE otter_id = ? AND status = 'active'").get(otterId) as { id?: string } | undefined;
    return row?.id;
  }

  /**
   * Tombstone assignments whose accepted binding belongs to a pre-restart generation.
   * Leave a retirement audit entry for old assignments without dispatching them.
   */
  async #tombstoneStaleBindings(harness: OpenHarness, rootId: ConversationId, context: Context): Promise<string[]> {
    const keys = await assignmentKeys(harness, context);
    const tombstoned: string[] = [];
    for (const key of keys) {
      if (await this.#tombstoneIfStale(harness, rootId, key, context)) tombstoned.push(key);
    }
    return tombstoned;
  }

  async #tombstoneIfStale(harness: OpenHarness, rootId: ConversationId, key: string, context: Context): Promise<boolean> {
    const state = await harness.snapshot(RoomWorkflows, key, context);
    if (!state?.accepted || state.result || state.hold) return false;
    const assigneeOtterId = state.accepted.assigneeOtterId;
    if (!assigneeOtterId) return false;
    const generation = this.#activeGeneration(assigneeOtterId);
    const binding = generation
      ? await readRoomActorBinding(harness, { otterId: assigneeOtterId, generation }, context)
      : undefined;
    // 当前世代的历史记录保持原样；仅标记已经失去原会话绑定的历史记录。
    if (binding === state.accepted.assignee) return false;
    const staleAssignee = state.accepted.assignee;
    const orphanedSubmission = state.attempt?.submissionId ?? null;
    await harness.commit(async tx => {
      const current = await tx.doc(RoomWorkflows, key, null);
      if (!current.accepted || current.result || current.hold) return;
      if (current.accepted.assignee !== staleAssignee) return;
      current.hold = "stale_generation";
      await tx.appendEntry(rootId, {
        kind: "otter.assignment-retired",
        data: { key, reason: "stale_generation", assigneeOtterId, assignee: staleAssignee, currentBinding: binding ?? null,
          orphanedSubmission },
      });
    }, context);
    return true;
  }
}

async function assignmentKeys(harness: OpenHarness, context: Context): Promise<string[]> {
  const root = await harness.root(context);
  const keys: string[] = [];
  let cursor: Parameters<typeof root.entries>[2];
  do {
    const page = await root.entries({}, 64, cursor, context);
    for (const entry of page.items) {
      if (entry.kind !== "otter.assignment" || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
      const key = (entry.data as { key?: unknown }).key;
      if (typeof key === "string") keys.push(key);
    }
    cursor = page.next;
  } while (cursor);
  return keys;
}
