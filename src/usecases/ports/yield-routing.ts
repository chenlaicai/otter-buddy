/** In-process publication. The chain reads the committed row, never tool arguments. */
export type YieldCommitted = (entryId: string) => void;

/** The adapter binds the actual invoke (including replacement invokes) to this hop. */
export type PublishCommittedYield = (entryId: string, invokeId: string) => void;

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
