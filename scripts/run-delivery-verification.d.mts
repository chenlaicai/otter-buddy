type WorkRef = { repo: string; number: number };
export type Requirement = WorkRef & ({ kind: "closed-issue" } | { kind: "reviewed-pr"; head: string });
export type DeliveryVerificationPlan = {
  work: WorkRef;
  candidateHead: string;
  requires: Requirement[];
  command: [string, ...string[]];
};
export function parsePlan(input: unknown): DeliveryVerificationPlan;
export function runDeliveryVerification(
  input: unknown,
  mode: "--check" | "--run",
  io: {
    candidate: () => { head: string; clean: boolean };
    receipt: (requirement: Requirement) => unknown;
    containsCommit: (change: string, candidate: string) => boolean;
    launch: (argv: DeliveryVerificationPlan["command"]) => number;
  },
): { blocked: string[]; launched: boolean; exitCode: number };
