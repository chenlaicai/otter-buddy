/**
 * 优雅上下文交接支持模块
 *
 * 从 agent-invoker.ts 抽取交接触发逻辑，降低主文件复杂度。
 * 职责：pre-invoke 阈值检查、handleHandoff 编排、context 恢复/清理。
 */

import type { DynamicContext } from "@usecases/ports/sdk-invoke-port";
import type { ManageContext } from "@usecases/otter/manage-context";
import type { Logger } from "@usecases/ports/logger";

/** handoff 阈值常量 */
export const DEFAULT_CTX_MAX = 128_000;

/** handoff 状态管理 */
export class HandoffState {
  private readonly lastCtxTokens = new Map<string, number>();
  private readonly inProgress = new Map<string, boolean>();
  /** 连续交接失败计数（死循环熔断——9/23 压缩死亡链：失败后 continuing with
   *  current session → ctx 继续涨 → 再触发再失败。连续 2 次失败则强制跳过合成直接机械档案，
   *  断「再试一次同样超窗」的循环；成功后清零） */
  private readonly consecutiveFailCount = new Map<string, number>();
  /** 运行中上下文触顶自动换世窗口计数（独立于熔断 consecutiveFailCount，正常 yield 才清零） */
  private readonly contextAutoHandoffWindows = new Map<string, { count: number; resetAt: number }>();

  /** 30 分钟窗口内最多允许 3 次自动换世；有余量则预占一格并返回 true */
  tryConsumeContextAutoHandoff(otterId: string, now: number = Date.now()): boolean {
    const windowMs = 30 * 60 * 1000;
    const entry = this.contextAutoHandoffWindows.get(otterId);
    if (!entry || now >= entry.resetAt) {
      this.contextAutoHandoffWindows.set(otterId, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= 3) return false;
    entry.count += 1;
    return true;
  }

  clearContextAutoHandoffs(otterId: string): void {
    this.contextAutoHandoffWindows.delete(otterId);
  }

  getLastCtxTokens(otterId: string): number | undefined {
    return this.lastCtxTokens.get(otterId);
  }

  setLastCtxTokens(otterId: string, tokens: number): void {
    this.lastCtxTokens.set(otterId, tokens);
  }

  clearLastCtxTokens(otterId: string): void {
    this.lastCtxTokens.delete(otterId);
  }

  isInProgress(otterId: string): boolean {
    return this.inProgress.get(otterId) ?? false;
  }

  setInProgress(otterId: string, value: boolean): void {
    this.inProgress.set(otterId, value);
  }

  /** 记录一次交接失败（合成失败/锁超时等），返回累计失败次数 */
  recordHandoffFailure(otterId: string): number {
    const n = (this.consecutiveFailCount.get(otterId) ?? 0) + 1;
    this.consecutiveFailCount.set(otterId, n);
    return n;
  }

  /** 交接成功后清零失败计数 */
  clearHandoffFailures(otterId: string): void {
    this.consecutiveFailCount.delete(otterId);
  }

  /** 当前连续失败次数 */
  getConsecutiveFailures(otterId: string): number {
    return this.consecutiveFailCount.get(otterId) ?? 0;
  }

  /** 熔断计数统一入口——一切「合成未成功」的形态（失败/超时/超窗/熔断跳过/
   *  交接抛错/裸重启保底）都经此单点 +1；一切「换世成功且该清零」的形态经 clear 清零。
   *  收敛前：水位/熔断/自重启三处 catch 各自吞失败不计数、自重启 bare fallback 不清零——
   *  「自重启连炸两次合成」会被永久静默熔断（计数永远到不了 2）。统一入口后口径对称：
   *  每条降级路径要么 note(失败) 要么 clear(成功)，不再有漏计/漏清。 */
  noteHandoffOutcome(otterId: string, outcome: 'synthesis-failed' | 'succeeded'): void {
    if (outcome === 'succeeded') {
      this.clearHandoffFailures(otterId);
    } else {
      this.recordHandoffFailure(otterId);
    }
  }
}

/**
 * Pre-invoke 检查：上轮 ctxTokens 超阈值时返回 true。
 */
/**
 * 从 otter_context 恢复交接上下文（借用式，消费即删）。
 */
export async function restoreHandoffContext(
  otterId: string,
  ctx: DynamicContext,
  manageContext: ManageContext | undefined,
  _logger?: Logger,
): Promise<void> {
  if (!manageContext) return;
  const keys = ['handoff_file_trail', 'handoff_recency_window', 'handoff_state_inventory'] as const;
  const targets = ['fileTrail', 'recencyWindow', 'stateInventory'] as const;

  for (let i = 0; i < keys.length; i++) {
    try {
      const result = await manageContext.get(otterId, keys[i]);
      const value = result[keys[i]];
      if (value) {
        (ctx as Record<string, unknown>)[targets[i]] = value;
        await manageContext.delete(otterId, keys[i]);
        _logger?.debug('[handoff] Restored and consumed context key', { otterId, key: keys[i] });
      }
    } catch {
      // 非致命
    }
  }
}
