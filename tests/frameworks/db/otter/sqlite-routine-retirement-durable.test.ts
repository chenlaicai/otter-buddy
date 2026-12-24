/**
 * 存量定向工作的 durable session 因果兜底测试（只读打开临时 durable sqlite）。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { SQLITE_MIGRATIONS } from "@earendil-works/pi-durable/storage/sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { createTestDb } from "../../../helpers/db";

const conversationId = "retire-durable";
const caller = "caller";
const target = "target";
const scope = { otterId: target, callerOtterId: caller, conversationId };

let db: Database.Database;
let durable: Database.Database;
let durableDir: string;
let store: SqliteRoutineRetirement;
let seq = 1;

function iso(offsetSeconds: number): string {
  return new Date(Date.UTC(2026, 11, 24, 8, 0, 0) + offsetSeconds * 1000).toISOString();
}

function ms(offsetSeconds: number): number {
  return Date.parse(iso(offsetSeconds));
}

function insertEntry(input: {
  id: string;
  entryType: "user" | "yield" | "speak";
  offsetSeconds: number;
  metadata?: Record<string, unknown>;
  body?: string;
}) {
  db.prepare(`INSERT INTO entries (id, conversation_id, sequence_num, entry_type, yield_targets, status, metadata, body, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)`).run(
    input.id, conversationId, seq++, input.entryType, JSON.stringify([target]),
    input.metadata ? JSON.stringify(input.metadata) : null, input.body ?? null, iso(input.offsetSeconds), iso(input.offsetSeconds),
  );
}

function insertInvoke(input: { id: string; otterId?: string; startOffset: number; endOffset?: number | null; status: string }) {
  db.prepare(`INSERT INTO invokes (id, conversation_id, otter_id, status, started_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    input.id, conversationId, input.otterId ?? target, input.status,
    iso(input.startOffset), input.endOffset == null ? null : iso(input.endOffset),
  );
}

function insertDurableEntry(id: number, kind: string, content: string, byTaskId?: number) {
  durable.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, 1, ?, ?)")
    .run(id, id, JSON.stringify({ kind, byTaskId, model: [{ role: "user", content }] }));
}

function insertDurableTask(id: number, startedOffset: number, endedOffset: number, opts?: { status?: string; outcome?: string }) {
  durable.prepare("INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, 1, 'pi.generation', ?, 0, 0, ?)").run(
    id, opts?.status ?? "terminal",
    JSON.stringify({
      startedAt: ms(startedOffset), endedAt: ms(endedOffset),
      state: { outcome: { status: opts?.outcome ?? "completed" } },
    }),
  );
}

function insertDurableSubmission(id: number, promptEntryId: number, answerEntryId: number, status = "done") {
  durable.prepare("INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, 1, ?, ?, ?)")
    .run(id, `otter.test:${id}`, status, JSON.stringify({ entry: promptEntryId, type: "input", answer: answerEntryId }));
}

beforeEach(() => {
  db = createTestDb();
  durableDir = mkdtempSync(join(tmpdir(), "retire-durable-"));
  durable = new Database(join(durableDir, `${target}.sqlite`));
  for (const migration of SQLITE_MIGRATIONS) {
    for (const statement of migration.statements) durable.exec(statement);
  }
  store = new SqliteRoutineRetirement(db, durableDir);
  seq = 1;
  db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES (?,'t','active',?,?)")
    .run(conversationId, iso(-100), iso(-100));
  db.prepare("INSERT INTO otters(id,name,type,parent_otter_id,status,created_at) VALUES (?,?, 'big', NULL, 'active', ?)")
    .run(caller, caller, iso(-100));
  db.prepare("INSERT INTO otters(id,name,type,parent_otter_id,status,created_at) VALUES (?,?, 'small', ?, 'active', ?)")
    .run(target, target, caller, iso(-100));
  for (const id of [caller, target]) {
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status) VALUES (?,?,?,'active')")
      .run(`p-${id}`, conversationId, id);
  }
  db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?, 'active', ?)")
    .run(`gen-${target}`, target, iso(-100));
});

afterEach(() => {
  durable.close();
  db.close();
  rmSync(durableDir, { recursive: true, force: true });
});

it("存量单目标 steer：durable 急讯标记 + 完成生成任务 + 包含任务区间的终态宿主 invoke → 放行", () => {
  insertEntry({ id: "e-legacy-steer", entryType: "user", offsetSeconds: 15 });
  insertDurableEntry(101, "pi.user", `【急讯 msg:e-legacy-steer】来自 大獭：干活`, 201);
  insertDurableTask(201, 22, 25);
  insertInvoke({ id: "i-host-aborted", startOffset: 20, endOffset: 30, status: "aborted" });
  expect(store.inspect(scope).deliveryEntryId).toBe("e-legacy-steer");
});

it("存量 steer 兜底负例：任务未完成 / 任务失败时不放行", () => {
  insertEntry({ id: "e-legacy-running-task", entryType: "user", offsetSeconds: 15 });
  insertDurableEntry(111, "pi.user", `【急讯 msg:e-legacy-running-task】`, 211);
  insertDurableTask(211, 22, 25, { status: "running", outcome: "completed" });
  insertInvoke({ id: "i-host-1", startOffset: 20, endOffset: 30, status: "completed" });
  expect(() => store.inspect(scope)).toThrow(/e-legacy-running-task 未见精确终态/);

  insertEntry({ id: "e-legacy-failed-task", entryType: "user", offsetSeconds: 16 });
  insertDurableEntry(112, "pi.user", `【急讯 msg:e-legacy-failed-task】`, 212);
  insertDurableTask(212, 22, 25, { outcome: "failed" });
  expect(() => store.inspect(scope)).toThrow(/e-legacy-(running|failed)-task 未见精确终态/);
});

it("存量 steer 兜底负例：主库无包含任务完整区间的同目标终态 invoke 时不放行（部分重叠不算）", () => {
  insertEntry({ id: "e-legacy-partial-overlap", entryType: "user", offsetSeconds: 15 });
  insertDurableEntry(121, "pi.user", `【急讯 msg:e-legacy-partial-overlap】`, 221);
  insertDurableTask(221, 22, 25);
  insertInvoke({ id: "i-other-otter", otterId: caller, startOffset: 20, endOffset: 30, status: "completed" });
  insertInvoke({ id: "i-partial-host", otterId: target, startOffset: 23, endOffset: 30, status: "completed" });
  expect(() => store.inspect(scope)).toThrow(/e-legacy-partial-overlap 未见精确终态/);
});

describe("存量 yield 投递信封与历史未读注入兜底", () => {
  it("链上 live yield：durable 投递信封带本接收者标记 + done submission 回答任务终态 + holder 终态 → 放行", () => {
    insertEntry({ id: "e-legacy-live-yield", entryType: "yield", offsetSeconds: 15 });
    insertDurableEntry(301, "pi.user", `## 链式交棒（排队消化）\n交棒 ID：e-legacy-live-yield；来源：大獭；接收者：${target}。\n正文`);
    insertDurableEntry(302, "pi.assistant", "收到并执行", 401);
    insertDurableSubmission(300, 301, 302);
    insertDurableTask(401, 22, 25);
    insertInvoke({ id: "i-holder-completed", startOffset: 5, endOffset: 60, status: "completed" });
    expect(store.inspect(scope).deliveryEntryId).toBe("e-legacy-live-yield");
  });

  it("live yield 负例：交棒标记被引用但接收者不是本目标时不放行", () => {
    insertEntry({ id: "e-quoted-yield", entryType: "yield", offsetSeconds: 15 });
    insertDurableEntry(311, "pi.user", `讨论时引用：交棒 ID：e-quoted-yield；来源：大獭；接收者：someone-else。\n正文`, 411);
    insertDurableTask(411, 22, 25);
    insertInvoke({ id: "i-holder-2", startOffset: 5, endOffset: 60, status: "completed" });
    expect(() => store.inspect(scope)).toThrow(/e-quoted-yield 未见精确终态/);
  });

  it("历史未读携带 yield：只有 speech 正文进入对话历史 prompt 而无精确 yield ID 信封时仍 veto", () => {
    const speech = "这是一段足够长的正式派工说明文字，包含具体任务范围与验收标准，长度超过三十个字符以确保唯一匹配。";
    insertEntry({ id: "spk-body-1", entryType: "speak", offsetSeconds: 10, body: speech });
    insertEntry({ id: "e-yield-history", entryType: "yield", offsetSeconds: 15, metadata: { yieldSpeakEntryId: "spk-body-1" } });
    insertDurableEntry(501, "pi.user", `## 对话历史（你上次发言后的消息）\n[大獭]（历史 · 21/12 16:32）${speech}\n请继续处理`);
    insertDurableEntry(502, "pi.assistant", "已核验并处理", 601);
    insertDurableSubmission(500, 501, 502);
    insertDurableTask(601, 22, 25);
    insertInvoke({ id: "i-recovery-host", startOffset: 18, endOffset: 40, status: "completed" });
    expect(() => store.inspect(scope)).toThrow(/e-yield-history 未见精确终态/);
  });

  it("精确 yield 交棒标记变体【本次交棒 · <id>】且有完成生成任务与终态宿主 → 放行", () => {
    insertEntry({ id: "e-exact-yield-tag", entryType: "yield", offsetSeconds: 15 });
    insertDurableEntry(521, "pi.user", `【本次交棒 · e-exact-yield-tag】本次不支持关联回执。\n\n## 链式交棒\n任务正文`, 621);
    insertDurableTask(621, 22, 25);
    insertInvoke({ id: "i-exact-yield-host", startOffset: 18, endOffset: 40, status: "completed" });
    expect(store.inspect(scope).deliveryEntryId).toBe("e-exact-yield-tag");
  });

  it("历史未读携带 yield 负例：只有正文文本而无 done submission 时仍 veto", () => {
    const speech = "另一段足够长的正式派工说明文字，包含具体任务范围与验收标准，长度超过三十个字符以确保匹配。";
    insertEntry({ id: "spk-body-2", entryType: "speak", offsetSeconds: 10, body: speech });
    insertEntry({ id: "e-yield-nosub", entryType: "yield", offsetSeconds: 15, metadata: { yieldSpeakEntryId: "spk-body-2" } });
    insertDurableEntry(511, "pi.user", `## 对话历史（你上次发言后的消息）\n[大獭]（历史）${speech}`, 612);
    insertDurableTask(612, 22, 25);
    insertInvoke({ id: "i-recovery-host-2", startOffset: 18, endOffset: 40, status: "completed" });
    expect(() => store.inspect(scope)).toThrow(/e-yield-nosub 未见精确终态/);
  });
});
