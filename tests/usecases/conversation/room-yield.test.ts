import { expect, it, vi } from "vitest";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { ROOM_EXECUTION_MODE } from "../../../src/entities/conversation/execution-mode";
import { SendEntry } from "../../../src/usecases/conversation/send-entry";
import type { RoomYieldFence, RoomYieldReceipt } from "../../../src/usecases/conversation/entry-repository";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

function fixture(acceptRoomYield: (fence: RoomYieldFence) => Promise<RoomYieldReceipt>) {
  const db = createTestDb();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('room','room','active','now','now')").run();
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES ('room','room',1)").run();
  for (const [id, type] of [["source", "big"], ["target", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(id, id, type);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?, 'room', ?)").run(`p-${id}`, id);
  }
  db.prepare("INSERT INTO invokes(id,conversation_id,otter_id,status,started_at,metadata) VALUES ('invoke','room','source','running','now',?)")
    .run(JSON.stringify({ executionMode: ROOM_EXECUTION_MODE, roomEpoch: 1 }));
  const send = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger, acceptRoomYield });
  return { db, send };
}

it("commits the room assignment before exposing yield and replays only the lost receipt", async () => {
  let calls = 0;
  let receipt: RoomYieldReceipt | undefined;
  const f = fixture(async fence => {
    calls++;
    if (calls === 1) expect(f.db.prepare("SELECT 1 FROM entries WHERE entry_type = 'yield'").get()).toBeUndefined();
    if (receipt) return receipt;
    receipt = { key: fence.key, assignments: [{ key: `${fence.key}:target`, taskId: "task-1", entryId: "room-entry-1", target: "target" }] };
    if (calls === 1) throw new Error("lost receipt");
    return receipt;
  });
  try {
    const speak = await f.send.createSpeakEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", body: "inspect this" });
    const input = { conversationId: "room", invokeId: "invoke", otterId: "source", speakEntryId: speak.entry.id, yieldTargets: ["target"] };
    await expect(f.send.createYieldEntry(input)).rejects.toThrow("lost receipt");
    expect(f.db.prepare("SELECT 1 FROM entries WHERE entry_type = 'yield'").get()).toBeUndefined();
    const projected = await f.send.createYieldEntry(input);
    expect(projected).toMatchObject({ roomHandover: true, invoke: { status: "completed" }, invokeEndEntry: { entryType: "invoke_end" } });
    expect(projected.yieldEntry.metadata?.roomAssignments).toEqual(receipt!.assignments);
    expect((await f.send.createYieldEntry(input)).yieldEntry.id).toBe(projected.yieldEntry.id);
    expect(calls).toBe(3);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_type = 'yield'").get()).toEqual({ n: 1 });
  } finally { f.db.close(); }
});

it("replaces an already projected fence for a later assignment in the same invoke", async () => {
  let sequence = 0;
  const f = fixture(async fence => {
    sequence++;
    return { key: fence.key, assignments: [{ key: `${fence.key}:target`, taskId: `task-${sequence}`, entryId: `room-${sequence}`, target: "target" }] };
  });
  try {
    const first = await f.send.createSpeakEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", body: "first assignment" });
    await f.send.createYieldEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", speakEntryId: first.entry.id, yieldTargets: ["target"] });
    const second = await f.send.createSpeakEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", body: "second assignment" });
    const projected = await f.send.createYieldEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", speakEntryId: second.entry.id, yieldTargets: ["target"] });
    expect(projected.yieldEntry.metadata?.roomAssignments).toEqual([
      expect.objectContaining({ taskId: "task-2", target: "target" }),
    ]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE entry_type = 'yield'").get()).toEqual({ n: 2 });
    const final = await f.send.createSpeakEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", body: "close" });
    await f.send.createYieldEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", speakEntryId: final.entry.id, yieldTargets: ["user"] });
  } finally { f.db.close(); }
});

it("keeps user-only room yields on the ordinary terminal path and rejects stale dispatch", async () => {
  const accept = vi.fn();
  const f = fixture(accept);
  try {
    const first = await f.send.createSpeakEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", body: "first" });
    const second = await f.send.createSpeakEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", body: "second" });
    await expect(f.send.createYieldEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", speakEntryId: first.entry.id, yieldTargets: ["target"] }))
      .rejects.toThrow("本轮不能派工");
    expect(accept).not.toHaveBeenCalled();
    const result = await f.send.createYieldEntry({ conversationId: "room", invokeId: "invoke", otterId: "source", speakEntryId: second.entry.id, yieldTargets: ["user"] });
    expect(result).toMatchObject({ roomHandover: true, invokeEndEntry: { entryType: "invoke_end" } });
    expect(f.db.prepare("SELECT id FROM entries WHERE entry_type = 'invoke_end'").all()).toEqual([{ id: result.invokeEndEntry!.id }]);
    expect(accept).not.toHaveBeenCalled();
    expect(f.db.prepare("SELECT status FROM invokes WHERE id = 'invoke'").get()).toEqual({ status: "completed" });
  } finally { f.db.close(); }
});
