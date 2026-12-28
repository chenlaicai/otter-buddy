import type { AgentTool, ToolContext } from "@usecases/ports/agent-tools";
import { textResponse, errorResponse } from "@usecases/ports/agent-tools";
import { DomainError } from "@entities/errors";

/**
 * content 预览截断。按 code point（而非 UTF-16 code unit）切片，
 * 避免 slice() 切断 emoji 等代理对产生乱码。
 */
function truncateContentPreview(content: string | null, maxCodePoints = 200): string | null {
  if (!content) return content;
  const chars = Array.from(content);
  return chars.length > maxCodePoints ? chars.slice(0, maxCodePoints).join("") + "…(已截断)" : content;
}

export function createListArtifactsTool(ctx: ToolContext): AgentTool {
  return {
    name: "list_artifacts",
    description: "查询当前对话的产物清单（linked resources）. When: 看本场对话产出过哪些资源（PR/file/fact 等）/ 找之前登记的产物. Output: 产物列表，可按 status/resourceType/groupId 过滤. TIP: 不传 status 返回 active+superseded（排除 archived）.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "superseded", "archived"], description: "按状态过滤（不传则排除 archived）" },
        resourceType: { type: "string", description: "按资源类型过滤（fact/pr/worktree/branch/file/url/game）" },
        groupId: { type: "string", description: "按分组键过滤（目标仓特性编号或工作键，如 track_work 的 workId / wk: 前缀键）" },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const status = params.status as string | undefined;
      const resourceType = params.resourceType as string | undefined;
      const groupId = params.groupId as string | undefined;

      let resources;
      if (groupId) {
        resources = await ctx.client.resource.listByGroup(ctx.conversationId, groupId);
      } else {
        resources = await ctx.client.resource.list(ctx.conversationId, {
          status: status as "active" | "superseded" | "archived" | undefined,
          resourceType,
        });
      }

      if (status) {
        resources = resources.filter(r => r.status === status);
      } else {
        resources = resources.filter(r => r.status !== "archived");
      }

      if (resourceType) {
        resources = resources.filter(r => r.resourceType === resourceType);
      }

      return textResponse(JSON.stringify(resources.map(r => ({
        id: r.id, resourceType: r.resourceType, url: r.url, title: r.title,
        content: truncateContentPreview(r.content),
        category: r.category, userFlagged: r.userFlagged,
        status: r.status, groupId: r.groupId, supersededBy: r.supersededBy,
      }))));
    },
  };
}

const RECONCILIATION_BATCH_MAX = 200;

async function archiveBatchItemForReconciliation(ctx: ToolContext, raw: unknown): Promise<Record<string, unknown>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { artifactId: null, ok: false, error: "条目须为 { artifactId, evidence } 对象" };
  }
  const item = raw as Record<string, unknown>;
  const artifactId = typeof item.artifactId === "string" ? item.artifactId.trim() : "";
  const evidence = typeof item.evidence === "string" ? item.evidence.trim() : "";
  if (!artifactId || !evidence) {
    return { artifactId: artifactId || null, ok: false, error: "artifactId 与 evidence 均须非空" };
  }
  try {
    const resource = await ctx.client.resource.archiveForReconciliation({
      artifactId,
      operatorOtterId: ctx.otterId,
      evidence,
    });
    return {
      artifactId: resource.id,
      ok: true,
      resourceType: resource.resourceType,
      conversationId: resource.conversationId,
      status: resource.status,
      archivedAt: resource.archivedAt,
    };
  } catch (err) {
    return { artifactId, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeBatchArchiveForReconciliation(ctx: ToolContext, rawItems: unknown) {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > RECONCILIATION_BATCH_MAX) {
    return errorResponse(`[错误] items 须为 1-${RECONCILIATION_BATCH_MAX} 条的数组`);
  }
  const results: Array<Record<string, unknown>> = [];
  for (const raw of rawItems) {
    results.push(await archiveBatchItemForReconciliation(ctx, raw));
  }
  const archived = results.filter(r => r.ok === true).length;
  return textResponse(JSON.stringify({
    total: rawItems.length,
    archived,
    failed: rawItems.length - archived,
    results,
  }));
}

export function createArchiveArtifactForReconciliationTool(ctx: ToolContext): AgentTool {
  return {
    name: "archive_artifact_for_reconciliation",
    description: "受控对账归档：把其他对话的机械终态产物归档的唯一合法入口（支持单件或批量）。可归档：pr/worktree/branch（gh pr view 判 MERGED/CLOSED / worktree 路径不存在 / branch PR 已合入）；合入事实 fact（title 含「合入」+ title 含 #N PR 号——合入声明所在处，content 提及的号不参与绑定 + evidence 含该 PR 号与 MERGED/CLOSED 关键词，自由文本可）——与日报产物清单对账段口径一致. When: 每日产物清单对账段——跨对话扫到 active 且机器证据在手的终态产物；候选多时用批量 items（单批 ≤200）一次提交，逐条核对返回 archived/failed. Not for: 非合入事实/无 PR 号/证据不含终态关键词的 fact（fail-closed，报分类错误）；file/url/game 资源；当前对话自己的产物（用 update_artifact_status 更直接）；superseded 状态变更. GOTCHA: 两种互斥模式：①单件传 artifactId+evidence（返回原单件对象）；②批量传 items=[{artifactId, evidence}]（每条带自己的 evidence，返回 {total, archived, failed, results}；部分失败不置 isError 也不阻断其余条目，逐条看 results[].error）。每条 evidence 写审计三列；operator 由系统按当前獭注入；普通 update_artifact_status 对非所属对话仍 404.",
    parameters: {
      type: "object",
      properties: {
        artifactId: { type: "string", description: "产物 ID（linked_resource ID，可跨对话）——单件模式与 evidence 一起传；批量模式改传 items" },
        evidence: { type: "string", description: "机器证据：pr/worktree/branch 如 gh pr view 1801 --json state → MERGED / worktree 路径不存在 / 分支 PR 已合入；fact 类含该 PR 号（#N 或 gh pr view <N>）+ MERGED/CLOSED 关键词即可" },
        items: {
          type: "array",
          description: "批量模式：1-200 个 { artifactId, evidence }，逐条走同一对账归档用例与审计，不可与顶层 artifactId 或 evidence 同传",
          maxItems: RECONCILIATION_BATCH_MAX,
          items: {
            type: "object",
            properties: {
              artifactId: { type: "string", description: "产物 ID" },
              evidence: { type: "string", description: "该条产物的机器证据（fact 须含本 fact 的 PR 号与终态词）" },
            },
            required: ["artifactId", "evidence"],
          },
        },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      if (params.items !== undefined) {
        if (params.artifactId !== undefined || params.evidence !== undefined) {
          return errorResponse("[错误] items 批量模式与顶层 artifactId / evidence 不可混传，请二选一（每条 evidence 放进 items 元素内）");
        }
        return executeBatchArchiveForReconciliation(ctx, params.items);
      }

      const artifactId = typeof params.artifactId === "string" ? params.artifactId.trim() : "";
      const evidence = typeof params.evidence === "string" ? params.evidence.trim() : "";
      if (!artifactId || !evidence) {
        return errorResponse("[错误] 单件模式 artifactId 与 evidence 均须非空；批量模式请传 items: [{ artifactId, evidence }]");
      }

      const resource = await ctx.client.resource.archiveForReconciliation({
        artifactId,
        operatorOtterId: ctx.otterId,
        evidence,
      });
      return textResponse(JSON.stringify({
        id: resource.id,
        resourceType: resource.resourceType,
        conversationId: resource.conversationId,
        status: resource.status,
        archivedByOtterId: resource.archivedByOtterId,
        archivedAt: resource.archivedAt,
        archiveEvidence: resource.archiveEvidence,
      }));
    },
  };
}

/**
 * find_pr_artifacts：按完整 GitHub PR 链接精确查中枢登记。
 * 只读；仅 big 型可见（session-helpers / tool-manifest 白名单控制，本工具不判角色——
 * 执行不信任参数中的角色或对话）。业务读全部在 ManageKeyInfo.findPrArtifacts。
 */
export function createFindPrArtifactsTool(ctx: ToolContext): AgentTool {
  return {
    name: "find_pr_artifacts",
    description: "按完整 GitHub PR 链接精确查询中枢登记：归属对话、特性分组、产物生命周期状态（active/superseded/archived），并回同一对话同一分组的关联 worktree/branch. When: 拿到 PR 链接要核对登记/分组/归档状态（尤其跨对话场景，如 PR 合入后善后对账）. Not for: GitHub 上的合入状态（那是 gh pr view 的事）；本对话产物全量清单（用 list_artifacts 更直接）；模糊搜索（本工具无 SQL/全文能力）. Output: 匹配登记 + 关联机械产物（白名单投影，不含正文/metadata/绝对路径）+ 截断标记；查无登记=成功空结果，来源故障=isError. GOTCHA: 只接受完整 PR URL（https://github.com/<owner>/<repo>/pull/<编号>，大小写不敏感、允许尾斜杠/query/fragment）——裸号/子路径/其他 host/显式端口一律拒绝；分组关联不推断 PR 独占、不反映磁盘存在.",
    parameters: {
      type: "object",
      properties: {
        prUrl: { type: "string", description: "完整 GitHub PR 链接（https://github.com/<owner>/<repo>/pull/<编号>）" },
      },
      required: ["prUrl"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const prUrl = params.prUrl;
      if (typeof prUrl !== "string" || !prUrl.trim()) {
        return errorResponse("[错误] prUrl 必填——完整 GitHub PR 链接（https://github.com/<owner>/<repo>/pull/<编号>）");
      }
      try {
        const result = await ctx.client.resource.findPrArtifacts({ prUrl: prUrl.trim() });
        return textResponse(JSON.stringify({
          ...result,
          note: "登记与状态是中枢产物口径：分组关联不推断 PR 独占、不反映磁盘存在；GitHub 合入状态请用 gh pr view 核对。",
        }));
      } catch (err) {
        if (err instanceof DomainError && err.kind === "validation") {
          return errorResponse(`[错误] ${err.message}`);
        }
        // 来源故障与「查无登记」必须可区分（成功空结果不置 isError）
        return errorResponse(`[错误] 登记查询失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

export function createUpdateArtifactStatusTool(ctx: ToolContext): AgentTool {
  return {
    name: "update_artifact_status",
    description: "更新产物生命周期状态（superseded/archived）. When: 新版本产出后旧版本 superseded / PR 合入或资源失效 archived. Not for: 删除资源 → 不存在删除，只用状态管理. Output: 更新确认. GOTCHA: superseded 必须提供 supersededBy 指向新版本. BOUNDARY: 不可逆——状态变更后不能回退.",
    parameters: {
      type: "object",
      properties: {
        artifactId: { type: "string", description: "产物 ID（linked_resource ID）" },
        status: { type: "string", enum: ["superseded", "archived"], description: "目标状态" },
        supersededBy: { type: "string", description: "替代者的产物 ID（仅 superseded 时需要）" },
      },
      required: ["artifactId", "status"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const artifactId = params.artifactId as string;
      const targetStatus = params.status as string;
      const supersededBy = params.supersededBy as string | undefined;

      if (targetStatus !== "superseded" && targetStatus !== "archived") {
        return errorResponse("[错误] status 必须是 'superseded' 或 'archived'");
      }

      if (targetStatus === "superseded" && !supersededBy) {
        return errorResponse("[错误] status 为 'superseded' 时必须提供 supersededBy");
      }

      await ctx.client.resource.updateStatus(artifactId, ctx.conversationId, targetStatus, supersededBy);
      return textResponse(`Artifact ${artifactId} status updated to ${targetStatus}`);
    },
  };
}
