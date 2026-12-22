import type { ToolContext } from "@usecases/ports/agent-tools";
import type { ActionRunner, ActionRunOptions } from "@usecases/ports/execution-machine";
import { gateExecutionMachine } from "@usecases/execution/execution-machine-gate";

const PROBE_TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT_CHARS = 2048;
const OUTPUT_LIMIT_BYTES = 1024 * 1024;

export interface WaitProbeTarget {
  ctx: ToolContext;
  runner: ActionRunner | undefined;
  machine: unknown;
  argv: string[];
  toolCallId: string;
}

/** Reused for each attempt: the admission inputs are the actual argv and the named machine. */
async function runProbeAction(
  target: WaitProbeTarget,
  timeoutMs: number,
  abortSignal: AbortSignal,
  onOutput: ActionRunOptions["onOutput"],
) {
  const { ctx, runner, machine, argv, toolCallId } = target;
  const { listExecutionMachines, checkWaitProbeCommand } = ctx;
  if (!runner || !listExecutionMachines || !checkWaitProbeCommand) {
    throw new Error("条件探针未装配执行机或安全守卫，不执行命令；可用纯计时 wait。");
  }
  const gate = await gateExecutionMachine(machine, listExecutionMachines);
  abortSignal.throwIfAborted();
  if (!gate.ok) throw new Error(gate.message);
  // The old parser accepts whitespace-separated words only. Check those same
  // words (not a multi-line shell interpretation of the model's raw string).
  const denial = checkWaitProbeCommand(argv.join(" "));
  if (denial) throw new Error(denial);
  abortSignal.throwIfAborted();
  return runner.run({
    type: "shell.exec",
    input: { conversationId: ctx.conversationId, toolCallId, command: argv, timeout: timeoutMs / 1000 },
  }, gate.machineId, { abortSignal, timeoutMs, onOutput });
}

async function awaitAbortable<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([stopped, start()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function probeOutput(controller: AbortController) {
  const out = { stdout: { bytes: 0, text: "" }, stderr: { bytes: 0, text: "" } };
  return {
    out,
    append(text: string, stream: keyof typeof out): void {
      if (controller.signal.aborted) return;
      const entry = out[stream];
      entry.bytes += Buffer.byteLength(text);
      if (entry.bytes > OUTPUT_LIMIT_BYTES) {
        controller.abort(new Error("检查输出超过每流 1 MiB 上限，已请求停止探针；请收敛命令输出后再试。"));
      } else {
        entry.text += text;
      }
    },
  };
}

/** A process exit is probe data; loss of the remote result is not an exit code and must not retry blindly. */
export async function probeUntil(target: WaitProbeTarget, remainingWaitMs: number, signal?: AbortSignal) {
  const timeoutMs = Math.min(PROBE_TIMEOUT_MS, remainingWaitMs);
  const controller = new AbortController();
  const abortSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const { out, append } = probeOutput(controller);
  const deadline = setTimeout(() => {
    const limit = remainingWaitMs <= PROBE_TIMEOUT_MS
      ? "条件等待总预算耗尽"
      : `已达到单次探测上限（${PROBE_TIMEOUT_MS / 1000} 秒）`;
    controller.abort(new Error(`${limit}，已请求停止探针；未确认结果，不继续轮询。`));
  }, timeoutMs);
  let outputSkipped = false;
  try {
    const result = await awaitAbortable(
      () => runProbeAction(target, timeoutMs, abortSignal, (text, { stream, skipped }) => {
        if (skipped && (skipped.bytes > 0 || skipped.newlines > 0)) outputSkipped = true;
        if (!abortSignal.aborted) append(text, stream);
      }),
      abortSignal,
    );
    abortSignal.throwIfAborted();
    if (!Number.isInteger(result.exitCode)) throw new Error("执行机未返回有效退出码；未确认条件。");
    return { ...formatProbeResult(target.argv[0]!, result.exitCode, out.stdout.text, out.stderr.text.trim()), outputSkipped };
  } finally {
    clearTimeout(deadline);
  }
}

function formatProbeResult(cmd: string, exitCode: number, stdout: string, stderr: string) {
  const out = stdout.trim().slice(0, OUTPUT_LIMIT_CHARS);
  const err = stderr.slice(0, OUTPUT_LIMIT_CHARS);
  const ready = exitCode === 0;
  return {
    ready, exitCode, stdout, stderr,
    text: ready
      ? `输出：${out || "（无输出）"}${err ? `\nstderr：${err}` : ""}`
      : `${cmd} exit code ${exitCode}${err ? `：${err}` : ""}`,
  };
}
