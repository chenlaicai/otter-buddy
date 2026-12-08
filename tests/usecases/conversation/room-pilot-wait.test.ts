import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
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
    await owner.waitForPerson(key, "authorized-person", "question-message", () => true, ctx);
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
    expect(await owner.readWait(key, ctx)).toEqual({ person: "authorized-person", promptId: "question-message" });
    await expect(owner.claim(assignee, key, ctx, () => true)).rejects.toThrow("waiting for an authorized reply");
    const receipt = { person: "authorized-person", promptId: "question-message", id: "reply-1", text: "clarification" };
    await expect(owner.reply(key, { ...receipt, person: "another-person" }, () => true, ctx)).rejects.toThrow("does not match");
    await expect(owner.reply(key, { ...receipt, promptId: "wrong-message" }, () => true, ctx)).rejects.toThrow("does not match");
    await expect(owner.reply(key, receipt, () => false, ctx)).rejects.toThrow("authorization denied");
    expect(await owner.readAttempt(key, ctx)).toBeUndefined();
    const first = await owner.reply(key, receipt, () => true, ctx);
    expect(await owner.reply(key, receipt, () => true, ctx)).toBe(first);
    await expect(owner.reply(key, { ...receipt, id: "reply-2" }, () => true, ctx)).rejects.toThrow("different reply");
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
    await rm(dir, { recursive: true });
  }
}, 12_000);
