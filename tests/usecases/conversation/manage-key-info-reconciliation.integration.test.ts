import { describe, expect, it } from "vitest";
import { createTestDb } from "../../helpers/db";
import { SqliteConversationRepository } from "@frameworks/db/conversation/sqlite-conversation-repository";
import { ManageKeyInfo } from "@usecases/conversation/manage-key-info";
import type { MemoryIndexGateway } from "@usecases/conversation/memory-index-gateway";
import { createArchiveArtifactForReconciliationTool, createUpdateArtifactStatusTool } from "@interface-adapters/agent-runtime/tools/artifact-tools";
import { buildResourceClient } from "../../../src/bootstrap/clients";
import type { ToolContext } from "@usecases/ports/agent-tools";
import type { OtterToolClient } from "@usecases/ports/otter-tool-client";

/**
 * 跨对话机械对账被 conversation 归属闸阻断。
 * 受控对账归档路径（archive_artifact_for_reconciliation）是唯一合法跨对话写入口；
 * 普通 update_artifact_status 对非所属对话仍 404。
 */
const RECON_TARGET_CONVERSATION = "a9260c50-cef6-412e-a0b4-282287a13103";
const RECON_OPERATOR_CONVERSATION = "3241317b-99d6-4d78-9248-ff208a7461bc";

function linkFactArtifactAt(repo: SqliteConversationRepository, id: string, overrides: { title?: string; content?: string | null } = {}) {
  return repo.linkResource({
    id,
    conversationId: RECON_TARGET_CONVERSATION,
    resourceType: "fact",
    url: null,
    title: overrides.title ?? "AI 雷达持久化入库完成（PR #1378 已合入）",
    content: overrides.content ?? null,
    category: null,
    userFlagged: false,
    metadata: null,
    linkedBy: "test",
    otterId: null,
    autoLinked: false,
    createdAt: new Date().toISOString(),
    status: "active",
    groupId: null,
    supersededBy: null,
    archivedByOtterId: null,
    archivedAt: null,
    archiveEvidence: null,
  });
}

describe("证据判据放宽（2026-12-23 拍板）：号+终态词同现即放行，号不属本 fact 仍拒", () => {
  function buildFixture() {
    const db = createTestDb();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      RECON_TARGET_CONVERSATION, "target", "active", now, now,
    );
    const repo = new SqliteConversationRepository(db);
    const memoryIndex = { indexLinkedResource: async () => {} } as unknown as MemoryIndexGateway;
    const uc = new ManageKeyInfo(repo, memoryIndex);
    const client = { resource: buildResourceClient({ manageKeyInfo: uc } as never) } as unknown as OtterToolClient;
    const ctx: ToolContext = { client, otterId: "otter-operator", conversationId: RECON_OPERATOR_CONVERSATION, currentMessageId: "msg-1" };
    return { db, repo, uc, tool: createArchiveArtifactForReconciliationTool(ctx) };
  }

  it("号不属本 fact 的证据仍拒（日期年份撞号/查别的 PR），不写库", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      // title 号 = 2026；evidence 查 9999 且只有日期年份 2026（非井号引用）——号不属本 fact
      await linkFactArtifactAt(repo, "atk-a", { title: "评测工具集沉淀（#2026 已合入）" });
      await expect(uc.archiveResourceForReconciliation({
        artifactId: "atk-a", operatorOtterId: "otter-operator",
        evidence: "gh pr view 9999 --json state → OPEN\n审计时间 2026-11-26 已 MERGED 归档完成",
      })).rejects.toThrow(/终态/);
      // title 号 = 1378；evidence 查 9999 + 斜杠日期——同上
      await linkFactArtifactAt(repo, "atk-b");
      await expect(uc.archiveResourceForReconciliation({
        artifactId: "atk-b", operatorOtterId: "otter-operator",
        evidence: "gh pr view 9999 --json state → OPEN；审计 2026/11/26 MERGED 完成",
      })).rejects.toThrow(/终态/);
      for (const id of ["atk-a", "atk-b"]) {
        expect(db.prepare("SELECT status FROM linked_resources WHERE id = ?").pluck().get(id)).toBe("active");
      }
    } finally {
      db.close();
    }
  });

  it("井号引用数字边界：长号前缀不误配（title 取 42 时 evidence 只有 420 的引用仍拒）", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      await linkFactArtifactAt(repo, "atk-prefix", { title: "修复交付（PR #42 已合入）" });
      await expect(uc.archiveResourceForReconciliation({
        artifactId: "atk-prefix", operatorOtterId: "otter-operator",
        evidence: "#420 CLOSED 已核对",
      })).rejects.toThrow(/终态/);
      await expect(uc.archiveResourceForReconciliation({
        artifactId: "atk-prefix", operatorOtterId: "otter-operator",
        evidence: "gh pr view 420 --json state → CLOSED",
      })).rejects.toThrow(/终态/);
      const ok = await uc.archiveResourceForReconciliation({
        artifactId: "atk-prefix", operatorOtterId: "otter-operator",
        evidence: "#42 CLOSED 已核对",
      });
      expect(ok.status).toBe("archived");
      expect(db.prepare("SELECT status FROM linked_resources WHERE id = 'atk-prefix'").pluck().get()).toBe("archived");
    } finally {
      db.close();
    }
  });

  it("跨行拼合/否定词共现/混排等自由文本：号与终态词同现即放行（判据放宽的明示代价，审计列留全文）", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      const cases: Array<[string, string]> = [
        ["ok-cross-line", "gh pr view 9999 --json state → MERGED\ngh pr view 1378 --json state → OPEN"],
        ["ok-neg", "gh pr view 1378 --json state → OPEN; NOT  MERGED，还在改"],
        ["ok-mixed", "gh pr view 9999 --json state → MERGED | gh pr view 1378 --json state → OPEN"],
      ];
      for (const [id, evidence] of cases) {
        await linkFactArtifactAt(repo, id);
        const result = await uc.archiveResourceForReconciliation({ artifactId: id, operatorOtterId: "otter-operator", evidence });
        expect(result.status).toBe("archived");
      }
    } finally {
      db.close();
    }
  });
});

describe("delta 3 退役：全锚定模板判据 2026-12-23 拍板放宽为「号+终态词同现」", () => {
  function buildFixture() {
    const db = createTestDb();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      RECON_TARGET_CONVERSATION, "target", "active", now, now,
    );
    const repo = new SqliteConversationRepository(db);
    const memoryIndex = { indexLinkedResource: async () => {} } as unknown as MemoryIndexGateway;
    const uc = new ManageKeyInfo(repo, memoryIndex);
    return { db, repo, uc };
  }

  it.each([
    ["单行模板 MERGED", "gh pr view 1378 --json state → MERGED"],
    ["单行模板 CLOSED", "gh pr view 1378 --json state → CLOSED"],
    ["首尾空白（usecase trim 后匹配）", "  gh pr view 1378 --json state → MERGED\t"],
    ["自由文本叙述", "#1378 已核对合入，MERGED 状态真实"],
    ["分号跨 gh 引用", "gh pr view 1378 --json state; gh pr view 9999 --json state → MERGED"],
    ["行内混排多 PR", "gh pr view 1378 --json state #9999 OPEN → MERGED"],
    ["跨行拼合", "gh pr view 1378 --json state →\nMERGED"],
    ["箭头变体 ->", "gh pr view 1378 --json state -> MERGED"],
    ["小写终态词", "gh pr view 1378 --json state → merged"],
    ["引号包裹终态词", 'gh pr view 1378 --json state → "MERGED"'],
    ["双空格", "gh pr view 1378  --json state → MERGED"],
    ["非严格参数（--json state,headRefName）", "gh pr view 1378 --json state,headRefName → MERGED"],
  ])("放行：%s（判据放宽后接受，审计三列落痕）", async (_label, evidence) => {
    const { db, repo, uc } = buildFixture();
    try {
      const id = "ok-relaxed";
      await linkFactArtifactAt(repo, id);
      const result = await uc.archiveResourceForReconciliation({
        artifactId: id, operatorOtterId: "otter-operator", evidence,
      });
      expect(result.status).toBe("archived");
      expect(db.prepare("SELECT status FROM linked_resources WHERE id = ?").pluck().get(id)).toBe("archived");
    } finally {
      db.close();
    }
  });

  it.each([
    ["MERGED_BUT_NOT 词尾（\\b 边界：无独立终态词）", "gh pr view 1378 --json state → MERGED_BUT_NOT_REALLY"],
    ["号不匹配（终态词在但号不属本 fact）", "gh pr view 9999 --json state → MERGED"],
  ])("拒绝：%s（不写库）", async (_label, evidence) => {
    const { db, repo, uc } = buildFixture();
    try {
      const id = "atk-hard";
      await linkFactArtifactAt(repo, id);
      await expect(uc.archiveResourceForReconciliation({
        artifactId: id, operatorOtterId: "otter-operator", evidence,
      })).rejects.toThrow(/终态/);
      expect(db.prepare("SELECT status FROM linked_resources WHERE id = ?").pluck().get(id)).toBe("active");
    } finally {
      db.close();
    }
  });
});

describe("delta 6：title 声明号绑定（全新检视 严重1）+ title 门边界钉子", () => {
  function buildFixture() {
    const db = createTestDb();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      RECON_TARGET_CONVERSATION, "target", "active", now, now,
    );
    const repo = new SqliteConversationRepository(db);
    const memoryIndex = { indexLinkedResource: async () => {} } as unknown as MemoryIndexGateway;
    const uc = new ManageKeyInfo(repo, memoryIndex);
    return { db, repo, uc };
  }

  it("content 提及的号不参与绑定：多 PR 事实不得拿次要号的 MERGED 证据归档", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      const id = "atk-titlebind";
      await linkFactArtifactAt(repo, id, {
        title: "AI 雷达持久化入库完成（PR #1378 已合入）",
        content: "相关讨论见 #2046",
      });
      await expect(uc.archiveResourceForReconciliation({
        artifactId: id, operatorOtterId: "otter-operator",
        evidence: "gh pr view 2046 --json state → MERGED",
      })).rejects.toThrow(/终态/);
      expect(db.prepare("SELECT status FROM linked_resources WHERE id = ?").pluck().get(id)).toBe("active");
    } finally {
      db.close();
    }
  });

  it("声明号绑定不受 content 干扰：title 号的合法证据仍放行", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      const id = "ok-titlebind";
      await linkFactArtifactAt(repo, id, {
        title: "AI 雷达持久化入库完成（PR #1378 已合入）",
        content: "相关讨论见 #2046",
      });
      const result = await uc.archiveResourceForReconciliation({
        artifactId: id, operatorOtterId: "otter-operator",
        evidence: "gh pr view 1378 --json state → MERGED",
      });
      expect(result.status).toBe("archived");
    } finally {
      db.close();
    }
  });

  it("title 门为子串匹配（边界钉子）：「未合入」含「合入」子串当前放行——语义否定识别属裁决 B 排除域，真相源同口径", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      const id = "ok-negative-title";
      await linkFactArtifactAt(repo, id, { title: "评测工具集沉淀（PR #1378 未合入）" });
      const result = await uc.archiveResourceForReconciliation({
        artifactId: id, operatorOtterId: "otter-operator",
        evidence: "gh pr view 1378 --json state → MERGED",
      });
      expect(result.status).toBe("archived");
    } finally {
      db.close();
    }
  });
  it("title 内多号为成员判断（边界钉子）：title 含「合入」即视为对号集合的合入声明，非首号证据也过闸——位置锚定属裁决 B 排除域", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      const id = "ok-title-multinum";
      await linkFactArtifactAt(repo, id, { title: "A 已合入（PR #1378）fixes #2046" });
      const result = await uc.archiveResourceForReconciliation({
        artifactId: id, operatorOtterId: "otter-operator",
        evidence: "gh pr view 2046 --json state → MERGED",
      });
      expect(result.status).toBe("archived");
    } finally {
      db.close();
    }
  });
});

describe("archiveResourceForReconciliation（#1835）", () => {
  const RESOURCE_ID = "cb44aec8-b1a3-4616-bff8-8331bd0d3067"; // 真实资源 ID（issue 案发现场）
  const TARGET_CONVERSATION = "a9260c50-cef6-412e-a0b4-282287a13103"; // 资源所属对话
  const OPERATOR_CONVERSATION = "3241317b-99d6-4d78-9248-ff208a7461bc"; // 每日健康检查所在对话

  function buildFixture() {
    const db = createTestDb();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      TARGET_CONVERSATION, "target", "active", now, now,
    );
    const repo = new SqliteConversationRepository(db);
    const memoryIndex = { indexLinkedResource: async () => {} } as unknown as MemoryIndexGateway;
    const uc = new ManageKeyInfo(repo, memoryIndex);
    return { db, repo, uc };
  }

  function linkArtifact(repo: SqliteConversationRepository, resourceType = "pr") {
    return repo.linkResource({
      id: RESOURCE_ID,
      conversationId: TARGET_CONVERSATION,
      resourceType,
      url: resourceType === "pr"
        ? "https://github.com/chenlaicai/otter-buddy/pull/1801"
        : "https://example.com/artifact",
      title: resourceType === "pr" ? "PR #1801" : "artifact",
      content: null,
      category: null,
      userFlagged: false,
      metadata: null,
      linkedBy: "test",
      otterId: null,
      autoLinked: false,
      createdAt: new Date().toISOString(),
      status: "active",
      groupId: null,
      supersededBy: null,
      archivedByOtterId: null,
      archivedAt: null,
      archiveEvidence: null,
    });
  }

  function makeTool(uc: ManageKeyInfo, operatorOtterId = "otter-operator"): ReturnType<typeof createArchiveArtifactForReconciliationTool> {
    const client = { resource: buildResourceClient({ manageKeyInfo: uc } as never) } as unknown as OtterToolClient;
    const ctx: ToolContext = {
      client, otterId: operatorOtterId, conversationId: OPERATOR_CONVERSATION, currentMessageId: "msg-1",
    };
    return createArchiveArtifactForReconciliationTool(ctx);
  }

  it("#1801 现场：跨对话 PR 资源在对账路径可归档，审计三列与目标 conversation 均留痕", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      await linkArtifact(repo);

      const result = await uc.archiveResourceForReconciliation({
        artifactId: RESOURCE_ID,
        operatorOtterId: "otter-operator",
        evidence: "gh pr view 1801 --json state → MERGED",
      });

      expect(result.status).toBe("archived");
      expect(result.conversationId).toBe(TARGET_CONVERSATION);
      expect(result.archivedByOtterId).toBe("otter-operator");
      expect(result.archiveEvidence).toContain("MERGED");

      const row = db.prepare(
        "SELECT status, archived_by_otter_id, archived_at, archive_evidence FROM linked_resources WHERE id = ?",
      ).get(RESOURCE_ID) as { status: string; archived_by_otter_id: string | null; archived_at: string | null; archive_evidence: string | null };
      expect(row.status).toBe("archived");
      expect(row.archived_by_otter_id).toBe("otter-operator");
      expect(row.archived_at).toBeTruthy();
      expect(row.archive_evidence).toContain("gh pr view 1801");
    } finally {
      db.close();
    }
  });

  it("非机械可判资源类型（file）一律拒绝，不写库", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      await linkArtifact(repo, "file");

      await expect(uc.archiveResourceForReconciliation({
        artifactId: RESOURCE_ID, operatorOtterId: "otter-operator", evidence: "path gone",
      })).rejects.toMatchObject({ kind: "validation" });
      expect(db.prepare("SELECT status FROM linked_resources WHERE id = ?").pluck().get(RESOURCE_ID)).toBe("active");
    } finally {
      db.close();
    }
  });

  // ── 合入事实 fact 经对账路径归档（与日报对账段契约统一）──

  function linkFactArtifact(repo: SqliteConversationRepository, overrides: { id?: string; title?: string; content?: string | null } = {}) {
    return repo.linkResource({
      id: overrides.id ?? RESOURCE_ID,
      conversationId: RECON_TARGET_CONVERSATION,
      resourceType: "fact",
      url: null,
      title: overrides.title ?? "AI 雷达持久化入库完成（PR #1378 已合入）",
      content: overrides.content ?? null,
      category: null,
      userFlagged: false,
      metadata: null,
      linkedBy: "test",
      otterId: null,
      autoLinked: false,
      createdAt: new Date().toISOString(),
      status: "active",
      groupId: null,
      supersededBy: null,
      archivedByOtterId: null,
      archivedAt: null,
      archiveEvidence: null,
    });
  }

  it("现场：跨对话合入事实 fact（title 含合入 + #N + evidence 终态含对应号）可归档，审计三列留痕", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      await linkFactArtifact(repo);

      const result = await uc.archiveResourceForReconciliation({
        artifactId: RESOURCE_ID,
        operatorOtterId: "otter-operator",
        evidence: "gh pr view 1378 --json state → MERGED",
      });

      expect(result.status).toBe("archived");
      expect(result.archiveEvidence).toContain("1378");
      const row = db.prepare(
        "SELECT status, archived_by_otter_id, archived_at, archive_evidence FROM linked_resources WHERE id = ?",
      ).get(RESOURCE_ID) as { status: string; archived_by_otter_id: string | null; archived_at: string | null; archive_evidence: string | null };
      expect(row.status).toBe("archived");
      expect(row.archived_by_otter_id).toBe("otter-operator");
      expect(row.archived_at).toBeTruthy();
      expect(row.archive_evidence).toContain("MERGED");
    } finally {
      db.close();
    }
  });

  it("拒绝面：非合入事实 / 无法解析 PR 号 / 无终态证据 / 号不匹配，四类均 fail-closed 不写库", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      // 每个子场景独立资源 ID（避免 UNIQUE 冲突），最后统一断言全部仍 active
      const ids = ["fact-a", "fact-b", "fact-c", "fact-d"];

      // 非合入事实（title 无「合入」）
      await linkFactArtifact(repo, { id: ids[0], title: "AI 雷达调研结论存档" });
      await expect(uc.archiveResourceForReconciliation({
        artifactId: ids[0], operatorOtterId: "otter-operator", evidence: "gh pr view 1378 --json state → MERGED",
      })).rejects.toThrow("仅限「合入事实」");

      // 合入事实但正文无 PR 号引用
      await linkFactArtifact(repo, { id: ids[1], title: "AI 雷达持久化入库完成（已合入）" });
      await expect(uc.archiveResourceForReconciliation({
        artifactId: ids[1], operatorOtterId: "otter-operator", evidence: "gh pr view 1378 --json state → MERGED",
      })).rejects.toThrow("无法解析 PR 号");

      // 合入事实但 evidence 无 PR 号与终态词
      await linkFactArtifact(repo, { id: ids[2] });
      await expect(uc.archiveResourceForReconciliation({
        artifactId: ids[2], operatorOtterId: "otter-operator", evidence: "看过了，没问题",
      })).rejects.toThrow(/终态/);

      // evidence 终态词在但提及的是别的 PR（号不匹配）
      await linkFactArtifact(repo, { id: ids[3] });
      await expect(uc.archiveResourceForReconciliation({
        artifactId: ids[3], operatorOtterId: "otter-operator", evidence: "gh pr view 9999 --json state → MERGED",
      })).rejects.toThrow(/终态/);

      for (const id of ids) {
        expect(db.prepare("SELECT status FROM linked_resources WHERE id = ?").pluck().get(id)).toBe("active");
      }
    } finally {
      db.close();
    }
  });

  it("无机器证据拒绝；重复归档按领域终态规则冲突，不产生第二写", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      await linkArtifact(repo);

      await expect(uc.archiveResourceForReconciliation({
        artifactId: RESOURCE_ID, operatorOtterId: "otter-operator", evidence: "   ",
      })).rejects.toMatchObject({ kind: "validation" });

      await uc.archiveResourceForReconciliation({
        artifactId: RESOURCE_ID, operatorOtterId: "otter-operator", evidence: "gh pr view 1801 --json state → MERGED",
      });
      await expect(uc.archiveResourceForReconciliation({
        artifactId: RESOURCE_ID, operatorOtterId: "otter-operator", evidence: "gh pr view 1801 --json state → MERGED",
      })).rejects.toMatchObject({ kind: "conflict" });
    } finally {
      db.close();
    }
  });

  it("工具入口：operator 由 ctx.otterId 注入，跨对话归档成功；普通 update_artifact_status 对非所属对话仍 404", async () => {
    const { db, repo, uc } = buildFixture();
    try {
      await linkArtifact(repo);
      const tool = makeTool(uc, "otter-scheduler");

      const result = await tool.execute("call-1", {
        artifactId: RESOURCE_ID,
        evidence: "gh pr view 1801 --json state → MERGED",
      });
      const payload = JSON.parse(result.content[0].text) as { archivedByOtterId: string; conversationId: string; status: string };
      expect(payload.status).toBe("archived");
      expect(payload.archivedByOtterId).toBe("otter-scheduler");
      expect(payload.conversationId).toBe(TARGET_CONVERSATION);

      // 网关反击（断言 1）：普通路径对该跨对话资源继续按 404 拒绝
      const client = { resource: buildResourceClient({ manageKeyInfo: uc } as never) } as unknown as OtterToolClient;
      const plainCtx: ToolContext = {
        client, otterId: "otter-other", conversationId: OPERATOR_CONVERSATION, currentMessageId: "msg-2",
      };
      const ordinaryTool = createUpdateArtifactStatusTool(plainCtx);
      await expect(ordinaryTool.execute("call-2", { artifactId: RESOURCE_ID, status: "archived" })).rejects.toMatchObject({ kind: "not_found" });
    } finally {
      db.close();
    }
  });
});
describe("archive_artifact_for_reconciliation 批量跨对话归档落库与审计（#2123）", () => {
  it("一次 items 调用跨两个来源对话归档合入 fact：好的归档且审计三列按各自 evidence 写入，坏的保留 active 并回报原因", async () => {
    const db = createTestDb();
    try {
      const now = new Date().toISOString();
      const convA = "conv-src-a";
      const convB = "conv-src-b";
      for (const id of [convA, convB]) {
        db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, id, "active", now, now);
      }
      const repo = new SqliteConversationRepository(db);
      const memoryIndex = { indexLinkedResource: async () => {} } as unknown as MemoryIndexGateway;
      const uc = new ManageKeyInfo(repo, memoryIndex);
      const client = { resource: buildResourceClient({ manageKeyInfo: uc } as never) } as unknown as OtterToolClient;
      const tool = createArchiveArtifactForReconciliationTool({
        client, otterId: "otter-recon", conversationId: "conv-recon", currentMessageId: "msg-b",
      });
      const seed = (id: string, conv: string, prNum: number) => repo.linkResource({
        id, conversationId: conv, resourceType: "fact", url: null,
        title: `里程碑交付完成（#${prNum} 已合入）`, content: null, category: null, userFlagged: false,
        metadata: null, linkedBy: "test", otterId: null, autoLinked: false,
        createdAt: now, status: "active", groupId: null, supersededBy: null,
        archivedByOtterId: null, archivedAt: null, archiveEvidence: null,
      });
      await seed("batch-1", convA, 2101);
      await seed("batch-2", convB, 2102);
      await seed("batch-bad", convA, 2103);

      const res = await tool.execute("call-batch", {
        items: [
          { artifactId: "batch-1", evidence: "gh pr view 2101 --json state → MERGED" },
          { artifactId: "batch-bad", evidence: "gh pr view 9998 --json state → OPEN（非终态）" },
          { artifactId: "batch-2", evidence: "gh pr view 2102 --json state → MERGED" },
        ],
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse(res.content[0].text);
      expect(body).toMatchObject({ total: 3, archived: 2, failed: 1 });

      const rows = db.prepare(
        "SELECT id, status, archived_by_otter_id, archive_evidence FROM linked_resources WHERE id IN ('batch-1','batch-2','batch-bad') ORDER BY id",
      ).all() as Array<{ id: string; status: string; archived_by_otter_id: string | null; archive_evidence: string | null }>;
      expect(rows.find(r => r.id === "batch-1")).toMatchObject({ status: "archived", archived_by_otter_id: "otter-recon" });
      expect(rows.find(r => r.id === "batch-1")!.archive_evidence).toContain("2101");
      expect(rows.find(r => r.id === "batch-2")).toMatchObject({ status: "archived", archived_by_otter_id: "otter-recon" });
      expect(rows.find(r => r.id === "batch-2")!.archive_evidence).toContain("2102");
      expect(rows.find(r => r.id === "batch-bad")).toMatchObject({
        status: "active", archived_by_otter_id: null, archive_evidence: null,
      });
    } finally {
      db.close();
    }
  });
});
