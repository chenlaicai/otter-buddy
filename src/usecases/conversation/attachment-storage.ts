import * as path from "node:path";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { Attachment } from "@entities/conversation/attachment";

export const OPAQUE_ATTACHMENT_MIME = "application/octet-stream";
const OPAQUE_PREFIX = "opaque-v1/";
const SHA256 = /^[a-f0-9]{64}$/;

type AttachmentLocation = Pick<Attachment, "filePath" | "sha256" | "mimeType">;

export function attachmentLocator(sha256: string, mimeType: string, extension: string): string {
  return mimeType === OPAQUE_ATTACHMENT_MIME
    ? `${OPAQUE_PREFIX}${sha256}`
    : `attachments/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}${extension}`;
}

export function resolveAttachmentPath(root: string, location: AttachmentLocation): string {
  const { filePath, sha256, mimeType } = location;
  if (mimeType === OPAQUE_ATTACHMENT_MIME || filePath.startsWith(OPAQUE_PREFIX)) {
    if (mimeType !== OPAQUE_ATTACHMENT_MIME || !SHA256.test(sha256) || filePath !== `${OPAQUE_PREFIX}${sha256}`) {
      throw new Error("Invalid attachment locator");
    }
    // Old hubs join the locator literally; they must not be able to read an opaque blob.
    return path.resolve(root, ".opaque-v1", sha256);
  }
  const parts = filePath.split("/");
  if (parts.some(part => !/^[\w.-]+$/.test(part) || part.startsWith("."))) {
    throw new Error("Invalid attachment locator");
  }
  return path.resolve(root, ...parts);
}

export async function openAttachmentFile(root: string, location: AttachmentLocation) {
  const resolved = resolveAttachmentPath(root, location);
  const canonicalRoot = await realpath(root);
  const expectedParent = path.join(canonicalRoot, path.relative(path.resolve(root), path.dirname(resolved)));
  // A stored locator must not traverse a symlink out of its storage namespace.
  if (await realpath(path.dirname(resolved)) !== expectedParent) throw new Error("Invalid attachment directory");
  const file = await open(path.join(expectedParent, path.basename(resolved)), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Attachment storage entry is not a regular file");
    return { file, stat };
  } catch (err) {
    await file.close();
    throw err;
  }
}
