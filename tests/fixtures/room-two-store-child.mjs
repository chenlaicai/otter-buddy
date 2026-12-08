/* global process, setInterval */
import { writeFileSync } from "node:fs";
import { createTestDb } from "../../dist/tests/helpers/db.js";
import { createRoomSpeech, twoStoreRoom } from "../../dist/tests/helpers/room-two-store.js";

const [businessPath, roomPath, marker, boundary] = process.argv.slice(2);
const db = createTestDb(businessPath);
const pause = async ids => {
  writeFileSync(marker, JSON.stringify(ids));
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
};
const room = await twoStoreRoom(db, roomPath, async phase => {
  if (boundary === phase) await pause(ids);
});
const ids = await createRoomSpeech(db, room.send);
await room.yieldTo(ids.invokeId, ids.speakEntryId);
if (boundary === "timeline") await pause(ids);
