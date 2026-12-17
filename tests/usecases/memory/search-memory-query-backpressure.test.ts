import { afterEach, describe, expect, it } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { SqliteMemoryRepository } from "@frameworks/db/memory/sqlite-memory-repository";
import { EmbeddingServiceImpl } from "@frameworks/embedding/embedding-service";
import { EmbeddingQueryObservabilityImpl } from "@frameworks/embedding/embedding-query-observability";
import { SearchMemory } from "@usecases/memory/search-memory";
import { StoreMemory } from "@usecases/memory/store-memory";
import { SearchEngine } from "@usecases/memory/search-engine";
import { hashEntryProjectionContent } from "@usecases/memory/entry-projection-policy";
import type { MemoryEntry } from "@entities/memory/memory-entry";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mockPath = path.join(__dirname, "search-memory-five-way-worker.mjs");
const NOW = new Date().toISOString();

afterEach(() => {
  if (fs.existsSync(mockPath)) fs.unlinkSync(mockPath);
});

describe("SearchMemory 五路真实向量检索", () => {
  it("StoreMemory 写全链路对账：on 实际落 vec 且无新增 retry，off 保留既有 retry 兜底", async () => {
    for (const queryWaitEnabled of [false, true]) {
      fs.writeFileSync(mockPath, `
process.send({ type: "ready", meta: { modelId: "test", modelRev: "1", dim: 1024 } });
process.on("message", msg => {
  if (msg.type !== "embed") return;
  setTimeout(() => process.send({ type: "result", id: msg.id, embedding: new Float32Array(1024).fill(0.25) }), 40);
});
`);
      const factory = (): ChildProcess => fork(mockPath, [], { execArgv: [], serialization: "advanced" });
      const logger = createTestLogger();
      const service = new EmbeddingServiceImpl(factory(), logger, factory, { lane: "live", queryWaitEnabled });
      const db = createTestDb();
      try {
        for (let index = 0; index < 400 && !service.available; index++) await new Promise(resolve => setTimeout(resolve, 5));
        const repo = new SqliteMemoryRepository(db);
        db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('conv-1', 'test', 'active', ?, ?)").run(NOW, NOW);
        const store = new StoreMemory(repo, repo, service, logger);
        const search = new SearchMemory(repo, repo, service, new SearchEngine({
          rrfK: 60, alpha: 0.4, vecSimilarityThreshold: 0.3, bothBoost: 1.2,
          currentConversationBoost: 1.5, weightHalfLifeDays: 7,
          weightHalfLifeDaysDocument: 90, userFlagMultiplier: 2, frequencyBoostFactor: 0.1,
        }), logger);
        // 写入用 fact：main 侧 message 已按 memory-vector-policy 策略不向量化，
        // 本测试目标是写端 live lane 候位对账语义，须用仍走向量化的类型。
        const writes = Array.from({ length: 12 }, (_, index) => store.execute({
          layer: "working", contentType: "fact", sourceId: `write-${queryWaitEnabled}-${index}`,
          sourceTable: "facts", conversationId: "conv-1", granularity: "fine",
          content: `写入竞争回归 ${index} 内容长度足够`,
        }));
        const queries = Array.from({ length: 12 }, (_, index) => search.search({
          query: `query-${index}`, limit: 3,
        }));
        await Promise.all([...writes, ...queries]);
        for (let attempt = 0; attempt < 500; attempt++) {
          const vec = db.prepare("SELECT COUNT(*) AS count FROM memory_vec").get() as { count: number };
          const tasks = db.prepare("SELECT COUNT(*) AS count FROM embedding_tasks").get() as { count: number };
          if (vec.count + tasks.count === 12) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        const actual = {
          vec: (db.prepare("SELECT COUNT(*) AS count FROM memory_vec").get() as { count: number }).count,
          tasks: db.prepare("SELECT entry_id, status, attempts, last_error FROM embedding_tasks").all() as Array<Record<string, unknown>>,
        };
        if (queryWaitEnabled) expect(actual).toEqual({ vec: 12, tasks: [] });
        else {
          expect(actual.vec).toBe(1);
          expect(actual.tasks).toHaveLength(11);
          expect(actual.tasks.every(task => task.status === "pending" && task.attempts === 0)).toBe(true);
        }
        expect(service.stats.inFlight).toBe(0);
        expect(service.stats.pendingWaiters).toBe(0);
      } finally {
        service.dispose();
        db.close();
      }
    }
  }, 15_000);


  it("候位开启时同拍五路均实际完成 embed + vec，FTS 仍参与", async () => {
    fs.writeFileSync(mockPath, `
process.send({ type: "ready", meta: { modelId: "test", modelRev: "1", dim: 1024 } });
process.on("message", msg => {
  if (msg.type !== "embed") return;
  setTimeout(() => process.send({ type: "result", id: msg.id, embedding: new Float32Array(1024).fill(0.25) }), 80);
});
`);
    const factory = (): ChildProcess => fork(mockPath, [], { execArgv: [], serialization: "advanced" });
    const logger = createTestLogger();
    const observability = new EmbeddingQueryObservabilityImpl(logger);
    const service = new EmbeddingServiceImpl(factory(), logger, factory, {
      lane: "live", queryWaitEnabled: true, queryObservability: observability,
    });
    const db = createTestDb();
    try {
      for (let index = 0; index < 400 && !service.available; index++) await new Promise(resolve => setTimeout(resolve, 5));
      const repo = new SqliteMemoryRepository(db);
      db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('conv-1', 'test', 'active', ?, ?)").run(NOW, NOW);
      for (let index = 0; index < 5; index++) {
        const entry: MemoryEntry = {
          id: `entry-${index}`, layer: "working", contentType: "message", sourceId: `entry-${index}`,
          sourceTable: "entries", conversationId: "conv-1", granularity: "fine",
          content: `fivewaymarker${index} 独立检索文本`, metadata: null, createdAt: NOW,
        };
        await repo.storeEntry(entry);
        await repo.storeEmbedding(entry.id, 1, hashEntryProjectionContent(entry.content), new Float32Array(1024).fill(0.25));
      }
      const search = new SearchMemory(repo, repo, service, new SearchEngine({
        rrfK: 60, alpha: 0.4, vecSimilarityThreshold: 0.3, bothBoost: 1.2,
        currentConversationBoost: 1.5, weightHalfLifeDays: 7,
        weightHalfLifeDaysDocument: 90, userFlagMultiplier: 2, frequencyBoostFactor: 0.1,
      }), logger);
      const results = await Promise.all(Array.from({ length: 5 }, (_, index) => search.search({
        query: `fivewaymarker${index}`, limit: 5,
      })));
      expect(results.map(result => result.vecState)).toEqual(Array(5).fill("ok"));
      expect(results.every(result => result.entries.some(entry => entry.source === "vec" || entry.source === "both"))).toBe(true);
      expect(observability.snapshot().entered).toBe(5);
      expect(observability.snapshot().succeeded).toBe(5);
      expect(observability.snapshot().failed).toBe(0);
      expect(JSON.stringify(observability.snapshot())).not.toContain("fivewaymarker");
    } finally {
      service.dispose();
      db.close();
    }
  });
});
