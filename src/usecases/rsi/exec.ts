import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface RunCommandOptions {
  cwd: string;
  timeoutMs: number;
  maxBuffer?: number;
  /** 允许的额外退出码（如 eslint 发现违规时退出码 1） */
  allowExitCodes?: number[];
}

interface ExecErrorLike {
  code?: number | string;
  stdout?: string;
  stderr?: string;
  killed?: boolean;
  signal?: string;
  message?: string;
}

function handleExecError(cmd: string, err: unknown, opts: RunCommandOptions): CommandResult {
  const e = err as ExecErrorLike;
  const numericCode = typeof e.code === "number" ? e.code : null;
  const allowed = opts.allowExitCodes ?? [];
  if (numericCode !== null && allowed.includes(numericCode)) {
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: numericCode };
  }
  if (e.killed || e.signal === "SIGKILL") {
    throw new Error(`${cmd} 执行超时（>${opts.timeoutMs}ms，已强杀）`, { cause: err });
  }
  const detail = (e.stderr || e.stdout || e.message || String(err)).trim().slice(0, 600);
  throw new Error(`${cmd} 执行失败（code=${String(e.code)}）：${detail}`, { cause: err });
}

/**
 * 统一异步子进程执行：永不阻塞主进程事件循环，超时强杀。
 * ESLint 发现 lint error 退出码为 1 属正常结果，经 allowExitCodes 放行后解析 stdout。
 */
export async function runCommand(
  cmd: string,
  args: string[],
  opts: RunCommandOptions,
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs,
      maxBuffer: opts.maxBuffer ?? 128 * 1024 * 1024,
      encoding: "utf8",
      killSignal: "SIGKILL",
    });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    return handleExecError(cmd, err, opts);
  }
}
