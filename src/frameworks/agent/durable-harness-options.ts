import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { HarnessOptions, Registry } from "@earendil-works/pi-durable";
import { synthesisFullBudgetChars } from "./narrative-synthesis-engine";
import { createPlaceholderExecutionEnv } from "./placeholder-execution-env";

export function buildDurableHarnessOptions(input: {
  models: Models;
  model: Model<Api>;
  cwd: string;
  registry: Registry;
  onCwd(cwd: string): void;
}): Pick<HarnessOptions, "models" | "registry" | "env" | "settings"> {
  return {
    models: input.models,
    registry: input.registry,
    env: async ({ cwd }) => {
      // The machine-scoped wrappers rebuild the real env; this placeholder only satisfies SDK construction.
      if (cwd !== undefined) input.onCwd(cwd);
      return createPlaceholderExecutionEnv(cwd ?? input.cwd);
    },
    settings: {
      retry: { enabled: true, maxRetries: 4, baseDelayMs: 1000, maxAgentDelayMs: 30000 },
      stream: { timeoutMs: 600000, maxRetries: 0 },
      compaction: input.model.contextWindow ? {
        enabled: true,
        // Reuse the handoff model tiers as a conservative wire-byte ceiling, not a tokenizer.
        summaryRequestMaxBytes: synthesisFullBudgetChars(input.model.contextWindow),
        reserveTokens: Math.min(16384, Math.floor(input.model.contextWindow * 0.1)),
        keepRecentTokens: Math.min(20000, Math.floor(input.model.contextWindow * 0.2)),
        backgroundTokens: 0,
      } : { enabled: false },
    },
  };
}
