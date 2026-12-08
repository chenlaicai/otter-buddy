import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { acceptSyntheticWaitingReply } from "../../../src/bootstrap/room-pilot-reply";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { SendEntry } from "../../../src/usecases/conversation/send-entry";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { discoverRoomPilotPage, RoomPilotDirectory, type DiscoveryHint } from "../../../src/bootstrap/room-pilot-discovery";
import { runSyntheticRoomHost } from "../../../src/bootstrap/room-pilot-host";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";

it("recovers a lost waiting view, accepts only the authorized anchored reply, and finds the original job from the directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-person-wait-"));
  const directoryFile = join(dir, "directory.sqlite");
  const file = join(dir, "room.sqlite");
  let db = new Database(directoryFile);
  const business = createTestDb();
  business.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('wait-room','synthetic','active','now','now')").run();
  const logger = createTestLogger();
  const repos = initRepositories(business, logger);
  const inbox = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  const message = (senderId: string, body: string) => inbox.sendUserEntry({ conversationId: "wait-room", senderId, body });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  const sdk = { models, registry };
  const open = (registeredFile: string, context = ctx) => RoomPilotOwner.open({ registeredFile, acquireLocalLock: acquireInstanceLock, harness: sdk }, context);
  const agent = { model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [] };
  let owner: RoomPilotOwner | undefined;
  let poll: Promise<void> | undefined;
  const stop = new AbortController();
  try {
    new RoomPilotDirectory(db).register("wait-room", file);
    owner = await open(file);
    const from = await owner.bind({ otterId: "source", generation: 1 }, agent, ctx);
    const assignee = await owner.bind({ otterId: "target", generation: 1 }, agent, ctx);
    const key = JSON.stringify(["wait-room", "invoke-1", "speak-1"]);
    const original = await owner.accept({ key, from, assignee, instruction: "question" }, ctx);
    const prompt = (await message("host", "What detail is needed?")).entry;
    await owner.waitForPerson(key, "authorized-person", prompt.id, () => true, ctx);
    await owner.close();
    owner = undefined;
    db.close();
    db = new Database(directoryFile);
    const directory = new RoomPilotDirectory(db);
    const beforeReply: DiscoveryHint[] = [];
    await discoverRoomPilotPage(directory, sdk, 2, ctx, async hint => { beforeReply.push(hint); });
    expect(beforeReply).toEqual([]);
    expect(faux.state.callCount).toBe(0);
    owner = await open(file);
    expect(await owner.readWait(key, ctx)).toEqual({ person: "authorized-person", promptId: prompt.id });
    await expect(owner.claim(assignee, key, ctx, () => true)).rejects.toThrow("waiting for an authorized reply");
    await expect(owner.retire(() => true, ctx)).rejects.toThrow("waiting_person");
    const received = (await message("authorized-person", "clarification")).entry;
    const other = (await message("another-person", "not the authorized person")).entry;
    const registration = { room: "wait-room", owner, resolve: async () => undefined, current: () => false };
    const receipt = { key, authenticatedPerson: "authorized-person", promptId: prompt.id, messageId: received.id, current: () => true };
    const reply = (input: typeof receipt) => acceptSyntheticWaitingReply(registration, repos.entry, input, ctx);
    await expect(reply({ ...receipt, messageId: other.id })).rejects.toThrow("not an authorized persisted user message");
    await expect(reply({ ...receipt, promptId: "wrong-message" })).rejects.toThrow("no valid preceding room prompt");
    await expect(reply({ ...receipt, current: () => false })).rejects.toThrow("authorization denied");
    expect(await owner.readAttempt(key, ctx)).toBeUndefined();
    const first = await reply(receipt);
    expect(await reply(receipt)).toBe(first);
    const second = (await message("authorized-person", "a competing reply")).entry;
    await expect(reply({ ...receipt, messageId: second.id })).rejects.toThrow("different reply");
    await owner.close();
    owner = undefined;

    faux.setResponses([fauxAssistantMessage("resumed original work")]);
    const tasks: unknown[] = [];
    const texts: string[] = [];
    poll = runSyntheticRoomHost(directory, { ...sdk, limit: 2, intervalMs: 20, signal: stop.signal }, ctx, {
      open,
      execute: async (hint, executor, context) => {
        const discovered = await executor.readAssignment(hint.key, context);
        if (!discovered) throw new Error("Stale discovery hint");
        tasks.push(discovered.taskId);
        if (hint.kind === "claim") await executor.claim(discovered.assignee, hint.key, context, () => true);
        const result = await executor.settle(hint.key, () => true, context);
        if (result) texts.push(result.text);
      },
    });
    await vi.waitFor(() => expect(texts).toContain("resumed original work"), { timeout: 4000 });
    expect(new Set(tasks)).toEqual(new Set([original.taskId]));
    expect(faux.state.callCount).toBe(1);
  } finally {
    stop.abort();
    await poll;
    await owner?.close();
    db.close();
    business.close();
    await rm(dir, { recursive: true });
  }
}, 12_000);
