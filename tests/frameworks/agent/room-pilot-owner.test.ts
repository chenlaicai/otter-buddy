import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";

it("holds the sole local execution capability across init, claim and close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-room-owner-"));
  const registeredFile = join(dir, "room.sqlite");
  const model = fauxProvider();
  const models = createModels();
  models.setProvider(model.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  const options = { registeredFile, acquireLocalLock: acquireInstanceLock, harness: { models, registry } };
  const agent = { model: { provider: model.getModel().provider, modelId: model.getModel().id }, extensions: [] };
  let owner: RoomPilotOwner | undefined;
  try {
    owner = await RoomPilotOwner.open(options, ctx);
    await expect(RoomPilotOwner.open(options, ctx)).rejects.toThrow("single-writer guarantee");
    const from = await owner.bind({ otterId: "source", generation: 1 }, agent, ctx);
    const assignee = await owner.bind({ otterId: "target", generation: 1 }, agent, ctx);
    const assignment = { key: "stable-dispatch", from, assignee, instruction: "inspect a fixture" };
    const accepted = await owner.accept(assignment, ctx);
    const closing = owner.close();
    await expect(owner.claim(assignee, assignment.key, ctx)).rejects.toThrow("owner is closed");
    await closing;
    const alias = join(dir, "alias.sqlite");
    await symlink(registeredFile, alias);
    await expect(RoomPilotOwner.open({ ...options, registeredFile: alias }, ctx)).rejects.toThrow("regular, unaliased");

    owner = await RoomPilotOwner.open(options, ctx);
    expect(model.state.callCount).toBe(0);
    expect(await owner.accept(assignment, ctx)).toEqual(accepted);
    model.setResponses([fauxAssistantMessage("done")]);
    const attempt = await owner.claim(assignee, assignment.key, ctx);
    const executingOwner = owner;
    await vi.waitFor(async () => expect(await executingOwner.submissionStatus(attempt.submissionId, ctx)).toBe("done"));
    expect(model.state.callCount).toBe(1);
  } finally {
    await owner?.close();
    await rm(dir, { recursive: true });
  }
});

it("takes ownership after SIGKILL and prevents replay of the interrupted tool while another actor receives work", async () => {
  await access(resolve("dist/src/frameworks/agent/room-pilot-owner.js"));
  const dir = await mkdtemp(join(tmpdir(), "otter-room-owner-kill-"));
  const registeredFile = join(dir, "room.sqlite");
  const marker = join(dir, "tool.json");
  const child = spawn(process.execPath, [resolve("tests/fixtures/room-owner-crash-child.mjs"), registeredFile, marker], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", data => { stderr += String(data); });
  let owner: RoomPilotOwner | undefined;
  try {
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      await access(marker);
    }, { timeout: 5000 });
    const { from, assignee, accepted } = JSON.parse(await readFile(marker, "utf8")) as {
      from: ConversationId; assignee: ConversationId; accepted: unknown;
    };
    expect(child.kill("SIGKILL")).toBe(true);
    expect((await exited)[1]).toBe("SIGKILL");
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const replay = vi.fn();
    registry.install(defineExtension({ name: "crash-probe", tools: [defineTool({
      name: "crash_probe", description: "Detect any replay of the fixture", parameters: { type: "object" },
      execute: async () => { replay(); return { output: [] }; },
    })] }));
    registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
    owner = await RoomPilotOwner.open({ registeredFile, acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
    expect(await owner.accept({ key: "killed", from, assignee, instruction: "crash fixture" }, ctx)).toEqual(accepted);
    expect(faux.state.callCount).toBe(0);
    const newTarget = await owner.bind({ otterId: "new-target", generation: 1 }, {
      model: { provider: faux.getModel().provider, modelId: faux.getModel().id }, extensions: [],
    }, ctx);
    faux.setResponses([fauxAssistantMessage("fresh result")]);
    await expect(owner.claim(assignee, "killed", ctx)).rejects.toThrow("held");
    const oldAttempt = (await owner.readAttempt("killed", ctx))!;
    expect(oldAttempt.hold).toBe("needs_review");
    await owner.accept({ key: "fresh", from, assignee: newTarget, instruction: "fresh fixture" }, ctx);
    const freshAttempt = await owner.claim(newTarget, "fresh", ctx);
    const executingOwner = owner;
    await vi.waitFor(async () => {
      expect(await executingOwner.submissionStatus(freshAttempt.submissionId, ctx)).toBe("done");
      const interrupted = await executingOwner.submissionStatus(oldAttempt.submissionId, ctx);
      expect(interrupted).toBeDefined();
      expect(interrupted).not.toMatch(/queued|placed/);
    });
    expect(replay).not.toHaveBeenCalled();
    expect(faux.state.callCount).toBe(1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await owner?.close();
    await rm(dir, { recursive: true });
  }
}, 15_000);
