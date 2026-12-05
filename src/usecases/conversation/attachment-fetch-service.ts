import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import type { Attachment } from "@entities/conversation/attachment";
import { DomainError } from "@entities/errors";
import {
  ATTACHMENT_LEASE_ID, ATTACHMENT_STAGE_CHUNK_BYTES, ATTACHMENT_STAGE_LIMIT_BYTES, ATTACHMENT_STAGE_SUFFIX,
  type AttachmentStageComplete, type AttachmentStageInput, type AttachmentStageResult,
} from "@entities/execution/attachment-stage";
import type { ActionRunner } from "@usecases/ports/execution-machine";
import type { AttachmentRepository } from "./attachment-repository";
import { openAttachmentFile } from "./attachment-storage";

interface FetchInput {
  attachmentId: string;
  conversationId: string;
  machine: string;
  invokeId?: string;
  toolCallId: string;
}

type FetchResult = AttachmentStageComplete & { machine: string; originalName: string };
type Stage = (input: AttachmentStageInput) => Promise<AttachmentStageResult>;

export class AttachmentFetchService {
  constructor(
    private readonly repository: Pick<AttachmentRepository, "getAuthorizedForConversation">,
    private readonly storageRoot: string,
    private readonly runner: ActionRunner,
  ) {}

  async fetch(input: FetchInput): Promise<FetchResult> {
    const attachment = await this.requireAccess(input);
    const { file, stat } = await openAttachmentFile(this.storageRoot, attachment).catch(() => {
      throw new DomainError("附件原件不可读", "not_found");
    });
    const stage: Stage = action => this.runner.run({ type: "file.stageAttachment", input: {
      ...action, invokeId: input.invokeId, toolCallId: input.toolCallId,
    } }, input.machine);
    try {
      if (stat.size !== attachment.sizeBytes || stat.size > ATTACHMENT_STAGE_LIMIT_BYTES) {
        throw new DomainError("附件原件大小不符或超过设备取件上限", "validation");
      }
      const result = await this.transfer(stage, input, attachment, file);
      return { ...result, machine: input.machine, originalName: attachment.originalName };
    } finally {
      await file.close();
    }
  }

  private async requireAccess(input: FetchInput): Promise<Attachment> {
    const attachment = await this.repository.getAuthorizedForConversation(input.attachmentId, input.conversationId);
    if (!attachment) throw new DomainError("当前会话无权读取此附件，或附件不可用", "not_found");
    return attachment;
  }

  private async transfer(stage: Stage, input: FetchInput, attachment: Attachment, file: FileHandle): Promise<AttachmentStageComplete> {
    const base = { conversationId: input.conversationId };
    const { sizeBytes, sha256, originalName } = attachment;
    const suffix = /\.[^.]+$/.exec(originalName)?.[0];
    const begin = await this.begin(stage, { ...base, phase: "begin", sizeBytes, sha256,
      ...(suffix && ATTACHMENT_STAGE_SUFFIX.test(suffix) && { suffix }),
    });
    const lease = { ...base, leaseId: begin.leaseId };
    try {
      await copyAttachment(stage, lease, file, attachment);
      const result = await stage({ ...lease, phase: "finish" });
      const complete = validateReceipt(result, attachment, begin.expiresAt);
      // The conversation may have been archived while the device was copying the bytes.
      await this.requireAccess(input);
      if (Date.parse(complete.expiresAt) <= Date.now()) throw new DomainError("设备附件副本已过期，请重新取件", "validation");
      return complete;
    } catch (err) {
      await stage({ ...lease, phase: "release" }).catch(() => { /* device-local expiration is the offline fallback */ });
      if (err instanceof DomainError) throw err;
      throw new DomainError("设备附件传输未完成，未交付副本", "validation");
    }
  }

  private async begin(stage: Stage, action: AttachmentStageInput): Promise<Extract<AttachmentStageResult, { phase: "begin" }>> {
    let result: AttachmentStageResult;
    try {
      result = await stage(action);
    } catch (err) {
      const message = err instanceof Error && /(unsupported action type|requires connector protocol)/i.test(err.message)
        ? "所选执行机不支持附件取件，请升级该设备的 connector" : "所选执行机无法开始附件取件，请检查在线状态并重试";
      throw new DomainError(message, "validation");
    }
    if (result?.phase !== "begin" || !ATTACHMENT_LEASE_ID.test(result.leaseId) || !Number.isFinite(Date.parse(result.expiresAt))) {
      throw new DomainError("设备未返回有效的附件租约", "validation");
    }
    return result;
  }
}

async function copyAttachment(stage: Stage, lease: { conversationId: string; leaseId: string }, file: FileHandle, attachment: Attachment): Promise<void> {
  const { sizeBytes, sha256 } = attachment;
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(ATTACHMENT_STAGE_CHUNK_BYTES);
  let offset = 0;
  // Read one extra byte at the boundary to catch changes in length after stat.
  while (offset <= sizeBytes) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, sizeBytes - offset + 1), offset);
    if (bytesRead === 0) break;
    if (offset + bytesRead > sizeBytes) throw new DomainError("附件原件字节校验失败，未交付副本", "validation");
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    const ack = await stage({ ...lease, phase: "append", offset, chunk: chunk.toString("base64") });
    offset += bytesRead;
    if (ack?.phase !== "append" || ack.offset !== offset) throw new Error("Invalid attachment write acknowledgement");
  }
  if (offset !== sizeBytes || hash.digest("hex") !== sha256 || (await file.stat()).size !== sizeBytes) {
    throw new DomainError("附件原件字节校验失败，未交付副本", "validation");
  }
}

function validateReceipt(result: AttachmentStageResult, attachment: Attachment, expiresAt: string): AttachmentStageComplete {
  if (result?.phase !== "finish" || result.sizeBytes !== attachment.sizeBytes || result.sha256 !== attachment.sha256 || result.expiresAt !== expiresAt) {
    throw new Error("Invalid attachment completion acknowledgement");
  }
  const { path, fileUri, sizeBytes, sha256 } = result;
  // OS path semantics belong to the device; do not run a hub path resolver over a foreign path.
  if (typeof path !== "string" || !path || typeof fileUri !== "string" || new URL(fileUri).protocol !== "file:") {
    throw new Error("Invalid attachment device path");
  }
  return { path, fileUri, sizeBytes, sha256, expiresAt };
}
