import { spawnSync } from "node:child_process";

/**
 * 进程身份令牌（PID/PGID 复用防护的数据源）与进程组终止的平台实现。
 * 平台差异收口在本文件；调用方（台账回收 / 孤儿 watch）持有单一平台无关代码路径。
 */

/** 同步外部命令运行器签名（测试注入用） */
export type SyncRunner = (command: string, args: readonly string[]) => { status: number | null; stdout: string; stderr: string };

/**
 * 生产同步 runner 的超时上界：win32 PowerShell/taskkill 一次挂死即拖死 hub boot sweep
 * 与孤儿 watch 的启动路径，且同步调用无看门狗可救（win32 SDK spike 探针实证 CIM 冷启动
 * 可挂数分钟——Get-Process/taskkill 走不同 API 面，此为同源教训对生产路径的等价防护，
 * 上界取探针树杀档 30s）。超时截断后 status=null：读身份降级 null（不可读既有语义）、
 * 树杀降级 signal_failed（调用方既有降级短路），两路消费均安全。
 */
export const SYNC_RUNNER_TIMEOUT_MS = 30_000;

/** 构造带超时上界的同步 runner（生产默认 30s；测试注入短超时验证截断行为） */
export function makeSyncRunner(timeoutMs: number): SyncRunner {
  return (command, args) =>
    spawnSync(command, args as string[], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: timeoutMs });
}

const defaultRunner: SyncRunner = makeSyncRunner(SYNC_RUNNER_TIMEOUT_MS);

/**
 * POSIX：ps lstart。秒级精度但同一系统上可重复读取；强制 C locale
 * 避免部署语言改变日期格式。返回 ISO 字符串。
 */
export function posixReadProcessStart(run: SyncRunner, pid: number): string | null {
  const result = run("ps", ["-p", String(pid), "-o", "lstart="]);
  if (result.status !== 0) return null;
  return parseProcessStart(result.stdout);
}

/**
 * Windows：PowerShell StartTime.Ticks（100ns ticks——纯数字、无 locale 漂移）。
 * 与 POSIX 的 ISO 格式不同：台账比较只发生在同一平台记录与回收之间，格式平台内自洽。
 */
export function win32ReadProcessStart(run: SyncRunner, pid: number): string | null {
  const result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.Ticks`]);
  if (result.status !== 0) return null;
  const ticks = result.stdout.trim();
  return /^\d+$/.test(ticks) ? ticks : null;
}

/** 进程启动时间 = PID 复用的身份令牌；进程不存在 / 不可读 → null。 */
export function readProcessStart(pid: number): string | null {
  return process.platform === "win32"
    ? win32ReadProcessStart(defaultRunner, pid)
    : posixReadProcessStart(defaultRunner, pid);
}

function parseProcessStart(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  const parsed = new Date(text);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

export interface KillGroupResult {
  status: "signaled" | "process_not_found" | "signal_failed";
  error?: string;
}

/**
 * 终止进程组（POSIX：kill(-pid) 组杀）或进程树（Windows：taskkill /F /T）。
 * 状态语义两平台对齐：signaled / process_not_found（目标已不存在——ESRCH、
 * taskkill 128）/ signal_failed（发出但未确认生效——EPERM、taskkill 其他失败）。
 *
 * opts.platform / opts.run / opts.killFn 供测试注入；生产路径用 process.platform
 * 与默认实现。POSIX 分支向 killFn 传 **-pid**（负 pid = 进程组语义）。
 */
export function killProcessGroup(
  pid: number,
  opts: { platform?: NodeJS.Platform; run?: SyncRunner; killFn?: (pid: number, sig: NodeJS.Signals) => void } = {},
): KillGroupResult {
  const platform = opts.platform ?? process.platform;
  return platform === "win32"
    ? win32KillGroup(opts.run ?? defaultRunner, pid)
    : posixKillGroup(opts.killFn ?? ((target, sig) => { process.kill(target, sig); }), pid);
}

/** Windows：/F 强制 + /T 树（含全部子孙）——无进程组语义的等价物 */
function win32KillGroup(run: SyncRunner, pid: number): KillGroupResult {
  const result = run("taskkill", ["/F", "/T", "/PID", String(pid)]);
  if (result.status === 0) return { status: "signaled" };
  const output = `${result.stdout}\n${result.stderr}`;
  // taskkill 退出码 128 = 「找不到该进程」——目标已死，等价 POSIX ESRCH
  if (result.status === 128 || /not found/i.test(output)) return { status: "process_not_found" };
  return { status: "signal_failed", error: output.trim() || `taskkill exit ${String(result.status)}` };
}

/** POSIX：负 pid = 进程组语义；ESRCH = 目标已不存在 */
function posixKillGroup(kill: (pid: number, sig: NodeJS.Signals) => void, pid: number): KillGroupResult {
  try {
    kill(-pid, "SIGKILL");
    return { status: "signaled" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return { status: "process_not_found" };
    return { status: "signal_failed", error: error instanceof Error ? error.message : String(error) };
  }
}
