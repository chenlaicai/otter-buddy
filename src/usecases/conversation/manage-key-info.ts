import type {
  ArtifactIndex,
  ArtifactStatus,
  LinkedResource,
} from "@entities/conversation/conversation";
import { canTransitionArtifactStatus, checkMergeFactResource, isReconciliationArchivableType } from "@entities/conversation/conversation";
import { DomainError } from "@entities/errors";
import type { ConversationRepository } from "./conversation-repository";
import type { MemoryIndexGateway } from "./memory-index-gateway";
import { redactSecrets, redactMetadataSecrets } from "@usecases/security/redact-secrets";
import { parseGitHubPrUrl, canonicalGitHubPrUrl, PR_URL_INVALID_MESSAGE } from "@usecases/conversation/github-pr-identity";
// （）：白名单正则前后端唯一真相源——同引 api-contract
import { GAME_URL_PATTERN, GAME_URL_MESSAGE } from "@contract/api/key-info";

export interface LinkedResourceInput {
  conversationId: string;
  resourceType: string;
  url?: string;
  title?: string;
  content?: string;
  category?: string;
  metadata?: Record<string, unknown>;
  linkedBy: string;
  otterId?: string;
  autoLinked: boolean;
  groupId?: string;
}

/**
 * fact content 长度上限（JS UTF-16 code unit 计：中文 1:1，emoji 1:2）。
 * 工具层（tool-factory）与业务层共用同一常量，保证双层校验口径与消息一致（设计决策）。
 */
export const FACT_CONTENT_MAX_LENGTH = 500;
export const FACT_CONTENT_TOO_LONG_MESSAGE =
  "fact 类型资源的 content 不能超过 500 字符。长内容（方案、设计文档等）请先用 write 工具写入文件，再创建 resourceType='file' 的资源指向文件路径。";

/** 强制带 groupId 的资源类型。
 *  这些类型是「一次特性交付」的组成产物（PR/worktree/分支），漏传 groupId 会让
 *  list_artifacts 按组检索落空——gssf/ptun 两次都是检视抓到才补。fact/url/file 可独立
 * 存在（散点事实/外部链接/临时文件），维持可选。 */
export const GROUP_ID_REQUIRED_TYPES = new Set(["pr", "worktree", "branch"]);

/** find_pr_artifacts 匹配上限与关联上限——超出显式截断，不静默吞。 */
export const PR_ARTIFACT_MATCH_LIMIT = 20;
export const PR_ARTIFACT_RELATED_LIMIT = 20;

/** PR 登记匹配投影（白名单：不透传正文/metadata/绝对路径/linkedBy） */
export interface PrArtifactMatch {
  id: string;
  conversationId: string;
  groupId: string | null;
  status: ArtifactStatus;
  createdAt: string;
  /** 规范化 PR 链接（owner/repo 小写，无尾斜杠/query/fragment） */
  url: string;
}

/** 关联机械产物投影（同对话同分组的 worktree/branch） */
export interface PrArtifactRelated {
  id: string;
  resourceType: string;
  conversationId: string;
  groupId: string | null;
  status: ArtifactStatus;
  createdAt: string;
}

export interface PrArtifactLookupResult {
  query: { owner: string; repo: string; prNumber: number; canonicalUrl: string };
  matches: PrArtifactMatch[];
  related: PrArtifactRelated[];
  /** 候选顶到拉取上限（可能还有未取登记）时 true——宁多报不少报 */
  truncated: boolean;
  relatedTruncated: boolean;
}

export const GROUP_ID_REQUIRED_MESSAGE_PREFIX = "pr/worktree/branch 类型资源必须提供 groupId（分组键：跟随目标仓编号体系——目标仓定义了特性编号原样用它，如 F20260829xxxx；无编号体系时用工作键，如 track_work 的 workId 或 wk: 前缀键）";

export function validateGroupIdRequired(resourceType: string, groupId: string | undefined | null): DomainError | null {
  if (!GROUP_ID_REQUIRED_TYPES.has(resourceType)) return null;
  if (groupId && groupId.trim().length > 0) return null;
  return new DomainError(
    `${GROUP_ID_REQUIRED_MESSAGE_PREFIX}。漏传会让 list_artifacts 按组检索落空（gssf/ptun 两次案例，#580）`,
    "validation",
  );
}

/** game 型 url 白名单——仅本应用麻将牌局路由（全匹配，非前缀）。
 * 正则与报错文案来自 api-contract（前后端唯一真相源）；
 *  写入时固化数据卫生，防未来白名单扩展时存量脏数据变内嵌面。 */

export function validateGameUrl(resourceType: string, url: string | undefined | null): DomainError | null {
  if (resourceType !== "game") return null;
  if (url && GAME_URL_PATTERN.test(url)) return null;
  return new DomainError(GAME_URL_MESSAGE, "validation");
}

export class ManageKeyInfo {
  constructor(
    private readonly repo: ConversationRepository,
    private readonly memoryIndex: MemoryIndexGateway,
  ) {}

  private buildResource(input: LinkedResourceInput, fallbackGroupId?: string | null): LinkedResource {
    return {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      resourceType: input.resourceType,
      url: input.url ?? null,
      title: input.title ?? null,
      // fact 本体表（linked_resources.content）写入前脱敏——记忆索引侧由 StoreMemory 覆盖，本体表此前是明文旁路
      content: input.content ? redactSecrets(input.content) : null,
      category: input.category ?? null,
      userFlagged: false,
      metadata: input.metadata ? redactMetadataSecrets(input.metadata) : null,
      linkedBy: input.linkedBy,
      otterId: input.otterId ?? null,
      autoLinked: input.autoLinked,
      createdAt: new Date().toISOString(),
      status: "active",
      groupId: input.groupId ?? fallbackGroupId ?? null,
      supersededBy: null,
      archivedByOtterId: null,
      archivedAt: null,
      archiveEvidence: null,
    };
  }

  private validateInput(input: LinkedResourceInput): void {
    if (input.resourceType === "fact") {
      if (!input.content || input.content.trim().length === 0) {
        throw new DomainError("fact 类型资源必须提供 content", "validation");
      }
      if (input.content.length > FACT_CONTENT_MAX_LENGTH) {
        throw new DomainError(FACT_CONTENT_TOO_LONG_MESSAGE, "validation");
      }
    }
    if (input.resourceType !== "fact" && !input.url) {
      throw new DomainError("非 fact 类型资源必须提供 url", "validation");
    }
    // game 型 url 前缀白名单（必做——写入时固化数据卫生）
    const gameUrlErr = validateGameUrl(input.resourceType, input.url);
    if (gameUrlErr) throw gameUrlErr;
  }

  /** 索引内容取自已脱敏的 resource（二轮审视取 raw input 会让 fact 本体与 FTS 一致性依赖 StoreMemory 隐式脱敏） */
  private getIndexContent(resource: LinkedResource): string {
    return resource.resourceType === "fact"
      ? (resource.content ?? "")
      : (resource.url ?? "");
  }

  async linkResource(input: LinkedResourceInput): Promise<LinkedResource> {
    this.validateInput(input);
    // 直接创建 pr/worktree/branch 时 groupId 必填。supersede 路径不走
    // 这里（走 supersedeResource，允许继承旧组）——两条路径分开校验。
    const groupIdErr = validateGroupIdRequired(input.resourceType, input.groupId);
    if (groupIdErr) throw groupIdErr;
    const resource = this.buildResource(input);
    await this.repo.linkResource(resource);
    await this.memoryIndex.indexLinkedResource(resource.id, resource.conversationId, this.getIndexContent(resource), resource.resourceType);
    return resource;
  }

  /** 替代旧产物：旧→superseded，创建新→active（原子操作） */
  async supersedeResource(
    existingId: string,
    newInput: LinkedResourceInput,
  ): Promise<LinkedResource> {
    this.validateInput(newInput);
    const existing = await this.requireOwnedResource(existingId, newInput.conversationId);
    if (!canTransitionArtifactStatus(existing.status, "superseded")) {
      throw new DomainError(`Cannot supersede resource in status '${existing.status}'`, "conflict");
    }

    // supersede 校验 effective groupId（新输入优先，缺省继承旧组）。
    // 「无 groupId 重建 + supersede」是漏传的既定补救路径（ptun 案例实际用过），此处不能一刀切。
    const groupIdErr = validateGroupIdRequired(newInput.resourceType, newInput.groupId ?? existing.groupId);
    if (groupIdErr) throw groupIdErr;

    const newResource = this.buildResource(newInput, existing.groupId);
    await this.repo.supersedeLinkedResource(existingId, newResource);
    await this.memoryIndex.indexLinkedResource(newResource.id, newResource.conversationId, this.getIndexContent(newResource), newResource.resourceType);
    return newResource;
  }

  /** 未知 ID 与跨对话统一 404，所有资源写入口共用同一归属闸。 */
  private async requireOwnedResource(id: string, conversationId: string): Promise<LinkedResource> {
    const resource = await this.repo.getLinkedResourceById(id);
    if (!resource || resource.conversationId !== conversationId) {
      throw new DomainError(`LinkedResource ${id} not found in conversation ${conversationId}`, "not_found");
    }
    return resource;
  }

  /** 归档产物：conversation 归属不匹配与未知 ID 一样按 404 处理，防跨对话写。 */
  async archiveResource(id: string, conversationId: string): Promise<void> {
    const resource = await this.requireOwnedResource(id, conversationId);
    if (!canTransitionArtifactStatus(resource.status, "archived")) {
      throw new DomainError(`Cannot archive resource in status '${resource.status}'`, "conflict");
    }
    // repository 的条件更新与 DomainError(conflict) 兜底并发重复 DELETE；
    // 不依赖错误文案匹配，第二写不会生效，也不会泄漏为 500。
    await this.repo.updateResourceStatus(id, "archived");
  }

  /** 查询链接资源（支持 status/resourceType 过滤） */
  async getLinkedResources(conversationId: string, filters?: { status?: ArtifactStatus; resourceType?: string }): Promise<LinkedResource[]> {
    return this.repo.getLinkedResources(conversationId, filters);
  }

  /** 按 groupId 查询链接资源 */
  async getLinkedResourcesByGroup(conversationId: string, groupId: string): Promise<LinkedResource[]> {
    return this.repo.getLinkedResourcesByGroup(conversationId, groupId);
  }

  /**
   * 按完整 GitHub PR 链接精确查登记（find_pr_artifacts 的业务读）。
   *
   * 口径：
   * - 入参与存量登记同一身份定义（parseGitHubPrUrl）；非法输入 DomainError(validation)，不触发仓储读；
   * - 仓储预筛（完整身份 + 后缀边界 + kind='normal' 白名单，有序 limit+1）后逐行精确身份核验——
   *   LIKE 大小写不敏感会放进 PULL 大写等非身份行，身份裁决只认解析结果；
   * - 关联只认同一 conversationId + 同一非空 groupId 的 worktree/branch（分组关系，
   *   不推断 PR 独占、不反映磁盘存在、不代表 GitHub 状态）；
   * - 投影白名单：id/type/status/groupId/conversationId/createdAt（PR 附规范链接），
   *   不透传正文/metadata/绝对路径/linkedBy。
   */
  async findPrArtifacts(prUrl: string): Promise<PrArtifactLookupResult> {
    const identity = parseGitHubPrUrl(prUrl);
    if (!identity) throw new DomainError(PR_URL_INVALID_MESSAGE, "validation");
    const canonicalUrl = canonicalGitHubPrUrl(identity);

    const candidates = await this.repo.findPrRegistrationCandidates(canonicalUrl, PR_ARTIFACT_MATCH_LIMIT + 1);
    const verified = candidates.filter((r) => {
      if (!r.url) return false;
      const stored = parseGitHubPrUrl(r.url);
      return stored !== null
        && stored.owner === identity.owner && stored.repo === identity.repo && stored.prNumber === identity.prNumber;
    });
    // 候选顶到拉取上限 = 确还有未取登记（SQL 层身份条件完备——候选即精确身份行，见
    // findPrRegistrationCandidates 契约），截断语义如实上报而非假空
    const truncated = candidates.length > PR_ARTIFACT_MATCH_LIMIT;
    const matches: PrArtifactMatch[] = verified.slice(0, PR_ARTIFACT_MATCH_LIMIT).map((r) => ({
      id: r.id, conversationId: r.conversationId, groupId: r.groupId, status: r.status, createdAt: r.createdAt, url: canonicalUrl,
    }));

    // 关联：同一对话 + 同一非空 groupId 的 worktree/branch，跨组去重、稳定排序、总上限
    const groups = new Map<string, { conversationId: string; groupId: string }>();
    for (const m of matches) {
      if (m.groupId) groups.set(`${m.conversationId}\n${m.groupId}`, { conversationId: m.conversationId, groupId: m.groupId });
    }
    const relatedAll: LinkedResource[] = [];
    const seen = new Set<string>();
    for (const g of groups.values()) {
      const members = await this.repo.getLinkedResourcesByGroup(g.conversationId, g.groupId);
      for (const m of members) {
        if (m.resourceType !== "worktree" && m.resourceType !== "branch") continue;
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        relatedAll.push(m);
      }
    }
    relatedAll.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const relatedTruncated = relatedAll.length > PR_ARTIFACT_RELATED_LIMIT;
    const related: PrArtifactRelated[] = relatedAll.slice(0, PR_ARTIFACT_RELATED_LIMIT).map((r) => ({
      id: r.id, resourceType: r.resourceType, conversationId: r.conversationId, groupId: r.groupId, status: r.status, createdAt: r.createdAt,
    }));

    return {
      query: { owner: identity.owner, repo: identity.repo, prNumber: identity.prNumber, canonicalUrl },
      matches, related, truncated, relatedTruncated,
    };
  }

  /** 更新资源状态（归属 + 领域守卫校验） */
  async updateResourceStatus(id: string, conversationId: string, status: ArtifactStatus, supersededBy?: string): Promise<void> {
    const resource = await this.requireOwnedResource(id, conversationId);
    if (!canTransitionArtifactStatus(resource.status, status)) {
      throw new DomainError(`Cannot transition resource from '${resource.status}' to '${status}'`, "conflict");
    }
    if (status === "superseded" && !supersededBy) {
      throw new DomainError(`supersededBy is required when transitioning to 'superseded'`, "validation");
    }
    await this.repo.updateResourceStatus(id, status, supersededBy);
  }

  /**
   * 受控对账归档：跨对话机械终态归档的唯一合法入口。
   *
   * 与普通 update_artifact_status 的关键差异：
   * 1. 不需 conversation 归属——按资源 ID 全局定位（resolve 目标是别的对话的产物）；
   * 2. 只能归档（status → archived），不能 superseded / 不能改其他字段；
   * 3. 机械终态可判资源类型 = pr/worktree/branch + 「合入事实」fact（格式硬约束判据见实体层——
   *    evidence 须整体匹配单行模板 `gh pr view <N> --json state → MERGED/CLOSED`）——file/url/game 及非合入 fact 一律拒绝；
   * 4. 必须附机器证据（如 `gh pr view 1801 --json state → MERGED`），写入审计列；
   * 5. 审计三列（archivedByOtterId / archivedAt / archiveEvidence）与目标 conversation 均留痕。
   *
   * 用途收口在每日健康检查的「产物清单对账段」；普通对话里的 update_artifact_status
   * 仍按归属闸 404 跨对话写，不受本路径影响。
   */
  async archiveResourceForReconciliation(params: {
    artifactId: string;
    operatorOtterId: string;
    evidence: string;
  }): Promise<LinkedResource> {
    const resource = await this.repo.getLinkedResourceById(params.artifactId);
    if (!resource) {
      throw new DomainError(`LinkedResource ${params.artifactId} not found`, "not_found");
    }
    // 类型闸（契约统一，日报对账段真相源口径）：pr/worktree/branch 直接过；fact 走
    // merge-fact 格式硬约束判据（判据单一真相源在实体层 checkMergeFactResource）；file/url/game 拒绝。
    if (!isReconciliationArchivableType(resource.resourceType) && resource.resourceType !== "fact") {
      throw new DomainError(
        `非机械可判资源（${resource.resourceType}）不能经对账路径归档；仅 pr/worktree/branch 允许`,
        "validation",
      );
    }
    if (resource.resourceType === "fact") {
      const mergeFact = checkMergeFactResource(resource, params.evidence.trim());
      if (!mergeFact.ok) {
        const reasons: Record<string, string> = {
          not_merge_fact: "fact 归档仅限「合入事实」（title 须含「合入」）；非合入事实仍走原对话的 update_artifact_status",
          no_pr_number: "合入事实无法解析 PR 号（title 须含 #N 引用——合入声明所在处；content 提及的号不参与绑定）——无法机械核对，拒绝归档",
          no_terminal_evidence: "合入事实的 evidence 须整体匹配单行严格模板 gh pr view <PR号> --json state → MERGED/CLOSED（全行匹配、单倍空格、终态词大写、全行仅一个 PR 号；自由文本叙述不算 PR 终态证据）",
        };
        throw new DomainError(reasons[mergeFact.reason], "validation");
      }
    }
    if (!canTransitionArtifactStatus(resource.status, "archived")) {
      throw new DomainError(`Cannot archive resource in status '${resource.status}'`, "conflict");
    }
    const evidence = params.evidence.trim();
    if (evidence.length < 4) {
      throw new DomainError(
        "对账归档必须附带机器证据（如 gh pr view <N> --json state → MERGED）",
        "validation",
      );
    }
    const archivedAt = new Date().toISOString();
    await this.repo.updateResourceStatus(resource.id, "archived");
    await this.repo.updateResourceArchiveAudit(resource.id, {
      archivedByOtterId: params.operatorOtterId,
      archivedAt,
      archiveEvidence: evidence,
    });
    return {
      ...resource,
      status: "archived",
      archivedByOtterId: params.operatorOtterId,
      archivedAt,
      archiveEvidence: evidence,
    };
  }

  /** 产物总览：按 groupId 分组 */
  async getArtifactIndex(conversationId: string): Promise<ArtifactIndex> {
    const resources = await this.repo.getLinkedResources(conversationId);
    const ungrouped: LinkedResource[] = [];
    const groupMap = new Map<string, LinkedResource[]>();

    for (const r of resources) {
      if (r.groupId === null) {
        ungrouped.push(r);
      } else {
        const group = groupMap.get(r.groupId) ?? [];
        group.push(r);
        groupMap.set(r.groupId, group);
      }
    }

    const groups = Array.from(groupMap.entries()).map(([groupId, groupResources]) => ({
      groupId,
      resources: groupResources,
      latestActive: groupResources.filter(r => r.status === "active").at(-1) ?? null,
    }));

    return { ungrouped, groups };
  }

  async flagResource(id: string, conversationId: string, flagged: boolean): Promise<void> {
    await this.requireOwnedResource(id, conversationId);
    await this.repo.flagResource(id, flagged);
  }
}
