/** query-system-db 只读查库入口类型声明（.mjs 模块供 TS 测试 import，先例 check-pr-claim.d.mts） */

export class QueryDbError extends Error {}

export interface FetchResult {
  status: number;
  body: string;
}

export function readServerPort(repoRoot?: string): number;
export function httpGetLoopback(port: number, urlPath: string, timeoutMs?: number): Promise<FetchResult>;
export function fetchAuthoritativeDbPath(
  port: number,
  httpGet?: typeof httpGetLoopback,
): Promise<string>;
export function openReadonly(dbPath: string): Promise<import("better-sqlite3").Database>;
export function runReadonlyQuery(
  db: import("better-sqlite3").Database,
  sql: string,
  maxRows?: number,
): { rowCount: number; truncated: boolean; rows: unknown[] };
