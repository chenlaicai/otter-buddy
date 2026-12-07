/**
 * 附件 HTTP 端点（多模态）。
 *
 * POST /api/conversations/:id/attachments  multipart/form-data 上传（busboy 流式解析）
 * GET  /api/attachments/:id                文件流（nosniff；document 强制 attachment 下载）
 *
 * 访问控制假设（显式声明）：附件端点不做独立鉴权，
 * 安全性依赖三重前提——①部署网络隔离；②UUIDv4 122bit 不可猜；
 * ③附件直链不脱离 Web 同源体系（egress 投影只给对话页链接）。
 */

import type { Context } from "hono";
import Busboy from "busboy";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DomainError } from "@entities/errors";
import { openAttachmentFile, OPAQUE_ATTACHMENT_MIME } from "@usecases/conversation/attachment-storage";
import type { AttachmentUploadService } from "@usecases/conversation/attachment-upload-service";
import type { AttachmentRepository } from "@usecases/conversation/attachment-repository";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { Logger } from "@usecases/ports/logger";
import { handleError, param } from "../http-error";

/** 单次上传文件数上限（multipart 批量；防滥用，与每轮 2 图注入限制解耦） */
const MAX_FILES_PER_UPLOAD = 5;

interface UploadOutcome {
  results: Array<Record<string, unknown>>;
  errors: Array<{ originalName: string; error: string }>;
}

/** Display name bound to this specific file part. Legacy filenames stay literal. */
function multipartDisplayName(fieldName: string, filename: string | undefined): string {
  const prefix = "files.name.v1.";
  if (!fieldName.startsWith(prefix)) return filename || "file";
  const encoded = fieldName.slice(prefix.length);
  // A Unicode scalar needs at most 4 UTF-8 bytes, or 12 percent-encoding characters.
  if (encoded.length > 255 * 12) throw new Error("name too long");
  const decoded = decodeURIComponent(encoded);
  if (Array.from(decoded).length > 255 || encodeURIComponent(decoded) !== encoded) throw new Error("invalid name encoding");
  return decoded || "file";
}

export class AttachmentController {
  constructor(
    private readonly uploadService: AttachmentUploadService,
    private readonly attachmentRepo: AttachmentRepository,
    private readonly storageRoot: string,
    private readonly logger: Logger,
    /** 审视修复 上传时校验会话存在（API 形态 /conversations/:id/attachments 的隔离语义）；可选注入 */
    private readonly conversationRepo?: ConversationRepository,
  ) {}

  /** multipart 上传：Content-Type/Length 预检 + 流式解析（不全量读内存） */
  async upload(c: Context): Promise<Response> {
    try {
      const conversationId = param(c, "id");
      const uploaderId = c.req.query("uploaderId") ?? "user";

      /** 审视修复 会话存在性校验（不存在/已归档→404）——附件虽不落会话归属列，
       *  但上传入口的会话隔离语义必须成立（防止向任意 ID 上传垃圾）。 */
      if (this.conversationRepo) {
        const conv = await this.conversationRepo.getById(conversationId);
        if (!conv) {
          return c.json({ error: "Conversation not found" }, 404);
        }
      }

      const precheck = this.precheckRequest(c);
      if (precheck) return precheck;

      const { results, errors } = await this.parseMultipart(c, c.req.header("Content-Type") ?? "", uploaderId);

      if (results.length === 0 && errors.length > 0) {
        return c.json({ error: errors[0].error, errors }, 400);
      }

      this.logger.info("Attachments uploaded", {
        conversationId, uploaderId, count: results.length,
        ...(errors.length > 0 && { failedCount: errors.length }),
      });
      return c.json({ attachments: results, ...(errors.length > 0 && { errors }) }, 201);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 请求预检：Content-Type 必须 multipart；Content-Length 超限 413（busboy 流式计数是第二道防线） */
  private precheckRequest(c: Context): Response | null {
    const contentType = c.req.header("Content-Type") ?? "";
    if (!contentType.startsWith("multipart/form-data")) {
      return c.json({ error: "Content-Type 必须是 multipart/form-data" }, 400);
    }
    const declaredLength = Number(c.req.header("Content-Length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > 120 * 1024 * 1024) {
      return c.json({ error: "请求体过大" }, 413);
    }
    return null;
  }

  /** busboy 流式解析 multipart：逐文件走上传管线（MIME 校验/大小限制/sha256 去重在管线内）。
   * 审视修复 （竞态）：file handler 内的 upload promise 必须收集，close 后 await 全部
   *  in-flight 再返回——否则 sharp 异步处理未完成时 resolve，响应几乎必然返回空列表（主链路断）。 */
  private async parseMultipart(c: Context, contentType: string, uploaderId: string): Promise<UploadOutcome> {
    const results: Array<Record<string, unknown>> = [];
    const errors: Array<{ originalName: string; error: string }> = [];
    const inFlight: Array<Promise<void>> = [];

    // Rollback only the new Web admission. Existing references and downloads are unaffected.
    const allowOpaque = process.env.OTTER_WEB_GENERIC_ATTACHMENTS !== "0";
    const busboy = Busboy({
      headers: { "content-type": contentType },
      defParamCharset: "utf8",
      limits: { files: MAX_FILES_PER_UPLOAD, fileSize: 25 * 1024 * 1024 },
    });

    busboy.on("file", (fieldName, stream, info) => {
      // A disconnect can destroy the child before the spool file opens.
      stream.on("error", () => {});
      let originalName: string;
      try {
        originalName = multipartDisplayName(fieldName, info.filename);
      } catch {
        errors.push({ originalName: "", error: "附件显示名无效" });
        stream.resume();
        return;
      }
      inFlight.push(this.uploadService.upload({
        stream,
        originalName,
        declaredMimeType: info.mimeType || OPAQUE_ATTACHMENT_MIME,
        uploaderId,
        allowOpaque,
        isTruncated: () => stream.truncated === true,
      }).then(att => {
        results.push({
          id: att.id, kind: att.kind, mimeType: att.mimeType,
          originalName: att.originalName, sizeBytes: att.sizeBytes,
          ...(att.width != null && { width: att.width }),
          ...(att.height != null && { height: att.height }),
        });
      }).catch(err => {
        stream.resume();
        if (!(err instanceof DomainError)) this.logger.error("Attachment upload failed", err);
        errors.push({ originalName, error: err instanceof DomainError ? err.message : "无法保存附件（文件损坏或传输未完成）" });
      }));
    });
    busboy.on("filesLimit", () => {
      errors.push({ originalName: "", error: `单次最多上传 ${MAX_FILES_PER_UPLOAD} 个文件` });
    });

    const nodeStream = c.req.raw.body ? Readable.fromWeb(c.req.raw.body as never) : Readable.from([]);
    try {
      await pipeline(nodeStream, busboy);
    } catch {
      throw new DomainError("附件上传请求未完成", "validation");
    } finally {
      // Never report success before both the multipart envelope and each uploaded file have settled.
      await Promise.all(inFlight);
    }

    return { results, errors };
  }

  /** 文件流：内容寻址 immutable；nosniff 全局 + document 强制 attachment */
  async getById(c: Context): Promise<Response> {
    try {
      const id = param(c, "id");
      const att = await this.attachmentRepo.getById(id);
      if (!att) {
        return c.json({ error: "Attachment not found" }, 404);
      }

      const opened = await openAttachmentFile(this.storageRoot, att).catch(() => null);
      if (!opened) {
        this.logger.error("Attachment file missing or invalid", undefined, { id });
        return c.json({ error: "Attachment file missing" }, 410);
      }
      const { file, stat } = opened;
      const opaque = att.mimeType === OPAQUE_ATTACHMENT_MIME;
      const headers: Record<string, string> = {
        "Content-Type": att.mimeType,
        "Content-Length": String(stat.size),
        // nosniff：防 MIME 嗅探把文本/图片渲染成可执行向量
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": opaque ? "private, no-store" : "public, max-age=31536000, immutable",
        // document 强制下载（清洗后文件名）；image inline（白名单已排除可执行向量）；
        // audio/video inline（原生控件回放，——mp4/wav/mp3 不在浏览器可执行向量内，与 image 同理）
        ...((opaque || (att.kind !== "image" && att.kind !== "audio" && att.kind !== "video")) && {
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(att.originalName).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        }),
      };

      // fs.ReadStream 是 Node async iterable——直接喂 new Response() 会落入
      // undici ReadableStreamFrom 包装（node v24 deps/undici/undici.js:1562-1590）：
      // pull 的 iterator.next() resolve done 后 queueMicrotask(controller.close())，
      // 若客户端断开（@hono/node-server writable close → reader.cancel()）恰落在
      // pull pending 窗口内，close 落在已关闭的 controller 上抛 ERR_INVALID_STATE →
      // uncaughtException → 进程退出。Readable.toWeb() 产生真 WHATWG ReadableStream，
      // undici extractBody 直接透传（不包装），cancel 走 Node 流的 destroy——竞态面消失。
      const stream = Readable.toWeb(file.createReadStream()) as unknown as ReadableStream<Uint8Array>;
      return new Response(stream, { headers });
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }
}
