import { readProcessStart } from "@frameworks/execution/process-identity";

/**
 * --managed 孤儿 watch 的判定核心（平台无关，main.ts 只做轮询与收尾接线）。
 *
 * 三重判定（凭据：检视发现的 pid 复用残留缺口由第三臂闭合）：
 *   ① ppid===1          POSIX 收养语义（init 收养）；Windows 上恒不触发（死臂无害）
 *   ② !isPidAlive(ppid) 父 pid 已死——Windows 无收养语义（ppid 恒保持死值）的主检出臂
 *   ③ 身份漂移          父 pid 被复用（存活但已非当初父进程）——启动时间漂移即检出；
 *                       subreaper 环境（Linux systemd/容器）的收养目标非 pid 1，
 *                       此臂使其自退（相对旧「仅 ppid===1」是行为改善，已披露）
 *
 * 身份锚降级：启动时父进程启动时间不可得（权限/接口缺失）→ 第三臂关闭，
 * 退化为存活探测单臂——调用方应如实上报降级（parentStart === null 即信号）。
 */
export interface OrphanWatchDeps {
  /** 默认实现见 isPidAlive（EPERM 保守视为存活）；测试注入 */
  isPidAlive?: (pid: number) => boolean;
  /** 默认 readProcessStart；测试注入 */
  readStart?: (pid: number) => string | null;
  /** 身份锚低频步进：每 N 次轮询读一次父进程启动时间。默认平台自适应——
   *  win32 的 PowerShell 读取较重（步进放宽），POSIX 的 ps 很轻 */
  pollEvery?: number;
}

export interface OrphanWatch {
  /** 父进程启动时间身份锚；null = 第三臂已关闭（降级态） */
  parentStart: string | null;
  /** 单次轮询判定 */
  evaluate(): { triggered: boolean; reason: string | null };
}

/** 存活探测：signal 0 探测；EPERM = 进程在但无权发信号 → 保守视为存活（与实例锁同规）。 */
export function isPidAliveDefault(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function createOrphanWatch(ppid: number, deps?: OrphanWatchDeps): OrphanWatch {
  const isAlive = deps?.isPidAlive ?? isPidAliveDefault;
  const readStart = deps?.readStart ?? readProcessStart;
  const pollEvery = deps?.pollEvery ?? (process.platform === "win32" ? 75 : 15);
  const parentStart = readStart(ppid);
  let tick = 0;
  return {
    parentStart,
    evaluate() {
      tick += 1;
      if (ppid === 1) return { triggered: true, reason: "adopted-by-init" };
      if (!isAlive(ppid)) return { triggered: true, reason: "parent-not-alive" };
      if (parentStart !== null && tick % pollEvery === 0) {
        const current = readStart(ppid);
        if (current !== null && current !== parentStart) {
          return { triggered: true, reason: "parent-identity-drift" };
        }
      }
      return { triggered: false, reason: null };
    },
  };
}

/** main.ts 的接线器：创建 watch + 起轮询；触发时 clearInterval 后回调 onOrphaned
 *  （调用方在此走优雅收尾链）。parentStart 不可得时回调 onDegraded（如实上报降级态）。 */
export function startOrphanWatchInterval(
  ppid: number,
  onOrphaned: (reason: string) => void,
  hooks: { onDegraded?: () => void; onTriggered?: (reason: string | null) => void; intervalMs?: number } = {},
): void {
  const watch = createOrphanWatch(ppid);
  if (watch.parentStart === null) hooks.onDegraded?.();
  const timer = setInterval(() => {
    const verdict = watch.evaluate();
    if (verdict.triggered) {
      clearInterval(timer);
      hooks.onTriggered?.(verdict.reason);
      onOrphaned(`orphaned: ${verdict.reason ?? "unknown"}`);
    }
  }, hooks.intervalMs ?? 200);
  timer.unref();
}
