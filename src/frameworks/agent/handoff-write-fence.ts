import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { Harness, InboxDoc, LiveDoc, createRegistry, type Storage } from '@earendil-works/pi-durable';
import { openExistingDurableStorageReadOnly } from './durable-slice-source';

interface Reservation {
  key: string;
  source: string;
  target: string;
}

export class HandoffWriteBlocked extends Error {
  constructor() { super('Pi binding reserved for handoff'); }
}

interface WriteOwnership { file: string; live: boolean; exclusive?: boolean }

function canonicalBinding(path: string): string {
  try { return realpathSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const absolute = resolve(path);
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(canonicalBinding(parent), basename(absolute));
  }
}

interface InFlight { writers: number; exclusive?: boolean; inspection?: Promise<void> }

/** Opt-in prototype for one hub writer process. Do not wire into startup without
 * an application-side admission/settlement owner and the complete recovery path. */
export class HandoffWriteFence {
  private readonly ownership = new AsyncLocalStorage<WriteOwnership>();
  private readonly inFlight = new Map<string, InFlight>();

  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS prototype_handoff_reservations (
      file TEXT PRIMARY KEY, work_key TEXT NOT NULL UNIQUE,
      source_generation TEXT NOT NULL, target_generation TEXT NOT NULL
    )`);
  }

  private state(file: string): InFlight {
    let state = this.inFlight.get(file);
    if (!state) this.inFlight.set(file, state = { writers: 0 });
    return state;
  }

  private reserved(file: string): boolean {
    return this.db.prepare('SELECT 1 FROM prototype_handoff_reservations WHERE file = ?').get(file) !== undefined;
  }

  /** Existing writers keep their old semantics. No new writer may cross the read→reserve boundary. */
  async write<T>(path: string, run: () => Promise<T>): Promise<T> {
    const file = canonicalBinding(path);
    const owner = this.ownership.getStore();
    if (owner?.live && owner.file === file) return run();
    const state = this.state(file);
    while (state.inspection) await state.inspection;
    if (state.exclusive || this.reserved(file)) throw new HandoffWriteBlocked();
    state.writers++;
    const ticket = { file, live: true };
    try { return await this.ownership.run(ticket, run); } finally {
      ticket.live = false;
      state.writers--;
    }
  }

  holdsGeneration(path: string): boolean {
    const owner = this.ownership.getStore();
    return !!(owner?.live && owner.exclusive && owner.file === canonicalBinding(path));
  }

  /** Never wait for another writer while the caller holds the Pi session lock. */
  async generation<T>(path: string, run: () => Promise<T>): Promise<T> {
    const file = canonicalBinding(path);
    if (this.holdsGeneration(file)) return run();
    const state = this.state(file);
    if (state.exclusive || state.writers || state.inspection || this.reserved(file)) throw new HandoffWriteBlocked();
    return this.takeExclusive(file, state, run);
  }

  async withReservedGeneration<T>(path: string, expected: Reservation, run: () => Promise<T>): Promise<T> {
    const file = realpathSync(path);
    const state = this.state(file);
    const matches = this.db.prepare(`SELECT 1 FROM prototype_handoff_reservations
      WHERE file=? AND work_key=? AND source_generation=? AND target_generation=?`)
      .get(file, expected.key, expected.source, expected.target);
    if (!matches || state.writers || state.exclusive || state.inspection) throw new HandoffWriteBlocked();
    return this.takeExclusive(file, state, run);
  }

  private async takeExclusive<T>(file: string, state: InFlight, run: () => Promise<T>): Promise<T> {
    state.exclusive = true;
    const ticket = { file, live: true, exclusive: true };
    try { return await this.ownership.run(ticket, run); } finally {
      ticket.live = false;
      state.exclusive = false;
    }
  }

  /** Count actual SDK commits, including scheduler/abort writes not awaited by the entrypoint. */
  wrap(file: string, storage: Storage): Storage {
    return new Proxy(storage, {
      get: (target, member) => {
        if (member === 'commit') {
          return (...args: Parameters<Storage['commit']>) => args[0].some(batch => batch.length > 0)
            ? this.write(file, () => this.countCommit(file, () => target.commit(...args)))
            : target.commit(...args);
        }
        const value = Reflect.get(target, member, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  private async countCommit<T>(file: string, run: () => Promise<T>): Promise<T> {
    // An SDK background commit can outlive the application callback that launched it.
    const state = this.state(canonicalBinding(file));
    state.writers++;
    try { return await run(); } finally { state.writers--; }
  }

  async tryReserve(path: string, reservation: Reservation, afterIdle?: () => Promise<void>, onReserved?: () => void): Promise<boolean> {
    const file = realpathSync(path);
    const state = this.state(file);
    // Do not interfere with an active writer or wait while holding its hot-entry path.
    if (state.exclusive || state.writers || state.inspection || this.reserved(file)) return false;
    let done!: () => void;
    state.inspection = new Promise(resolve => { done = resolve; });
    try {
      if (!await readLegacyIdle(file)) return false;
      await afterIdle?.();
      return this.db.transaction(() => {
        const inserted = this.db.prepare(`INSERT OR IGNORE INTO prototype_handoff_reservations
        (file, work_key, source_generation, target_generation) VALUES (?, ?, ?, ?)`)
        .run(file, reservation.key, reservation.source, reservation.target).changes === 1;
        if (inserted) onReserved?.();
        return inserted;
      }).immediate();
    } finally {
      state.inspection = undefined;
      done();
    }
  }

}

/** Read-only proof is required even in installations with watermark admission disabled. */
export async function confirmLegacyRetirementIdle(file: string, hasInvocations: boolean): Promise<boolean> {
  try {
    if (!(await lstat(file)).isFile()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return !hasInvocations;
    throw error;
  }
  return readLegacyIdle(file);
}

async function readLegacyIdle(file: string): Promise<boolean> {
  const ctx = BACKGROUND_CONTEXT;
  const storage = await openExistingDurableStorageReadOnly(file);
  const harness = await Harness.open(storage, { readOnly: true, models: createModels(), registry: createRegistry() }, ctx);
  try {
    if ((await harness.inspect(ctx)).tasks.length) return false;
    const conversation = await harness.root(ctx);
    return conversation.commit(async tx => !(await tx.doc(LiveDoc, conversation.id)).run
      && (await tx.doc(InboxDoc, conversation.id)).items.length === 0, ctx);
  } finally { await harness.close(ctx); }
}
