import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { RoomPilotDirectory } from "../../../src/bootstrap/room-pilot-discovery";
import { routeSyntheticRoom } from "../../../src/bootstrap/room-pilot-host";
import { readDurableActiveSessionEntries } from "../../../src/frameworks/agent/durable-slice-source";
import { DurableSession } from "../../../src/frameworks/agent/durable-session";
import { DurableEventStream } from "../../../src/frameworks/agent/durable-event-stream";
import { createInvokeRegister } from "../../../src/frameworks/agent/tool-builder";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { createTestLogger } from "../../helpers/logger";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it("a refused cutover or readonly inspection of legacy room A leaves shared otter's room B Run and transcript unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "otter-legacy-rooms-"));
  const file = join(dir, "shared-otter.sqlite");
  const db = new Database(":memory:");
  const rooms = new RoomPilotDirectory(db);
  // A and B deliberately share the legacy per-otter SQLite file and one DurableSession.
  const provider = fauxProvider();
  const models = createModels();
  models.setProvider(provider.provider);
  const entered = gate();
  const resume = gate();
  const session = await DurableSession.open({ otterId: "shared", file, models, model: provider.getModel(), cwd: dir,
    logger: createTestLogger(), executionMachines: createTestExecutionMachineRegistry(), register: createInvokeRegister(),
    invokeId: "legacy-fixture", context: ctx, tools: { codingTools: [], customTools: [] },
  });
  let inflight: Promise<void> | undefined;
  try {
    provider.setResponses([fauxAssistantMessage("A history"), async transcript => {
      expect(JSON.stringify(transcript.messages)).toContain("A history");
      entered.release();
      await resume.promise;
      return fauxAssistantMessage("B normal completion");
    }]);
    const normal = (room: string, content: string) => routeSyntheticRoom(rooms, { room, generation: 1 }, {
      pilot: async () => { throw new Error("Unexpected pilot routing"); },
      legacy: () => session.prompt(content, undefined, new DurableEventStream(), ctx),
    });
    await normal("old-A", "A seeded context");
    inflight = normal("old-B", "B is currently running");
    await entered.promise;
    const before = await session.rawContext(ctx);
    const readonly = await readDurableActiveSessionEntries(file);
    expect(JSON.stringify(readonly)).toContain("A history");
    // The old registry has no authorized per-room cut; A inspection never disposes the shared writer.
    expect(rooms.containsRoom("old-A")).toBe(false);
    expect(await session.rawContext(ctx)).toEqual(before);
    expect(provider.state.callCount).toBe(2);
    resume.release();
    await inflight;
    expect(session.turnText).toBe("B normal completion");
    const after = JSON.stringify(await session.rawContext(ctx));
    expect(after).toContain("A history");
    expect(after).toContain("B is currently running");
    expect(after).toContain("B normal completion");
  } finally {
    resume.release();
    await inflight?.catch(() => undefined);
    await session.close(ctx);
    db.close();
    await rm(dir, { recursive: true });
  }
});
