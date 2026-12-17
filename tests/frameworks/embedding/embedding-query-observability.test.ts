import { afterEach, describe, expect, it, vi } from "vitest";
import { EmbeddingQueryObservabilityImpl } from "../../../src/frameworks/embedding/embedding-query-observability";
import { replayEmbeddingQueryWait } from "../../../src/frameworks/embedding/embedding-query-replay";
import { createTestLogger } from "../../helpers/logger";

function setup(options: { recordCapacity?: number } = {}) {
  let now = 0;
  const ids = ["alert-1", "alert-2", "alert-3", "alert-4"];
  const observability = new EmbeddingQueryObservabilityImpl(createTestLogger(), {
    now: () => now,
    wallNow: () => new Date("2026-12-17T06:30:00Z"),
    idFactory: () => ids.shift() ?? "alert-extra",
    ...options,
  });
  return { observability, advance: (ms: number) => { now += ms; } };
}

function begin(observability: EmbeddingQueryObservabilityImpl): string {
  return observability.beginQuery({ source: "search_memory", lengthBucket: "xs", languageBucket: "latin" });
}

describe("查询脱敏观测独立真值", () => {
  it("按启动实例、代际与请求 id 关联 holder，失终态保守记 unknown", () => {
    const { observability, advance } = setup();
    const queries = Array.from({ length: 5 }, () => begin(observability));
    const holders = [
      { key: "boot:1:7", category: "query" as const, collision: 20, settled: 100 },
      { key: "boot:1:8", category: "live_single" as const, collision: 220, settled: 600 },
      { key: "boot:1:9", category: "live_batch" as const, collision: 700, settled: 900 },
    ];
    for (const [index, holder] of holders.entries()) {
      advance(holder.collision - (index === 0 ? 0 : holders[index - 1].collision));
      observability.recordHolder(queries[index], {
        key: holder.key, category: holder.category, elapsedMs: holder.collision,
        abandoned: false, writeQueueDepth: 0, writePriorityBucket: "none",
      });
      observability.recordTerminal(queries[index], "queue_full");
    }
    advance(20);
    observability.recordHolder(queries[3], {
      key: "boot:2:7", category: "query", elapsedMs: 10,
      abandoned: false, writeQueueDepth: 0, writePriorityBucket: "none",
    });
    observability.recordTerminal(queries[3], "generation_changed");
    observability.recordHolder(queries[4], {
      key: "boot:2:8", category: "unknown", elapsedMs: 0,
      abandoned: false, writeQueueDepth: 0, writePriorityBucket: "none",
    });
    observability.recordTerminal(queries[4], "unknown_holder");

    for (const holder of holders) observability.recordHolderSettled(holder.key, holder.settled);
    const snapshot = observability.snapshot();
    expect(snapshot.entered).toBe(5);
    expect(snapshot.completed).toBe(5);
    expect(snapshot.correlationClosed).toBe(3);
    expect(snapshot.correlationUnknown).toBe(2);
    expect(snapshot.records.slice(0, 3).map(record => record.holder?.remainingMs)).toEqual([80, 380, 200]);
    expect(snapshot.records[3].holderCorrelation).toBe("pending");
    expect(snapshot.records[3].holder?.remainingMs).toBeUndefined();
    expect(JSON.stringify(snapshot)).not.toContain("secret query canary");
    expect(JSON.stringify(snapshot)).not.toContain("conversationId");
    const replay = replayEmbeddingQueryWait(snapshot, { deadlineMs: 350, serviceMs: 50, schedulingMarginMs: 10 });
    expect(replay).toMatchObject({ entered: 5, recoverable: 2, unrecoverable: 1, unknown: 2, lowerBound: 2 / 5, upperBound: 4 / 5 });
    const withQueue = replayEmbeddingQueryWait(snapshot, {
      deadlineMs: 350, serviceMs: 50, schedulingMarginMs: 10,
      queueAheadMs: queryId => queryId === snapshot.records[2].queryId ? 100 : 0,
    });
    expect(withQueue.recoverable).toBe(1);
  });

  it("逐次缓冲溢出暴露 dropped，入口分母不缩水", () => {
    const { observability } = setup({ recordCapacity: 2 });
    for (let index = 0; index < 5; index++) {
      const id = begin(observability);
      observability.recordTerminal(id, "queue_full");
    }
    const snapshot = observability.snapshot();
    expect(snapshot.entered).toBe(5);
    expect(snapshot.records).toHaveLength(2);
    expect(snapshot.dropped).toBe(3);
  });
});

describe("查询降级告警聚合", () => {
  afterEach(() => vi.useRealTimers());

  it("容量第三次才写一条 medium 候选，后续失败只增原始计数", async () => {
    vi.useFakeTimers();
    const { observability, advance } = setup();
    const writes: string[] = [];
    observability.setAlertSink(async alert => { writes.push(alert.id); });
    for (let index = 0; index < 64; index++) observability.recordEmbedFailed("queue_full");
    await advance(249);
    await vi.advanceTimersByTimeAsync(249);
    expect(writes).toHaveLength(0);
    await advance(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toEqual(["alert-1"]);
    expect(observability.snapshot().failedByReason.queue_full).toBe(64);
    observability.dispose();
  });

  it("故障首发可见；同快照失败最多重试一次且不放大事件", async () => {
    vi.useFakeTimers();
    const { observability, advance } = setup();
    const attempts: string[] = [];
    observability.setAlertSink(async alert => {
      attempts.push(alert.id);
      if (attempts.length === 1) throw new Error("locked");
    });
    observability.recordEmbedFailed("model_ipc");
    await advance(250);
    await vi.advanceTimersByTimeAsync(250);
    expect(attempts).toEqual(["alert-1"]);
    await advance(999);
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toHaveLength(1);
    await advance(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toEqual(["alert-1", "alert-1"]);
    expect(observability.snapshot().alertWriteFailures).toBe(1);
    observability.dispose();
  });

  it("无落账 sink 时仍按容量/故障分级输出 medium 结构化告警，熔断不重复", () => {
    const logs: Array<Record<string, unknown>> = [];
    const logger = {
      info: () => {}, debug: () => {}, error: () => {},
      warn: (_message: string, context?: Record<string, unknown>) => { if (context) logs.push(context); },
      child: () => logger,
    };
    const observability = new EmbeddingQueryObservabilityImpl(logger, {
      wallNow: () => new Date("2026-12-17T06:30:00Z"),
    });
    for (let index = 0; index < 3; index++) observability.recordEmbedFailed("queue_full");
    observability.recordEmbedFailed("model_ipc");
    observability.recordEmbedFailed("model_ipc", { circuitOpen: true });
    const alerts = logs.filter(context => context.action === "embedding_query_alert");
    expect(alerts.map(alert => alert.reasonGroup)).toEqual(["capacity", "fault"]);
    expect(alerts.every(alert => alert.severity === "medium")).toBe(true);
    expect(observability.snapshot().failedByReason.model_ipc).toBe(2);
    observability.dispose();
  });

  it("纯日志桶跨两小时退役，不耗尽情告警快照槽", () => {
    let wallNow = new Date("2026-12-17T06:30:00Z");
    const observability = new EmbeddingQueryObservabilityImpl(createTestLogger(), { wallNow: () => wallNow });
    for (let index = 0; index < 3; index++) observability.recordEmbedFailed("queue_full");
    wallNow = new Date("2026-12-17T08:30:00Z");
    for (let index = 0; index < 3; index++) observability.recordEmbedFailed("queue_full");
    wallNow = new Date("2026-12-17T10:30:00Z");
    for (let index = 0; index < 3; index++) observability.recordEmbedFailed("queue_full");
    expect(observability.snapshot().alertDropped).toBe(0);
    expect(observability.snapshot().failedByReason.queue_full).toBe(9);
    observability.dispose();
  });
});
