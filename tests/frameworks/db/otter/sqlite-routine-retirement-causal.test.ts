/**
 * 定向工作因果终态判定测试：区分显式因果凭证与「仅时间靠后/共享回执」的无关 invoke。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { createTestDb } from "../../../helpers/db";

const conversationId = "retire-causal";
const caller = "caller";
const targetA = "target-a";
const targetB = "target-b";
const scopeA = { otterId: targetA, callerOtterId: caller, conversationId };

let db: Database.Database;
let store: SqliteRoutineRetirement;
let seq = 1;

function iso(offsetSeconds: number): string {
  return new Date(Date.UTC(2026, 11, 24, 8, 0, 0) + offsetSeconds * 1000).toISOString();
}

function insertOtter(otterId: string) {
  db.prepare("INSERT INTO otters(id,name,type,parent_otter_id,status,created_at) VALUES (?,?, 'small', ?, 'active', ?)")
    .run(otterId, otterId, caller, iso(-100));
  db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status) VALUES (?,?,?,'active')")
    .run(`p-${otterId}`, conversationId, otterId);
  db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,'active',?)")
    .run(`gen-${otterId}`, otterId, iso(-100));
}

function insertEntry(input: {
  id: string;
  entryType: "user" | "yield" | "system" | "speak";
  offsetSeconds: number;
  targets?: string[];
  metadata?: Record<string, unknown>;
  invokeId?: string | null;
  body?: string;
}) {
  db.prepare(`INSERT INTO entries (id, conversation_id, sequence_num, entry_type, yield_targets, status, metadata, invoke_id, body, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)`).run(
    input.id, conversationId, seq++, input.entryType,
    JSON.stringify(input.targets ?? [targetA]),
    input.metadata ? JSON.stringify(input.metadata) : null,
    input.invokeId ?? null, input.body ?? "task body", iso(input.offsetSeconds), iso(input.offsetSeconds),
  );
}

function insertInvoke(input: {
  id: string;
  otterId?: string;
  startOffset: number;
  endOffset?: number | null;
  status: "running" | "completed" | "failed" | "aborted";
  triggerEntryId?: string | null;
  metadata?: Record<string, unknown>;
}) {
  db.prepare(`INSERT INTO invokes (id, conversation_id, otter_id, status, trigger_entry_id, started_at, ended_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.id, conversationId, input.otterId ?? targetA, input.status,
    input.triggerEntryId ?? null, iso(input.startOffset), input.endOffset == null ? null : iso(input.endOffset),
    input.metadata ? JSON.stringify(input.metadata) : null,
  );
}

beforeEach(() => {
  db = createTestDb();
  store = new SqliteRoutineRetirement(db);
  seq = 1;
  db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES (?,'t','active',?,?)")
    .run(conversationId, iso(-100), iso(-100));
  db.prepare("INSERT INTO otters(id,name,type,parent_otter_id,status,created_at) VALUES (?,?, 'big', NULL, 'active', ?)")
    .run(caller, caller, iso(-100));
  db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status) VALUES (?,?,?,'active')")
    .run(`p-${caller}`, conversationId, caller);
  insertOtter(targetA);
});

afterEach(() => {
  db.close();
});

it("S1 负例：无关后发 failed invoke 不关闭 pending-task，inspect 与 commit 均不写成 dissolved", () => {
  insertEntry({ id: "pending-task", entryType: "yield", offsetSeconds: 10 });
  insertEntry({ id: "separate-task", entryType: "user", offsetSeconds: 20 });
  insertInvoke({
    id: "i-unrelated-failed", startOffset: 21, endOffset: 22, status: "failed",
    triggerEntryId: "separate-task", metadata: { deliveredEntryIds: ["separate-task"] },
  });
  expect(() => store.inspect(scopeA)).toThrow(/pending-task 未见精确终态/);
  expect(() => store.commit(scopeA, {
    generation: "gen-target-a", roomEpoch: null, roomKeys: [],
    deliveryEntryId: "", roomDeliveryKey: null, lastInvoke: "",
  }, iso(23))).toThrow(/pending-task 未见精确终态/);
  const row = db.prepare("SELECT status FROM otters WHERE id=?").get(targetA) as { status: string };
  expect(row.status).toBe("active");
});

it("S1 变体：条目入库后起跑并终态的无关 invoke（即使无 triggerEntryId）也不关闭派工", () => {
  insertEntry({ id: "e-late-unrelated", entryType: "yield", offsetSeconds: 10 });
  insertInvoke({ id: "i-later-other", startOffset: 300, endOffset: 400, status: "completed", metadata: { traceId: "t-other" } });
  expect(() => store.inspect(scopeA)).toThrow(/e-late-unrelated 未见精确终态/);
});

it("deliveredEntryIds 只精确关闭清单内条目，不关闭同对话同目标未列入的条目", () => {
  insertEntry({ id: "e-in-manifest", entryType: "yield", offsetSeconds: 10 });
  insertEntry({ id: "e-not-in-manifest", entryType: "yield", offsetSeconds: 12 });
  insertInvoke({
    id: "i-manifest", startOffset: 20, endOffset: 30, status: "completed",
    triggerEntryId: "i-prior", metadata: { deliveredEntryIds: ["e-in-manifest"] },
  });
  expect(() => store.inspect(scopeA)).toThrow(/e-not-in-manifest 未见精确终态/);
});

it("deliveredEntryIds 不把 yieldSpeakEntryId 当 yield 凭证，只认 yield 自身 ID 且非数组不抛错", () => {
  insertEntry({ id: "spk-1", entryType: "speak", offsetSeconds: 0, targets: [], body: "history speech" });
  insertEntry({
    id: "e-yield-with-speech", entryType: "yield", offsetSeconds: 10,
    metadata: { yieldSpeakEntryId: "spk-1" },
  });
  insertInvoke({
    id: "i-carries-speech", startOffset: 20, endOffset: 30, status: "completed",
    metadata: { deliveredEntryIds: ["spk-1"] },
  });
  insertInvoke({
    id: "i-carries-bad-shape", startOffset: 25, endOffset: 35, status: "completed",
    metadata: { deliveredEntryIds: "bad-shape" },
  });
  expect(() => store.inspect(scopeA)).toThrow(/e-yield-with-speech 未见精确终态/);
  insertInvoke({
    id: "i-carries-yield-id", startOffset: 31, endOffset: 40, status: "completed",
    metadata: { deliveredEntryIds: ["e-yield-with-speech"] },
  });
  expect(store.inspect(scopeA).deliveryEntryId).toBe("e-yield-with-speech");
});

describe("S2 多目标 steer 归因", () => {
  it("S2 负例：共享 signalMeta 由 B 的 steer 写入时，A 的无关覆盖区间 invoke 不能为 A 消账", () => {
    insertOtter(targetB);
    const consumedAt = iso(20);
    insertEntry({
      id: "e-multi-target", entryType: "user", offsetSeconds: 15, targets: [targetA, targetB],
      metadata: { injectionMode: "steer", signalMeta: JSON.stringify({ consumed: "steered", consumedAt }) },
    });
    insertInvoke({
      id: "i-a-earlier-unrelated", otterId: targetA, startOffset: 5, endOffset: 40, status: "completed",
      metadata: { deliveredEntryIds: ["unrelated-other"] },
    });
    expect(() => store.inspect(scopeA)).toThrow(/e-multi-target 未见精确终态/);
  });

  it("signalReceipts 仅放行被记录目标，且优先按 holderInvokeId 精确绑定宿主", () => {
    insertOtter(targetB);
    insertEntry({
      id: "e-multi-receipt", entryType: "user", offsetSeconds: 15, targets: [targetA, targetB],
      metadata: {
        signalMeta: JSON.stringify({ consumed: "steered", consumedAt: iso(20) }),
        signalReceipts: { [targetA]: { action: "steered", consumedAt: iso(20), holderInvokeId: "i-a-holder" } },
      },
    });
    insertInvoke({ id: "i-a-other", otterId: targetA, startOffset: 5, endOffset: 40, status: "completed" });
    expect(() => store.inspect(scopeA)).toThrow(/e-multi-receipt 未见精确终态/);
    insertInvoke({ id: "i-a-holder", otterId: targetA, startOffset: 18, endOffset: 50, status: "aborted" });
    expect(store.inspect(scopeA).deliveryEntryId).toBe("e-multi-receipt");
    const scopeB = { otterId: targetB, callerOtterId: caller, conversationId };
    expect(() => store.inspect(scopeB)).toThrow(/e-multi-receipt 未见精确终态/);
  });

  it("signalReceipts 无 holderInvokeId 时按该目标回执 consumedAt 覆盖区间的终态宿主判定，运行中仍 veto", () => {
    insertEntry({
      id: "e-receipt-window", entryType: "user", offsetSeconds: 15,
      metadata: { signalReceipts: { [targetA]: { action: "steered", consumedAt: iso(20) } } },
    });
    insertInvoke({ id: "i-host-later", otterId: targetA, startOffset: 5, endOffset: 40, status: "completed" });
    expect(store.inspect(scopeA).deliveryEntryId).toBe("e-receipt-window");

    insertEntry({
      id: "e-receipt-live", entryType: "user", offsetSeconds: 16,
      metadata: { signalReceipts: { [targetA]: { action: "steered", consumedAt: iso(30) } } },
    });
    insertInvoke({ id: "i-host-live-2", otterId: targetA, startOffset: 25, status: "running" });
    expect(() => store.inspect(scopeA)).toThrow(/e-receipt-live|未结束/);
  });

  it("单目标 legacy signalMeta 回执只在覆盖 consumedAt 的终态宿主存在时放行", () => {
    insertEntry({
      id: "e-single-legacy", entryType: "user", offsetSeconds: 15,
      metadata: { signalMeta: JSON.stringify({ consumed: "steered", consumedAt: iso(20) }) },
    });
    insertInvoke({ id: "i-early-finished", otterId: targetA, startOffset: 1, endOffset: 10, status: "completed" });
    expect(() => store.inspect(scopeA)).toThrow(/e-single-legacy 未见精确终态/);
    insertInvoke({ id: "i-covering-host", otterId: targetA, startOffset: 5, endOffset: 40, status: "aborted" });
    expect(store.inspect(scopeA).deliveryEntryId).toBe("e-single-legacy");
  });
});

it("A1：signalMeta 为非 JSON 字符串时不抛 malformed JSON，而归因到具体条目未见精确终态", () => {
  insertEntry({
    id: "bad-inner", entryType: "user", offsetSeconds: 15,
    metadata: { signalMeta: "not JSON" },
  });
  insertInvoke({ id: "i-covering-candidate", startOffset: 5, endOffset: 40, status: "completed" });
  expect(() => store.inspect(scopeA)).toThrow(/bad-inner 未见精确终态/);
  expect(() => store.inspect(scopeA)).not.toThrow(/malformed JSON/);
});
