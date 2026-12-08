import { withPilotHalt } from "../../helpers/room-pilot-halt";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { claimRegisteredAssignment, roomPilotYieldAcceptor } from "../../../src/bootstrap/room-pilot-yield";
import { ROOM_PILOT_MODE } from "../../../src/entities/conversation/execution-mode";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";
import type { RoomYieldFence } from "../../../src/usecases/conversation/entry-repository";
import { SendEntry } from "../../../src/usecases/conversation/send-entry";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

const at = "2026-12-08T05:00:00.000Z";
const origin = { conversationId: "room", invokeId: "invoke", otterId: "source" };

function business(acceptRoomYield: (fence: RoomYieldFence) => ReturnType<ReturnType<typeof roomPilotYieldAcceptor>>) {
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('room','synthetic','active',?,?)").run(at, at);
  for (const otter of ["source", "target"]) {
    db.prepare("INSERT INTO otters (id,name,type,created_at) VALUES (?,?,'small',?)").run(otter, otter, at);
    db.prepare("INSERT INTO conversation_participants (id,conversation_id,otter_id) VALUES (?,'room',?)").run(otter, otter);
  }
  db.prepare("INSERT INTO invokes (id,conversation_id,otter_id,status,started_at,metadata) VALUES ('invoke','room','source','running',?,?)")
    .run(at, JSON.stringify({ executionMode: ROOM_PILOT_MODE }));
  const send = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger, acceptRoomYield });
  return { db, send, isActive: (actor: string) => Boolean(db.prepare("SELECT 1 FROM conversation_participants WHERE otter_id=? AND status='active'").get(actor)), active: async (actor: string) => (await repos.conversation.getActiveParticipants("room")).some(p => p.otterId === actor), speak: () => send.createSpeakEntry({ ...origin, body: "synthetic instruction" }),
    yieldTo: (speakEntryId: string) => send.createYieldEntry({ ...origin, speakEntryId, yieldTargets: ["target"] }),
    yields: () => db.prepare("SELECT id FROM entries WHERE entry_type = 'yield'").all(),
    cancel: () => send.createInvokeEndEntry({ ...origin, status: "aborted" }),
  };
}

it.each(["speak", "cancel", "membership"] as const)("rejects dispatch when %s wins before the authorization", async winner => {
  const accept = vi.fn();
  const f = business(accept);
  try {
    const stale = await f.speak();
    if (winner === "speak") await f.speak();
    else if (winner === "cancel") await f.cancel();
    else f.db.prepare("UPDATE conversation_participants SET status='left' WHERE otter_id='target'").run();
    await expect(f.yieldTo(stale.entry.id)).rejects.toThrow("本轮不能派工");
    expect(accept).not.toHaveBeenCalled();
    expect(f.yields()).toEqual([]);
  } finally { f.db.close(); }
});

it("projects only after Pi commit and recovers a lost acknowledgement without dispatching again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-entry-pilot-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  const owner = await RoomPilotOwner.open({ registeredFile: join(dir, "room.sqlite"), acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
  const agent = { model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [] };
  const from = await owner.bind({ otterId: "source", generation: 1 }, agent, ctx);
  const target = await owner.bind({ otterId: "target", generation: 1 }, agent, ctx);
  const resolve = async (actor: string) => {
    const bound = (await f.active(actor)) ? ({ source: from, target })[actor] : undefined;
    afterResolve();
    return bound;
  };
  const registration = { room: "room", owner, resolve, current: (actor: string) => f.isActive(actor) };
  const accept = roomPilotYieldAcceptor(registration);
  let submissions = 0;
  let afterResolve: () => void = () => {};
  let key = "";
  const f = business(async fence => {
    key = fence.key;
    if (++submissions === 1) {
      expect(await f.cancel()).toBeNull();
      await expect(f.speak()).rejects.toThrow("terminal dispatch");
      expect(f.yields()).toEqual([]);
      await accept(fence);
      throw new Error("simulated lost commit receipt");
    }
    return accept(fence);
  });
  try {
    const speak = await f.speak();
    await expect(f.yieldTo(speak.entry.id)).rejects.toThrow("lost commit receipt");
    expect(f.yields()).toEqual([]);
    const accepted = await owner.readAssignment(key, ctx);
    expect(accepted).not.toBeNull();
    // Reconciliation must not re-resolve a generation or re-dispatch after revocation.
    f.db.prepare("UPDATE conversation_participants SET status='left' WHERE otter_id='target'").run();
    const projected = await f.yieldTo(speak.entry.id);
    expect(projected.yieldEntry.metadata?.roomTaskId).toBe(String(accepted?.taskId));
    expect((await f.yieldTo(speak.entry.id)).yieldEntry.id).toBe(projected.yieldEntry.id);
    expect(f.yields()).toHaveLength(1);
    faux.setResponses([fauxAssistantMessage("target was invoked")]);
    await expect(claimRegisteredAssignment(registration, "target", key, ctx)).rejects.toThrow("binding unavailable");
    f.db.prepare("UPDATE conversation_participants SET status='active' WHERE otter_id='target'").run();
    afterResolve = () => f.db.prepare("UPDATE conversation_participants SET status='left' WHERE otter_id='target'").run();
    await expect(claimRegisteredAssignment(registration, "target", key, ctx)).rejects.toThrow("authorization denied");
    expect(faux.state.callCount).toBe(0);
    f.db.prepare("UPDATE conversation_participants SET status='active' WHERE otter_id='target'").run();
    afterResolve = () => {};
    await withPilotHalt("target", async () => {
      await expect(claimRegisteredAssignment(registration, "target", key, ctx)).rejects.toThrow("authorization denied");
      expect(await owner.readAttempt(key, ctx)).toBeUndefined();
    });
    const attempt = await claimRegisteredAssignment(registration, "target", key, ctx);
    await vi.waitFor(async () => expect(await owner.submissionStatus(attempt.submissionId, ctx)).toBe("done"));
    expect(faux.state.callCount).toBe(1);
  } finally {
    f.db.close();
    await owner.close();
    await rm(dir, { recursive: true });
  }
});
