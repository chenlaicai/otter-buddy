/**
 * D1/D2 归因回归：旧 speak 正文或 speak ID 不得替未来 yield 消账；仅入队的 followUp 不得随宿主终态消账。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { SQLITE_MIGRATIONS } from "@earendil-works/pi-durable/storage/sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { createTestDb } from "../../../helpers/db";

const conversationId = "retire-d123";
const caller = "caller";
const target = "target";
const scope = { otterId: target, callerOtterId: caller, conversationId };
const speechBody = "这是一段较早完成的正式发言正文，包含详细设计说明与验收结论，长度足够作为子串检索样本。";

let db: Database.Database;
let durable: Database.Database;
let durableDir: string;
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
  yieldTargets?: string[];
  metadata?: Record<string, unknown>;
  body?: string;
}) {
  db.prepare(`INSERT INTO entries (id, conversation_id, sequence_num, entry_type, yield_targets, status, metadata, body, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)`).run(
    input.id, conversationId, seq++, input.entryType, JSON.stringify(input.yieldTargets ?? [target]),
    input.metadata ? JSON.stringify(input.metadata) : null, input.body ?? null, iso(input.offsetSeconds), iso(input.offsetSeconds),
  );
}

function insertInvoke(input: { id: string; startOffset: number; endOffset: number; status: string; triggerEntryId?: string; metadata?: Record<string, unknown> }) {
  db.prepare(`INSERT INTO invokes (id, conversation_id, otter_id, status, trigger_entry_id, started_at, ended_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.id, conversationId, target, input.status, input.triggerEntryId ?? null,
    iso(input.startOffset), iso(input.endOffset), input.metadata ? JSON.stringify(input.metadata) : null,
  );
}

function insertDurablePromptWithTask(entryDbId: number, content: string, taskDbId: number, startOffset: number, endOffset: number) {
  durable.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, 1, ?, ?)")
    .run(entryDbId, entryDbId, JSON.stringify({ kind: "pi.user", model: [{ role: "user", content }] }));
  const answerId = entryDbId + 1000;
  durable.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, 1, ?, ?)")
    .run(answerId, answerId, JSON.stringify({ kind: "pi.assistant", byTaskId: taskDbId, model: [{ role: "assistant", content: "已处理" }] }));
  durable.prepare("INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, 1, ?, 'done', ?)")
    .run(entryDbId + 2000, `otter.test:${entryDbId}`, JSON.stringify({ entry: entryDbId, type: "input", answer: answerId }));
  durable.prepare("INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, 1, 'pi.generation', 'terminal', 0, 0, ?)")
    .run(taskDbId, JSON.stringify({ startedAt: ms(startOffset), endedAt: ms(endOffset), state: { outcome: { status: "completed" } } }));
}

function expectVetoAndNoDissolve(label: string) {
  const store = new SqliteRoutineRetirement(db, durableDir);
  expect(() => store.inspect(scope)).toThrow(new RegExp(`${label} 未见精确终态`));
  expect(() => store.commit(scope, {
    generation: "dummy", roomEpoch: null, roomKeys: [], deliveryEntryId: "", roomDeliveryKey: null, lastInvoke: "",
  }, iso(60))).toThrow(new RegExp(`${label} 未见精确终态`));
  const row = db.prepare("SELECT status FROM otters WHERE id=?").get(target) as { status: string };
  expect(row.status).toBe("active");
}

beforeEach(() => {
  db = createTestDb();
  durableDir = mkdtempSync(join(tmpdir(), "retire-d123-"));
  durable = new Database(join(durableDir, `${target}.sqlite`));
  for (const migration of SQLITE_MIGRATIONS) {
    for (const statement of migration.statements) durable.exec(statement);
  }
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

describe("D1 旧 speak 不能给后来指向它的未投递 yield 消账", () => {
  for (const withPriorYield of [true, false]) {
    for (const mode of ["durable-speech-history", "legacy-speak-id-manifest"] as const) {
      it(`${mode} 且${withPriorYield ? "有" : "无"}在先 yield-1：yield-2-pending 仍 veto 且 commit 不写 dissolved`, () => {
        insertEntry({ id: "spk-old", entryType: "speak", offsetSeconds: 10, yieldTargets: [], body: speechBody });
        if (withPriorYield) {
          insertEntry({ id: "yield-1", entryType: "yield", offsetSeconds: 12, metadata: { yieldSpeakEntryId: "spk-old" } });
          insertInvoke({ id: "i-yield-1-direct", startOffset: 13, endOffset: 14, status: "completed", triggerEntryId: "yield-1", metadata: { yieldEntryId: "yield-1" } });
        }
        insertInvoke({
          id: "i-reader", startOffset: 18, endOffset: 40, status: "completed",
          metadata: { deliveredEntryIds: [...(withPriorYield ? ["yield-1"] : []), "spk-old"] },
        });
        // 目标只把该 speak 当普通历史读过（任务发生在 +22~+25s），直到 +50s 才创建指向同一 speak 的新 yield
        insertDurablePromptWithTask(101, `## 对话历史（你上次发言后的消息）\n[发送者]（历史）${speechBody}`, 201, 22, 25);
        insertEntry({ id: "yield-2-pending", entryType: "yield", offsetSeconds: 50, metadata: { yieldSpeakEntryId: "spk-old" } });

        if (mode === "durable-speech-history") {
          expectVetoAndNoDissolve("yield-2-pending");
          return;
        }
        const sqlOnly = new SqliteRoutineRetirement(db);
        expect(() => sqlOnly.inspect(scope)).toThrow(/yield-2-pending 未见精确终态/);
        expect(() => sqlOnly.commit(scope, {
          generation: "dummy", roomEpoch: null, roomKeys: [], deliveryEntryId: "", roomDeliveryKey: null, lastInvoke: "",
        }, iso(60))).toThrow(/yield-2-pending 未见精确终态/);
      });
    }
  }
});

describe("D2 仅入队的 followUp 不能随宿主终态消账", () => {
  it("signalReceipts 为 followed_up 且宿主在消费前 aborted：inspect 与 commit 均 veto", () => {
    insertEntry({
      id: "queued-pending", entryType: "user", offsetSeconds: 15,
      metadata: { signalReceipts: { [target]: { action: "followed_up", consumedAt: iso(20) } } },
    });
    insertInvoke({ id: "i-abort-before-consume", startOffset: 5, endOffset: 21, status: "aborted" });
    expectVetoAndNoDissolve("queued-pending");
  });

  it("signalReceipts 标记为 queued 时同样不作为完成凭证，但同目标 steered 回执可放行", () => {
    insertEntry({
      id: "queued-receipt-pending", entryType: "user", offsetSeconds: 15,
      metadata: { signalReceipts: { [target]: { action: "queued", consumedAt: iso(20) } } },
    });
    insertInvoke({ id: "i-abort-2", startOffset: 5, endOffset: 21, status: "aborted" });
    expectVetoAndNoDissolve("queued-receipt-pending");

    insertEntry({
      id: "steered-confirmed", entryType: "user", offsetSeconds: 25,
      metadata: { signalReceipts: { [target]: { action: "steered", consumedAt: iso(30) } } },
    });
    insertInvoke({ id: "i-steered-host", startOffset: 25, endOffset: 35, status: "completed" });
    expect(() => new SqliteRoutineRetirement(db, durableDir).inspect(scope)).toThrow(/queued-receipt-pending/);
  });

  it("单目标 legacy signalMeta 为 followed_up 时同样不作为完成凭证", () => {
    insertEntry({
      id: "legacy-followup-pending", entryType: "user", offsetSeconds: 15,
      metadata: { signalMeta: JSON.stringify({ consumed: "followed_up", consumedAt: iso(20) }) },
    });
    insertInvoke({ id: "i-abort-legacy", startOffset: 5, endOffset: 21, status: "aborted" });
    expectVetoAndNoDissolve("legacy-followup-pending");
  });
});
