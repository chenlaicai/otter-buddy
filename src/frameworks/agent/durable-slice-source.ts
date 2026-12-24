/**
 * Durable 当前世代读取原语 + coding-agent SessionEntry 投影。
 *
 * 边界规则：世代边界与可见范围由 pi-durable 的公开 Storage 契约持有
 * （findLatestHeadMarker + scanEntries），消费者不再认识 entries/head/record
 * 等 SQLite 表结构。打开 Storage 只用于既有库的只读查询：先备份到临时副本，
 * SDK schema 迁移只发生在副本上，原库不会被冷开隐式升级。
 *
 * undefined=读失败/无档案；[]=真空 session。调用方据此区分降级原因。
 * 投影形状对齐 coding-agent SessionEntry；durable EntryRecord 无 timestamp，
 * 合成单调时间戳仅用于骨架/序列化展示，不驱动行为。
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import {
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type Cursor,
  type EntryRecord,
  type Storage,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

/** sdk-invoke-port 的最小结构面（避免 frameworks → usecases 深依赖反转） */
interface SessionEntryShape {
  type: string;
  id: string;
  [key: string]: unknown;
}

/** 临时副本上的 chord 适配；close 同时回收副本，不让迁移写入原库。 */
class EphemeralSqliteDatabase implements SqliteDatabase, SqliteExecutor {
  constructor(private readonly db: Database.Database, private readonly directory: string) {}

  async exec(sql: string): Promise<void> { this.db.exec(sql); }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> { this.db.prepare(sql).run(...params); }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.db.prepare(sql).run(...params).changes);
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return callback(this);
  }
  async close(): Promise<void> {
    this.db.close();
    await rm(this.directory, { recursive: true, force: true });
  }
}

const ENTRY_PAGE_SIZE = 500;

/**
 * 基座读侧原语：返回根会话当前世代的原始 EntryRecord，分页直至尾端。
 * 只依赖 Storage 公共契约；换存储实现或改 SQLite schema 不要求消费者跟随修改。
 */
export async function readDurableActiveEntries(storage: Storage, conversationId = ROOT_CONVERSATION_ID): Promise<EntryRecord[]> {
  const boundary = await storage.findLatestHeadMarker(
    conversationId,
    undefined,
    BACKGROUND_CONTEXT,
  );
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanEntries(
      {
        conversationId,
        minEntryId: boundary?.head,
        order: "ascending",
      },
      ENTRY_PAGE_SIZE,
      cursor,
      BACKGROUND_CONTEXT,
    );
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return entries;
}

/** pi-ai content（string | blocks）→ 纯文本（compaction summary 提取用） */
function textOfContent(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null)
    .map(b => (typeof b.text === "string" ? b.text : ""))
    .filter(t => t.length > 0);
  return parts.length ? parts.join("\n") : undefined;
}

/** durable EntryRecord → coding-agent SessionEntry；无模型载荷的记账条目跳过。 */
export function projectDurableSessionEntries(entries: readonly EntryRecord[]): SessionEntryShape[] {
  const base = Date.now() - entries.length * 1000;
  const out: SessionEntryShape[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const timestamp = new Date(base + i * 1000).toISOString();
    let projected: SessionEntryShape | undefined;
    if (entry.kind === "pi.compaction") {
      projected = {
        type: "compaction",
        id: `d${entry.id}`,
        timestamp,
        summary: textOfContent(entry.model?.[0]?.content) ?? "",
      };
    } else {
      const message = entry.model?.[0];
      if (message && typeof message.role === "string") {
        projected = { type: "message", id: `d${entry.id}`, timestamp, message };
      }
    }
    if (projected) {
      (projected as unknown as { parentId: string | null }).parentId = out.length ? out[out.length - 1].id : null;
      out.push(projected);
    }
  }
  return out;
}

/**
 * File-level readonly open：SQLite backup 保证源库与 WAL 的一致性；后续 schema 迁移
 * 仅作用于临时副本。原库缺失、不可读或迁移失败都响亮抛错，由调用方决定降级。
 */
export async function openExistingDurableStorageReadOnly(file: string): Promise<Storage> {
  const directory = await mkdtemp(path.join(tmpdir(), "otter-durable-readonly-"));
  try {
    const source = new Database(path.resolve(file), { readonly: true, fileMustExist: true });
    try {
      await source.backup(path.join(directory, "store.sqlite"));
    } finally {
      source.close();
    }
    const database = new EphemeralSqliteDatabase(new Database(path.join(directory, "store.sqlite")), directory);
    try {
      return await SqliteStorage.open(database);
    } catch (error) {
      await database.close();
      throw error;
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** 既有 durable 库的零 Harness 只读入口；schema 检查失败响亮抛给工厂降级归因。 */
export async function readDurableActiveSessionEntries(file: string, conversationId?: ConversationId): Promise<SessionEntryShape[] | undefined> {
  const resolved = path.resolve(file);
  if (!existsSync(resolved)) return undefined;
  const storage = await openExistingDurableStorageReadOnly(resolved);
  try {
    return projectDurableSessionEntries(await readDurableActiveEntries(storage, conversationId));
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}
