import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import Database from "better-sqlite3";
import type { DurableUsageCall, DurableUsageSource, SessionUsage } from "@usecases/health/cost-output-collector";
import { shanghaiDateKey } from "@usecases/health/session-date-provider";
import { durableSessionDir } from "./durable-session-path";

const PAGE_SIZE = 500;
const NORMAL_STORE = /^([A-Za-z0-9_-]+)\.sqlite$/;

interface ProjectedCall {
  timestamp: number;
  role: string;
  provider: string | null;
  model: string;
  usage: string | null;
  toolCalls: number;
  stopReason: string;
}

// Public Storage pages are fork-aware transcript reads with no kind/time projection;
// opening that SDK adapter also runs migrations. Project scalars on a read-only connection
// instead. Physical entry IDs survive resets; never iterate inherited transcript views.
const SELECT_USAGE = `
  WITH assistant AS (
    SELECT id, json_extract(record, '$.model[0]') AS msg
    FROM entries WHERE id > @after AND id <= @end
      AND json_extract(record, '$.kind') = 'pi.assistant'
  )
  SELECT json_extract(msg, '$.timestamp') AS timestamp,
         json_extract(msg, '$.role') AS role,
         json_extract(msg, '$.provider') AS provider,
         json_extract(msg, '$.model') AS model,
         json_extract(msg, '$.usage') AS usage,
         json_extract(msg, '$.stopReason') AS stopReason,
         (SELECT count(*) FROM json_each(msg, '$.content') AS block
          WHERE json_extract(block.value, '$.type') = 'toolCall') AS toolCalls
  FROM assistant
  WHERE (timestamp >= @since AND timestamp < @until) OR typeof(timestamp) NOT IN ('integer', 'real')
  ORDER BY id
`;

function assertAmounts(amounts: unknown[]): void {
  if (!amounts.every(a => typeof a === "number" && Number.isFinite(a) && a >= 0)) {
    throw new Error("invalid assistant usage amounts");
  }
}

function decodeCall(row: ProjectedCall, otterId: string): DurableUsageCall {
  if (row.role !== "assistant" || typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp) ||
      typeof row.model !== "string" || !row.model || typeof row.provider !== "string" || !row.provider || !row.usage) {
    throw new Error("missing assistant usage fields");
  }
  const usage = JSON.parse(row.usage) as SessionUsage;
  assertAmounts([usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens]);
  const cost = usage.cost;
  assertAmounts([cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total]);
  return {
    date: shanghaiDateKey(row.timestamp), otterId, model: row.model, provider: row.provider,
    usage, isError: row.stopReason === "error", toolCalls: row.toolCalls,
  };
}

async function* readStore(file: string, otterId: string, since: number, until: number): AsyncGenerator<DurableUsageCall> {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 100 });
  try {
    const high = db.prepare("SELECT max(id) AS id FROM entries").get() as { id: number | null };
    const pageEnd = db.prepare("SELECT id FROM entries WHERE id > ? AND id <= ? ORDER BY id LIMIT 1 OFFSET ?");
    const usage = db.prepare(SELECT_USAGE);
    let after = 0;
    while (high.id !== null && after < high.id) {
      const boundary = pageEnd.get(after, high.id, PAGE_SIZE - 1) as { id: number } | undefined;
      const end: number = boundary?.id ?? high.id;
      for (const row of usage.all({ after, end, since, until }) as ProjectedCall[]) yield decodeCall(row, otterId);
      after = end;
      await setImmediate();
    }
  } finally {
    db.close();
  }
}

async function listNormalStores(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    // Like the legacy scan, only ordinary stores directly under the runtime root are in scope.
    // Do not descend into restricted conversation directories or follow symlinked files.
    return entries.filter(e => e.isFile() && NORMAL_STORE.test(e.name)).map(e => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Durable usage directory could not be enumerated", { cause: err });
  }
}

export function createDurableUsageSource(sessionDir: string): DurableUsageSource {
  const dir = durableSessionDir(sessionDir);
  return async function* ({ since, today }) {
    const start = Date.parse(`${since}T00:00:00+08:00`);
    const end = Date.parse(`${today}T00:00:00+08:00`) + 86_400_000;
    for (const name of await listNormalStores(dir)) {
      const otterId = name.slice(0, -".sqlite".length);
      try {
        yield* readStore(join(dir, name), otterId, start, end);
      } catch (err) {
        // SQLite errors may contain paths or payloads. Report only a stable status, never the store identity.
        const code = (err as NodeJS.ErrnoException).code;
        throw new Error(`Durable usage store could not be read (${code?.startsWith("SQLITE_") ? code : "invalid or unreadable"})`, { cause: err });
      }
      await setImmediate();
    }
  };
}
