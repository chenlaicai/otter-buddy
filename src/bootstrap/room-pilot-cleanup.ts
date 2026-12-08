import { open } from "node:fs/promises";
import { constants } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import type { EffectIdentity } from "@frameworks/agent/room-task-commit";
import type { RoomPilotOwner } from "@frameworks/agent/room-pilot-owner";

/** Host-provisioned synthetic provider store, never a tool-supplied path. Recovery has no write or tool capability. */
export async function recoverSyntheticCleanup(owner: RoomPilotOwner, provider: { file: string; id: string },
  identity: EffectIdentity, context: Context): Promise<boolean> {
  if (identity.provider !== provider.id) return false;
  const proof = await readReceiptFile(provider.file);
  if (!proof || proof.key !== identity.key || proof.submissionId !== identity.submissionId || proof.call !== identity.call
    || proof.provider !== provider.id || typeof proof.receipt !== "string" || !proof.receipt.trim()) return false;
  await owner.recordCleanup({ ...identity, receipt: proof.receipt }, () => true, context);
  return true;
}

async function readReceiptFile(file: string): Promise<Partial<EffectIdentity & { receipt: string }> | undefined> {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ELOOP") return undefined;
    throw error;
  });
  if (!fd) return;
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > 8192) return;
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) return;
    try { return JSON.parse(buffer.toString("utf8", 0, bytesRead)) as Partial<EffectIdentity & { receipt: string }>; }
    catch { return undefined; }
  } finally { await fd.close(); }
}
