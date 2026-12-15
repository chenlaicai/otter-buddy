import * as path from "node:path";
import { createHash } from "crypto";
import type { FileSystemGateway } from "@usecases/ports/file-system-gateway";
import type { FeatureRepository } from "./feature-repository";
import type { ResearchRepository } from "./research-repository";
import type { MemoryIndexGateway } from "../conversation/memory-index-gateway";
import type { Logger } from "@usecases/ports/logger";
import { parseFrontmatterFromContent } from "./frontmatter-parse";
import { validateFeatureFrontmatter, validateResearchFrontmatter } from "@entities/document/frontmatter-validator";
import type { FeatureDocument, ChangeType, FeatureStatus } from "@entities/document/feature";
import type { ResearchDocument, ExplorationType, ResearchStatus } from "@entities/document/research";
import {
  isKnownChangeType,
  isKnownExplorationType,
  normalizeChangeType,
} from "@entities/document/known-values";
import { cleanMarkdownForFts } from "./markdown-noise-cleaner";
import { chunkMarkdown } from "./markdown-chunker";
import { scanDiskIds } from "./disk-id-scanner";

/** sync 执行选项 */
export interface SyncOptions {
  /** canonical rootDir（服务主仓绝对路径）：归档判定仅在此视角下启用。
   * 见 execute 内注释（归档-复活振荡案发）。 */
  canonicalRootDir?: string;
  /** 可选：只同步根目录下指定的一篇文档。不做需要完整目录视角的对账或归档。 */
  filePath?: string;
}

export interface SyncResult {
  synced: number;
  skipped: number;
  /** upsert 更新的文档数（内容指纹变了） */
  updated: number;
  archived: number;
  /** chunk entry 索引数（new + updated 分支累加 chunk 数），运维对照文档数×平均chunk数确认覆盖 */
  chunkEntriesIndexed: number;
  /** 未知枚举值等软警告，不阻断入库，进健康端点暴露 */
  warnings: string[];
  /** 磁盘有 DB 无的文档 ID（同步失败正向对账） */
  reconcileGaps: string[];
  /** supersedes 引用不存在的 ID（因果链悬空） */
  supersedesDangling: string[];
  errors: Array<{ file: string; error: string }>;
  /** canonical 守卫拦下的候选归档数（rootDir 非主仓时，
   * DB 有而 rootDir 磁盘无的文档不归档——worktree 部分检出是常态不是删除） */
  archiveGuarded: number;
}

/** 内容指纹，用于 upsert 判定（变更才 update + reindex） */
/** 指纹加入 bodyHash，文档改正文触发 reindex */
function featureFingerprint(doc: FeatureDocument): string {
  return [doc.title, doc.summary, doc.bodyHash, doc.changeType, doc.status, doc.filePath,
    JSON.stringify(doc.tags), JSON.stringify(doc.modules),
    JSON.stringify(doc.causalLinksFrom), JSON.stringify(doc.supersedes),
    doc.createdInConversationId ?? ""].join("|");
}

function researchFingerprint(doc: ResearchDocument): string {
  return [doc.title, doc.summary, doc.bodyHash, doc.explorationType, doc.status, doc.filePath,
    JSON.stringify(doc.tags), doc.conclusion ?? "",
    JSON.stringify(doc.causalLinksFrom), JSON.stringify(doc.supersedes),
    doc.createdInConversationId ?? ""].join("|");
}

/** 计算 body_hash（清理后 body 的 sha256 前 16 字符） */
/** 加版本前缀 "chunk-v1|"，版本变化触发全量 reindex 生成 chunk */
const CHUNKING_VERSION = "chunk-v1";
function computeBodyHash(cleanedBody: string): string | null {
  if (!cleanedBody) return null;
  return createHash("sha256").update(`${CHUNKING_VERSION}|${cleanedBody}`).digest("hex").slice(0, 16);
}

function parseTargetFilePath(filePath: string): { segments: string[]; type: "feature" | "research" } {
  const segments = filePath.split("/");
  const [top, kind] = segments;
  if (top !== "docs" || (kind !== "features" && kind !== "research")
    || segments.length < 3 || !filePath.endsWith(".md")
    || filePath.includes("\\") || filePath.includes(":") || filePath.includes("\0")
    || segments.some(part => part === "" || part === "." || part === "..")) {
    throw new Error("file_path 必须是相对于扫描根目录、位于 docs/features/ 或 docs/research/ 下的 .md 文件路径");
  }
  return { segments, type: kind === "features" ? "feature" : "research" };
}

type SyncLocation = { filePath: string; selectedOnly: boolean };

function assertSelectedDocumentPath(location: SyncLocation, existingPath?: string): void {
  // 文档路径范围不等于编号范围；部分视角不能把已有文档迁到本次选中的路径。
  if (location.selectedOnly && existingPath !== undefined && existingPath !== location.filePath) {
    throw new Error("目标文档编号已关联另一路径，单篇同步不会迁移已有文档；请先核对编号与文档路径");
  }
}

export class SyncDocuments {
  constructor(
    private readonly fs: FileSystemGateway,
    private readonly featureRepo: FeatureRepository,
    private readonly researchRepo: ResearchRepository,
    private readonly memoryIndex: MemoryIndexGateway,
    private readonly logger: Logger
  ) {}

  async execute(rootDir: string, options?: SyncOptions): Promise<SyncResult> {
    const startTime = Date.now();
    const result: SyncResult = {
      synced: 0, skipped: 0, updated: 0, archived: 0, chunkEntriesIndexed: 0,
      warnings: [], reconcileGaps: [], supersedesDangling: [], errors: [],
      archiveGuarded: 0,
    };

    /** 归档只在 canonical rootDir（服务主仓）视角下生效。
     * 案发：sync_docs(rootDir=worktree) 时 worktree 检出比主仓少文档是常态，
     * archiveDeletedDocuments 见「该 rootDir 下无此文件」即归档，主仓独有文档被批量
     * 误归档（实测 1133/1137 archived）；下轮主仓 sync 因 fingerprint 含 status 全量
     * mismatch → 全量 reindex 重灌 ~6200 embedding 任务 → 向量级联删白算，队列不收敛。
     * 归档语义 =「文档从仓库删除」，只有主仓视角有资格判定。不传 canonicalRootDir
     * 时保持旧行为（归档启用，兼容存量调用方与测试）。 */
    const { canonicalRootDir, filePath } = options ?? {};
    const archiveEnabled = filePath === undefined
      && (!canonicalRootDir || path.resolve(canonicalRootDir) === path.resolve(rootDir));

    this.logger.info('Document sync started', {
      action: 'sync_start',
      rootDir,
      filePath,
      canonicalRootDir: canonicalRootDir ?? rootDir,
      archiveEnabled,
    });

    if (filePath === undefined) {
      await this.syncDirectory(rootDir, "docs/features", "feature", result);
      await this.syncDirectory(rootDir, "docs/research", "research", result);
      /** 正向对账在归档前，避免归档操作干扰 gap 判定 */
      await this.reconcileSync(rootDir, result);
      await this.archiveDeletedDocuments(rootDir, result, archiveEnabled);
    } else {
      // 单篇调用没有完整目录视角，即使根目录是主仓，也不能对其他文档下对账或归档结论。
      await this.syncTarget(rootDir, filePath, result);
    }

    const duration = Date.now() - startTime;
    this.logger.info('Document sync completed', {
      synced: result.synced, skipped: result.skipped, updated: result.updated,
      archived: result.archived, chunkEntriesIndexed: result.chunkEntriesIndexed,
      errors: result.errors.length,
      warnings: result.warnings.length, reconcileGaps: result.reconcileGaps.length,
      supersedesDangling: result.supersedesDangling.length,
      archiveGuarded: result.archiveGuarded,
      duration, action: 'sync_complete',
    });
    // 把 errors/warnings/reconcileGaps/supersedesDangling 的具体内容
    // 也打到日志——之前只打 count，导致 gap 根因只能反推（违反"运行时可观测"原则）
    if (result.errors.length > 0) {
      this.logger.error('Sync errors detail', undefined, {
        errors: result.errors, action: 'sync_errors_detail',
      });
    }
    if (result.warnings.length > 0) {
      this.logger.warn('Sync warnings detail', {
        warnings: result.warnings, action: 'sync_warnings_detail',
      });
    }

    return result;
  }

  private async syncTarget(rootDir: string, filePath: string, result: SyncResult): Promise<void> {
    let file = filePath;
    try {
      const { segments, type } = parseTargetFilePath(filePath);
      // 只查沿途目录条目；不递归读取无关文档，也不把符号链接当成普通目录或文档。
      let parent = rootDir;
      for (const [index, name] of segments.entries()) {
        const entry = (await this.fs.readDir(parent)).find(item => item.name === name);
        const last = index === segments.length - 1;
        if (!entry || (last ? !entry.isFile() : !entry.isDirectory())) {
          throw new Error("目标不存在或不是普通 Markdown 文件（不接受符号链接）");
        }
        parent = path.join(parent, name);
      }
      file = parent;
      await this.syncFile(rootDir, file, type, result, true);
    } catch (error) {
      result.errors.push({ file, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async syncDirectory(
    rootDir: string,
    dir: string,
    type: "feature" | "research",
    result: SyncResult
  ): Promise<void> {
    const fullPath = path.join(rootDir, dir);
    const files = await this.scanMarkdownFiles(fullPath);

    for (const file of files) {
      try {
        await this.syncFile(rootDir, file, type, result);
      } catch (error) {
        result.errors.push({
          file,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async syncFile(
    rootDir: string,
    file: string,
    type: "feature" | "research",
    result: SyncResult,
    selectedOnly = false,
  ): Promise<void> {
    const relativePath = path.relative(rootDir, file);
    const content = await this.fs.readFile(file);
    // 接住 body（parseFrontmatterFromContent 已返回，原调用方丢弃）
    const { frontmatter, content: rawBody } = parseFrontmatterFromContent(content);

    const validation =
      type === "feature"
        ? validateFeatureFrontmatter(frontmatter, relativePath)
        : validateResearchFrontmatter(frontmatter, relativePath);

    if (!validation.valid) {
      result.errors.push({ file, error: validation.errors.join("; ") });
      return;
    }

    if (validation.warnings.length > 0) {
      const id = frontmatter.id as string;
      for (const w of validation.warnings) result.warnings.push(`${id}: ${w}`);
    }

    // 清理 markdown 噪声（代码围栏/标题井号/列表符号等）防 trigram 索引污染
    // 同时保留 rawBody（给 chunkMarkdown 切分）和 cleanedBody（给 computeBodyHash）
    const cleanedBody = cleanMarkdownForFts(rawBody);

    const location = { filePath: relativePath, selectedOnly };
    if (type === "feature") {
      await this.syncFeatureDoc(frontmatter, location, rawBody, cleanedBody, result);
    } else {
      await this.syncResearchDoc(frontmatter, location, rawBody, cleanedBody, result);
    }
  }

  /** id 漂移诊断——磁盘文档 id 与同 file_path 的 DB 记录 id 不一致。
   *
   * 历史案例：（文档）vs F20260731mmr（DB，同 file_path），
   * insert 撞 file_path 唯一索引，报裸 SQLite 文本「UNIQUE constraint failed」，
   * 根因只能反推。此函数把漂移对查出来，报结构化错误（含修复指引）。
   *
   * 注意：只诊断不自动修复——改 DB id 涉及 memory_entries.source_id 迁移，
   * 是策略决策不是 sync 的职责（详见 特性文档「非目标」）。 */
  private buildIdDriftError(
    diskId: string,
    dbId: string,
    filePath: string,
  ): string {
    return (
      `ID drift: frontmatter id ${diskId} != DB record id ${dbId} at same file_path ${filePath}. ` +
      `Insert would violate file_path unique index. ` +
      `Fix: align frontmatter id with DB id (recommended, see F20260901dsyn #637), ` +
      `or migrate the DB record id (requires memory_entries source_id migration).`
    );
  }

  private async syncFeatureDoc(
    fm: Record<string, unknown>,
    location: SyncLocation,
    rawBody: string,
    cleanedBody: string,
    result: SyncResult,
  ): Promise<void> {
    const { filePath } = location;
    const doc = this.buildFeatureDocument(fm, filePath, cleanedBody);
    const existing = await this.featureRepo.findById(doc.id);
    assertSelectedDocumentPath(location, existing?.filePath);
    const meta = {
      doc_type: "feature" as const, title: doc.title, change_type: doc.changeType, tags: doc.tags,
      modules: doc.modules, from: doc.causalLinksFrom, supersedes: doc.supersedes,
    };
    if (!existing) {
      /** insert 前查同 file_path 记录，提前识别 id 漂移，
       * 避免裸 UNIQUE 报错（sync 对 id 漂移无自愈，至少要让根因可读） */
      const byPath = await this.featureRepo.findByFilePath(doc.filePath);
      if (byPath && byPath.id !== doc.id) {
        result.errors.push({
          file: filePath,
          error: this.buildIdDriftError(doc.id, byPath.id, doc.filePath),
        });
        return;
      }
      await this.featureRepo.insert(doc);
      await this.memoryIndex.indexFeature(doc.id, doc.summary, meta);
      const chunks = chunkMarkdown(rawBody);
      await this.memoryIndex.indexFeatureChunks(doc.id, chunks, meta);
      result.synced++;
      result.chunkEntriesIndexed += chunks.length;
    } else if (featureFingerprint(doc) !== featureFingerprint(existing)) {
      await this.featureRepo.updateContent(doc);
      await this.memoryIndex.indexFeature(doc.id, doc.summary, meta);
      const chunks = chunkMarkdown(rawBody);
      await this.memoryIndex.indexFeatureChunks(doc.id, chunks, meta);
      result.updated++;
      result.chunkEntriesIndexed += chunks.length;
    } else {
      result.skipped++;
    }
  }

  private async syncResearchDoc(
    fm: Record<string, unknown>,
    location: SyncLocation,
    rawBody: string,
    cleanedBody: string,
    result: SyncResult,
  ): Promise<void> {
    const { filePath } = location;
    const doc = this.buildResearchDocument(fm, filePath, cleanedBody);
    const existing = await this.researchRepo.findById(doc.id);
    assertSelectedDocumentPath(location, existing?.filePath);
    const meta = {
      doc_type: "research" as const, title: doc.title, exploration_type: doc.explorationType, tags: doc.tags,
      conclusion: doc.conclusion, from: doc.causalLinksFrom, supersedes: doc.supersedes,
    };
    if (!existing) {
      /** 同 syncFeatureDoc 的 id 漂移诊断 */
      const byPath = await this.researchRepo.findByFilePath(doc.filePath);
      if (byPath && byPath.id !== doc.id) {
        result.errors.push({
          file: filePath,
          error: this.buildIdDriftError(doc.id, byPath.id, doc.filePath),
        });
        return;
      }
      await this.researchRepo.insert(doc);
      await this.memoryIndex.indexResearch(doc.id, doc.summary, meta);
      const chunks = chunkMarkdown(rawBody);
      await this.memoryIndex.indexResearchChunks(doc.id, chunks, meta);
      result.synced++;
      result.chunkEntriesIndexed += chunks.length;
    } else if (researchFingerprint(doc) !== researchFingerprint(existing)) {
      await this.researchRepo.updateContent(doc);
      await this.memoryIndex.indexResearch(doc.id, doc.summary, meta);
      const chunks = chunkMarkdown(rawBody);
      await this.memoryIndex.indexResearchChunks(doc.id, chunks, meta);
      result.updated++;
      result.chunkEntriesIndexed += chunks.length;
    } else {
      result.skipped++;
    }
  }

  /**
   * 正向对账。
   * 检测：磁盘有 DB 无（同步失败）、supersedes 悬空引用（因果链断裂）。
   * 与 archiveDeletedDocuments 互补：后者检测 DB 有磁盘无（归档）。
   */
  private async reconcileSync(rootDir: string, result: SyncResult): Promise<void> {
    await this.reconcileType(rootDir, "docs/features", this.featureRepo, result);
    await this.reconcileType(rootDir, "docs/research", this.researchRepo, result);

    if (result.reconcileGaps.length > 0) {
      this.logger.error(
        `Reconcile gaps: ${result.reconcileGaps.length} documents on disk but not in DB`,
        undefined,
        { gaps: result.reconcileGaps, action: 'reconcile_gaps' },
      );
    }
    if (result.supersedesDangling.length > 0) {
      this.logger.warn(`Dangling supersedes references: ${result.supersedesDangling.length}`, {
        dangling: result.supersedesDangling, action: 'supersedes_dangling',
      });
    }
  }

  private async reconcileType<T extends { id: string; status: string; supersedes: string[] }>(
    rootDir: string,
    dir: string,
    repo: { findAll(): Promise<T[]> },
    result: SyncResult,
  ): Promise<void> {
    const diskIdMap = await scanDiskIds(this.fs, path.join(rootDir, dir), this.logger);
    const diskIds = new Set(diskIdMap.keys());
    const dbDocs = await repo.findAll();
    const dbIds = new Set(dbDocs.filter(d => d.status !== "archived").map(d => d.id));
    // supersedes 引用检查用全量 ID（含 archived），归档文档作为引用目标仍合法
    const allDbIds = new Set(dbDocs.map(d => d.id));
    for (const id of diskIds) {
      if (!dbIds.has(id)) result.reconcileGaps.push(id);
    }
    for (const d of dbDocs) {
      for (const sup of d.supersedes) {
        if (!allDbIds.has(sup) && !diskIds.has(sup)) {
          result.supersedesDangling.push(`${d.id} -> ${sup}`);
        }
      }
    }
  }

  private async archiveDeletedDocuments(rootDir: string, result: SyncResult, archiveEnabled: boolean): Promise<void> {
    /** 归档守卫——rootDir 非主仓时（worktree 部分检出/验证目录），
     * 「该 rootDir 下无此文件」不等于「文档已删除」。跳过归档并计数（archiveGuarded），
     * 下一轮主仓 sync 会给出权威判定。 */
    if (!archiveEnabled) {
      const guarded = await this.countAbsentDocs(rootDir);
      if (guarded > 0) {
        result.archiveGuarded = guarded;
        this.logger.warn(
          `Archive skipped (non-canonical rootDir ${rootDir}): ${guarded} documents absent from this root stay unarchived`,
          { action: 'sync_archive_guarded', rootDir, guarded },
        );
      }
      return;
    }
    const dbFeatures = await this.featureRepo.findAll();
    for (const doc of dbFeatures) {
      if (doc.status === "archived") continue;
      if (!(await this.fs.exists(path.join(rootDir, doc.filePath)))) {
        await this.featureRepo.updateStatus(doc.id, "archived");
        result.archived++;
      }
    }

    const dbResearch = await this.researchRepo.findAll();
    for (const doc of dbResearch) {
      if (doc.status === "archived") continue;
      if (!(await this.fs.exists(path.join(rootDir, doc.filePath)))) {
        await this.researchRepo.updateStatus(doc.id, "archived");
        result.archived++;
      }
    }
  }

  /** 归档守卫计数——DB 中非 archived 且在 rootDir 磁盘不存在的文档数（feature+research） */
  private async countAbsentDocs(rootDir: string): Promise<number> {
    let guarded = 0;
    for (const doc of await this.featureRepo.findAll()) {
      if (doc.status !== "archived" && !(await this.fs.exists(path.join(rootDir, doc.filePath)))) guarded++;
    }
    for (const doc of await this.researchRepo.findAll()) {
      if (doc.status !== "archived" && !(await this.fs.exists(path.join(rootDir, doc.filePath)))) guarded++;
    }
    return guarded;
  }

  private async scanMarkdownFiles(dir: string): Promise<string[]> {
    const results: string[] = [];
    try {
      const entries = await this.fs.readDir(dir);
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const subFiles = await this.scanMarkdownFiles(fullPath);
          results.push(...subFiles);
        } else if (entry.name.endsWith(".md")) {
          results.push(fullPath);
        }
      }
    } catch {
      // 目录不存在，忽略
    }
    return results;
  }

  private buildFeatureDocument(
    fm: Record<string, unknown>,
    filePath: string,
    body: string
  ): FeatureDocument {
    const causalLinks = fm.causal_links as Record<string, unknown> | undefined;
    // 未知枚举值 fallback 到默认，防 as 强转使类型安全形同虚设
    const ct = (fm.change_type as string) || "feature";
    return {
      id: fm.id as string,
      title: fm.title as string,
      summary: (fm.summary as string).trim(),
      bodyHash: computeBodyHash(body),
      // 归一值落库（' fix '/'bugfix' 判合法后存规范值，DB 不进脏值）
      changeType: (isKnownChangeType(ct) ? normalizeChangeType(ct) : "feature") as ChangeType,
      // status 已脱离 frontmatter 输入：活文档固定 active，archived 只由 sync 归档逻辑写入
      status: "active" as FeatureStatus,
      tags: Array.isArray(fm.tags) ? (fm.tags as string[]) : [],
      modules: Array.isArray(fm.modules) ? (fm.modules as string[]) : [],
      causalLinksFrom: Array.isArray(causalLinks?.from)
        ? (causalLinks.from as string[])
        : [],
      supersedes: Array.isArray(fm.supersedes)
        ? (fm.supersedes as string[])
        : [],
      filePath,
      createdAt: (fm.created_at as string) || new Date().toISOString(),
      createdInConversationId: (fm.created_in_conversation as string) || null,
    };
  }

  private buildResearchDocument(
    fm: Record<string, unknown>,
    filePath: string,
    body: string
  ): ResearchDocument {
    const causalLinks = fm.causal_links as Record<string, unknown> | undefined;
    const et = (fm.exploration_type as string) || "technical";
    return {
      id: fm.id as string,
      title: fm.title as string,
      summary: (fm.summary as string).trim(),
      bodyHash: computeBodyHash(body),
      explorationType: (isKnownExplorationType(et) ? et : "technical") as ExplorationType,
      // status 已脱离 frontmatter 输入：活文档固定 active，archived 只由 sync 归档逻辑写入
      status: "active" as ResearchStatus,
      tags: Array.isArray(fm.tags) ? (fm.tags as string[]) : [],
      conclusion: (fm.conclusion as string) || null,
      causalLinksFrom: Array.isArray(causalLinks?.from)
        ? (causalLinks.from as string[])
        : [],
      supersedes: Array.isArray(fm.supersedes)
        ? (fm.supersedes as string[])
        : [],
      filePath,
      createdAt: (fm.created_at as string) || new Date().toISOString(),
      createdInConversationId: (fm.created_in_conversation as string) || null,
    };
  }
}
