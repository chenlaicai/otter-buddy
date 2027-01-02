import { defineExtension, defineTask, hookTask, type Conversation, type EntryId, type HookApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { Message } from "@earendil-works/pi-ai";
import type { ContextHandoffSignalData } from "@usecases/ports/sdk-invoke-port";

/**
 * 信号统一组装：轮内停车信号优先，贴窗 length 超阈值兜底。
 * 仅超阈值（严格 >）产出信号；threshold 未配置时不触发（与 invoke 边界水位口径一致）。
 */
export function buildContextHandoffResult(input: {
  signal: { ctxTokens: number; threshold: number } | undefined;
  lastStopReason: string | undefined;
  ctxTokens: number | undefined;
  threshold: number | undefined;
  lockKey: string;
}): ContextHandoffSignalData | undefined {
  const { signal, lastStopReason, ctxTokens, threshold, lockKey } = input;
  if (threshold === undefined) return undefined;
  const effectiveCtx = signal?.ctxTokens
    ?? (lastStopReason === "length" && ctxTokens !== undefined && ctxTokens > threshold ? ctxTokens : undefined);
  if (effectiveCtx === undefined || effectiveCtx <= threshold) return undefined;
  return { ctxTokens: effectiveCtx, threshold, lockKey };
}

/**
 * afterTools 停车子任务：本轮工具结果已全部落盘后，由 pi-durable 原生
 * endToolRound 消费 `{ terminate: true }` 结束 run。
 * Why 用子任务而不是在钩子里直接返回 terminate：pi-durable 的 afterTools
 * 白名单只接受请求子任务，且要求所有任务完成后再收尾——这样保证当轮
 * toolCall/toolResult 配对完整落盘，不在工具执行中途截断。
 */
export const ContextHandoffStopTask = defineTask<{ ctxTokens: number }, { phase: "stop" }, { terminate: true }>({
  name: "otter.context-handoff-stop",
  version: 1,
  initial: () => ({ phase: "stop" }),
  phases: {
    stop: async (_task, runtime, context) => {
      await runtime.commit(() => ({
        status: "terminal",
        outcome: { status: "completed", result: { terminate: true as const } },
      }), context);
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({
      status: "terminal",
      outcome: { status: "aborted" },
    }), context);
  },
});

/**
 * 任务注册扩展：扩展名固定（不按 otterId 区分）。
 * 房间多獭共享同一 Registry 时，`Registry.install` 按扩展名原位替换，
 * 避免 `otter:${otterId}` 各自携带同名 task 导致重复注册报错。
 */
export const contextHandoffExtension = defineExtension({
  name: "context-handoff-stop",
  tasks: [ContextHandoffStopTask],
});

function calledYieldTool(messages: readonly Message[]): boolean {
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "toolCall" && block.name === "yield") return true;
    }
  }
  return false;
}

/**
 * per-prompt 上下文换世停车状态（池化 DurableSession 跨 invoke 复用时防残留）。
 * 信号只在 preparePrompt（每次新 prompt 开始）清空，prompt 内部所有工具轮共享。
 */
export class ContextHandoffStopController {
  private thresholdTokens?: number;
  private signal?: { ctxTokens: number; threshold: number };

  constructor(private readonly onError?: (error: unknown) => void) {}

  setThreshold(next: number | undefined): void {
    this.thresholdTokens = next;
  }

  resetForPrompt(): void {
    this.signal = undefined;
  }

  consumeSignal(): { ctxTokens: number; threshold: number } | undefined {
    const current = this.signal;
    this.signal = undefined;
    return current;
  }

  /** afterTools 钩子入口：超阈值返回停车任务，未超阈值或不触发返回 undefined。 */
  async afterTools(
    assistant: EntryId,
    conversation: Conversation,
    lastCtxTokens: number | undefined,
    api: HookApi,
    context: Context,
  ): Promise<{ tasks: ReturnType<typeof hookTask>[] } | undefined> {
    try {
      // 已置位短路：本次 prompt 一旦决定交接，后续工具轮（含 terminate 边界启动的
      // follow-on run 首个工具轮）直接停车，不再在旧世扩张工具链。此短路先于 yield 检查：
      // 若 follow-on 仍执行了 yield，orchestrator 在非 no_yield 分支优先走 yield 完成链，
      // 本次不消费 _contextHandoff，后续由下一 invoke 边界水位检查兜底。
      if (this.signal) {
        return { tasks: [hookTask(ContextHandoffStopTask, { ctxTokens: this.signal.ctxTokens })] };
      }
      const threshold = this.thresholdTokens;
      if (threshold === undefined) return undefined;
      const entry = await api.entry(assistant, context);
      // 本轮已调 yield：正常交棒优先，不拦截，由既有 yield 收尾链完成本轮。
      if (calledYieldTool(entry?.model ?? [])) return undefined;

      // this.ctxTokens 是 assistant message_end 时已提交的 usage；其后的 toolResult
      // 尾量（可能很大）还没进 usage，用 estimateContextTokens 补尾量防漏检暴涨。
      const view = await conversation.context(context);
      const projectedCtx = Math.max(lastCtxTokens ?? 0, estimateContextTokens(view.messages).tokens);
      if (projectedCtx <= threshold) return undefined;

      this.signal = { ctxTokens: projectedCtx, threshold };
      return { tasks: [hookTask(ContextHandoffStopTask, { ctxTokens: projectedCtx })] };
    } catch (error) {
      // pi-durable hooks.each 会把抛错吞成 extension_error（宿主未接 onReport），
      // 在钩子内自捕获并显式落 warn 日志，本轮跳过换世检查但可追溯。
      try { this.onError?.(error); } catch { /* 日志回调异常不再外抛 */ }
      return undefined;
    }
  }
}
