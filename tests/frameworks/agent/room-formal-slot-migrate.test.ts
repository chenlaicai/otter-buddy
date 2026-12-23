// RoomFormalSlot v1→v2 迁移回归网：旧库单值 {key} 读取时必须物化为 {keys[]}。
import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, createRegistry, defineDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { bindRoomSession, readRoomActorBinding } from "../../../src/frameworks/agent/room-session-binding";
import { RoomFormalSlot } from "../../../src/frameworks/agent/room-task-commit";

const RoomFormalSlotV1 = defineDoc<{ key: string | null }>({
  kind: "otter.formal-slot", scope: "conversation", version: 1, history: "latest", fork: "initial",
  initial: () => ({ key: null }), checkpointWhen: () => true,
});

describe("RoomFormalSlot v1 to v2 migration", () => {
  it.each([
    { stored: "legacy-key", expected: { keys: ["legacy-key"] } },
    { stored: null, expected: { keys: [] } },
  ])("migrates stored key=%j", async ({ stored, expected }) => {
    const dir = await mkdtemp(join(tmpdir(), "slot-migrate-"));
    try {
      const file = join(dir, "room.sqlite");
      const models = createModels();
      const actor = { otterId: "actor", generation: "1" };
      {
        const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry: createRegistry() }, ctx);
        const conv = await bindRoomSession(harness, actor, {
          model: { provider: "faux", modelId: "faux" }, extensions: [],
        }, ctx);
        await harness.commit(async tx => {
          (await tx.doc(RoomFormalSlotV1, conv.id)).key = stored;
        }, ctx);
        await harness.close(ctx);
      }
      {
        const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry: createRegistry() }, ctx);
        const id = await readRoomActorBinding(harness, actor, ctx);
        const value = await harness.snapshot(RoomFormalSlot, id!, ctx);
        expect(value).toEqual(expected);
        await harness.close(ctx);
      }
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
