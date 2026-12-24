import type { ReplyInput } from "@usecases/ports/reply-origin";
/** In-process publication. The chain reads the committed row, never tool arguments. */
export type YieldCommitted = (entryId: string, speakEntryId?: string) => void;

/** The adapter binds the actual invoke (including replacement invokes) to this hop. */
export type PublishCommittedYield = (entryId: string, invokeId: string, speakEntryId?: string) => void;

/** Scoped admission of a committed handoff, not evidence that the model read it. */
export interface LiveYieldInput {
  conversationId: string;
  otterId: string;
  yieldEntryId: string;
  mode: "queue" | "interrupt";
  text: string;
  replyInput?: ReplyInput;
  /** 回执引用的原工作号；回执接纳使用自己的 yieldEntryId，不复用原接收任务。 */
  replyToYield?: string;
}

export type LiveYieldDisposition =
  | { state: "not-accepted" }
  | { state: "accepted"; holderInvokeId: string }
  | { state: "unknown"; holderInvokeId?: string };

/** Only the orchestrator's explicit terminal return-to-trigger branches produce this. */
export interface FailureReturn {
  invokeId: string;
  kind: "aborted" | "no-yield-exhausted";
}

export class MissingYieldPublisherError extends Error {
  constructor() {
    super("Chain invoke is missing its committed-yield publisher");
  }
}
