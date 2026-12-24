import Database from "better-sqlite3";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";

const SAFE_SESSION_FILE_OTTER_ID = /^[A-Za-z0-9_-]+$/;

export interface DurableProofQuery {
  conversationId: string;
  otterId: string;
  entryId: string;
}

/**
 * Read-only fallback for legacy directed work that recorded no per-invoke deliveredEntryIds.
 * A candidate prompt must carry the exact entry ID in a delivery envelope (never bare speech
 * text, which can be read in ordinary history before the yield entry even exists). The prompt
 * must map to a completed generation task whose execution window is contained in a terminal
 * main-DB invoke of the same target and conversation.
 */
export function hasDurableCompletionProof(
  mainDb: Database.Database,
  durableDir: string | undefined,
  query: DurableProofQuery,
): boolean {
  if (!durableDir) return false;
  const exists = mainDb.prepare("SELECT 1 AS ok FROM entries WHERE id=? AND conversation_id=?")
    .get(query.entryId, query.conversationId) as { ok: number } | undefined;
  if (!exists) return false;

  const durable = openDurableReadonly(durableDir, query.otterId);
  if (!durable) return false;
  try {
    const promptIds = collectEnvelopePromptIds(durable, query);
    return promptIds.some(id => hasCompletedTask(durable, mainDb, id, query));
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

function collectEnvelopePromptIds(durable: Database.Database, query: DurableProofQuery): number[] {
  const markers: Array<{ text: string; receiver: boolean }> = [
    { text: `【急讯 msg:${query.entryId}】`, receiver: false },
    { text: `交棒 ID：${query.entryId}；来源：`, receiver: true },
    { text: `【本次交棒 · ${query.entryId}】`, receiver: false },
  ];
  const ids = new Set<number>();
  for (const { text, receiver } of markers) {
    const rows = durable.prepare(
      `SELECT id, json_extract(record,'$.model[0].content') AS content FROM entries
       WHERE json_extract(record,'$.kind')='pi.user' AND instr(json_extract(record,'$.model[0].content'), ?) > 0 LIMIT 20`,
    ).all(text) as Array<{ id: number; content: string | null }>;
    for (const row of rows) {
      if (receiver && !(row.content ?? "").includes(`；接收者：${query.otterId}`)) continue;
      ids.add(row.id);
    }
  }
  return [...ids];
}

function isPositiveInt(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function taskWindowIso(task: { startedAt: number | null; endedAt: number | null } | undefined): [string, string] | null {
  if (!task || !isPositiveInt(task.startedAt) || !isPositiveInt(task.endedAt) || task.startedAt > task.endedAt) return null;
  return [new Date(task.startedAt).toISOString(), new Date(task.endedAt).toISOString()];
}

function promptTaskIds(durable: Database.Database, promptId: number): number[] {
  const taskIds = new Set<number>();
  const getTaskOf = durable.prepare("SELECT json_extract(record,'$.byTaskId') AS taskId FROM entries WHERE id=?");
  const direct = getTaskOf.get(promptId) as { taskId: number | null } | undefined;
  if (isPositiveInt(direct?.taskId)) taskIds.add(direct.taskId);
  const answerIds = durable.prepare(
    `SELECT json_extract(record,'$.answer') AS answerId FROM submissions
     WHERE json_extract(record,'$.entry')=? AND status='done' AND json_extract(record,'$.type')='input'`,
  ).all(promptId) as Array<{ answerId: number | null }>;
  for (const { answerId } of answerIds) {
    if (!answerId) continue;
    const answered = getTaskOf.get(answerId) as { taskId: number | null } | undefined;
    if (isPositiveInt(answered?.taskId)) taskIds.add(answered.taskId);
  }
  return [...taskIds];
}

function hasCompletedTask(
  durable: Database.Database,
  mainDb: Database.Database,
  promptId: number,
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
  for (const taskId of promptTaskIds(durable, promptId)) {
    const window = taskWindowIso(taskStmt.get(taskId) as { startedAt: number | null; endedAt: number | null } | undefined);
    if (window && hostStmt.get(query.otterId, query.conversationId, window[0], window[1])) return true;
  }
  return false;
}
