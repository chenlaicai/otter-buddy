import { vi } from "vitest";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { DurableSession } from "../../../src/frameworks/agent/durable-session";

type Gate = { promise: Promise<void>; resolve: () => void };

export function installTeamObservation(scenario: string, bigProvider: ReturnType<typeof fauxProvider>, requestBoundary: Gate, releasePrompt: Gate) {
  const followUp = vi.spyOn(DurableSession.prototype, "followUp");
  const steer = vi.spyOn(DurableSession.prototype, "steer");
  const legacyLive = DurableSession.prototype.admitLegacyTeamInput;
  const roomLive = DurableSession.prototype.admitHotRoomAssignment;
  const readBack = vi.spyOn(DurableSession.prototype, "readCommittedTeamInput");
  const legacyAdmission = vi.spyOn(DurableSession.prototype, "admitLegacyTeamInput").mockImplementation(async function (this: DurableSession, ...args) {
    await legacyLive.apply(this, args);
    if (scenario === "unknown" && args[0].mode === "interrupt") throw new Error("synthetic lost response after SDK commit");
  });
  const hotAdmission = vi.spyOn(DurableSession.prototype, "admitHotRoomAssignment").mockImplementation(async function (this: DurableSession, ...args) {
    const result = await roomLive.apply(this, args);
    if (scenario === "unknown" && args[0].mode === "interrupt") throw new Error("synthetic lost response after SDK commit");
    return result;
  });
  const roomWork = vi.spyOn(DurableSession.prototype, "acceptRoomAssignment");
  const baseSettle = DurableSession.prototype.settleRoomAssignment;
  const observedRoomResults: Array<{key: string; projectedSpeech?: string; resultEntry?: string}> = [];
  vi.spyOn(DurableSession.prototype, "settleRoomAssignment").mockImplementation(async function (this: DurableSession, ...args) {
    const result = await baseSettle.apply(this, args);
    observedRoomResults.push({ key: args[0], projectedSpeech: args[1]?.entryId, resultEntry: result ? String(result.entryId) : undefined });
    return result;
  });
  let lastBigPrompt = 0;
  const basePrompt = DurableSession.prototype.prompt;
  vi.spyOn(DurableSession.prototype, "prompt").mockImplementation(async function (this: DurableSession, ...args) {
    const promptNo = this.model.provider === bigProvider.getModel().provider ? ++lastBigPrompt : 0;
    const result = await basePrompt.apply(this, args);
    if (scenario === "idle-race" && promptNo === 1) {
      requestBoundary.resolve();
      await releasePrompt.promise;
    }
    return result;
  });
  return { followUp, steer, readBack, legacyAdmission, hotAdmission, roomWork, observedRoomResults };
}
