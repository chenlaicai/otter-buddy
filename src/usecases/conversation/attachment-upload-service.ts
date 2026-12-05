/**
 * 附件上传管线（多模态）。
 *
 * 流程：流式读取（Content-Length 预检 + 流式计数）→ MIME 双路径校验 →
 * 图片 sharp resize 2048px 落盘 / 文档直落盘 → sha256（落盘后字节）→
 * 撞唯一索引返回已有行 id（去重，不重复落盘）。
 *
 * 每轮 ≤2 图为 vision 注入侧的硬限制（dispatch-chain-engine）；
 * 上传侧不限制单次上传图片数（攒多张分多条消息发是合法用法）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type { Readable } from "node:stream";
import { attachmentLocator, OPAQUE_ATTACHMENT_MIME, resolveAttachmentPath } from "./attachment-storage";
import type { Attachment } from "@entities/conversation/attachment";
import { DomainError } from "@entities/errors";
import type { AttachmentRepository } from "./attachment-repository";
import { sniffType, sanitizeOriginalName, sizeLimitFor } from "./upload-validation";
import type { DetectedType } from "./upload-validation";
import type { Logger } from "@usecases/ports/logger";

/** 图片落盘 resize 上限（长短边均不超过；本期妥协：注入尺寸消费策略与资产存储合一） */
const IMAGE_MAX_DIMENSION = 2048;

export interface AttachmentStorageConfig {
  storageRoot: string;
  maxImageBytes: number;
  maxDocumentBytes: number;
}

/** 上传输入：流式字节 + 元信息（来自 multipart 字段） */
export interface UploadInput {
  /** 原始文件字节流（multipart 文件流） */
  stream: Readable;
  /** 客户端声明的原始文件名（不可信，仅作探嗅辅助与展示清洗源） */
  originalName: string;
  /** 客户端声明的 MIME（不可信，服务端双路径校验说了算） */
  declaredMimeType: string;
  /** 上传者（user 或 otter id；飞书 为 sender 身份） */
  uploaderId: string;
  /** Only the Web conversation endpoint may opt in to opaque storage. */
  allowOpaque?: boolean;
  isTruncated?: () => boolean;
}

/** MIME → 存储扩展名（表驱动；扩 audio/video/pdf） */
const MIME_EXTENSION_MAP: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json",
  "audio/wav": ".wav",
  "audio/mpeg": ".mp3",
  "video/mp4": ".mp4",
  "application/pdf": ".pdf",
};

function extForMime(mimeType: string): string {
  return MIME_EXTENSION_MAP[mimeType] ?? "";
}

/** kind 人类可读名（错误消息用，扩展） */
function kindLabel(kind: "image" | "document" | "audio" | "video"): string {
  return kind === "image" ? "图片" : kind === "audio" ? "音频" : kind === "video" ? "视频" : "文档";
}

export class AttachmentUploadService {
  constructor(
    private readonly repo: AttachmentRepository,
    private readonly config: AttachmentStorageConfig,
    private readonly logger: Logger,
  ) {}

  /** 确保存储根目录存在 */
  private ensureRoot(): void {
    fs.mkdirSync(this.config.storageRoot, { recursive: true });
  }

  /** 单文件上传主流程 */
  async upload(input: UploadInput): Promise<Attachment> {
    this.ensureRoot();
    const originalName = sanitizeOriginalName(input.originalName);

    // 1. 流式落临时文件（上限先按 document 最大值粗收，探嗅后按 kind 精判）
    const hardCap = Math.max(this.config.maxImageBytes, this.config.maxDocumentBytes);
    const { tempPath, size } = await this.spoolSimple(input.stream, hardCap);

    try {
      if (input.isTruncated?.()) throw new DomainError("文件超过大小上限或传输不完整", "validation");
      const detected = this.detectAndValidate(tempPath, size, originalName, input.allowOpaque === true);
      const prepared = await this.prepareBytes(tempPath, size, detected, input.allowOpaque === true);
      const { bytes, width, height, kind, mimeType } = prepared;
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      const existing = await this.repo.findBySha256(sha256, input.uploaderId, originalName, mimeType);
      const filePath = existing?.filePath ?? attachmentLocator(sha256, mimeType, extForMime(mimeType));
      const finalPath = resolveAttachmentPath(this.config.storageRoot, { filePath, sha256, mimeType });
      await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
      // Publish only a whole blob; duplicate concurrent uploads write the same bytes to the same destination.
      if (kind === "image") await fs.promises.writeFile(tempPath, bytes);
      await fs.promises.rename(tempPath, finalPath);
      if (existing) return existing;
      return await this.insertAttachment({
        id: crypto.randomUUID(), sha256, filePath, originalName, mimeType, kind,
        sizeBytes: bytes.length, width, height, caption: null, uploaderId: input.uploaderId,
        createdAt: new Date().toISOString(),
      });
    } finally {
      await fs.promises.rm(path.dirname(tempPath), { recursive: true, force: true }).catch(() => {});
    }
  }

  private async prepareBytes(tempPath: string, size: number, detected: DetectedType, allowOpaque: boolean) {
    const bytes = await fs.promises.readFile(tempPath);
    if (bytes.length !== size) throw new Error("Attachment spool byte count mismatch");
    if (detected.kind !== "image") return { ...detected, bytes, width: null, height: null };
    const { default: sharp } = await import("sharp");
    const preview = sharp(bytes, { failOn: "warning" }).resize(IMAGE_MAX_DIMENSION, IMAGE_MAX_DIMENSION, {
      fit: "inside", withoutEnlargement: true,
    });
    // Magic only nominates a preview. Only failure of the in-memory interpretation can
    // downgrade it; transport, spool reads/writes, and size checks stay outside this catch.
    const decoded = await preview.toBuffer({ resolveWithObject: true }).catch((err: unknown) => {
      if (!allowOpaque) throw err;
      return null;
    });
    if (!decoded) {
      this.validateSize(size, "document");
      return { kind: "document" as const, mimeType: OPAQUE_ATTACHMENT_MIME, bytes, width: null, height: null };
    }
    this.validateSize(size, "image");
    return { ...detected, bytes: decoded.data, width: decoded.info.width, height: decoded.info.height };
  }

  /** 探嗅头部 + 双路径 MIME 校验 + 按 kind 精确大小校验 */
  private detectAndValidate(tempPath: string, size: number, originalName: string, allowOpaque: boolean): DetectedType {
    // 探嗅头部（前 64KB 足够 magic bytes + NUL 探嗅）
    const fd = fs.openSync(tempPath, "r");
    let head: Buffer;
    try {
      head = Buffer.alloc(Math.min(size, 65536));
      let offset = 0;
      while (offset < head.length) {
        const count = fs.readSync(fd, head, offset, head.length - offset, offset);
        if (count === 0) throw new Error("Attachment spool ended while reading header");
        offset += count;
      }
    } finally {
      fs.closeSync(fd);
    }

    const detected = sniffType(head, originalName) ?? (allowOpaque
      ? { kind: "document", mimeType: OPAQUE_ATTACHMENT_MIME } as const : null);
    if (!detected) {
      throw new DomainError(
        `不支持的文件类型：${originalName}（白名单：png/jpeg/webp/gif 图片；wav/mp3 音频；mp4 视频；pdf/txt/md/csv/json 文档）`,
        "validation",
      );
    }

    if (!allowOpaque || detected.kind !== "image") this.validateSize(size, detected.kind);
    return detected;
  }

  private validateSize(size: number, kind: DetectedType["kind"]): void {
    const limit = sizeLimitFor(kind, this.config);
    if (size > limit) {
      throw new DomainError(`文件超过大小上限（${kindLabel(kind)} 限 ${limit} 字节，实际 ${size}）`, "validation");
    }
  }

  private async insertAttachment(attachment: Attachment): Promise<Attachment> {
    const { sha256, uploaderId, originalName, mimeType } = attachment;
    try {
      await this.repo.insert(attachment);
    } catch (err) {
      if (err instanceof Error && err.message.includes("Attachment duplicate")) {
        const duplicate = await this.repo.findBySha256(sha256, uploaderId, originalName, mimeType);
        if (duplicate) return duplicate;
      }
      throw err;
    }
    this.logger.info("Attachment stored", { id: attachment.id, kind: attachment.kind, mimeType, sizeBytes: attachment.sizeBytes });
    return attachment;
  }

  private async spoolSimple(stream: Readable, limitBytes: number): Promise<{ tempPath: string; size: number }> {
    const dir = await fs.promises.mkdtemp(path.join(this.config.storageRoot, ".tmp-"));
    const tempPath = path.join(dir, "upload.bin");
    let size = 0;
    try {
      const file = await fs.promises.open(tempPath, "wx");
      try {
        // Leave multipart child streams drainable so one rejected file does not stall other parts.
        for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > limitBytes) throw new DomainError(`文件超过大小上限（限 ${limitBytes} 字节）`, "validation");
          await this.writeChunk(file, chunk);
        }
      } finally {
        await file.close();
      }
      return { tempPath, size };
    } catch (err) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }
  private async writeChunk(file: fs.promises.FileHandle, chunk: Buffer): Promise<void> {
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
      if (bytesWritten === 0) throw new Error("Attachment spool write did not advance");
      offset += bytesWritten;
    }
  }

}

export { containsNul } from "./upload-validation";
