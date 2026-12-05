import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ATTACHMENT_LEASE_ID, ATTACHMENT_STAGE_CHUNK_BYTES, ATTACHMENT_STAGE_LIMIT_BYTES,
  ATTACHMENT_STAGE_SUFFIX, ATTACHMENT_STAGE_SWEEP_MS, ATTACHMENT_STAGE_TTL_MS,
  type AttachmentStageResult,
} from "@entities/execution/attachment-stage";

interface Lease {
  conversationId: string;
  sizeBytes: number;
  sha256: string;
  suffix: string;
  expiresAt: number;
  deadline: number;
  offset: number;
  busy: boolean;
  published: boolean;
}

export class AttachmentStageLeases {
  private readonly leases = new Map<string, Lease>();
  private readonly leftovers = new Set<string>();
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly root: string,
    private readonly log?: (message: string, meta?: Record<string, unknown>) => void,
    private readonly now: () => number = Date.now,
  ) {}

  async start(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.root)).isDirectory()) throw new Error("附件租约根不是普通目录");
    for (const name of await readdir(this.root)) {
      if (ATTACHMENT_LEASE_ID.test(name)) this.leftovers.add(name);
    }
    // An old process's leases can never be resumed, even when the hub is offline.
    await this.sweep();
    this.timer = setInterval(() => { void this.sweep(); }, ATTACHMENT_STAGE_SWEEP_MS).unref();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.sweep();
  }

  async sweep(): Promise<void> {
    for (const id of this.leftovers) await this.removeDirectory(id);
    for (const [id, lease] of this.leases) {
      if (!lease.busy && (this.closed || this.isExpired(lease))) await this.release(id, lease);
    }
  }

  async run(input: Record<string, unknown>): Promise<AttachmentStageResult> {
    if (this.closed || typeof input.conversationId !== "string" || !input.conversationId) throw new Error("附件租约不可用");
    if (input.phase === "begin") return this.begin(input.conversationId, input);
    const id = input.leaseId;
    if (typeof id !== "string") throw new Error("附件租约不可用");
    const lease = this.leases.get(id);
    if (!lease || lease.conversationId !== input.conversationId || lease.busy) throw new Error("附件租约不可用");
    if (input.phase === "release") {
      if (!await this.release(id, lease)) throw new Error("附件副本暂未清理，将重试");
      return { phase: "release" };
    }
    return this.transfer(id, lease, input);
  }

  private async transfer(id: string, lease: Lease, input: Record<string, unknown>): Promise<AttachmentStageResult> {
    this.assertLive(lease);
    if (lease.published) throw new Error("附件租约已完成");
    lease.busy = true;
    try {
      if (input.phase === "append") return await this.append(id, lease, input);
      if (input.phase === "finish") return await this.finish(id, lease);
      throw new Error("未知的附件租约操作");
    } catch (err) {
      await this.release(id, lease);
      throw err;
    } finally {
      lease.busy = false;
    }
  }

  private async begin(conversationId: string, input: Record<string, unknown>): Promise<AttachmentStageResult> {
    const { sizeBytes, sha256, suffix } = parseBegin(input);
    const id = randomUUID();
    const expiresAt = this.now() + ATTACHMENT_STAGE_TTL_MS;
    const deadline = performance.now() + ATTACHMENT_STAGE_TTL_MS;
    await mkdir(path.join(this.root, id), { mode: 0o700 });
    try {
      await (await open(this.partial(id), "wx", 0o600)).close();
      if (this.closed || this.isExpired({ expiresAt, deadline })) throw new Error("附件租约已过期");
    } catch (err) {
      await this.removeDirectory(id);
      throw err;
    }
    this.leases.set(id, { conversationId, sizeBytes, sha256, suffix, expiresAt, deadline, offset: 0, busy: false, published: false });
    return { phase: "begin", leaseId: id, expiresAt: new Date(expiresAt).toISOString() };
  }

  private async append(id: string, lease: Lease, input: Record<string, unknown>): Promise<AttachmentStageResult> {
    if (input.offset !== lease.offset) throw new Error("附件块偏移不连续");
    const bytes = decodeChunk(input.chunk);
    if (lease.offset + bytes.length > lease.sizeBytes) throw new Error("附件块超出声明大小");
    // Open without O_CREAT so a deleted or expired lease cannot reappear during a write.
    const file = await open(this.partial(id), constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    try {
      this.assertLive(lease);
      const { bytesWritten } = await file.write(bytes, 0, bytes.length, lease.offset);
      if (bytesWritten !== bytes.length) throw new Error("附件块未完整写入");
    } finally {
      await file.close();
    }
    this.assertLive(lease);
    lease.offset += bytes.length;
    return { phase: "append", offset: lease.offset };
  }

  private async finish(id: string, lease: Lease): Promise<AttachmentStageResult> {
    if (lease.offset !== lease.sizeBytes) throw new Error("附件副本未写完");
    const partial = this.partial(id);
    const { sizeBytes, sha256 } = await measureFile(partial, lease.sizeBytes);
    if (sizeBytes !== lease.sizeBytes || sha256 !== lease.sha256) throw new Error("附件副本字节校验失败");
    this.assertLive(lease);
    const finished = path.join(this.root, id, `attachment${lease.suffix}`);
    await rename(partial, finished);
    this.assertLive(lease);
    lease.published = true;
    return { phase: "finish", path: finished, fileUri: pathToFileURL(finished).href,
      sizeBytes, sha256, expiresAt: new Date(lease.expiresAt).toISOString() };
  }

  private isExpired(lease: Pick<Lease, "expiresAt" | "deadline">): boolean {
    // A device clock correction cannot make the live copy last longer than one hour.
    return this.now() >= lease.expiresAt || performance.now() >= lease.deadline;
  }

  private assertLive(lease: Lease): void {
    if (this.closed || this.isExpired(lease)) throw new Error("附件租约已过期");
  }

  private partial(id: string): string { return path.join(this.root, id, "payload.part"); }

  private async release(id: string, lease: Lease): Promise<boolean> {
    lease.busy = true;
    this.leases.delete(id);
    return this.removeDirectory(id);
  }

  private async removeDirectory(id: string): Promise<boolean> {
    try {
      await rm(path.join(this.root, id), { recursive: true, force: true });
      this.leftovers.delete(id);
      return true;
    } catch (err) {
      this.leftovers.add(id);
      this.log?.("Attachment stage cleanup failed; will retry", { leaseId: id, error: String(err) });
      return false;
    }
  }
}

function parseBegin(input: Record<string, unknown>) {
  const { sizeBytes, sha256, suffix = "" } = input;
  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > ATTACHMENT_STAGE_LIMIT_BYTES) {
    throw new Error("附件副本尺寸不合法");
  }
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("附件哈希不合法");
  if (suffix !== "" && (typeof suffix !== "string" || !ATTACHMENT_STAGE_SUFFIX.test(suffix))) throw new Error("附件后缀不合法");
  return { sizeBytes, sha256, suffix };
}

function decodeChunk(input: unknown): Buffer {
  if (typeof input !== "string" || input.length > Math.ceil(ATTACHMENT_STAGE_CHUNK_BYTES / 3) * 4) throw new Error("附件块超限");
  const bytes = Buffer.from(input, "base64");
  if (!bytes.length || bytes.length > ATTACHMENT_STAGE_CHUNK_BYTES || bytes.toString("base64") !== input) throw new Error("附件块编码不合法");
  return bytes;
}

async function measureFile(partial: string, expectedSize: number): Promise<{ sizeBytes: number; sha256: string }> {
  const file = await open(partial, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const hash = createHash("sha256");
  let sizeBytes = 0;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== expectedSize) throw new Error("附件副本大小不符");
    for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: ATTACHMENT_STAGE_CHUNK_BYTES })) {
      sizeBytes += chunk.length;
      if (sizeBytes > expectedSize) throw new Error("附件副本大小不符");
      hash.update(chunk);
    }
    return { sizeBytes, sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}
