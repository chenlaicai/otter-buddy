import type { FileActionBase } from "./connector-protocol";

export const ATTACHMENT_STAGE_CHUNK_BYTES = 64 * 1024;
// Above the Web upload cap, including the largest resized raster plus its encoding overhead.
export const ATTACHMENT_STAGE_LIMIT_BYTES = 32 * 1024 * 1024;
export const ATTACHMENT_STAGE_TTL_MS = 60 * 60 * 1000;
export const ATTACHMENT_STAGE_SWEEP_MS = 5 * 60 * 1000;
export const ATTACHMENT_LEASE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const ATTACHMENT_STAGE_SUFFIX = /^\.[a-zA-Z0-9]{1,10}$/;

export type AttachmentStageInput = FileActionBase & (
  | { phase: "begin"; sizeBytes: number; sha256: string; suffix?: string }
  | { phase: "append"; leaseId: string; offset: number; chunk: string }
  | { phase: "finish" | "release"; leaseId: string }
);

export interface AttachmentStageComplete {
  path: string;
  fileUri: string;
  sizeBytes: number;
  sha256: string;
  expiresAt: string;
}

export type AttachmentStageResult =
  | { phase: "begin"; leaseId: string; expiresAt: string }
  | { phase: "append"; offset: number }
  | ({ phase: "finish" } & AttachmentStageComplete)
  | { phase: "release" };
