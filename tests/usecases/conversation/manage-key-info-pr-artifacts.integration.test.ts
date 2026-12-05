/**
 * ManageKeyInfo.findPrArtifacts 集成测试（真 sqlite，F20261203bizqr）。
 *
 * 验收锚点（特性文档「PR 原题及跨对话」「PR 参数负向」行）：
 * - 同一 PR 身份的合法变体（大小写/尾斜杠/query/fragment）归并匹配；
 * - 同号异仓、同仓异号、子路径、非 normal 来源（external/assistant/web-assistant）不串；
 * - 已归档普通对话仍可读（仅 kind='normal' 过滤）；
 * - 关联只认同一 conversationId + 同一非空 groupId 的 worktree/branch；
 * - 投影白名单：不透传正文/metadata/绝对路径/linkedBy；
 * - active/superseded/archived 全生命周期可读；截断显式标记；
 * - 跨对话写闸（updateResourceStatus 归属闸）不受影响。
 */
import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb } from "../../helpers/db";
import { SqliteConversationRepository } from "@frameworks/db/conversation/sqlite-conversation-repository";
import { ManageKeyInfo, PR_ARTIFACT_MATCH_LIMIT } from "@usecases/conversation/manage-key-info";
import { JS_TRIM_CHARS } from "@usecases/conversation/github-pr-identity";
import type { MemoryIndexGateway } from "@usecases/conversation/memory-index-gateway";
import type { LinkedResource } from "@entities/conversation/conversation";

const CONV_A = "aaaaaaaa-0000-4000-8000-000000000001";
const CONV_B = "bbbbbbbb-0000-4000-8000-000000000002";
const CONV_EXT = "eeeeeeee-0000-4000-8000-000000000003";
const CONV_ASSISTANT = "cccccccc-0000-4000-8000-000000000004";
const CONV_ARCHIVED_NORMAL = "dddddddd-0000-4000-8000-000000000005";
const GROUP_1 = "F20990101synth1";
const GROUP_9 = "F20990101synth9";

function seedConversation(db: Database.Database, id: string, kind = "normal", archived = false) {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO conversations (id, title, status, kind, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, `t-${id.slice(0, 6)}`, "active", kind, now, now, archived ? now : null);
}

let seq = 0;
function linkResourceAt(
  repo: SqliteConversationRepository,
  conversationId: string,
  overrides: Partial<LinkedResource> & { resourceType: string },
): Promise<void> {
  return repo.linkResource({
    id: overrides.id ?? `res-${seq++}`,
    conversationId,
    resourceType: overrides.resourceType,
    url: overrides.url ?? null,
    title: overrides.title ?? "t",
    content: overrides.content ?? null,
    category: null,
    userFlagged: false,
    metadata: overrides.metadata ?? null,
    linkedBy: overrides.linkedBy ?? "tester",
    otterId: null,
    autoLinked: false,
    createdAt: overrides.createdAt ?? new Date(Date.now() + seq).toISOString(),
    status: overrides.status ?? "active",
    groupId: overrides.groupId ?? null,
    supersededBy: null,
    archivedByOtterId: null,
    archivedAt: null,
    archiveEvidence: null,
  });
}

function buildFixture() {
  const db = createTestDb();
  const repo = new SqliteConversationRepository(db);
  const memoryIndex = { indexLinkedResource: async () => {} } as unknown as MemoryIndexGateway;
  const uc = new ManageKeyInfo(repo, memoryIndex);
  return { db, repo, uc };
}

describe("findPrArtifacts：身份归并与来源白名单（真 sqlite）", () => {
  it("同一身份的合法变体跨对话归并；同号异仓/同仓异号/子路径不串", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      seedConversation(db, CONV_B);
      await linkResourceAt(repo, CONV_A, { id: "pr-a", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42", groupId: GROUP_1 });
      await linkResourceAt(repo, CONV_B, { id: "pr-b", resourceType: "pr", url: "HTTPS://GITHUB.COM/Acme/Widgets/pull/42/", groupId: GROUP_9 });
      await linkResourceAt(repo, CONV_B, { id: "pr-b2", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42?tab=files#diff", groupId: GROUP_9 });
      // 不串的邻居
      await linkResourceAt(repo, CONV_A, { id: "pr-files", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42/files", groupId: GROUP_1 });
      await linkResourceAt(repo, CONV_A, { id: "pr-420", resourceType: "pr", url: "https://github.com/acme/widgets/pull/420", groupId: GROUP_1 });
      await linkResourceAt(repo, CONV_A, { id: "pr-other-repo", resourceType: "pr", url: "https://github.com/acme/other/pull/42", groupId: GROUP_1 });
      await linkResourceAt(repo, CONV_A, { id: "pr-http", resourceType: "pr", url: "http://github.com/acme/widgets/pull/42", groupId: GROUP_1 });

      const result = await uc.findPrArtifacts("https://github.com/ACME/widgets/pull/42");

      expect(result.query).toEqual({ owner: "acme", repo: "widgets", prNumber: 42, canonicalUrl: "https://github.com/acme/widgets/pull/42" });
      expect(result.matches.map((m) => m.id).sort()).toEqual(["pr-a", "pr-b", "pr-b2"]);
      expect(result.matches.every((m) => m.url === "https://github.com/acme/widgets/pull/42")).toBe(true);
      expect(result.truncated).toBe(false);
    } finally {
      db.close();
    }
  });

  it("非 normal 来源（external/assistant/web-assistant）一律不出；已归档普通对话仍可读", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_EXT, "external");
      seedConversation(db, CONV_ASSISTANT, "assistant");
      seedConversation(db, "ffffffff-0000-4000-8000-000000000006", "web-assistant");
      seedConversation(db, CONV_ARCHIVED_NORMAL, "normal", true);
      await linkResourceAt(repo, CONV_EXT, { id: "pr-ext", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42" });
      await linkResourceAt(repo, CONV_ASSISTANT, { id: "pr-asst", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42" });
      await linkResourceAt(repo, "ffffffff-0000-4000-8000-000000000006", { id: "pr-web", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42" });
      await linkResourceAt(repo, CONV_ARCHIVED_NORMAL, { id: "pr-arch", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42" });

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.matches.map((m) => m.id)).toEqual(["pr-arch"]);
    } finally {
      db.close();
    }
  });

  it("关联只认同一对话+同一非空 groupId 的 worktree/branch，跨对话同组不串，投影不透传敏感字段", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      seedConversation(db, CONV_B);
      await linkResourceAt(repo, CONV_A, { id: "pr-a", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42", groupId: GROUP_1 });
      await linkResourceAt(repo, CONV_A, { id: "wt-a", resourceType: "worktree", url: "/Users/internal/sensitive/path", groupId: GROUP_1, title: "机密标题", content: "正文不应透传", metadata: { secret: "metadata 不透传" }, linkedBy: "otter-secret" });
      await linkResourceAt(repo, CONV_A, { id: "br-a", resourceType: "branch", url: "refs/heads/feat/x", groupId: GROUP_1 });
      await linkResourceAt(repo, CONV_A, { id: "fact-a", resourceType: "fact", groupId: GROUP_1, content: "同组 fact 不算机械产物" });
      await linkResourceAt(repo, CONV_A, { id: "wt-other-group", resourceType: "worktree", url: "/x", groupId: "F20990101other" });
      // 同 groupId 但在另一个对话——不串
      await linkResourceAt(repo, CONV_B, { id: "wt-b", resourceType: "worktree", url: "/y", groupId: GROUP_1 });

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.related.map((r) => r.id).sort()).toEqual(["br-a", "wt-a"]);
      // 投影白名单：关联行不得含 url/title/content/metadata/linkedBy
      for (const r of result.related) {
        expect(Object.keys(r).sort()).toEqual(["conversationId", "createdAt", "groupId", "id", "resourceType", "status"]);
      }
      const raw = JSON.stringify(result);
      expect(raw).not.toContain("/Users/internal");
      expect(raw).not.toContain("机密标题");
      expect(raw).not.toContain("正文不应透传");
      expect(raw).not.toContain("metadata 不透传");
      expect(raw).not.toContain("otter-secret");
      // 匹配行投影：白名单字段 + 规范链接
      for (const m of result.matches) {
        expect(Object.keys(m).sort()).toEqual(["conversationId", "createdAt", "groupId", "id", "status", "url"]);
      }
    } finally {
      db.close();
    }
  });

  it("active/superseded/archived 全生命周期登记均可读", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      await linkResourceAt(repo, CONV_A, { id: "pr-active", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42", status: "active" });
      await linkResourceAt(repo, CONV_A, { id: "pr-superseded", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42", status: "superseded" });
      await linkResourceAt(repo, CONV_A, { id: "pr-archived", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42", status: "archived" });

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.matches.map((m) => m.status).sort()).toEqual(["active", "archived", "superseded"]);
    } finally {
      db.close();
    }
  });

  it(`超过 ${PR_ARTIFACT_MATCH_LIMIT} 条登记时截断并显式标记`, async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      for (let i = 0; i < PR_ARTIFACT_MATCH_LIMIT + 3; i++) {
        await linkResourceAt(repo, CONV_A, { resourceType: "pr", url: "https://github.com/acme/widgets/pull/42" });
      }

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.matches).toHaveLength(PR_ARTIFACT_MATCH_LIMIT);
      expect(result.truncated).toBe(true);
    } finally {
      db.close();
    }
  });

  it("合法 URL 无登记时返回成功空结果（与故障区分由工具层 isError 承担）", async () => {
    const { db, uc } = buildFixture();
    try {
      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/999");
      expect(result.matches).toEqual([]);
      expect(result.related).toEqual([]);
      expect(result.truncated).toBe(false);
    } finally {
      db.close();
    }
  });

  it("脏候选挤不掉真登记（假空回归）：大量 PULL 大写非法行排在前面时，合法登记仍被查到", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      // 22 条 PULL 大写（非身份行，created_at 早）——LIKE 时代会占满 limit+1 候选把真登记挤掉
      for (let i = 0; i < PR_ARTIFACT_MATCH_LIMIT + 2; i++) {
        await linkResourceAt(repo, CONV_A, { resourceType: "pr", url: "https://github.com/acme/widgets/PULL/42", createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() });
      }
      // 真登记排在最后（created_at 最晚）
      await linkResourceAt(repo, CONV_A, { id: "pr-real", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42", createdAt: new Date(Date.UTC(2026, 11, 1)).toISOString() });

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.matches.map((m) => m.id)).toEqual(["pr-real"]);
      // 脏行不占候选额度：无截断误报（真登记已被查到，而非「空+truncated」假空）
      expect(result.truncated).toBe(false);
    } finally {
      db.close();
    }
  });

  it("存量 URL 纯首尾空白按同一读取定义匹配（好值不静默漏）", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      await linkResourceAt(repo, CONV_A, { id: "pr-ws", resourceType: "pr", url: "  https://github.com/acme/widgets/pull/42\n" });

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.matches.map((m) => m.id)).toEqual(["pr-ws"]);
    } finally {
      db.close();
    }
  });

  it("合法匹配恰满上限不截断、溢出一行显式截断（候选全是合法身份，截断语义不误报）", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      for (let i = 0; i < PR_ARTIFACT_MATCH_LIMIT; i++) {
        await linkResourceAt(repo, CONV_A, { resourceType: "pr", url: "https://github.com/acme/widgets/pull/42" });
      }
      const exact = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");
      expect(exact.matches).toHaveLength(PR_ARTIFACT_MATCH_LIMIT);
      expect(exact.truncated).toBe(false);

      await linkResourceAt(repo, CONV_A, { resourceType: "pr", url: "https://github.com/acme/widgets/pull/42" });
      const over = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");
      expect(over.matches).toHaveLength(PR_ARTIFACT_MATCH_LIMIT);
      expect(over.truncated).toBe(true);
    } finally {
      db.close();
    }
  });

  it("非法 URL 直接拒绝（不触发仓储读由参数错误语义保证）", async () => {
    const { db, uc } = buildFixture();
    try {
      await expect(uc.findPrArtifacts("123")).rejects.toThrow();
      await expect(uc.findPrArtifacts("https://github.com/acme/widgets/pull/42/files")).rejects.toThrow();
      await expect(uc.findPrArtifacts("https://gitlab.com/acme/widgets/pull/42")).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it("写闸回归：跨对话 updateResourceStatus 仍按归属拒绝", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      await linkResourceAt(repo, CONV_A, { id: "pr-a", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42", groupId: GROUP_1 });

      await expect(uc.updateResourceStatus("pr-a", CONV_B, "archived")).rejects.toThrow(/not found/i);
    } finally {
      db.close();
    }
  });
});

// 发现 5 回归组（delta 复核新增发现）：独立 describe 避免原组超 max-lines-per-function
describe("findPrArtifacts：发现 5 边界（trim 全集 + NUL 守卫，真 sqlite）", () => {
  // 发现 5 回归：SQL 读时规范化与 JS String.prototype.trim 同一字符集（共享 JS_TRIM_CHARS）——
  // NBSP/VT/FF/BOM/U+2028 等非 ASCII 空白首尾的存量登记不得被 SQL 层漏掉（窄场景假空）
  it("ECMAScript trim 全集逐类空白两端匹配（非 ASCII 空白不静默漏）", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      const classes = ["\u00A0", "\u000B", "\u000C", "\uFEFF", "\u2028", "\u3000"];
      for (let i = 0; i < classes.length; i++) {
        await linkResourceAt(repo, CONV_A, { id: `pr-wsc-${i}`, resourceType: "pr", url: classes[i] + "https://github.com/acme/widgets/pull/42" + classes[i] });
      }
      // 混合空白
      await linkResourceAt(repo, CONV_A, { id: "pr-wsc-mix", resourceType: "pr", url: " \u00A0\thttps://github.com/acme/widgets/pull/42\u2028\uFEFF\n" });

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.matches.map((m) => m.id).sort()).toEqual(
        [...classes.map((_, i) => `pr-wsc-${i}`), "pr-wsc-mix"].sort(),
      );
      expect(result.truncated).toBe(false);
    } finally {
      db.close();
    }
  });

  it("仓储层全覆盖：JS_TRIM_CHARS 逐字符前缀的存量登记全部出候选（不被 SQL 层漏掉）", async () => {
    const { db, repo } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      const chars = [...JS_TRIM_CHARS];
      for (let i = 0; i < chars.length; i++) {
        await linkResourceAt(repo, CONV_A, { id: `pr-full-${i}`, resourceType: "pr", url: chars[i] + "https://github.com/acme/widgets/pull/42" });
      }

      const candidates = await repo.findPrRegistrationCandidates("https://github.com/acme/widgets/pull/42", chars.length + 5);

      expect(candidates.map((r) => r.id).sort()).toEqual(chars.map((_, i) => `pr-full-${i}`).sort());
    } finally {
      db.close();
    }
  });

  it("ZWSP（U+200B，不可 trim）前缀不是身份——两边一致拒绝（坏值不误入）", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      await linkResourceAt(repo, CONV_A, { id: "pr-zwsp", resourceType: "pr", url: "\u200Bhttps://github.com/acme/widgets/pull/42" });
      await linkResourceAt(repo, CONV_A, { id: "pr-real-z", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42" });

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.matches.map((m) => m.id)).toEqual(["pr-real-z"]);
    } finally {
      db.close();
    }
  });

  // 发现 5 NUL 负向：SQLite LIKE/GLOB 对嵌入式 NUL 有前缀误命中怪癖——
  // 'canonical\0garbage' 结构坏值会在 SQL 层命中 base 模式，若不在限量前排除会挤掉真登记
  it("NUL 结构坏值挤不掉真登记（假空回归变体）：SQL 限量前排除含 NUL 的伪候选", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      seedConversation(db, CONV_A);
      // NUL 结构坏值（created_at 早）——LIKE/GLOB 前缀怪癖会误命中 base 模式
      for (let i = 0; i < PR_ARTIFACT_MATCH_LIMIT + 2; i++) {
        await linkResourceAt(repo, CONV_A, { resourceType: "pr", url: "https://github.com/acme/widgets/pull/42\0garbage", createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() });
      }
      // 真登记排在最后
      await linkResourceAt(repo, CONV_A, { id: "pr-real", resourceType: "pr", url: "https://github.com/acme/widgets/pull/42", createdAt: new Date(Date.UTC(2026, 11, 1)).toISOString() });

      const result = await uc.findPrArtifacts("https://github.com/acme/widgets/pull/42");

      expect(result.matches.map((m) => m.id)).toEqual(["pr-real"]);
      expect(result.truncated).toBe(false);
    } finally {
      db.close();
    }
  });
});
