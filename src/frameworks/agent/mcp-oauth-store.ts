import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import type { OAuthClientInformationMixed, OAuthTokens } from '@earendil-works/pi-mcp/oauth';

export interface McpOAuthIdentity { name: string; url: string }
export interface McpOAuthGrant {
  resource: string;
  issuer: string;
  tokenUrl: string;
  tokenAuthMethods?: string[];
  client: OAuthClientInformationMixed;
  tokens: OAuthTokens;
}
interface Snapshot { epoch: string | undefined; grant?: McpOAuthGrant }

export class McpOAuthError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]); }
}
const messages = {
  auth: 'MCP authorization required; an administrator must run mcp:login.',
  stale: 'MCP authorization changed; start a new session or try login again.',
  storage: 'MCP authorization store is unavailable or busy.',
  timeout: 'MCP operation cancelled or timed out.',
  remote: 'Remote MCP connection or request failed.',
  login: 'MCP login failed or was cancelled; existing authorization was not replaced.',
  isolation: 'MCP OAuth is disabled outside the isolated Hub deployment. Start the isolated Hub before login.',
  config: 'Select an enabled OAuth-eligible HTTPS MCP from the deployment mcp.json.',
};

export interface McpDeadline { at: number; signal: AbortSignal }
export function checkMcpDeadline(deadline: McpDeadline): void {
  // Timers alone are not sufficient after a process resumes from suspension.
  if (deadline.signal.aborted || performance.now() >= deadline.at) throw new McpOAuthError('timeout');
}

function stat(file: string): fs.Stats | undefined {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function checkPrivate(file: fs.Stats, directory: boolean): void {
  const mode = directory ? 0o700 : 0o600;
  if ((directory ? !file.isDirectory() : !file.isFile() || file.nlink !== 1) ||
      (file.mode & 0o7777) !== mode || file.uid !== process.getuid?.()) throw new McpOAuthError('storage');
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS credentials (
  name TEXT NOT NULL, url TEXT NOT NULL, epoch TEXT NOT NULL, grant_json TEXT,
  PRIMARY KEY (name, url)
)`;

function read(db: Database.Database, key: McpOAuthIdentity): Snapshot {
  // The file may have just been created by a different process that has not yet committed its first transaction.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'credentials'").get()) return { epoch: undefined };
  const row = db.prepare('SELECT epoch, grant_json FROM credentials WHERE name = ? AND url = ?')
    .get(key.name, key.url) as { epoch: string; grant_json: string | null } | undefined;
  return { epoch: row?.epoch, grant: row?.grant_json ? JSON.parse(row.grant_json) as McpOAuthGrant : undefined };
}

function write(db: Database.Database, key: McpOAuthIdentity, epoch: string, grant?: McpOAuthGrant): void {
  db.prepare(`INSERT INTO credentials (name, url, epoch, grant_json) VALUES (?, ?, ?, ?)
    ON CONFLICT (name, url) DO UPDATE SET epoch = excluded.epoch, grant_json = excluded.grant_json`)
    .run(key.name, key.url, epoch, grant ? JSON.stringify(grant) : null);
}

export class McpOAuthStore {
  private readonly dir: string;
  private readonly file: string;
  constructor(sessionDir: string, private readonly key: McpOAuthIdentity) {
    this.dir = path.resolve(sessionDir, 'mcp-oauth');
    this.file = path.join(this.dir, 'credentials.sqlite');
  }

  private open(create: boolean): Database.Database | undefined {
    if (create) {
      try { fs.mkdirSync(this.dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const dir = stat(this.dir);
    if (!dir) return undefined;
    checkPrivate(dir, true);
    if (create && !stat(this.file)) {
      // Create the inode privately before SQLite opens it; never chmod an existing path.
      try { fs.closeSync(fs.openSync(this.file, 'wx', 0o600)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const file = stat(this.file);
    if (!file) return undefined;
    checkPrivate(file, false);
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const sidecar = stat(this.file + suffix);
      if (sidecar) checkPrivate(sidecar, false);
    }
    // Writable handle allows SQLite to roll a hot journal back after process death. Reads issue no DDL.
    return new Database(this.file, { fileMustExist: true, timeout: 0 });
  }

  snapshot(): Snapshot {
    let db: Database.Database | undefined;
    try {
      db = this.open(false);
      return db ? read(db, this.key) : { epoch: undefined };
    } catch { throw new McpOAuthError('storage'); }
    finally { db?.close(); }
  }

  install(startEpoch: string | undefined, grant: McpOAuthGrant, deadline: McpDeadline): Promise<void> {
    return this.transaction(deadline, (db, current) => {
      if (current.epoch !== startEpoch) throw new McpOAuthError('stale');
      write(db, this.key, randomUUID(), grant);
    });
  }

  logout(deadline: McpDeadline): Promise<void> {
    return this.transaction(deadline, db => write(db, this.key, randomUUID()));
  }

  refresh(epoch: string, rejected: string, deadline: McpDeadline, update: (grant: McpOAuthGrant) => Promise<OAuthTokens>): Promise<void> {
    return this.transaction(deadline, async (db, current) => {
      if (current.epoch !== epoch || !current.grant) throw new McpOAuthError('stale');
      if (current.grant.tokens.access_token !== rejected) return;
      const tokens = await update(current.grant);
      checkMcpDeadline(deadline);
      write(db, this.key, epoch, { ...current.grant, tokens });
    });
  }

  private async transaction(deadline: McpDeadline, operate: (db: Database.Database, snapshot: Snapshot) => void | Promise<void>): Promise<void> {
    let db: Database.Database | undefined;
    try {
      for (;;) {
        checkMcpDeadline(deadline);
        try {
          db = this.open(true);
          if (!db) throw new McpOAuthError('storage');
          db.pragma('secure_delete = ON');
          db.exec('BEGIN IMMEDIATE');
          break;
        } catch (error) {
          db?.close();
          db = undefined;
          if (!(error as { code?: string }).code?.startsWith('SQLITE_BUSY')) throw error;
          await delay(20, undefined, { signal: deadline.signal });
        }
      }
      db.exec(SCHEMA);
      await operate(db, read(db, this.key));
      checkMcpDeadline(deadline);
      db.exec('COMMIT');
    } catch (error) {
      if (error instanceof McpOAuthError) throw error;
      checkMcpDeadline(deadline);
      throw new McpOAuthError('storage');
    } finally {
      // Closing an uncommitted SQLite transaction rolls it back, including after any SDK failure.
      db?.close();
    }
  }
}
