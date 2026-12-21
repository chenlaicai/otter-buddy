import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, SettledSubmissionRecord } from "@earendil-works/pi-durable";
import type { RoomUserAttempt } from "@usecases/conversation/entry-repository";
import type { Logger } from "@usecases/ports/logger";
import type { DurablePromptOptions } from "./durable-session-types";
import type { RoomSessionAttachment } from "./room-runtime";
import type { RoomUserAttemptObserver } from "./room-user-attempt-observer";
import { hasNaturalAnswer } from "./room-task-commit";
import { verifyYieldExit, type YieldExitWitness } from "./yield-exit-evidence";

type OutcomeInput = {
  harness: Harness;
  conversation: Conversation;
  context: Context;
  settled: SettledSubmissionRecord;
  explicitExits: readonly YieldExitWitness[];
  observer?: RoomUserAttemptObserver;
  roomAttachment?: RoomSessionAttachment;
  currentTeamInputs: Map<string, { requestId: string; holder: string }>;
  ordinaryRoomDispatch: boolean;
  teamAttempt?: string;
};

async function verifiesExplicit(input: OutcomeInput, submission: SettledSubmissionRecord): Promise<boolean> {
  for (const witness of input.explicitExits) {
    if (await verifyYieldExit(input.harness, input.conversation, witness, submission, input.context)) return true;
  }
  return false;
}

async function hasNatural(input: OutcomeInput, submission: SettledSubmissionRecord): Promise<boolean> {
  if (!submission.answer) return false;
  return input.harness.commit(tx => hasNaturalAnswer(tx, input.conversation.id, submission.answer!), input.context);
}

async function verifyExplicitOrNatural(input: OutcomeInput): Promise<boolean> {
  const explicit = await verifiesExplicit(input, input.settled);
  if (input.explicitExits.length && !explicit && input.settled.type === "input" && !await hasNatural(input, input.settled)) {
    throw new Error("Yield requested termination but the original SDK run has no verified successful end");
  }
  return explicit;
}

function needsTeamVerification(input: OutcomeInput): boolean {
  return !!input.roomAttachment && (input.currentTeamInputs.size > 0 || input.ordinaryRoomDispatch) &&
    input.settled.status === "done" && input.settled.type === "input";
}

async function settledTeamInputs(input: OutcomeInput): Promise<SettledSubmissionRecord[] | false> {
  const room = input.conversation.id;
  const requests = [...input.currentTeamInputs.values()].map(v => v.requestId);
  return input.harness.commit(async tx => {
    const inputs = [input.settled];
    for (const id of requests) {
      const placed = await tx.submissionByRequest(room, id);
      if (placed?.type !== "input" || placed.status !== "done") return false;
      inputs.push(placed);
    }
    return inputs;
  }, input.context).catch(() => false);
}

async function hasVerifiedTeamEnd(input: OutcomeInput): Promise<boolean> {
  if (!needsTeamVerification(input)) return false;
  const inputs = await settledTeamInputs(input);
  if (!Array.isArray(inputs)) return false;
  const outcomes = await Promise.all(inputs.map(async item => await verifiesExplicit(input, item) || await hasNatural(input, item)));
  return outcomes.every(Boolean);
}

export async function settleDurablePromptOutcome(input: OutcomeInput): Promise<{ roomTeamNaturalEnd?: string; roomUserAttempt?: RoomUserAttempt }> {
  const explicit = await verifyExplicitOrNatural(input);
  const roomTeamNaturalEnd = await hasVerifiedTeamEnd(input) ? input.teamAttempt : undefined;
  const roomUserAttempt = explicit
    ? input.observer?.explicit(input.settled)
    : await input.observer?.natural(input.settled).catch(() => undefined);
  return { roomTeamNaturalEnd, roomUserAttempt };
}

type FailureInput = {
  key?: string;
  settled: SettledSubmissionRecord;
  options?: DurablePromptOptions;
  room?: RoomSessionAttachment;
  uninterrupted: () => boolean;
  logger: Logger;
  context: Context;
};

function exactFormalFailure({ key, options, settled }: FailureInput) {
  // Admission with a matching fresh yield ID rejects existing attempts; this prompt cannot adopt another receipt.
  const yieldEntryId = options?.roomRecovery?.yieldEntryId ?? options?.teamSourceId;
  if (key && yieldEntryId && settled.type === "input" && settled.status === "unanswered" && settled.reason === "model_error") {
    return { key, yieldEntryId, submissionId: settled.id };
  }
}

/** Preserve the SDK failure even if the host cannot prove or commit its room bookkeeping. */
export async function settleFormalModelFailure(input: FailureInput): Promise<void> {
  const { options, room, uninterrupted, context, logger } = input;
  const owns = options?.ownsRoomFailureSettlement;
  const failure = exactFormalFailure(input);
  if (!room || !owns || !failure) return;
  const current = () => uninterrupted() && owns();
  if (!current()) return;
  try {
    await room.settleModelFailure(failure, current, context);
  } catch (cause) {
    logger.warn("Room model failure settlement not committed", { key: failure.key, error: String(cause) });
  }
}
