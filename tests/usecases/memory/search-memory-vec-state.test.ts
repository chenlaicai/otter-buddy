import { describe, expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { SqliteMemoryRepository } from "@frameworks/db/memory/sqlite-memory-repository";
import { SearchMemory } from "@usecases/memory/search-memory";
import { SearchEngine } from "@usecases/memory/search-engine";
import type { EmbeddingGateway } from "@usecases/memory/embedding-gateway";
import { EmbedQueryError } from "@usecases/memory/embedding-gateway";
import type { EmbeddingQueryFailureReason } from "@usecases/memory/embedding-query-observability";
import type { MemoryEntry } from "@entities/memory/memory-entry";
import { hashEntryProjectionContent } from "@usecases/memory/entry-projection-policy";

const NOW = new Date().toISOString();

function engine(): SearchEngine {
  return new SearchEngine({
    rrfK: 60, alpha: 0.4, vecSimilarityThreshold: 0.3, bothBoost: 1.2,
    currentConversationBoost: 1.5, weightHalfLifeDays: 7,
    weightHalfLifeDaysDocument: 90, userFlagMultiplier: 2, frequencyBoostFactor: 0.1,
  });
}

function successfulEmbedding(): EmbeddingGateway {
  return { available: true, embed: async () => new Float32Array(1024).fill(0.25) };
}

function failingEmbedding(): EmbeddingGateway {
  return { available: false, embed: async () => { throw new Error("embedding failed"); } };
}

async function setup(embedding: EmbeddingGateway) {
  const db = createTestDb();
  const repo = new SqliteMemoryRepository(db);
  db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('conv-1', 'test', 'active', ?, ?)").run(NOW, NOW);
  const entry: MemoryEntry = {
    id: "entry-1", layer: "working", contentType: "message", sourceId: "entry-1",
    sourceTable: "entries", conversationId: "conv-1", granularity: "fine",
    content: "vectorstatemarker remains searchable through FTS", metadata: null, createdAt: NOW,
  };
  await repo.storeEntry(entry);
  const search = new SearchMemory(repo, repo, embedding, engine(), createTestLogger());
  return { db, repo, search };
}

describe("vec 检索状态与降级", () => {
  it("文本嵌入异步拒绝时保留 FTS 命中并报告 embed_failed", async () => {
    const { db, search } = await setup(failingEmbedding());
    try {
      const result = await search.search({ query: "vectorstatemarker", limit: 5 });
      expect(result.entries.map((entry) => entry.id)).toContain("entry-1");
      expect(result.vecState).toBe("embed_failed");
    } finally {
      db.close();
    }
  });

  it("底层 vec 查询异步拒绝时保留 FTS 命中并报告 query_failed", async () => {
    const { db, repo, search } = await setup(successfulEmbedding());
    try {
      vi.spyOn(repo, "searchVec").mockRejectedValue(new Error("vec query failed"));
      const result = await search.search({ query: "vectorstatemarker", limit: 5 });
      expect(result.entries.map((entry) => entry.id)).toContain("entry-1");
      expect(result.vecState).toBe("query_failed");
    } finally {
      db.close();
    }
  });

  it("vec 路径可用且两阶段成功时报告 ok", async () => {
    const { db, search } = await setup(successfulEmbedding());
    try {
      const result = await search.search({ query: "vectorstatemarker", limit: 5 });
      expect(result.entries.map((entry) => entry.id)).toContain("entry-1");
      expect(result.vecState).toBe("ok");
    } finally {
      db.close();
    }
  });

  it("vec 禁用时报告 disabled 且不调用文本嵌入", async () => {
    const { db, repo, search } = await setup(successfulEmbedding());
    try {
      repo.disableVec();
      const result = await search.search({ query: "vectorstatemarker", limit: 5 });
      expect(result.entries.map((entry) => entry.id)).toContain("entry-1");
      expect(result.vecState).toBe("disabled");
    } finally {
      db.close();
    }
  });

  it("FTS 命中的新 message 不计暗化，查相似明确报告源向量缺失", async () => {
    const { db, repo, search } = await setup(successfulEmbedding());
    try {
      const query = { query: "vectorstatemarker", limit: 5 };
      expect((await search.search(query)).vecCoverage).toMatchObject({ total: 1, withVec: 0, policyExcluded: 1, ratio: 1 });
      const fact = { ...(await repo.getById("entry-1"))!, id: "dark-fact", sourceId: "dark-fact", contentType: "fact" as const };
      await repo.storeEntry(fact);
      expect((await search.search(query)).vecCoverage).toMatchObject({ total: 2, withVec: 0, policyExcluded: 1, ratio: 0 });
      const searchVec = vi.spyOn(repo, "searchVec");
      expect(await search.searchSimilar("entry-1", 5)).toMatchObject({ entries: [], similarityUnavailable: "source_vector_missing" });
      expect(searchVec).not.toHaveBeenCalled();

      // 旧消息向量仍可作为相似查找入口，也计入 topK 覆盖率。
      await repo.storeEmbedding("entry-1", 1, hashEntryProjectionContent(fact.content), new Float32Array(1024).fill(0.25));
      const similar = await search.searchSimilar("entry-1", 5);
      expect(similar.similarityUnavailable).toBeUndefined();
      expect(similar.vecState).toBe("ok");
      expect((await search.search(query)).vecCoverage).toMatchObject({ total: 2, withVec: 1, ratio: 0.5 });
    } finally {
      db.close();
    }
  });

  it("嵌入失败按结构化原因记原始降级，不改公开 vecState", async () => {
    const failures: Array<{ reason: EmbeddingQueryFailureReason; circuitOpen?: boolean }> = [];
    const embedding: EmbeddingGateway = {
      available: false,
      embed: async () => { throw new EmbedQueryError("queue_full", "full"); },
      queryObservability: {
        beginQuery: () => "query-1",
        recordHolder: () => {}, recordSent: () => {}, recordHolderSettled: () => {}, recordTerminal: () => {},
        recordEmbedFailed: (reason, options) => { failures.push({ reason, circuitOpen: options?.circuitOpen }); },
      },
    };
    const { db, search } = await setup(embedding);
    try {
      const result = await search.search({ query: "vectorstatemarker", limit: 5 });
      expect(result.vecState).toBe("embed_failed");
      expect(failures).toEqual([{ reason: "queue_full", circuitOpen: false }]);
    } finally {
      db.close();
    }
  });

  it("searchSimilar 的 vec 查询异步拒绝时降级为空结果而不抛出", async () => {
    const { db, repo, search } = await setup(successfulEmbedding());
    try {
      await repo.storeEmbedding("entry-1", 1, hashEntryProjectionContent("vectorstatemarker remains searchable through FTS"), new Float32Array(1024).fill(0.25));
      vi.spyOn(repo, "searchVec").mockRejectedValue(new Error("similar query failed"));
      const result = await search.searchSimilar("entry-1", 5);
      expect(result.entries).toEqual([]);
      expect(result.total).toBe(0);
      expect(result.vecState).toBe("query_failed");
    } finally {
      db.close();
    }
  });
});
