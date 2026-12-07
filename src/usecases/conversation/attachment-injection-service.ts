/**
 * 附件注入服务（多模态——审视修复后的策略归位）。
 *
 * 职责：attachmentIds → 当前任务消息的注入载荷（image 真图 + document 文本）。
 * 这是 usecases 层策略（分层原则「组装是策略，放 usecases」）：
 * - ≤2 图服务端硬限制在此执行（controller 只透传调用，不再自判）
 * - document 提取注入 LLM（plain-text extractor + 16KB/文件截断，①）
 *
 * 消费方：message-controller（sendMessage/retry）——HTTP 层薄壳；
 * 飞书 ingress 复用本服务（sendMessage 直调路径不再绕过限制）。
 *
 * 读盘失败的降级语义：附件信息不丢（文本投影占位仍在），仅真图/真文本缺席。
 */

import type { Attachment } from "@entities/conversation/attachment";
import { openAttachmentFile } from "./attachment-storage";
import { DOCUMENT_MIME_WHITELIST, IMAGE_MIME_WHITELIST } from "./upload-validation";
import { MAX_IMAGES_PER_TURN } from "./dispatch-chain-engine";
import type { AttachmentRepository } from "./attachment-repository";
import type { Logger } from "@usecases/ports/logger";

/** ImageContent（与 sdk-invoke-port.InvokeOptions.images 同构） */
export interface InjectionImage {
  type: "image";
  data: string;
  mimeType: string;
}

/** 注入载荷：image 真图 + document 文本块（追加在消息文本之后） */
export interface InjectionPayload {
  images?: InjectionImage[];
  /** document 提取文本块（每文件一行占位 + 内容，16KB/文件截断；①） */
  documentBlock?: string;
}

/** document 单文件注入截断（①：16KB/文件） */
const DOCUMENT_MAX_BYTES = 16 * 1024;

/** 依赖注入（均为可选装配物——缺 repo 时附件注入整体关闭） */
export interface AttachmentInjectionDeps {
  attachmentRepo?: AttachmentRepository;
  /** 附件存储根（config.attachments.storageRoot） */
  storageRoot?: string;
  logger: Logger;
}

export class AttachmentInjectionService {
  constructor(private readonly deps: AttachmentInjectionDeps) {}

  get available(): boolean {
    return !!this.deps.attachmentRepo;
  }

  /**
   * 前置校验 + 组装（controller sendMessage 入口用）。注：校验与组装各自 getByIds
   * 查一次（共两次查询，数据量微小不合并）。
   * @returns 错误消息字符串（拒绝）或注入载荷（undefined 表示无附件/未装配）
   */
  async validateAndBuild(attachmentIds?: string[]): Promise<string | InjectionPayload | undefined> {
    const err = await this.validateForSend(attachmentIds);
    if (err) return err;
    return this.buildInjectionPayload(attachmentIds);
  }

  /**
   * 收尾处置（检视建议发现 2）：仅校验不组装载荷。
   * 信号路由器在位时 controller 不需要内存载荷（路由器消费信号时从 attachments 重建）
   * ——避免每条带附件消息双读盘×base64 白建；降级路径（无路由器）仍用 validateAndBuild。
   * @returns 错误消息（拒绝）或 null（通过，无需组装）
   */
  async validateForSendOnly(attachmentIds?: string[]): Promise<string | null> {
    return this.validateForSend(attachmentIds);
  }

  /**
   * 前置校验（存在性 + 每轮 ≤2 图硬限制）。
   * @returns 错误消息（拒绝）或 null（通过）
   */
  async validateForSend(attachmentIds?: string[]): Promise<string | null> {
    if (!attachmentIds || attachmentIds.length === 0) return null;
    if (!this.deps.attachmentRepo) {
      // 附件子系统未装配但请求带 attachmentIds：透传给 SendMessage（其会报 validation）
      return null;
    }
    const atts = await this.deps.attachmentRepo.getByIds(attachmentIds);
    const foundIds = new Set(atts.map(a => a.id));
    if (atts.length === 0 || attachmentIds.some(aid => !foundIds.has(aid))) {
      return "attachmentIds 含不存在的附件";
    }
    const imageCount = atts.filter(a => a.kind === "image").length;
    if (imageCount > MAX_IMAGES_PER_TURN) {
      return `图片附件超过每轮上限（${MAX_IMAGES_PER_TURN} 张），请减少后重试`;
    }
    return null;
  }

  /** IM dispatch follows the committed attachment list; read failures preserve text delivery. */
  async buildCommittedInjection(entry: { id: string; attachments?: { id: string }[] }): Promise<InjectionPayload | undefined> {
    if (!entry.attachments?.length) return undefined;
    try { return await this.buildInjectionPayload(entry.attachments.map(attachment => attachment.id)); }
    catch (err) {
      this.deps.logger?.warn("Could not build IM attachment injection", { entryId: entry.id, error: String(err) });
      return undefined;
    }
  }

  /**
   * 组装注入载荷：image → base64 真图；document → 提取文本块（16KB/文件截断）。
   * 调用前应先过 validateForSend（限制已在入口拒绝，此处不再重复判）。
   * 单次读盘后多獭共享（dispatch-chain 对每獭复用同一份载荷——优于③ 的 3 獭 3 次读盘）。
   *
   * audio/video/PDF 不进注入载荷（文本投影占位已覆盖可见性；音频/视频无法
   * 以文本注入 LLM——语音的转写文本在消息 body，视频抽帧后议；PDF 待文本提取器）。
   */
  async buildInjectionPayload(attachmentIds?: string[]): Promise<InjectionPayload | undefined> {
    if (!attachmentIds || attachmentIds.length === 0) return undefined;
    if (!this.deps.attachmentRepo) return undefined;

    const atts = await this.deps.attachmentRepo.getByIds(attachmentIds);
    if (atts.length === 0) return undefined;

    const images: InjectionImage[] = [];
    const docLines: string[] = [];

    const byId = new Map(atts.map(attachment => [attachment.id, attachment]));
    const ordered = [...new Set(attachmentIds)].map(id => byId.get(id)).filter(a => a !== undefined);
    for (const a of ordered) {
      if (this.isInlineImage(a)) {
        this.pushImage(images, await this.readAttachmentFile(a), a.mimeType);
        continue;
      }
      if (!this.isInlineText(a)) continue;
      // document（纯文本类）：提取注入（白名单 MIME 均为纯文本，直接 utf8 解码）
      await this.pushDocumentLine(docLines, a, await this.readAttachmentFile(a));
    }

    if (images.length === 0 && docLines.length === 0) return undefined;
    return {
      ...(images.length > 0 && { images }),
      ...(docLines.length > 0 && { documentBlock: docLines.join("\n\n") }),
    };
  }

  private isInlineImage(a: Attachment): boolean {
    return a.kind === "image" && IMAGE_MIME_WHITELIST.has(a.mimeType);
  }

  private isInlineText(a: Attachment): boolean {
    return a.kind === "document" && DOCUMENT_MIME_WHITELIST.has(a.mimeType);
  }

  /** 图片入载荷（≤MAX_IMAGES_PER_TURN 防御：validate 已拒，此处兜底截断；读盘失败跳过） */
  private pushImage(images: InjectionImage[], data: Buffer | null, mimeType: string): void {
    if (data == null) return;
    if (images.length >= MAX_IMAGES_PER_TURN) return;
    images.push({ type: "image", data: data.toString("base64"), mimeType });
  }

  /** document 提取行入载荷（读盘失败跳过；16KB/文件截断） */
  private async pushDocumentLine(
    docLines: string[],
    a: { originalName: string; filePath: string },
    raw: Buffer | null,
  ): Promise<void> {
    if (raw == null) return;
    docLines.push(`[文件: ${a.originalName}]\n${this.truncateDocumentBytes(raw)}`);
  }

  /** 读盘（async，审视修复 不阻塞事件循环；失败降级 null：占位投影仍在，真图/真文本缺席——warn 留痕） */
  private async readAttachmentFile(attachment: Attachment): Promise<Buffer | null> {
    try {
      const { file } = await openAttachmentFile(this.deps.storageRoot ?? "./data/attachments", attachment);
      try { return await file.readFile(); } finally { await file.close(); }
    } catch (err) {
      this.deps.logger.warn("Attachment file read failed, degrading to text-only projection", {
        id: attachment.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** 16KB/文件截断（UTF-8 字节级，不切断多字节字符；①） */
  private truncateDocumentBytes(raw: Buffer): string {
    if (raw.length <= DOCUMENT_MAX_BYTES) return raw.toString("utf8");
    let end = DOCUMENT_MAX_BYTES;
    // continuation byte 形如 10xxxxxx (0x80–0xBF)；回退到字符边界
    while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
    return `${raw.subarray(0, end).toString("utf8")}\n…(文件过大已截断)`;
  }
}
