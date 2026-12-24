/**
 * SqliteRoutineRetirement 定向工作精确终态判定单测。
 * 覆盖：无 invoke 保留、直接触发终态放行、带显式投递清单的合并 hop/恢复 invoke 覆盖、单目标 steer 宿主终态覆盖，以及宿主仍在运行时的拦截。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { createTestDb } from "../../../helpers/db";

const conversationId = "retire-directed";
const caller = "caller";
const target = "target";
const scope = { otterId: target, callerOtterId: caller, conversationId };

let db: Database.Database;
let store: SqliteRoutineRetirement;
let seq = 1;

function iso(offsetSeconds: number): string {
  return new Date(Date.UTC(2026, 11, 24, 8, 0, 0) + offsetSeconds * 1000).toISOString();
}

function insertEntry(input: {
  id: string;
  entryType: "user" | "yield" | "system";
  offsetSeconds: number;
  targets?: string[];
  metadata?: Record<string, unknown>;
  invokeId?: string | null;
}) {
  db.prepare(`INSERT INTO entries (id, conversation_id, sequence_num, entry_type, yield_targets, status, metadata, invoke_id, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)`).run(
    input.id, conversationId, seq++, input.entryType,
    JSON.stringify(input.targets ?? [target]),
    input.metadata ? JSON.stringify(input.metadata) : null,
    input.invokeId ?? null, iso(input.offsetSeconds), iso(input.offsetSeconds),
  );
}

function insertInvoke(input: {
  id: string;
  startOffset: number;
  endOffset?: number | null;
  status: "running" | "completed" | "failed" | "aborted";
  triggerEntryId?: string | null;
  metadata?: Record<string, unknown>;
}) {
  db.prepare(`INSERT INTO invokes (id, conversation_id, otter_id, status, trigger_entry_id, started_at, ended_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.id, conversationId, target, input.status,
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
  for (const id of [caller, target]) {
    db.prepare("INSERT INTO otters(id,name,type,parent_otter_id,status,created_at) VALUES (?,?,?,?,'active',?)")
      .run(id, id, id === caller ? "big" : "small", id === caller ? null : caller, iso(-100));
    db.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status) VALUES (?,?,?,'active')")
      .run(`p-${id}`, conversationId, id);
    db.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES (?,?,'active',?)")
      .run(`gen-${id}`, id, iso(-100));
  }
});

afterEach(() => {
  db.close();
});

describe("定向工作精确终态判定", () => {
  it("已提交定向条目但从未有任何 invoke 处理时仍保留小獭", () => {
    insertEntry({ id: "e-undelivered", entryType: "yield", offsetSeconds: 10 });
    expect(() => store.inspect(scope)).toThrow(/未见精确终态/);
  });

  it("直接以条目触发且已到终态的 invoke 放行退场", () => {
    insertEntry({ id: "e-direct", entryType: "yield", offsetSeconds: 10 });
    insertInvoke({ id: "i-direct", startOffset: 11, endOffset: 20, status: "completed", triggerEntryId: "e-direct" });
    expect(store.inspect(scope).deliveryEntryId).toBe("e-direct");
  });

  it("合并 hop：后续派工触发的终态 invoke 在 deliveredEntryIds 中显式携带先前条目时同时覆盖先前条目", () => {
    insertEntry({ id: "e-first", entryType: "yield", offsetSeconds: 10 });
    insertEntry({ id: "e-second", entryType: "yield", offsetSeconds: 15 });
    insertInvoke({
      id: "i-coalesced", startOffset: 20, endOffset: 30, status: "completed", triggerEntryId: "e-second",
      metadata: { yieldEntryId: "e-second", deliveredEntryIds: ["e-first", "e-second"] },
    });
    expect(store.inspect(scope).deliveryEntryId).toBe("e-second");
  });

  it("串行队列跨重启恢复：恢复 invoke 显式携带 deliveredEntryIds 时覆盖队列条目", () => {
    insertEntry({ id: "e-queued", entryType: "yield", offsetSeconds: 10 });
    insertInvoke({
      id: "i-recovery", startOffset: 300, endOffset: 400, status: "completed", triggerEntryId: "i-prior-ancestor",
      metadata: { traceId: "t-recovery", deliveredEntryIds: ["e-queued"] },
    });
    expect(store.inspect(scope).deliveryEntryId).toBe("e-queued");
  });

  it("覆盖条目已起跑的新 invoke 仍在 running 时继续拦截", () => {
    insertEntry({ id: "e-inflight", entryType: "yield", offsetSeconds: 10 });
    insertInvoke({ id: "i-running", startOffset: 20, status: "running", triggerEntryId: "e-inflight" });
    expect(() => store.inspect(scope)).toThrow(/未结束|未见精确终态/);
  });

  it("steer 注入被打断宿主的场景：覆盖 consumedAt 的终态宿主 invoke 视为已消费完成", () => {
    const consumedAt = iso(20);
    insertEntry({
      id: "e-steer", entryType: "user", offsetSeconds: 15,
      metadata: { injectionMode: "steer", signalMeta: JSON.stringify({ consumed: "steered", consumedAt }) },
    });
    insertInvoke({ id: "i-host", startOffset: 5, endOffset: 40, status: "aborted" });
    expect(store.inspect(scope).deliveryEntryId).toBe("e-steer");
  });

  it("steer 宿主仍在运行且 consumedAt 落在其运行区间内时不放行", () => {
    const consumedAt = iso(20);
    insertEntry({
      id: "e-steer-live", entryType: "user", offsetSeconds: 15,
      metadata: { injectionMode: "steer", signalMeta: JSON.stringify({ consumed: "steered", consumedAt }) },
    });
    insertInvoke({ id: "i-host-live", startOffset: 5, status: "running" });
    expect(() => store.inspect(scope)).toThrow(/保留小獭/);
  });
});
