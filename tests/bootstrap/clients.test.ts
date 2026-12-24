/**
 * 审视三轮 buildOtterToolClient 的 syncDocs 接线测试。
 * 防 app.ts 漏传 deps 时海獭运行时才炸——无 deps 应抛明确错误，有 deps 应透传。
 */
import { describe, it, expect, vi } from "vitest";
import { buildOtterToolClient, capSyncErrorDetails, SYNC_ERROR_DETAILS_LIMIT } from "../../src/bootstrap/clients";
import type { UseCases } from "../../src/bootstrap/types";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";

/** 最小 UseCases mock——本测试只触达 docs.sync，其余方法不调用 */
function minimalUseCases(): UseCases {
  const handler: ProxyHandler<object> = {
    get: () => vi.fn(),
  };
  return new Proxy({}, handler) as unknown as UseCases;
}

describe("buildOtterToolClient syncDocs 接线（F20260813mren 审视三轮 #11）", () => {
  it("有 deps.syncDocs 时透传调用", async () => {
    // 不断言调用参数（绑定实现细节）——让 mock 把 rootDir 编进返回值，断言返回值即验证透传
    const syncDocs = vi.fn(async (rootDir?: string) => ({
      synced: rootDir === "/some/root" ? 1 : 0, updated: 0, skipped: 0, archived: 0, errors: 0, errorDetails: [],
    }));
    const client = buildOtterToolClient(minimalUseCases(), { syncDocs });
    const result = await client.docs.sync("/some/root");
    expect(result.synced).toBe(1);
  });

  it("sync_docs 可按单篇请求，非字符串输入直接报错，旧调用仍全量", async () => {
    const target = "docs/features/2026/08/03/F20260803tst1-target.md";
    const syncDocs = async (rootDir?: string, filePath?: string) => ({
      synced: rootDir === "/some/root" ? (filePath === target ? 1 : 2) : 0,
      updated: 0, skipped: 0, archived: 0, errors: 0, errorDetails: [],
    });
    const client = buildOtterToolClient(minimalUseCases(), { syncDocs });
    const tool = createTools({ client, otterId: "otter", conversationId: "conv", currentMessageId: "msg" })
      .find(candidate => candidate.name === "sync_docs")!;

    const selected = await tool.execute("selected", { root_dir: "/some/root", file_path: target });
    expect(selected.isError).toBeFalsy();
    expect(JSON.parse(selected.content[0].text)).toMatchObject({ synced: 1 });
    const full = await tool.execute("full", { root_dir: "/some/root" });
    expect(JSON.parse(full.content[0].text)).toMatchObject({ synced: 2 });
    const invalid = await tool.execute("invalid", { root_dir: "/some/root", file_path: 4 });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toContain("file_path");
  });

  it("无 deps 时抛明确错误（而非 undefined is not a function）", async () => {
    const client = buildOtterToolClient(minimalUseCases());
    await expect(client.docs.sync()).rejects.toThrow("syncDocs not wired");
  });

  it("并发调用时第二个返回进行中", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const syncDocs = vi.fn(async () => {
      await gate;
      return { synced: 0, updated: 0, skipped: 0, archived: 0, errors: 0, errorDetails: [] };
    });
    const client = buildOtterToolClient(minimalUseCases(), { syncDocs });

    const first = client.docs.sync();
    await expect(client.docs.sync()).rejects.toThrow("同步进行中");
    release();
    await first;
  });

  it("errorDetails 文件级明细透传到工具面（不再折叠丢弃）", async () => {
    const errorDetails = [{ file: "docs/features/2026/12/01/F20261201syerr-x.md", error: "frontmatter 解析失败：缺 id 字段" }];
    const syncDocs = vi.fn(async () => ({
      synced: 0, updated: 0, skipped: 0, archived: 0, errors: 1, errorDetails,
    }));
    const client = buildOtterToolClient(minimalUseCases(), { syncDocs });
    const result = await client.docs.sync("/some/root");
    // errors 计数兼容保留 + 明细原样穿透（工具层 JSON.stringify 直接带出）
    expect(result.errors).toBe(1);
    expect(result.errorDetails).toEqual(errorDetails);
  });

  it("errorDetails 装配层截断上限：大批失败时明细不撑爆返回体积，errors 计数保持全量", () => {
    const full = Array.from({ length: 60 }, (_, i) => ({ file: `docs/f-${i}.md`, error: "解析失败" }));
    expect(capSyncErrorDetails(full)).toHaveLength(SYNC_ERROR_DETAILS_LIMIT);
    expect(capSyncErrorDetails(full)).toEqual(full.slice(0, SYNC_ERROR_DETAILS_LIMIT));
    // 未超限原样保留
    expect(capSyncErrorDetails(full.slice(0, 3))).toHaveLength(3);
    expect(capSyncErrorDetails([])).toEqual([]);
  });
});

describe("buildOtterToolClient restart ConversationScope", () => {
  it("把调用工具的当前 conversationId 显式传给统一交接", async () => {
    let received: Record<string, unknown> | undefined;
    const restartWithUnifiedHandoff = vi.fn(async (_otterId: string, params: Record<string, unknown>) => {
      received = params;
      return { id: "session-new" };
    });
    const client = buildOtterToolClient(minimalUseCases(), { agentInvoker: { restartWithUnifiedHandoff } as never });

    await client.otter.restart("otter-2", "summary", "model-b", false, "conversation-B");

    expect(received).toEqual({
      selfSummary: "summary",
      modelAlias: "model-b",
      synthesizePast: false,
      conversationId: "conversation-B",
    });
  });
});

/** 二轮审视：vecCoverage 必须透传到 agent 路径——
 * 移除 otter_context 降级告警后这是 agent 感知 FTS-only 降级的唯一通道，
 * 此前在 client 层被丢弃（工具 description 却已承诺该字段）。 */
describe("buildMemoryClient search vecCoverage 透传（F20260821evaf 二轮审视）", () => {
  it("search 返回值包含 usecase 层的 vecCoverage", async () => {
    const vecCoverage = { total: 10, withVec: 8, ratio: 0.8, vecDisabled: false };
    const uc = {
      searchMemory: { search: vi.fn(async () => ({ entries: [], total: 0, vecCoverage })) },
      manageMemory: { getById: vi.fn(), getDetails: vi.fn() },
    };
    const client = buildOtterToolClient(uc as unknown as UseCases);
    const result = await client.memory.search("query");
    expect(result.vecCoverage).toEqual(vecCoverage);
  });
});
