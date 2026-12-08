import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, defineExtension, type SubmissionId } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { openExistingDurableStorageReadOnly } from "../../../src/frameworks/agent/durable-slice-source";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomFormalSlot, RoomWorkflowTask, RoomWorkflows, type RoomAssignment } from "../../../src/frameworks/agent/room-task-commit";

async function verifyRevoked(owner: RoomPilotOwner, assignment: RoomAssignment) {
  expect(await owner.reconcileRevocation(assignment.key, ctx)).toBe("settled");
  expect(await owner.reconcileRevocation(assignment.key, ctx)).toBe("settled");
  expect(await owner.settle(assignment.key, () => true, ctx)).toBeUndefined();
  await expect(owner.claim(assignment.assignee, assignment.key, ctx, () => true)).rejects.toThrow("held");
}

async function verifyStore(reader: Awaited<ReturnType<typeof Harness.open>>, assignment: RoomAssignment, expected: {
  accepted: unknown; attempt: unknown; revoked: boolean;
}) {
  const root = await reader.root(ctx);
  const state = await reader.snapshot(RoomWorkflows, assignment.key, ctx);
  expect(state?.accepted ?? null).toEqual(expected.accepted ?? null);
  expect(state?.attempt ?? null).toEqual(expected.attempt ?? null);
  if (expected.revoked) {
    expect(state?.hold).toBe("revoked");
    expect(state?.cleanup).toBeUndefined();
  }
  expect((await reader.snapshot(RoomFormalSlot, assignment.assignee, ctx))?.key ?? null).toBe(expected.attempt ? assignment.key : null);
  expect((await root.entries({}, 5, undefined, ctx)).items.filter(e => e.kind === "otter.assignment")).toHaveLength(expected.accepted ? 1 : 0);
  if (state?.accepted) expect(await reader.getTask(state.accepted.taskId, ctx)).toBeDefined();
}

it.each(["before-accept", "after-accept", "before-claim", "after-claim", "after-revoke"] as const)("recovers exactly the transactions persisted at a SIGKILL %s", async boundary => {
  const dir = await mkdtemp(join(tmpdir(), "otter-commit-boundary-"));
  const registeredFile = join(dir, "room.sqlite");
  const marker = join(dir, "fork.json");
  const child = spawn(process.execPath, [resolve("tests/fixtures/room-commit-crash-child.mjs"), registeredFile, marker, boundary], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", data => { stderr += String(data); });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  let owner: RoomPilotOwner | undefined;
  try {
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      await access(marker);
    }, { timeout: 5000 });
    const { assignment, accepted, attempt } = JSON.parse(await readFile(marker, "utf8")) as {
      assignment: RoomAssignment; accepted?: unknown; attempt?: { submissionId: SubmissionId };
    };
    expect(child.kill("SIGKILL")).toBe(true);
    expect((await exited)[1]).toBe("SIGKILL");
    const read = await Harness.open(await openExistingDurableStorageReadOnly(registeredFile), { models, registry, readOnly: true }, ctx);
    try {
      await verifyStore(read, assignment, { accepted, attempt, revoked: boundary === "after-revoke" });
    } finally { await read.close(ctx); }
    owner = await RoomPilotOwner.open({ registeredFile, acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
    const committed = await owner.accept(assignment, ctx);
    if (accepted) expect(committed).toEqual(accepted);
    faux.setResponses([fauxAssistantMessage("only new calls")]);
    if (boundary === "after-revoke") {
      await verifyRevoked(owner, assignment);
      expect(faux.state.callCount).toBe(0);
      return;
    }
    if (attempt) {
      expect(await owner.readAttempt(assignment.key, ctx)).toMatchObject({ ...attempt, hold: "needs_review" });
      await expect(owner.claim(assignment.assignee, assignment.key, ctx, () => true)).rejects.toThrow("held");
      expect(faux.state.callCount).toBe(0);
      return;
    }
    const claim = await owner.claim(assignment.assignee, assignment.key, ctx, () => true);
    expect(await owner.claim(assignment.assignee, assignment.key, ctx, () => true)).toEqual(claim);
    const executionOwner = owner;
    await vi.waitFor(async () => expect(await executionOwner.submissionStatus(claim.submissionId, ctx)).toBe("done"));
    expect(faux.state.callCount).toBe(1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await owner?.close();
    await rm(dir, { recursive: true });
  }
}, 15_000);
