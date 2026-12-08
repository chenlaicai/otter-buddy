import type { ConversationId } from "@earendil-works/pi-durable";
import type { RoomResult } from "@frameworks/agent/room-task-commit";
import type Database from "better-sqlite3";
import type { Context } from "@earendil-works/chord/context";
import type { SendEntry } from "@usecases/conversation/send-entry";
import { ROOM_PILOT_MODE } from "@entities/conversation/execution-mode";
import { closeSyntheticReceiver, confirmSyntheticReceiver } from "./room-pilot-receipt";
import { pilotActorAllowed } from "./room-pilot-permissions";
import type { RoomPilotRegistration } from "./room-pilot-yield";

type Registration = RoomPilotRegistration & { generation: number };
const active = new WeakMap<Registration["owner"], Set<string>>();
// Only a submission admitted by this live owner may run to completion; a cold owner never replays it.
const launched = new WeakMap<Registration["owner"], Set<string>>();
type Candidate = { id: string; status: string; generation: number; binding: string; spoke: number };

function receiptRows(db: Database.Database, room: string, key: string, result: string) {
  return db.prepare(`SELECT id, body FROM entries WHERE conversation_id=? AND entry_type='system'
    AND status='completed' AND json_extract(metadata,'$.eventType')='room_result' AND json_extract(metadata,'$.key')=?
    AND CAST(json_extract(metadata,'$.roomResultId') AS TEXT)=? LIMIT 2`).all(room, key, result) as { id: string; body: string }[];
}

function candidates(db: Database.Database, room: string, actor: string, receipt: string) {
  return db.prepare(`SELECT i.id, i.status, json_extract(i.metadata,'$.roomGeneration') AS generation, CAST(json_extract(i.metadata,'$.roomRecipientBinding') AS TEXT) AS binding,
    EXISTS (SELECT 1 FROM entries s WHERE s.invoke_id=i.id AND s.conversation_id=i.conversation_id AND s.entry_type='speak') as spoke
    FROM invokes i WHERE i.conversation_id=? AND i.otter_id=? AND i.trigger_entry_id=?
    AND json_extract(i.metadata,'$.executionMode')=? LIMIT 2`).all(room, actor, receipt, ROOM_PILOT_MODE) as Candidate[];
}

function receivingActor(db: Database.Database) {
  return db.prepare(`SELECT 1 FROM otters o JOIN conversation_participants p ON p.otter_id=o.id
    JOIN conversations c ON c.id=p.conversation_id WHERE o.id=? AND c.id=? AND o.type='big'
    AND o.status='active' AND p.status='active' AND c.status='active' AND c.kind='normal'`);
}

/** Called only by the discovered generation's live owner. No fallback to the old recovery queue. */
export async function recoverSyntheticReceiver(db: Database.Database, send: SendEntry, registration: Registration, key: string, context: Context) {
  const owner = registration.owner;
  const inflight = active.get(owner) ?? new Set<string>();
  active.set(owner, inflight);
  if (inflight.has(key)) return;
  inflight.add(key);
  try { await recover(db, send, registration, key, context); }
  finally { inflight.delete(key); }
}

async function recover(db: Database.Database, send: SendEntry, registration: Registration, key: string, context: Context) {
  const { owner, room } = registration;
  const state = await owner.receiverRecovery(key, context);
  if (state.done || state.held) return;
  const original = await owner.readAssignment(key, context);
  const result = await owner.readResult(key, context);
  if (!result?.projected || !original?.recipientId) return owner.holdReceiver(key, "", "recipient_unverified", context);
  const otterId = original.recipientId;
  const binding = await registration.resolve(otterId);
  if (!binding) return;
  const actor = receivingActor(db);
  const current = () => !context.abortSignal?.aborted && pilotActorAllowed(otterId,
    () => registration.current(otterId, binding) && Boolean(actor.get(otterId, room)));
  if (!current()) return;
  const receipts = receiptRows(db, room, key, String(result.entryId));
  if (receipts.length !== 1 || receipts[0].body !== result.text) return owner.holdReceiver(key, "", "projection_unverified", context);
  await recoverCandidate(db, send, registration, { key, receiver: { otterId, binding, current }, result, receipt: receipts[0] }, context);
}

type Recovery = { key: string; receiver: { otterId: string; binding: ConversationId; current(): boolean }; result: RoomResult; receipt: { id: string; body: string } };

function cannotResume(prior: Candidate | undefined, binding: ConversationId, generation: number, own: boolean, status: unknown) {
  if (prior && (prior.status !== "running" || prior.binding !== String(binding) || prior.generation !== generation || prior.spoke)) return true;
  return status !== undefined && (!own || !prior);
}

async function recoverCandidate(db: Database.Database, send: SendEntry, registration: Registration, work: Recovery, context: Context) {
  const { owner, room } = registration;
  const { key, receiver, result, receipt } = work;
  const { otterId, binding } = receiver;
  const rows = candidates(db, room, otterId, receipt.id);
  if (rows.length > 1) return owner.holdReceiver(key, "", "ambiguous_receiving_invoke", context);
  const prior = rows[0];
  if (prior?.status === "completed") return confirmSyntheticReceiver(db, registration, result, { ...receiver, invokeId: prior.id }, context);
  const attempt = `receive:${receipt.id}`;
  const started = launched.get(owner) ?? new Set<string>();
  launched.set(owner, started);
  const status = await owner.receiverInputStatus(binding, attempt, context);
  if (cannotResume(prior, binding, registration.generation, started.has(key), status)) {
    started.delete(key);
    return owner.holdReceiver(key, prior?.id ?? "", status === "unanswered" ? "receiver_unanswered" : "receiver_effect_unverified", context);
  }
  await driveReceiver(send, registration, work, { prior, attempt, started }, context);
}

async function driveReceiver(send: SendEntry, registration: Registration, { key, receiver, receipt }: Recovery,
  { prior, attempt, started }: { prior?: Candidate; attempt: string; started: Set<string> }, context: Context) {
  const { room, owner } = registration;
  const { otterId, binding, current } = receiver;
  const identity = { conversationId: room, otterId };
  if (!current()) return;
  const invokeId = prior?.id ?? (await send.createInvoke({ ...identity, triggerEntryId: receipt.id, metadata: {
    executionMode: ROOM_PILOT_MODE, roomGeneration: registration.generation, roomRecipientBinding: String(binding),
  } })).invoke.id;
  if (!started.has(key)) {
    const admission = await owner.startReceiverInput(binding, { content: receipt.body, requestId: attempt }, current, context);
    if (!admission.submissionId) return;
    started.add(key);
  }
  const status = await owner.receiverInputStatus(binding, attempt, context);
  if (status !== "unanswered" && status !== "done") return;
  const answer = status === "done" ? await owner.readOrdinaryAnswer(binding, attempt, context) : undefined;
  if (!current()) return;
  if (!answer) {
    await owner.holdReceiver(key, invokeId, status === "unanswered" ? "receiver_unanswered" : "receiver_answer_unverified", context);
    started.delete(key);
    return;
  }
  const speak = await send.createSpeakEntry({ ...identity, invokeId, body: answer });
  await closeSyntheticReceiver(send, registration, { ...receiver, key, invokeId, speakEntryId: speak.entry.id }, context);
  started.delete(key); // A later tick confirms only the durable terminal.
}
