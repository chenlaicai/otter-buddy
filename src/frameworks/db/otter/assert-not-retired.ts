import type Database from "better-sqlite3";
import { DomainError } from "@entities/errors";

/** Must share the caller's write transaction with the admission, not a route-time preflight. */
export function assertNotRetired(db: Database.Database, otterIds: readonly string[]): void {
  const targets = otterIds.filter(id => id !== "user");
  if (!targets.length) return;
  const retired = db.prepare(`SELECT id FROM otters WHERE status = 'dissolved'
    AND id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(JSON.stringify(targets)) as { id: string } | undefined;
  if (retired) throw new DomainError(`目标小獭已退场，未接纳工作（${retired.id}）`, "conflict");
}
