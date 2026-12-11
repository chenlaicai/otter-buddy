/**
 * Exit reason classification for agent invocation.
 *
 * Why: 从 agent-invoker.ts 抽取退出分类逻辑，降低编排文件体积。
 * exit-classifier 是"状态+依赖注入函数"（依赖 userAbortedMessages 与
 * getInternalAbortReason），测试面按此设计，不声称纯函数。
 */

import type { InvokeOutcome } from "@usecases/ports/agent-metrics-port";

/** 用户中断时可捕获的底层错误类型（排除 abort 自身产物） */
export type AbortUnderlyingError =
  | { kind: 'api_error'; errorMessage: string }
  | { kind: 'guard_abort'; guardReason: string };

/** Agent invocation exit reason classification */
export type ExitReason =
  | { kind: 'user_abort'; toolCallCount: number; /** 用户中断时的底层 SDK 错误，用于中断归因 */ underlyingError?: AbortUnderlyingError }
  | { kind: 'guard_abort'; guardReason: string; toolCallCount: number; /** 超时类 guard（OutputGuard fire）的实际墙钟耗时与睡眠冻结判定 */ guardTimeoutElapsedMs?: number; guardSuspectedFreeze?: boolean }
  | { kind: 'api_error'; errorMessage: string; toolCallCount: number }
  | { kind: 'queued'; toolCallCount: number }
  | { kind: 'no_yield'; toolCallCount: number };

/** 判断 err 是否是 abort 操作自身的产物（而非 abort 前已存在的底层错误）
 *  SDK abort 错误文案存在多种写法（"Request was aborted" / "Request aborted"，
 *  均已在生产现场观察到），匹配须覆盖全部变体——漏匹配会把 abort 副作用
 *  误判为底层 API 错误，导致中断归因消息附上一段误导性的「底层错误」。 */
export function isAbortOwnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /request\s+(?:was\s+)?aborted/i.test(msg);
}

/** Extract guard abort reason from result or error (single source of truth) */
export function extractGuardReason(
  messageId: string,
  result: unknown,
  err: unknown,
  getInternalAbortReason: (messageId: string) => string | undefined,
): string | undefined {
  const fromResult = (result as Record<string, unknown>)?._guardAbortReason as string | undefined;
  if (fromResult) return fromResult;
  const fromErr = (err as { _guardAbortReason?: string })?._guardAbortReason;
  if (fromErr) return fromErr;
  return getInternalAbortReason(messageId);
}

/** 错误退出分类（队列多点后不再存在背压拒绝类——DelegationInFlightError 已随单飞行闸退役）。 */
function classifyErrorExit(
  err: unknown,
  toolCallCount: number,
): { kind: 'api_error'; errorMessage: string; toolCallCount: number } {
  const msg = err instanceof Error ? err.message : String(err);
  return { kind: 'api_error', errorMessage: msg, toolCallCount };
}

/** Classify the exit reason from invocation result or error */
export function classifyExit(
  p: {
    messageId: string;
    result?: { text: string; queued?: boolean; tokenUsage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }; ctxTokens?: number; ctxMax?: number };
    err?: unknown;
    toolCallCount: number;
  },
  userAbortedMessages: Set<string>,
  getInternalAbortReason: (messageId: string) => string | undefined,
): ExitReason {
  if (userAbortedMessages.has(p.messageId)) {
    // 用户中断时保留底层错误信息用于中断归因
    // 关键：排除 abort 自身产物（SDK 的 "Request was aborted" 错误）——
    // 该错误是 abort 动作的副作用，不是 abort 前已存在的底层错误
    let underlyingError: AbortUnderlyingError | undefined;
    const guardReason = extractGuardReason(p.messageId, p.result, p.err, getInternalAbortReason);
    if (guardReason) {
      underlyingError = { kind: 'guard_abort', guardReason };
    } else if (p.err && !isAbortOwnError(p.err)) {
      const msg = p.err instanceof Error ? p.err.message : String(p.err);
      underlyingError = { kind: 'api_error', errorMessage: msg };
    }
    return { kind: 'user_abort', toolCallCount: p.toolCallCount, underlyingError };
  }

  const guardReason = extractGuardReason(p.messageId, p.result, p.err, getInternalAbortReason);
  if (guardReason) {
    return { kind: 'guard_abort', guardReason, toolCallCount: p.toolCallCount, ...extractGuardFreezeTrace(p.err) };
  }

  if (p.result?.queued && !p.err) return { kind: 'queued', toolCallCount: p.toolCallCount };

  if (p.err) {
    return classifyErrorExit(p.err, p.toolCallCount);
  }

  return { kind: 'no_yield', toolCallCount: p.toolCallCount };
}

/** ExitReason.kind → outcome 枚举映射（tryCompleteSpeaking err 收尾复用） */
export function exitKindToOutcome(kind: ExitReason["kind"], retryCount: number): InvokeOutcome {
  switch (kind) {
    case 'user_abort':
      return 'user_abort';
    case 'guard_abort':
      return 'guard_abort';
    case 'api_error':
      return 'api_error';
    default:
      return retryCount === 0 ? 'no_yield_retry' : 'no_yield_failed';
  }
}

/** 从 abort 异常提取 OutputGuard 冻结痕迹（elapsed/判定）——
 *  超时类 guard（OutputGuard fire）的实际耗时挂在 err._outputGuardMetadata：
 *  elapsed ≫ budget = 疑似系统睡眠冻结，orchestrator 据此落 healing 痕迹
 *  （M-a8f8f080 定案）。独立小函数控 classifyExit 复杂度。 */
function extractGuardFreezeTrace(err: unknown): { guardTimeoutElapsedMs?: number; guardSuspectedFreeze?: boolean } {
  if (!(err instanceof Error)) return {};
  const meta = (err as Error & { _outputGuardMetadata?: { timeoutElapsedMs?: number; suspectedFreeze?: boolean } })._outputGuardMetadata;
  if (!meta) return {};
  return {
    ...(meta.timeoutElapsedMs !== undefined && { guardTimeoutElapsedMs: meta.timeoutElapsedMs }),
    ...(meta.suspectedFreeze !== undefined && { guardSuspectedFreeze: meta.suspectedFreeze }),
  };
}
