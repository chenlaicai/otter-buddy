import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { SqliteHealingEventRepository } from "@frameworks/db/healing/sqlite-healing-event-repository";
import { EmbeddingQueryObservabilityImpl } from "@frameworks/embedding/embedding-query-observability";

const tempFiles: string[] = [];

vi.setConfig({ testTimeout: 20_000 });

function fileDb() {
  const target = path.join(os.tmpdir(), `embedding-query-alert-${process.pid}-${Date.now()}-${Math.random()}.db`);
  tempFiles.push(target);
  return createTestDb(target);
}

async function advance(now: { value: number }, ms: number) {
  now.value += ms;
  await vi.advanceTimersByTimeAsync(ms);
}

afterEach(() => {
  vi.useRealTimers();
  while (tempFiles.length > 0) {
    const target = tempFiles.pop()!;
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${target}${suffix}`, { force: true });
  }
});

describe("告警真实 SQLite 有界落账", () => {
  it("64 次容量失败只聚合一条 medium，原始计数不丢且写出不在记录调用栈", async () => {
    vi.useFakeTimers();
    const db = fileDb();
    const repo = new SqliteHealingEventRepository(db);
    const now = { value: 0 };
    const stacks: string[] = [];
    const observability = new EmbeddingQueryObservabilityImpl(createTestLogger(), {
      now: () => now.value,
      wallNow: () => new Date("2026-12-17T06:30:00Z"),
      idFactory: () => "capacity-event",
    });
    observability.setAlertSink(async alert => {
      stacks.push(new Error().stack ?? "");
      await repo.create({
        id: alert.id, messageId: "", conversationId: "", otterId: "",
        errorType: "tool_failure", severity: "medium",
        description: "capacity", suggestion: "inspect",
        context: { family: alert.family, count: alert.count, hour: alert.hour },
        status: "open", resolution: null, createdAt: new Date().toISOString(), resolvedAt: null,
      });
    });
    try {
      for (let index = 0; index < 64; index++) observability.recordEmbedFailed("queue_full");
      expect(await repo.findOpen(10)).toHaveLength(0);
      await advance(now, 250);
      const events = await repo.findOpen(10);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ severity: "medium", errorType: "tool_failure", context: { family: "embedding_query_degraded", count: 3 } });
      expect(observability.snapshot().failedByReason.queue_full).toBe(64);
      expect(stacks[0]).not.toContain("recordEmbedFailed");
      expect(observability.snapshot().alertWriteDurationsMs[0]).toBeLessThanOrEqual(20);
    } finally {
      observability.dispose();
      db.close();
    }
  });

  it("第二连接持锁实测超过 20ms，否决生产同连接自动落账", { timeout: 20_000 }, async () => {
    const db = fileDb();
    const competitor = new Database(db.name);
    const repo = new SqliteHealingEventRepository(db);
    try {
      competitor.prepare("BEGIN IMMEDIATE").run();
      const startedAt = performance.now();
      await expect(repo.create({
        id: "locked-event", messageId: "", conversationId: "", otterId: "",
        errorType: "tool_failure", severity: "medium",
        description: "fault", suggestion: "inspect", context: { family: "embedding_query_degraded" },
        status: "open", resolution: null, createdAt: new Date().toISOString(), resolvedAt: null,
      })).rejects.toThrow(/locked/);
      const durationMs = performance.now() - startedAt;
      expect(durationMs).toBeGreaterThan(20);
      expect(await repo.findOpen(10)).toHaveLength(0);
    } finally {
      competitor.prepare("ROLLBACK").run();
      competitor.close();
      db.close();
    }
  });
});
