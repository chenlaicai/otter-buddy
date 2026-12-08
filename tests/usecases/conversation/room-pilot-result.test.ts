import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { acquireInstanceLock } from "../../../src/bootstrap/instance-lock";
import { recoverRoomResultPage, type RoomPilotRegistration } from "../../../src/bootstrap/room-pilot-yield";
import { RoomPilotOwner } from "../../../src/frameworks/agent/room-pilot-owner";
import { RoomWorkflowTask } from "../../../src/frameworks/agent/room-task-commit";
import { SqliteEntryRepository } from "../../../src/frameworks/db/conversation/sqlite-entry-repository";
import { createTestDb } from "../../helpers/db";

function restartRegistry() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const replay = vi.fn();
  registry.install(defineExtension({ name: "crash-probe", tools: [defineTool({
    name: "crash_probe", description: "Detect any replay of the synthetic tool", parameters: { type: "object" },
    execute: async () => { replay(); return { output: [] }; },
  })] }));
  registry.install(defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] }));
  return { models, registry, faux, replay };
}

it("restores a completed answer after SIGKILL and confirms one business report despite a lost projection receipt", async () => {
  await access(resolve("dist/src/frameworks/agent/room-pilot-owner.js"));
  const dir = await mkdtemp(join(tmpdir(), "otter-room-result-kill-"));
  const registeredFile = join(dir, "room.sqlite");
  const marker = join(dir, "answer.json");
  const child = spawn(process.execPath, [resolve("tests/fixtures/room-owner-crash-child.mjs"), registeredFile, marker, "answered"], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", data => { stderr += String(data); });
  const db = createTestDb();
  db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('room','synthetic','active','now','now')").run();
  const repo = new SqliteEntryRepository(db);
  let owner: RoomPilotOwner | undefined;
  try {
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      await access(marker);
    }, { timeout: 5000 });
    const { from, assignee, key } = JSON.parse(await readFile(marker, "utf8")) as { from: ConversationId; assignee: ConversationId; key: string };
    expect(child.kill("SIGKILL")).toBe(true);
    expect((await exited)[1]).toBe("SIGKILL");
    const { models, registry, faux, replay } = restartRegistry();
    owner = await RoomPilotOwner.open({ registeredFile, acquireLocalLock: acquireInstanceLock, harness: { models, registry } }, ctx);
    let active = false;
    const registration: RoomPilotRegistration = { room: "room", owner, resolve: async () => undefined, current: () => false,
      resultCurrent: (_key, source, target) => active && source === from && target === assignee };
    const reports = () => db.prepare("SELECT body FROM entries WHERE json_extract(metadata,'$.eventType')='room_result'").all();
    expect(reports()).toEqual([]);
    const project = repo.projectRoomResult.bind(repo);
    await recoverRoomResultPage(registration, project, ctx);
    expect(reports()).toEqual([]);
    expect(await owner.retirementBlocker(key, ctx)).toBe("workflow_unsettled");
    active = true;
    await expect(recoverRoomResultPage(registration, async (entry, current) => {
      expect(await owner?.retirementBlocker(key, ctx)).toBe("result_unprojected");
      await project(entry, current);
      throw new Error("lost projection receipt");
    }, ctx)).rejects.toThrow("lost projection receipt");
    expect(reports()).toEqual([{ body: "persisted final answer" }]);
    await Promise.all([recoverRoomResultPage(registration, project, ctx), recoverRoomResultPage(registration, project, ctx)]);
    expect(reports()).toEqual([{ body: "persisted final answer" }]);
    expect(faux.state.callCount).toBe(0);
    expect(replay).not.toHaveBeenCalled();
    expect(await owner.retirementBlocker(key, ctx)).toBe("receiver_unverified");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await owner?.close();
    db.close();
    await rm(dir, { recursive: true });
  }
}, 15_000);
