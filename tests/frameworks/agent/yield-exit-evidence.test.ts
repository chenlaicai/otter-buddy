import { GenerationTask, ToolTask, type Conversation, type Harness, type SettledSubmissionRecord } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { expect, it, vi } from "vitest";
import { verifyYieldExit, type YieldExitWitness } from "../../../src/frameworks/agent/yield-exit-evidence";

const witness = { first: 7, assistant: 11, generation: 9, tool: 12, slots: [{callId: "end", taskId: 12}] } as unknown as YieldExitWitness;
const original = { entry: 7, answer: 11, status: "done", type: "input", conversationId: 2 } as unknown as SettledSubmissionRecord;

it.each([
  "explicit", "wrong-run", "generic-done", "still-live", "mixed-round", "failed-tool", "old-generation",
] as const)("uses evidence from the original tool round: %s", async scenario => {
  const actor = {id: 2} as unknown as Conversation;
  const terminal = (result: object) => ({status: "terminal", outcome: {status: "completed", result}});
  const sdk = {
    snapshot: vi.fn(async () => scenario === "still-live" ? {run: {first: 7}} : {}),
    getTask: vi.fn(async (id: number) => id === 9 ? {
      kind: GenerationTask.definition.name, conversationId: 2, state: terminal({entryId: scenario === "old-generation" ? 3 : 11}),
    } : {
      kind: ToolTask.definition.name, conversationId: 2, owner: 9,
      input: {kind: "model", assistant: 11, callId: id === 12 ? "end" : "continue"},
      state: scenario === "failed-tool" ? {status: "terminal", outcome: {status:"failed"}} :
        terminal({kind: "model", control: {terminate: id === 12}}),
    }),
  } as unknown as Harness;
  const settled = scenario === "wrong-run" ? {...original, entry: 8} : scenario === "generic-done" ? {...original, answer: 18} : original;
  const evidence = scenario === "mixed-round" ? {...witness, slots: [...witness.slots, {callId:"continue", taskId:13}]} : witness;
  expect(await verifyYieldExit(sdk, actor, evidence as YieldExitWitness, settled as SettledSubmissionRecord, BACKGROUND_CONTEXT)).toBe(scenario === "explicit");
});
