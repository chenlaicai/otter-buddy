import Database from "better-sqlite3";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";

const SAFE_SESSION_FILE_OTTER_ID = /^[A-Za-z0-9_-]+$/;
const MIN_SPEECH_LENGTH = 30;

interface MainEntryRow {
  entry_type: string;
  sequence_num: number;
  invoke_id: string | null;
  metadata: string | null;
}

interface CandidatePrompt {
  id: number;
  requireDoneSubmission: boolean;
}

export interface DurableProofQuery {
  conversationId: string;
  otterId: string;
  entryId: string;
}

/**
 * Read-only fallback for directed work recorded before per-invoke deliveredEntryIds /
 * per-target signalReceipts existed. A legacy entry counts as consumed only when the
 * target's durable session proves the exact delivery envelope reached a completed
 * generation task, and a terminal main-DB invoke of the same target and conversation
 * contains that task's execution window.
 */
export function hasDurableCompletionProof(
  mainDb: Database.Database,
  durableDir: string | undefined,
  query: DurableProofQuery,
): boolean {
  if (!durableDir) return false;
  const mainEntry = mainDb.prepare(
    "SELECT entry_type, sequence_num, invoke_id, metadata FROM entries WHERE id=? AND conversation_id=?",
  ).get(query.entryId, query.conversationId) as MainEntryRow | undefined;
  if (!mainEntry) return false;

  const durable = openDurableReadonly(durableDir, query.otterId);
  if (!durable) return false;
  try {
    const candidates = collectCandidatePrompts(durable, mainDb, mainEntry, query);
    return candidates.some(candidate => hasCompletedTask(durable, mainDb, candidate, query));
  } catch {
    return false;
  } finally {
    durable.close();
  }
}

function openDurableReadonly(dir: string, otterId: string): Database.Database | null {
  if (!SAFE_SESSION_FILE_OTTER_ID.test(otterId)) return null;
  const file = join(dir, `${otterId}.sqlite`);
  try {
    if (!existsSync(file) || !lstatSync(file).isFile()) return null;
    return new Database(file, { readonly: true, fileMustExist: true, timeout: 100 });
  } catch {
    return null;
  }
}

function collectCandidatePrompts(
  durable: Database.Database,
  mainDb: Database.Database,
  mainEntry: MainEntryRow,
  query: DurableProofQuery,
): CandidatePrompt[] {
  const found = new Map<number, CandidatePrompt>();
  const addMarkers = (text: string, requireDone: boolean, requireReceiver = false) => {
    const rows = durable.prepare(
      `SELECT id, json_extract(record,'$.model[0].content') AS content FROM entries
       WHERE json_extract(record,'$.kind')='pi.user' AND instr(json_extract(record,'$.model[0].content'), ?) > 0 LIMIT 20`,
    ).all(text) as Array<{ id: number; content: string | null }>;
    for (const row of rows) {
      if (requireReceiver && !(row.content ?? "").includes(`；接收者：${query.otterId}`)) continue;
      const prev = found.get(row.id);
      if (!prev || (prev.requireDoneSubmission && !requireDone)) found.set(row.id, { id: row.id, requireDoneSubmission: requireDone });
    }
  };
  addMarkers(`【急讯 msg:${query.entryId}】`, false);
  if (mainEntry.entry_type === "yield") {
    addMarkers(`交棒 ID：${query.entryId}；来源：`, false, true);
    const speech = resolveSpeechBody(mainDb, mainEntry, query);
    if (speech) addMarkers(speech, true);
  }
  return [...found.values()];
}

function resolveSpeechBody(mainDb: Database.Database, mainEntry: MainEntryRow, query: DurableProofQuery): string | null {
  let speechId: string | undefined;
  try {
    const meta = mainEntry.metadata ? JSON.parse(mainEntry.metadata) as Record<string, unknown> : {};
    if (typeof meta.yieldSpeakEntryId === "string") speechId = meta.yieldSpeakEntryId;
  } catch { /* legacy malformed metadata falls back to invoke-local lookup */ }
  const row = speechId
    ? mainDb.prepare(
      "SELECT body FROM entries WHERE id=? AND conversation_id=? AND entry_type='speak' AND status='completed'",
    ).get(speechId, query.conversationId) as { body: string | null } | undefined
    : mainEntry.invoke_id
      ? mainDb.prepare(
        "SELECT body FROM entries WHERE invoke_id=? AND conversation_id=? AND entry_type='speak' AND status='completed' AND sequence_num < ? ORDER BY sequence_num DESC LIMIT 1",
      ).get(mainEntry.invoke_id, query.conversationId, mainEntry.sequence_num) as { body: string | null } | undefined
      : undefined;
  const body = row?.body?.trim();
  return body && body.length >= MIN_SPEECH_LENGTH ? body : null;
}

function isPositiveInt(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function taskWindowIso(task: { startedAt: number | null; endedAt: number | null } | undefined): [string, string] | null {
  if (!task || !isPositiveInt(task.startedAt) || !isPositiveInt(task.endedAt) || task.startedAt > task.endedAt) return null;
  return [new Date(task.startedAt).toISOString(), new Date(task.endedAt).toISOString()];
}

function promptTaskIds(durable: Database.Database, prompt: CandidatePrompt): Set<number> {
  const taskIds = new Set<number>();
  const answerIds = durable.prepare(
    `SELECT json_extract(record,'$.answer') AS answerId FROM submissions
     WHERE json_extract(record,'$.entry')=? AND status='done' AND json_extract(record,'$.type')='input'`,
  ).all(prompt.id) as Array<{ answerId: number | null }>;
  if (!prompt.requireDoneSubmission || answerIds.length > 0) {
    const direct = durable.prepare("SELECT json_extract(record,'$.byTaskId') AS taskId FROM entries WHERE id=?")
      .get(prompt.id) as { taskId: number | null } | undefined;
    if (isPositiveInt(direct?.taskId)) taskIds.add(direct.taskId);
  }
  const getTaskOf = durable.prepare("SELECT json_extract(record,'$.byTaskId') AS taskId FROM entries WHERE id=?");
  for (const { answerId } of answerIds) {
    if (!answerId) continue;
    const answered = getTaskOf.get(answerId) as { taskId: number | null } | undefined;
    if (isPositiveInt(answered?.taskId)) taskIds.add(answered.taskId);
  }
  return taskIds;
}

function hasCompletedTask(
  durable: Database.Database,
  mainDb: Database.Database,
  prompt: CandidatePrompt,
  query: DurableProofQuery,
): boolean {
  const taskStmt = durable.prepare(
    `SELECT json_extract(record,'$.startedAt') AS startedAt, json_extract(record,'$.endedAt') AS endedAt
     FROM tasks WHERE id=? AND kind='pi.generation' AND status='terminal'
       AND json_extract(record,'$.state.outcome.status')='completed'`,
  );
  const hostStmt = mainDb.prepare(
    `SELECT 1 AS ok FROM invokes WHERE otter_id=? AND conversation_id=?
     AND status IN ('completed','aborted','failed') AND started_at <= ? AND ended_at IS NOT NULL AND ended_at >= ? LIMIT 1`,
  );
  for (const taskId of promptTaskIds(durable, prompt)) {
    const window = taskWindowIso(taskStmt.get(taskId) as { startedAt: number | null; endedAt: number | null } | undefined);
    if (window && hostStmt.get(query.otterId, query.conversationId, window[0], window[1])) return true;
  }
  return false;
}
