import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AttachmentStageLeases } from "../../src/connector/attachment-stage-leases";
import { ATTACHMENT_STAGE_SWEEP_MS, ATTACHMENT_STAGE_TTL_MS } from "@entities/execution/attachment-stage";

const conversationId = "conversation-stage-fixture";
const bytes = Buffer.from("inert test bytes");
const sha256 = createHash("sha256").update(bytes).digest("hex");
let temp: string;
let root: string;
let leases: AttachmentStageLeases;

beforeEach(async () => {
  temp = await mkdtemp(path.join(tmpdir(), "attachment-stage-fixture-"));
  root = path.join(temp, "lease-root");
  leases = new AttachmentStageLeases(root);
  await leases.start();
});

afterEach(async () => {
  await leases.shutdown();
  vi.useRealTimers();
  await rm(temp, { recursive: true, force: true });
});

async function begin() {
  const result = await leases.run({ phase: "begin", conversationId, sha256, sizeBytes: bytes.length, suffix: ".part" });
  if (result.phase !== "begin") throw new Error("unexpected phase");
  return { leaseId: result.leaseId, conversationId };
}

it("finish 校验落盘字节，不信已写偏移；同长度不同字节和短写都失败且删除半成品", async () => {
  const corrupt = await begin();
  await leases.run({ ...corrupt, phase: "append", offset: 0, chunk: bytes.toString("base64") });
  await writeFile(path.join(root, corrupt.leaseId, "payload.part"), Buffer.from(bytes).fill(0));
  await expect(leases.run({ ...corrupt, phase: "finish" })).rejects.toThrow("字节校验失败");
  expect(await readdir(root)).toEqual([]);

  const short = await begin();
  await leases.run({ ...short, phase: "append", offset: 0, chunk: bytes.subarray(0, 2).toString("base64") });
  await expect(leases.run({ ...short, phase: "finish" })).rejects.toThrow("未写完");
  expect(await readdir(root)).toEqual([]);
});

it("同一个租约仅允许同会话、连续且非并发的写入；合法成品可发布与主动释放", async () => {
  const lease = await begin();
  const first = { ...lease, phase: "append", offset: 0, chunk: bytes.toString("base64") };
  await expect(leases.run({ ...first, conversationId: "another" })).rejects.toThrow("不可用");
  const success = leases.run(first);
  await expect(leases.run(first)).rejects.toThrow("不可用");
  expect(await success).toEqual({ phase: "append", offset: bytes.length });
  const delivered = await leases.run({ ...lease, phase: "finish" });
  if (delivered.phase !== "finish") throw new Error("unexpected phase");
  expect(await readFile(delivered.path)).toEqual(bytes);
  expect(delivered.sha256).toBe(sha256);
  await expect(leases.run(first)).rejects.toThrow("已完成");
  await leases.run({ ...lease, phase: "release" });
  expect(await readdir(root)).toEqual([]);
});

it("设备无连接也按时自行清扫，过期租约不能重建；重启先清理上一进程目录", async () => {
  await leases.shutdown();
  vi.useFakeTimers();
  let wallClock = Date.now();
  leases = new AttachmentStageLeases(root, undefined, () => wallClock);
  await leases.start();
  const expiring = await begin();
  wallClock += ATTACHMENT_STAGE_TTL_MS;
  await expect(leases.run({ ...expiring, phase: "append", offset: 0, chunk: bytes.toString("base64") })).rejects.toThrow("过期");
  await vi.advanceTimersByTimeAsync(ATTACHMENT_STAGE_SWEEP_MS);
  await vi.waitFor(async () => expect(await readdir(root)).toEqual([]));
  const unrelated = path.join(temp, "work-note.txt");
  await writeFile(unrelated, bytes);
  const stale = await begin();
  // A second instance on the same private root models restart before the previous instance cleaned up.
  const restarted = new AttachmentStageLeases(root);
  try {
    await restarted.start();
    expect(await readdir(root)).toEqual([]);
    await expect(restarted.run({ ...stale, phase: "finish" })).rejects.toThrow("不可用");
    expect(await readFile(unrelated)).toEqual(bytes);
  } finally {
    await restarted.shutdown();
  }
});
