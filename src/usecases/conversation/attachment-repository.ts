/**
 * 附件仓储接口（多模态）。
 *
 * usecases 层 port：上传管线/投影出口都依赖本接口，
 * SQLite 实现在 frameworks/db/attachment/sqlite-attachment-repository.ts。
 * 批4c：消息级关联（linkMessageAttachments/getAttachmentRefsByMessageIds）
 * 随 messages 表退役——entry 级关联走 entry_attachments（sqlite-entry-repository）。
 */
import type { Attachment } from "@entities/conversation/attachment";


export interface AttachmentRepository {
  /** 插入附件行。附件内容及展示元数据 撞唯一索引时抛 AttachmentDuplicateError（携带已有行） */
  insert(attachment: Attachment): Promise<void>;
  /** 按 内容、上传者、名称及 MIME 查重（撞唯一索引前的预查与降级路径） */
  findBySha256(sha256: string, uploaderId: string, originalName: string, mimeType: string): Promise<Attachment | null>;
  getById(id: string): Promise<Attachment | null>;
  getByIds(ids: string[]): Promise<Attachment[]>;
  getAuthorizedForConversation(attachmentId: string, conversationId: string): Promise<Attachment | null>;
}
