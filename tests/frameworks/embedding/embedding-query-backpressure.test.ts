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

async function createService(script: string, queryWaitEnabled: boolean) {
  const factory = (): ChildProcess => fork(script, [], { execArgv: [], serialization: "advanced" });
  const service = new EmbeddingServiceImpl(factory(), createTestLogger(), factory, { lane: "live", queryWaitEnabled });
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
  it("混合短查与实时写均一次完成，不新增在飞或遗留 waiter", async () => {
    const service = await createService(responsiveWorker(50), true);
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
    } finally {
      service.dispose();
    }
  });
});
