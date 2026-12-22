import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SqliteFeatureRepository } from "@frameworks/db/document/sqlite-feature-repository";
import { SqliteResearchRepository } from "@frameworks/db/document/sqlite-research-repository";
import { NodeFileSystem } from "@frameworks/file-system/node-file-system";
import { SyncDocuments } from "@usecases/document/sync-documents";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";

const FEATURE = "docs/features/2026/08/03/F20260803tst1-target.md";
const OTHER = "docs/features/2026/08/03/F20260803tst2-other.md";
const BAD = "docs/features/2026/08/03/F20260803tst3-history.md";
const MISSING = "docs/features/2026/08/03/F20260803tst4-missing.md";
const RESEARCH = "docs/research/2026/08/03/R20260803tstx-target.md";

function markdown(id: string, summary: string): string {
  return `---\nid: ${id}\ntitle: 测试文档\nsummary: ${summary}\ncreated_at: 2026-08-03\n---\n# 测试正文\n用于验证同步范围和已有文档的状态。\n`;
}

describe("SyncDocuments 单篇作用域", () => {
  let root: string;
  let db: ReturnType<typeof createTestDb>;
  let features: SqliteFeatureRepository;
  let research: SqliteResearchRepository;
  let sync: SyncDocuments;

  async function put(filePath: string, content: string): Promise<void> {
    const fullPath = join(root, filePath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "otter-doc-target-"));
    db = createTestDb();
    features = new SqliteFeatureRepository(db);
    research = new SqliteResearchRepository(db);
    // 验证文件选择、统计与文档库；不启动生产索引或 embedding worker。
    sync = new SyncDocuments(new NodeFileSystem(), features, research, {
      indexFeature: vi.fn(), indexFeatureChunks: vi.fn(), indexResearch: vi.fn(), indexResearchChunks: vi.fn(),
      indexEntry: vi.fn(), indexAssistantDigest: vi.fn(), indexLinkedResource: vi.fn(),
    }, createTestLogger());
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it("三次只同步目标（新增、更新、不变）；缺失记录不归档，无关文件不入库或报错", async () => {
    await put(FEATURE, markdown("F20260803tst1", "首次入库"));
    await put(OTHER, markdown("F20260803tst2", "不应被部分同步写入"));
    await put(BAD, "# 未迁移的历史文档\n");
    await features.insert({
      id: "F20260803tst4", title: "库内缺失文件的其他文档", summary: "保留", status: "active", changeType: "fix",
      tags: [], modules: [], causalLinksFrom: [], supersedes: [], filePath: MISSING, createdAt: "2026-08-03", bodyHash: null,
    });

    const scope = { filePath: FEATURE, canonicalRootDir: root };
    const inserted = await sync.execute(root, scope);
    expect(inserted).toMatchObject({ synced: 1, updated: 0, skipped: 0, archived: 0, errors: [] });
    expect(await features.findById("F20260803tst2")).toBeNull();
    expect((await features.findById("F20260803tst4"))?.status).toBe("active");

    await put(FEATURE, markdown("F20260803tst1", "更新目标"));
    const updated = await sync.execute(root, scope);
    expect(updated).toMatchObject({ synced: 0, updated: 1, skipped: 0, archived: 0, errors: [] });
    const unchanged = await sync.execute(root, scope);
    expect(unchanged).toMatchObject({ synced: 0, updated: 0, skipped: 1, archived: 0, errors: [] });
    expect((await features.findById("F20260803tst1"))?.summary).toBe("更新目标");

    const full = await sync.execute(root, { canonicalRootDir: root });
    expect(full).toMatchObject({ synced: 1, skipped: 1, archived: 1 });
    expect(full.errors).toEqual([{ file: resolve(root, BAD), error: expect.any(String) }]);
    expect((await features.findById("F20260803tst4"))?.status).toBe("archived");
  });

  it("研究文档沿用原校验，目标错误单独指明且不处理其他文件", async () => {
    await put(RESEARCH, markdown("R20260803tstx", "研究摘要"));
    await put(BAD, "# 未迁移的历史文档\n");
    expect(await sync.execute(root, { filePath: RESEARCH })).toMatchObject({ synced: 1, errors: [] });
    expect((await research.findById("R20260803tstx"))?.summary).toBe("研究摘要");

    await put(RESEARCH, "# 缺少元数据\n");
    const failed = await sync.execute(root, { filePath: RESEARCH });
    expect(failed).toMatchObject({ synced: 0, skipped: 0, updated: 0, archived: 0 });
    expect(failed.errors).toEqual([{ file: resolve(root, RESEARCH), error: expect.any(String) }]);
    expect((await research.findById("R20260803tstx"))?.summary).toBe("研究摘要");
  });

  it.each([
    { kind: "特性", oldPath: FEATURE, id: "F20260803tst1" },
    { kind: "研究", oldPath: RESEARCH, id: "R20260803tstx" },
  ])("$kind 文档改名：单篇不改已有记录的路径，全量仍可处理改名", async ({ oldPath, id }) => {
    const repo = id.startsWith("F") ? features : research;
    await put(oldPath, markdown(id, "原路径的文档摘要"));
    expect(await sync.execute(root, { filePath: oldPath })).toMatchObject({ synced: 1, errors: [] });
    const renamedPath = oldPath.replace(/\.md$/, "-renamed.md");
    await rename(join(root, oldPath), join(root, renamedPath));
    await put(renamedPath, markdown(id, "改名后更新的摘要"));

    const selected = await sync.execute(root, { filePath: renamedPath, canonicalRootDir: root });
    expect(selected).toMatchObject({ synced: 0, updated: 0, archived: 0, chunkEntriesIndexed: 0 });
    expect(selected.errors).toEqual([{ file: resolve(root, renamedPath), error: expect.stringContaining("已关联另一路径") }]);
    expect(await repo.findById(id)).toMatchObject({ filePath: oldPath, summary: "原路径的文档摘要", status: "active" });

    const full = await sync.execute(root, { canonicalRootDir: root });
    expect(full).toMatchObject({ updated: 1, archived: 0, errors: [] });
    expect(await repo.findById(id)).toMatchObject({ filePath: renamedPath, summary: "改名后更新的摘要", status: "active" });
  });

  it.each(["", "docs/README.md", MISSING])("非法或缺失目标 %j 不回退全量同步", async (filePath) => {
    await put(OTHER, markdown("F20260803tst2", "不应顺带写入"));
    const result = await sync.execute(root, { filePath });
    expect(result).toMatchObject({ synced: 0, skipped: 0, updated: 0, archived: 0 });
    expect(result.errors).toHaveLength(1);
    expect(await features.findById("F20260803tst2")).toBeNull();
  });

  it("不把符号链接当成可同步的普通文档", async () => {
    await put("fixture.md", markdown("F20260803tst1", "独立夹具"));
    await mkdir(dirname(join(root, FEATURE)), { recursive: true });
    await symlink(join(root, "fixture.md"), join(root, FEATURE));
    const result = await sync.execute(root, { filePath: FEATURE });
    expect(result.synced).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(await features.findById("F20260803tst1")).toBeNull();
  });
});
