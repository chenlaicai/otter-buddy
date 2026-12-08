import { ShellActionExecutor, type ShellRunOutcome } from "../../src/connector/shell-action-executor";
import type { ShellExecActionInput } from "@entities/execution/connector-protocol";
import type { ActionRunOptions, ActionRunner, ExecutionAction, ExecutionActionResult, ExecutionActionType } from "@usecases/ports/execution-machine";

export const WAIT_FIXTURE_MACHINE = "connector-wait-fixture";

/** Use the real connector executor in tool tests without spinning up a network connection. */
export function waitConnectorFixture(cwd: string) {
  const outcomes: ShellRunOutcome[] = [];
  const executor = new ShellActionExecutor({
    ledger: null,
    resolveWorkspaceRoot: () => cwd,
    sendOutput: ({ text, stream }) => current?.onOutput?.(text, { stream }),
  });
  let current: ActionRunOptions | undefined;
  let sequence = 0;
  const runner: ActionRunner = {
    async run<K extends ExecutionActionType>(action: ExecutionAction<K>, machine?: string, options?: ActionRunOptions) {
      if (machine !== WAIT_FIXTURE_MACHINE || action.type !== "shell.exec") throw new Error("unexpected wait fixture route");
      const input = action.input as ShellExecActionInput;
      if (!Array.isArray(input.command)) throw new Error("wait fixture requires argv");
      const actionId = `wait-fixture-${++sequence}`;
      current = options;
      const cancel = () => { executor.cancel(actionId); };
      const signal = options?.abortSignal;
      signal?.throwIfAborted();
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        const outcome = await executor.run(input, { actionId });
        outcomes.push(outcome);
        if (outcome.status !== "succeeded") throw new Error(outcome.error);
        return outcome.result as ExecutionActionResult<K>;
      } finally {
        signal?.removeEventListener("abort", cancel);
        current = undefined;
      }
    },
  };
  return {
    runner,
    outcomes,
    listExecutionMachines: async () => ({ machines: [{ id: WAIT_FIXTURE_MACHINE, name: "test connector", online: true, lastSeenAt: null }] }),
    shutdown: () => executor.shutdown(),
  };
}
