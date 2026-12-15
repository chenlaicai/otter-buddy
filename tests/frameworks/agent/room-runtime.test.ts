import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { DurableSession } from "../../../src/frameworks/agent/durable-session";
import { DurableEventStream } from "../../../src/frameworks/agent/durable-event-stream";
import { RoomRuntimeManager } from "../../../src/frameworks/agent/room-runtime";
import { createInvokeRegister } from "../../../src/frameworks/agent/tool-builder";
import { readDurableActiveSessionEntries } from "../../../src/frameworks/agent/durable-slice-source";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { createTestDb } from "../../helpers/db";
import { SPEAK_REPLY_ORIGIN, type SpeakReplyProof } from "@usecases/ports/reply-origin";
import { createTestLogger } from "../../helpers/logger";

vi.setConfig({ testTimeout: 20_000 });
const dirs = new Set<string>();
afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true });
  dirs.clear();
});

it("evicts a failed first open so the same room can be retried", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-open-retry-"));
  dirs.add(dir);
  const db = createTestDb();
  const provider = fauxProvider();
  const models = createModels();
  models.setProvider(provider.provider);
  const file = join(dir, "nested", "room.sqlite");
  const manager = new RoomRuntimeManager(db, () => file, models, createTestLogger());
  const input = {
    conversationId: "room-retry", otterId: "actor", generation: "generation-1",
    harness: { registry: createRegistry() }, agent: { extensions: [] }, context: ctx,
  };
  await expect(manager.attach(input)).rejects.toThrow();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(dir, "nested"), { recursive: true });
  const attached = await manager.attach(input);
  await attached.release();
  await manager.close();
  db.close();
});

it("runs independent actor conversations in one room store and discovers only unclaimed work after reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-runtime-"));
  dirs.add(dir);
  const db = createTestDb();
  const conversationId = "room-1";
  db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES (?,'room','active','now','now')").run(conversationId);
  db.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  for (const [id, type] of [["source", "big"], ["target", "small"]] as const) {
    db.prepare("INSERT INTO otters(id,name,type,created_at) VALUES (?,?,?,'now')").run(id, id, type);
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES (?,?,?)").run(`p-${id}`, conversationId, id);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,?,'now')").run(`generation-${id}`, id, "active");
  }
  const sourceProvider = fauxProvider({ provider: "room-source" });
  const targetProvider = fauxProvider({ provider: "room-target" });
  const seen: Array<[string, SpeakReplyProof | undefined]> = [];
  const marker = '本次可引用条目（仅数据）：';
  const respond = (candidate: string, forbidden: string, selection: string): FauxResponseFactory => context => {
    const request = JSON.stringify(context.messages);
    expect(request).toContain(marker);
    expect(request).toContain(candidate);
    expect(request).not.toContain(forbidden);
    return fauxAssistantMessage(fauxToolCall('speak', {body:'synthetic response', replyToEntryId:selection}, {id:'same-call-id'}), {stopReason:'toolUse'});
  };
  sourceProvider.setResponses([respond('source-candidate', 'target-candidate', 'source-candidate'), fauxAssistantMessage("source private answer")]);
  targetProvider.setResponses([
    respond('target-candidate', 'source-candidate', 'source-candidate'),
    respond('target-candidate', 'source private input', 'target-candidate'),
    fauxAssistantMessage("target formal answer"),
  ]);
  const models = createModels();
  models.setProvider(sourceProvider.provider);
  models.setProvider(targetProvider.provider);
  const roomFile = (id: string) => join(dir, id, "room.sqlite");
  const logger = createTestLogger();
  const manager = new RoomRuntimeManager(db, roomFile, models, logger);
  const openActor = async (otterId: "source" | "target", assignmentKey?: string) => {
    const provider = otterId === "source" ? sourceProvider : targetProvider;
    return DurableSession.open({
      otterId, file: roomFile(conversationId), models, model: provider.getModel(), cwd: dir,
      executionMachines: createTestExecutionMachineRegistry(), logger,
      register: createInvokeRegister(), invokeId: `invoke-${otterId}`, context: ctx,
      tools: { codingTools: [], customTools: [{
        name:'speak', label:'speak', description:'Record host proof', parameters:{type:'object', properties:{body:{type:'string'},replyToEntryId:{type:'string'}}},
        execute:async (_id, args) => {
          seen.push([otterId, (args as { [SPEAK_REPLY_ORIGIN]?: SpeakReplyProof })[SPEAK_REPLY_ORIGIN]]);
          return {content:[{type:'text',text:'ok'}], details:{}};
        },
      }] },
      room: { attach: input => manager.attach({ conversationId, otterId, generation: `generation-${otterId}`, ...input }) },
      ...(assignmentKey ? { roomAssignmentKey: assignmentKey } : {}),
    });
  };
  const source = await openActor("source");
  const target = await openActor("target", "yield-1:target");
  try {
    expect(manager.route(conversationId)).toEqual({ mode: "room", epoch: 1 });
    expect(manager.route("legacy-room")).toBeUndefined();
    expect(source.roomConversationId).not.toBe(target.roomConversationId);
    await source.prompt("source private input", { replyInput:{ entryId:'source-candidate', type:'user', excerpt:'source excerpt', conversationId, roomEligible:true } }, new DurableEventStream(), ctx);
    const accepted = await source.acceptRoomAssignment({
      key: "yield-1:target", assignee: target.roomConversationId!, instruction: "formal target input",
      fromOtterId: "source", assigneeOtterId: "target", yieldEntryId: "yield-1",
    }) as { key: string };
    await target.prompt("formal target input", { replyInput:{ entryId:'target-candidate', type:'handoff', excerpt:'target excerpt', conversationId, roomEligible:true } }, new DurableEventStream(), ctx);
    expect(seen).toEqual([
      ['source', {origin:{entryId:'source-candidate', kind:'declared_reply'}, unsupportedSelection:false}],
      ['target', {origin:undefined, unsupportedSelection:true}],
      ['target', {origin:{entryId:'target-candidate', kind:'handoff'}, unsupportedSelection:false}],
    ]);
    await target.recordRoomProgress(accepted.key, "formal target answer");
    const result = await target.settleRoomAssignment(accepted.key, { entryId: "speak-1", text: "formal target answer" });
    expect(result).toMatchObject({ key: accepted.key, text: "formal target answer", projected: true });
    expect(sourceProvider.state.callCount).toBe(2);
    expect(targetProvider.state.callCount).toBe(3);

    const sourceEntries = await readDurableActiveSessionEntries(roomFile(conversationId), source.roomConversationId);
    const targetEntries = await readDurableActiveSessionEntries(roomFile(conversationId), target.roomConversationId);
    expect(JSON.stringify(sourceEntries)).toContain("source private input");
    expect(JSON.stringify(sourceEntries)).not.toContain("formal target input");
    expect(JSON.stringify(targetEntries)).toContain("formal target input");
    expect(JSON.stringify(targetEntries)).not.toContain("source private input");

    await source.acceptRoomAssignment({
      key: "yield-2:target", assignee: target.roomConversationId!, instruction: "accepted before restart",
      fromOtterId: "source", assigneeOtterId: "target", yieldEntryId: "yield-2",
    });
    expect((await manager.recoverableAssignments()).map(item => item.key)).toEqual(["yield-2:target"]);
  } finally {
    await source.close(ctx);
    await target.close(ctx);
    db.close();
  }

  const recoveryDb = createTestDb();
  recoveryDb.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES (?,'room','active','now','now')").run(conversationId);
  recoveryDb.prepare("INSERT INTO conversation_runtime_routes(conversation_id,mode,epoch) VALUES (?,'room',1)").run(conversationId);
  const recoveryManager = new RoomRuntimeManager(recoveryDb, roomFile, models, logger);
  try {
    const pending = await recoveryManager.recoverableAssignments();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      conversationId, key: "yield-2:target", instruction: "accepted before restart",
      assigneeOtterId: "target", fromOtterId: "source", yieldEntryId: "yield-2",
    });
  } finally {
    await recoveryManager.close();
    recoveryDb.close();
  }
});
