/* global process, setInterval, setTimeout */
import { writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ROOM_PILOT_MODE } from "../../dist/src/entities/conversation/execution-mode.js";
import { recoverSyntheticReceiver } from "../../dist/src/bootstrap/room-pilot-receiver-recovery.js";
import { recoverRoomResultPage } from "../../dist/src/bootstrap/room-pilot-yield.js";
import { createTestDb } from "../../dist/tests/helpers/db.js";
import { createRoomSpeech, twoStoreRoom } from "../../dist/tests/helpers/room-two-store.js";

const [businessPath, roomPath, marker, boundary] = process.argv.slice(2);
const db = createTestDb(businessPath);
const room = await twoStoreRoom(db, roomPath);
const speech = await createRoomSpeech(db, room.send);
const key = JSON.stringify(["room", speech.invokeId, speech.speakEntryId]);
await room.yieldTo(speech.invokeId, speech.speakEntryId);
room.faux.setResponses([fauxAssistantMessage("original work result")]);
const claim = await room.pilot.claim(room.target, key, ctx, () => true);
while (await room.pilot.submissionStatus(claim.submissionId, ctx) !== "done") await new Promise(resolve => setTimeout(resolve, 20));
const registration = { ...room.registration, resultCurrent: () => true };
await recoverRoomResultPage(registration, room.entries.projectRoomResult.bind(room.entries), ctx);
const receipt = db.prepare("SELECT id FROM entries WHERE json_extract(metadata,'$.eventType')='room_result'").get();
const pause = () => {
  writeFileSync(marker, JSON.stringify({ key, receipt: receipt.id }));
  setInterval(() => {}, 60_000);
};
if (boundary === "projected") pause();
else if (boundary === "invoke-created") {
  await room.send.createInvoke({ conversationId: "room", otterId: "source", triggerEntryId: receipt.id, metadata: {
    executionMode: ROOM_PILOT_MODE, roomGeneration: 1, roomRecipientBinding: String(room.from),
  } });
  pause();
} else if (boundary === "running") {
  room.faux.setResponses([async () => { pause(); await new Promise(() => {}); }]);
  await recoverSyntheticReceiver(db, room.send, registration, key, ctx);
} else {
  room.faux.setResponses([fauxAssistantMessage("acknowledged original work")]);
  await recoverSyntheticReceiver(db, room.send, registration, key, ctx);
  while (!await room.pilot.readOrdinaryAnswer(room.from, `receive:${receipt.id}`, ctx)) await new Promise(resolve => setTimeout(resolve, 20));
  await recoverSyntheticReceiver(db, room.send, registration, key, ctx);
  pause();
}
