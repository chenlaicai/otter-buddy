import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it, vi } from "vitest";
import { openExistingDurableStorageReadOnly } from "../../../src/frameworks/agent/durable-slice-source";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { readColdInventory, type ColdMark } from "../../../src/frameworks/agent/room-cold-open";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";

async function killAt(file: string, marker: string, mode: string, effects: string) {
  const child = spawn(process.execPath, [resolve("tests/fixtures/room-cold-partial-child.mjs"), file, marker, mode, effects], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", data => { stderr += String(data); });
  try {
    return await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      const value: unknown = JSON.parse(await readFile(marker, "utf8"));
      if (mode === "seed") expect((await readFile(effects, "utf8")).trim().split("\n")).toHaveLength(2);
      return value;
    }, { timeout: 4500 });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    expect((await exited)[1], stderr).toBe("SIGKILL");
  }
}

async function verifyPartial(file: string, options: Parameters<typeof readColdInventory>[1], mark: ColdMark) {
  const reader = await Harness.open(await openExistingDurableStorageReadOnly(file), { ...options, readOnly: true }, ctx);
  try {
    const root = await reader.root(ctx);
    const audit = (await root.entries({}, 32, undefined, ctx)).items.filter(entry => entry.kind === "otter.cold-open-held");
    expect(audit.map(entry => entry.data)).toEqual([{ taskId: mark.taskId, classification: mark.classification, key: mark.key, cleanup: "unconfirmed" }]);
    const live = (await reader.inspect(ctx)).tasks.filter(({ record }) => record.kind !== RoomWorkflowTask.definition.name);
    expect(live.some(({ record }) => record.id === mark.taskId && record.abortRequested)).toBe(true);
    expect(live.some(({ record }) => record.id !== mark.taskId && !record.abortRequested)).toBe(true);
  } finally { await reader.close(ctx); }
}

async function snapshotBeforeWrite(file: string, options: Parameters<typeof readColdInventory>[1]) {
  const reader = await Harness.open(await openExistingDurableStorageReadOnly(file), { ...options, readOnly: true }, ctx);
  try {
    const records = (await reader.inspect(ctx)).tasks.map(({ record }) => record);
    expect(() => reader.resume()).toThrow();
    const live = records.find(record => record.state.status === "running");
    expect(live).toBeDefined();
    const actor = await reader.conversation(live!.conversationId, ctx);
    await expect(actor!.compact(undefined, ctx)).rejects.toThrow();
    expect((await reader.inspect(ctx)).tasks.map(({ record }) => record)).toEqual(records);
    return records;
  } finally { await reader.close(ctx); }
}

async function compareWritableCopy(file: string, options: Parameters<typeof readColdInventory>[1], before: Awaited<ReturnType<typeof snapshotBeforeWrite>>) {
  const copy = `${file}.copy`;
  const source = new Database(file, { readonly: true, fileMustExist: true });
  try { await source.backup(copy); } finally { source.close(); }
  const writer = await Harness.open(await openNodeSqliteStorage(copy), options, ctx);
  try {
    const after = await writer.inspect(ctx);
    expect(after.scheduling).toBe("paused");
    for (const old of before.filter(record => record.state.status === "running")) {
      const recovered = after.tasks.find(({ record }) => record.id === old.id)?.record;
      expect(recovered?.state.status).toBe("pending");
      expect(recovered?.restarts).toBe((old.restarts ?? 0) + 1);
    }
  } finally { await writer.close(ctx); }
}

it("restarts the entire cold-open inventory after a partial mark and never runs either old loop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-partial-"));
  const file = join(dir, "room.sqlite");
  const effects = join(dir, "effects.txt");
  let owner: RoomPilotOwner | undefined;
  try {
    await killAt(file, join(dir, "seed.json"), "seed", effects);
    const initial = await readFile(effects, "utf8");
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const replay = vi.fn();
    registry.install(defineExtension({ name: "cold-test", tools: [defineTool({ name: "probe", description: "Detect old work", parameters: { type: "object" },
      execute: async () => { replay(); return { output: [] }; },
    })] }));
    registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
    const harness = { models, registry };
    const originalFile = await readFile(file);
    const before = await snapshotBeforeWrite(file, harness);
    expect(await readFile(file)).toEqual(originalFile);
    await compareWritableCopy(file, harness, before);
    const partial = await killAt(file, join(dir, "mark.json"), "first-mark", effects) as { mark: ColdMark; calls: number; lateOwnerDenied: boolean };
    expect(partial.calls).toBe(0);
    expect(partial.lateOwnerDenied).toBe(true);
    expect(partial.mark.cleanup).toBe("unconfirmed");
    await verifyPartial(file, harness, partial.mark);
    const pending = await readColdInventory(file, harness, ctx);
    expect(new Set(pending.map(f => f.classification))).toEqual(new Set(["owned_effect_unknown", "ownership_unknown"]));
    const remaining = pending.filter(f => f.classification !== partial.mark.classification);
    expect(remaining.length).toBeGreaterThan(0);
    const completed: ColdMark[] = [];
    owner = await RoomPilotOwner.open({ registeredFile: file, acquireLocalLock: acquireInstanceLock, harness,
      afterColdMark: async mark => { completed.push(mark); },
    }, ctx);
    expect(completed.map(f => f.taskId)).toEqual(pending.map(f => f.taskId));
    expect(completed.every(mark => mark.cleanup === "unconfirmed")).toBe(true);
    expect(await owner.readAttempt("owned", ctx)).toMatchObject({ hold: "needs_review" });
    expect(await owner.retirementBlocker("owned", ctx)).toBe("needs_review");
    expect(await owner.settle("owned", () => true, ctx)).toBeUndefined();
    expect(faux.state.callCount).toBe(0);
    const actor = await owner.bind({ otterId: "fresh", generation: 1 }, {
      model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [],
    }, ctx);
    faux.setResponses([fauxAssistantMessage("fresh only")]);
    const fresh = await owner.ordinary(actor, "fresh input", "fresh", () => true, ctx);
    const executionOwner = owner;
    await vi.waitFor(async () => expect(await executionOwner.submissionStatus(fresh.submissionId!, ctx)).toBe("done"));
    expect(faux.state.callCount).toBe(1);
    expect(replay).not.toHaveBeenCalled();
    expect(await readFile(effects, "utf8")).toBe(initial);
  } finally {
    await owner?.close();
    await rm(dir, { recursive: true });
  }
}, 15_000);
