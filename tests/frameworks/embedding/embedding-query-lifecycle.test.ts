import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { EmbeddingServiceImpl } from "../../../src/frameworks/embedding/embedding-service";
import { EmbeddingQueryObservabilityImpl } from "../../../src/frameworks/embedding/embedding-query-observability";
import { createTestLogger } from "../../helpers/logger";

function fixture() {
  let now = 0;
  const sent: Array<{ type: string; id: number }> = [];
  const worker = new EventEmitter() as EventEmitter & {
    send: (message: { type: string; id: number }) => boolean;
    kill: () => boolean;
  };
  worker.send = message => { sent.push(message); return true; };
  worker.kill = () => true;
  const logger = createTestLogger();
  const observability = new EmbeddingQueryObservabilityImpl(logger, { now: () => now });
  const service = new EmbeddingServiceImpl(worker as unknown as ChildProcess, logger, undefined, {
    lane: "live", queryWaitEnabled: true, queryObservability: observability, now: () => now,
  });
  worker.emit("message", { type: "ready", meta: { modelId: "test", modelRev: "1", dim: 2 } });
  const query = () => service.embed("query", { requestKind: "query", queryWait: true });
  return { service, worker, sent, query, observability, setNow: (value: number) => { now = value; } };
}

afterEach(() => {
  vi.useRealTimers();
  EmbeddingServiceImpl.setTestWatchdogOverride(null);
});

describe("查询绝对截止与真实槽生命周期", () => {
  it("timer 先到期时 caller 失败但槽仍保留，迟到结果才释放", async () => {
    vi.useFakeTimers();
    const { service, worker, sent, query, setNow } = fixture();
    try {
      const pending = query();
      const rejection = expect(pending).rejects.toMatchObject({ reason: "send_timeout" });
      setNow(650);
      await vi.advanceTimersByTimeAsync(650);
      await rejection;
      expect(service.stats.inFlight).toBe(1);
      worker.emit("message", { type: "result", id: sent[0].id, embedding: new Float32Array([0.1, 0.2]) });
      expect(service.stats.inFlight).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it("reply 在 now=deadline 先到时也按到期，不交付迟到向量", async () => {
    vi.useFakeTimers();
    const { service, worker, sent, query, setNow, observability } = fixture();
    try {
      const pending = query();
      setNow(650);
      worker.emit("message", { type: "result", id: sent[0].id, embedding: new Float32Array([0.1, 0.2]) });
      await expect(pending).rejects.toMatchObject({ reason: "send_timeout" });
      expect(observability.snapshot().succeeded).toBe(0);
      expect(observability.snapshot().failed).toBe(1);
      expect(service.stats.inFlight).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it("reply 在截止前完成则正常结算且清理 timer", async () => {
    vi.useFakeTimers();
    const { service, worker, sent, query, setNow } = fixture();
    try {
      const pending = query();
      setNow(649);
      worker.emit("message", { type: "result", id: sent[0].id, embedding: new Float32Array([0.1, 0.2]) });
      await expect(pending).resolves.toBeInstanceOf(Float32Array);
      expect(service.stats.inFlight).toBe(0);
      expect(service.stats.pendingWaiters).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(service.stats.pendingWaiters).toBe(0);
    } finally {
      service.dispose();
    }
  });
  it("旧 worker 确认 exit 前不创建新代，恢复后不残留旧候位", async () => {
    vi.useFakeTimers();
    const workers: Array<EventEmitter & { send: () => boolean; kill: () => boolean; exitCode: number | null; signalCode: string | null }> = [];
    const factory = () => {
      const worker = new EventEmitter() as EventEmitter & {
        send: () => boolean;
        kill: () => boolean;
        exitCode: number | null;
        signalCode: string | null;
      };
      worker.exitCode = null;
      worker.signalCode = null;
      worker.send = () => true;
      worker.kill = () => {
        setTimeout(() => worker.emit("exit", null, "SIGKILL"), 100);
        return true;
      };
      workers.push(worker);
      queueMicrotask(() => worker.emit("message", { type: "ready", meta: { modelId: "test", modelRev: "1", dim: 2 } }));
      return worker as unknown as ChildProcess;
    };
    const service = new EmbeddingServiceImpl(factory(), createTestLogger(), factory, {
      lane: "live", queryWaitEnabled: true, now: () => 0,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const pending = service.embed("query", { requestKind: "query", queryWait: true });
      const rejection = expect(pending).rejects.toMatchObject({ reason: "send_timeout" });
      EmbeddingServiceImpl.setTestWatchdogOverride(1);
      await vi.advanceTimersByTimeAsync(1_001);
      await rejection;
      expect(workers).toHaveLength(1);
      expect(service.available).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(workers).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(service.available).toBe(true);
      expect(service.stats.pendingWaiters).toBe(0);
    } finally {
      service.dispose();
    }
  });
});
