import { afterEach, describe, expect, it } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EmbeddingServiceImpl } from "../../../src/frameworks/embedding/embedding-service";
import { EmbedQueryError } from "../../../src/usecases/memory/embedding-gateway";
import { createTestLogger } from "../../helpers/logger";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const createdPaths: string[] = [];

function workerPath(name: string, body: string): string {
  const target = path.join(__dirname, name);
  fs.writeFileSync(target, body);
  createdPaths.push(target);
  return target;
}

function responsiveWorker(delayMs = 80): string {
  return workerPath(`query-backpressure-${delayMs}.mjs`, `
let sent = 0;
let active = 0;
let peak = 0;
process.send({ type: "ready", meta: { modelId: "test", modelRev: "1", dim: 4 } });
process.on("message", msg => {
  if (msg.type !== "embed" && msg.type !== "embed-batch") return;
  sent++;
  active++;
  peak = Math.max(peak, active);
  setTimeout(() => {
    active--;
    if (msg.type === "embed") process.send({ type: "result", id: msg.id, embedding: new Float32Array([0.1, 0.2]) });
    else process.send({ type: "batch-result", id: msg.id, embeddings: msg.texts.map(() => new Float32Array([0.1, 0.2])) });
    if (sent === 5) process.send({ type: "test-peak", peak });
  }, ${delayMs});
});
`);
}

function silentWorker(): string {
  return workerPath("query-backpressure-silent.mjs", `
process.send({ type: "ready", meta: { modelId: "test", modelRev: "1", dim: 4 } });
process.on("message", () => {});
`);
}

function controlledWorker(): string {
  return workerPath("query-backpressure-controlled.mjs", `
const pending = [];
process.send({ type: "ready", meta: { modelId: "test", modelRev: "1", dim: 4 } });
process.on("message", msg => {
  if (msg.type === "embed") pending.push(msg);
  if (msg.type === "release-one" && pending.length > 0) {
    const next = pending.shift();
    process.send({ type: "result", id: next.id, embedding: new Float32Array([0.1, 0.2]) });
  }
});
`);
}

async function createService(script: string, queryWaitEnabled: boolean, now?: () => number) {
  const factory = (): ChildProcess => fork(script, [], { execArgv: [], serialization: "advanced" });
  const service = new EmbeddingServiceImpl(factory(), createTestLogger(), factory, { lane: "live", queryWaitEnabled, now });
  for (let index = 0; index < 400 && !service.available; index++) await new Promise(resolve => setTimeout(resolve, 5));
  if (!service.available) throw new Error("mock worker did not become ready");
  return service;
}

function query(service: EmbeddingServiceImpl, text: string): Promise<Float32Array> {
  return service.embed(text, { requestKind: "query", queryWait: true });
}

afterEach(() => {
  while (createdPaths.length > 0) fs.unlinkSync(createdPaths.pop()!);
});

describe("有界查询短候位", () => {
  it("同拍五条查询在单槽串行下全部完成", async () => {
    const service = await createService(responsiveWorker(), true);
    try {
      const results = await Promise.all(Array.from({ length: 5 }, (_, index) => query(service, `query-${index}`)));
      expect(results).toHaveLength(5);
      expect(service.stats.inFlight).toBe(0);
      expect(service.stats.pendingWaiters).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it("off 保持原忙即降级；on→off 新实例不残留候位", async () => {
    const service = await createService(responsiveWorker(), false);
    try {
      const results = await Promise.allSettled(Array.from({ length: 5 }, (_, index) => query(service, `off-${index}`)));
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter(result => result.status === "rejected")).toHaveLength(4);
      expect(service.stats.pendingWaiters).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it("63 路溢出最多候位四条，超额同轮拒绝且截止后清空 caller", async () => {
    const service = await createService(silentWorker(), true);
    try {
      const calls = [query(service, "holder")];
      for (let index = 0; index < 63; index++) calls.push(query(service, `overflow-${index}`));
      const settled = calls.map(call => call.then(
        () => "fulfilled" as const,
        (error: unknown) => (error instanceof EmbedQueryError ? error.reason : "other"),
      ));
      await new Promise(resolve => setTimeout(resolve, 30));
      const early = await Promise.all(settled.map(async result => Promise.race([
        result,
        Promise.resolve("pending" as const),
      ])));
      expect(early.filter(result => result === "queue_full")).toHaveLength(59);
      expect(service.stats.pendingWaiters).toBe(4);
      expect(service.stats.inFlight).toBe(1);
      const final = await Promise.all(settled);
      expect(final.filter(result => result === "wait_timeout" || result === "send_timeout")).toHaveLength(5);
      expect(service.stats.pendingWaiters).toBe(0);
      expect(service.stats.inFlight).toBe(1);
    } finally {
      service.dispose();
    }
  });

  it("过期清理重入不得把仍有效的后续查询误拒", async () => {
    let now = 0;
    const service = await createService(controlledWorker(), true, () => now);
    const worker = (service as unknown as { worker: ChildProcess }).worker;
    try {
      const outcomes = [query(service, "holder"), query(service, "expires-at-650")].map(call => call.then(
        () => "ok" as const,
        (error: unknown) => error instanceof EmbedQueryError ? error.reason : "other",
      ));
      now = 500;
      outcomes.push(...[query(service, "valid-1"), query(service, "valid-2")].map(call => call.then(
        () => "ok" as const,
        (error: unknown) => error instanceof EmbedQueryError ? error.reason : "other",
      )));
      now = 650;
      worker.send({ type: "release-one" });
      expect(await outcomes[0]).toBe("send_timeout");
      expect(service.stats.inFlight).toBe(1);
      expect(service.stats.pendingWaiters).toBe(1);
      now = 700;
      worker.send({ type: "release-one" });
      expect(await outcomes[2]).toBe("ok");
      now = 750;
      worker.send({ type: "release-one" });
      expect(await outcomes[3]).toBe("ok");
      expect(await outcomes[1]).toBe("wait_timeout");
    } finally {
      service.dispose();
    }
  });

  it("忙槽只允许有冻结估算的 xs 查询，其他长度快速降级但空闲可执行", async () => {
    const service = await createService(responsiveWorker(60), true);
    try {
      const first = query(service, "short-holder");
      const longQuery = () => query(service, "x".repeat(65));
      await expect(longQuery()).rejects.toMatchObject({ reason: "unknown_holder" });
      await first;
      await expect(longQuery()).resolves.toBeInstanceOf(Float32Array);
    } finally {
      service.dispose();
    }
  });

  it("未知 live 长写不占候位也不挂 ready waiter", async () => {
    const service = await createService(silentWorker(), true);
    try {
      const write = service.embed("long live write").catch(() => "write settled");
      await expect(query(service, "query behind unknown write")).rejects.toMatchObject({ reason: "unknown_holder" });
      expect(service.stats.pendingWaiters).toBe(0);
      expect(service.stats.inFlight).toBe(1);
      service.dispose();
      expect(await write).toBe("write settled");
    } finally {
      service.dispose();
    }
  });

  it("查询候位中插入一个写请求后，下一可用槽回到查询", async () => {
    const service = await createService(responsiveWorker(60), true);
    try {
      const order: string[] = [];
      const first = query(service, "query-first").then(() => { order.push("query-first"); });
      const queuedQuery = query(service, "query-next").then(() => { order.push("query-next"); });
      const queuedWrite = service.embed("write-middle", { waitSlot: true }).then(() => { order.push("write-middle"); });
      await Promise.all([first, queuedQuery, queuedWrite]);
      expect(order).toEqual(["query-first", "write-middle", "query-next"]);
      expect(service.stats.pendingWaiters).toBe(0);
    } finally {
      service.dispose();
    }
  });
  it("双方持续可发时写→查询轮转，永远写优先的变异不能通过", async () => {
    const service = await createService(responsiveWorker(40), true);
    try {
      const order: string[] = [];
      const record = (name: string, call: Promise<Float32Array>) => call.then(() => { order.push(name); });
      await Promise.all([
        record("query-0", query(service, "query-0")),
        record("query-1", query(service, "query-1")),
        record("query-2", query(service, "query-2")),
        record("write-1", service.embed("write-1", { waitSlot: true })),
        record("write-2", service.embed("write-2", { waitSlot: true })),
      ]);
      expect(order).toEqual(["query-0", "write-1", "query-1", "write-2", "query-2"]);
    } finally {
      service.dispose();
    }
  });

  it("混合短查与实时写均一次完成，不新增在飞或遗留 waiter", async () => {
    const service = await createService(responsiveWorker(50), true);
    const worker = (service as unknown as { worker: ChildProcess }).worker;
    let workerPeak = 0;
    worker.on("message", (message: { type?: string; peak?: number }) => {
      if (message.type === "test-peak") workerPeak = message.peak ?? 0;
    });
    try {
      const calls: Array<Promise<Float32Array>> = [
        query(service, "mixed-query-1"),
        query(service, "mixed-query-2"),
        service.embed("mixed-write-1", { waitSlot: true, priority: 0 }),
        service.embed("mixed-write-2", { waitSlot: true, priority: 0 }),
        service.embed("mixed-write-3", { waitSlot: true, priority: 0 }),
      ];
      const results = await Promise.all(calls);
      expect(results).toHaveLength(5);
      expect(results.every(result => result instanceof Float32Array)).toBe(true);
      expect(service.stats.inFlight).toBe(0);
      expect(service.stats.pendingWaiters).toBe(0);
      // test-peak 与最后一条 result 同拍从 worker 发出，IPC 分 chunk 投递时
      // 可能晚于 result 到达父进程——固定 setTimeout(0) 让步不可靠（竞态只假失败），
      // 改为条件等待：轮询至 test-peak 到达，墙钟预算 1000ms 兜底后仍走原断言
      //（test-peak 真不到达 = 真回归，照常失败）。
      const peakDeadline = Date.now() + 1000;
      while (workerPeak === 0 && Date.now() < peakDeadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(workerPeak).toBe(1);
    } finally {
      service.dispose();
    }
  });
});
