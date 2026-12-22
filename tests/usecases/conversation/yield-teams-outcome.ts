import { expect } from "vitest";
import type { Entry } from "../../../src/entities/conversation/entry";
import type { ModelInput, PlacedInput } from "./yield-teams-big-responder";

type BigInvoke = { id: string; status: string; metadata: string };
type Start = { id: string; source?: string; reviewer?: string; machine?: string[] };
type Input = {
  mode: "legacy" | "room";
  scenario: string;
  ordered: Entry[];
  committed: Entry[];
  bigInvokes: BigInvoke[];
  invokeOwners: Array<{ id: string; otterId: string }>;
  invokeStatuses: string[];
  receipts: Entry[];
  admissions: Array<{ id: string; mode: string }>;
  starts: Start[];
  requests: { big: number };
  placed: PlacedInput[];
  modelUserInputs: ModelInput[];
  dispositions: Array<{ id: string; mode: string; state: string }>;
  observedRoomResults: Array<{ key: string; projectedSpeech?: string; resultEntry?: string }>;
  readBackModes: string[];
  wrong: boolean;
  wrongRecipientRejected: boolean;
  followUpCallCount: number;
  steerCallCount: number;
  recipientInputs: Array<{ id: string; text: string }>;
  tags: readonly string[];
};

function verifyExplicit(input: Input): boolean {
  if (input.scenario !== "explicit-end" && input.scenario !== "mixed-end") return false;
  expect(input.bigInvokes.map(x => x.status)).toEqual(["completed"]);
  expect(input.ordered.filter(e => e.entryType === "yield" && e.metadata?.terminateRequested === true)).toHaveLength(1);
  expect(input.ordered.filter(e => e.entryType === "invoke_end" && e.invokeId === input.bigInvokes[0].id)).toHaveLength(1);
  expect(input.requests.big).toBe(input.scenario === "explicit-end" ? 2 : 3);
  return true;
}

function verifyWrongInvoke(input: Input): boolean {
  if (input.scenario !== "wrong-invoke") return false;
  expect(input.wrongRecipientRejected).toBe(true);
  expect(input.receipts).toHaveLength(0);
  expect(input.bigInvokes.map(x => x.status)).toEqual(["completed", "completed"]);
  return true;
}

function verifySenderPair(input: Input): boolean {
  if (input.scenario !== "sender-pair") return false;
  const { bigInvokes, ordered, starts, recipientInputs, tags } = input;
  const outgoing = ordered.filter(e => e.entryType === "yield" && e.invokeId === bigInvokes[0].id);
  expect(outgoing.map(e => e.yieldTargets)).toEqual([["small"], ["other"]]);
  expect(starts.map(({id, source}) => [id, source])).toEqual([["big", undefined], ["small", outgoing[0].id], ["other", outgoing[1].id]]);
  expect(recipientInputs).toHaveLength(2);
  for (const [i, id] of ["small", "other"].entries()) {
    const text = recipientInputs.find(x => x.id === id)?.text;
    expect(text).toContain(`工作号：${outgoing[i].id}`);
    expect(text).toContain(tags[i]);
  }
  expect(bigInvokes.map(x => x.status)).toEqual(["completed"]);
  const ends = ordered.filter(e => e.entryType === "invoke_end" && e.invokeId === bigInvokes[0].id);
  expect(ends).toHaveLength(1);
  expect(ends[0].sequenceNum).toBeGreaterThan(outgoing[1].sequenceNum);
  expect(input.requests.big).toBe(5);
  return true;
}

function verifyIdle(input: Input): boolean {
  if (input.scenario !== "idle" && input.scenario !== "idle-reply") return false;
  expect(input.starts.filter(h => h.id === "big").map(h => h.source)).toEqual([input.committed[0].id]);
  expect(input.bigInvokes).toHaveLength(1);
  expect(input.bigInvokes[0].status).toBe("completed");
  expect(input.modelUserInputs.flatMap(p => p.tags)).toEqual([input.tags[0]]);
  if (input.scenario === "idle-reply") {
    if (input.mode === "room") {
      expect(input.observedRoomResults).toHaveLength(1);
      expect(input.observedRoomResults[0].projectedSpeech).toBeDefined();
      expect(input.observedRoomResults[0].resultEntry).toBeDefined();
    }
    expect(input.placed.map(p => p.tag)).toEqual([input.tags[0]]);
    expect(input.receipts.map(x => [x.metadata?.replyToYield, x.yieldTargets])).toEqual([[input.committed[0].id, ["small"]]]);
    expect(input.recipientInputs[0]?.text).toContain("关联回执（不是新派工，无需再回执）");
    expect(input.recipientInputs[0]?.text).not.toContain("回复此项时填 replyToYield");
    expect(input.starts.map(x => x.id)).toEqual(["small", "big", "small"]);
  }
  return true;
}

function verifyPair(input: Input): void {
  const { bigInvokes, ordered, committed } = input;
  expect(bigInvokes).toHaveLength(1);
  expect(bigInvokes[0].status).toBe("completed");
  expect(ordered.filter(e => e.entryType === "invoke_end" && e.invokeId === bigInvokes[0].id)).toHaveLength(1);
  expect(input.placed.every(p => p.invoke === bigInvokes[0].id)).toBe(true);
  expect(input.placed.map(p => p.tag)).toEqual([input.tags[1], input.tags[0]]);
  expect(input.dispositions.map(p => [p.mode, p.state]).sort()).toEqual([["interrupt", "accepted"], ["queue", "accepted"], ["queue", "not-accepted"], ["queue", "not-accepted"]]);
  expect(input.admissions.map(a => a.mode).sort()).toEqual(["interrupt", "queue"]);
  expect(input.readBackModes.filter(mode => mode === "interrupt")).toHaveLength(input.scenario === "unknown" ? 1 : 0);
  expect(input.receipts.map(r => [r.metadata?.replyToYield, r.yieldTargets]).sort()).toEqual(committed.map(c => [c.id, [input.invokeOwners.find(o => o.id === c.invokeId)?.otterId]]).sort());
  expect(input.starts.map(s => s.id).sort()).toEqual(["big", "other", "other", "small", "small"]);
  if (input.mode === "room") {
    expect(input.observedRoomResults).toHaveLength(2);
    expect(new Set(input.observedRoomResults.map(result => result.key)).size).toBe(2);
    expect(input.observedRoomResults.every(result => result.projectedSpeech && result.resultEntry)).toBe(true);
  }
  if (input.scenario === "wrong-reply" || input.scenario === "wrong-work") expect(input.wrong).toBe(true);
  if (input.scenario === "user-first") {
    const partnerYields = ordered.filter(e => e.invokeId === bigInvokes[0].id && e.entryType === "yield" && e.yieldTargets?.includes("user"));
    expect(partnerYields).toHaveLength(1);
    expect(partnerYields[0].sequenceNum).toBeLessThan(input.receipts[0].sequenceNum);
  }
}

function verifyProtected(input: Input): void {
  expect(input.bigInvokes).toHaveLength(2);
  expect(input.starts.filter(h => h.id === "big").map(h => h.source)).toEqual([undefined, input.committed[0].id]);
  expect(input.bigInvokes.map(i => i.status)).toEqual(["completed", "completed"]);
  expect(input.modelUserInputs.flatMap(p => p.tags)).toEqual([input.tags[0]]);
  if (input.scenario !== "reviewer" && input.scenario !== "machine") return;
  const returned = input.ordered.filter(e => e.entryType === "yield" && e.invokeId === input.bigInvokes[1].id);
  expect(returned.map(e => [e.yieldTargets, e.metadata?.replyToYield])).toEqual([[["small"], undefined]]);
  expect(input.receipts).toEqual([]);
  expect(input.starts.map(h => h.id)).toEqual(["big", "small", "big", "small"]);
  expect(input.recipientInputs.map(({ id }) => id)).toEqual(["small"]);
  expect(input.recipientInputs[0]?.text).toContain(`看见 ${input.tags[0]}`);
  expect(input.dispositions.filter(({ id }) => id === input.committed[0].id)).toEqual([]);
  expect(input.followUpCallCount).toBe(0);
  expect(input.steerCallCount).toBe(0);
  const protectedStart = input.starts.find(h => h.id === "big" && h.source === input.committed[0].id);
  if (input.scenario === "reviewer") expect(protectedStart?.reviewer).toBe("reviewer");
  else expect(protectedStart?.machine).toEqual(["test-node"]);
}

export function verifyTeamOutcome(input: Input): void {
  expect(input.invokeStatuses.every(status => status === "completed")).toBe(true);
  if (verifyExplicit(input) || verifyWrongInvoke(input) || verifySenderPair(input) || verifyIdle(input)) return;
  expect(input.committed).toHaveLength(input.scenario === "busy-pair" || input.scenario === "unknown" || input.scenario === "wrong-reply" || input.scenario === "user-first" || input.scenario === "wrong-work" ? 2 : 1);
  if (["busy-pair", "unknown", "wrong-reply", "user-first", "wrong-work"].includes(input.scenario)) {
    verifyPair(input);
    return;
  }
  if (input.scenario === "idle-race" || input.scenario === "reviewer" || input.scenario === "machine") {
    verifyProtected(input);
    return;
  }
  expect(input.modelUserInputs.flatMap(p => p.tags)).toEqual([input.tags[0]]);
}
