import { vi } from "vitest";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { DurableSession } from "../../../src/frameworks/agent/durable-session";

type Gate = { promise: Promise<void>; resolve: () => void };

export function installTeamObservation(scenario: string, bigProvider: ReturnType<typeof fauxProvider>, requestBoundary: Gate, releasePrompt: Gate) {
  const followUp = vi.spyOn(DurableSession.prototype, "followUp");
  const steer = vi.spyOn(DurableSession.prototype, "steer");
  const legacyLive = DurableSession.prototype.admitLegacyTeamInput;
  const sdkAdmissions: Array<Parameters<Conversation["admit"]>[1]> = [];
  const observed = new WeakSet<Conversation>();
  const readBack = vi.spyOn(DurableSession.prototype, "readCommittedTeamInput");
  const legacyAdmission = vi.spyOn(DurableSession.prototype, "admitLegacyTeamInput").mockImplementation(async function (this: DurableSession, ...args) {
    const conversation = (this as unknown as { conversation: Conversation }).conversation;
    if (!observed.has(conversation)) {
      observed.add(conversation);
      const admit = conversation.admit.bind(conversation);
      vi.spyOn(conversation, "admit").mockImplementation((tx, input) => {
        if (input.requestId?.startsWith("otter.team:")) sdkAdmissions.push(input);
        return admit(tx, input);
      });
    }
    await legacyLive.apply(this, args);
    if (scenario === "unknown" && args[0].mode === "interrupt") throw new Error("synthetic lost response after SDK commit");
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
  return { followUp, steer, readBack, legacyAdmission, sdkAdmissions };
}
