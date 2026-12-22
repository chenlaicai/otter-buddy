import type { Context } from "hono";
import type { InvokeRepository } from "@usecases/conversation/invoke-repository";
import type { Logger } from "@usecases/ports/logger";
import type { Invoke, InvokeEvent } from "@entities/conversation/invoke";
import type { InvokeDTO, InvokeEventDTO } from "@contract/api/invoke";
import { handleError, param } from "../http-error";
import type { AgentInvoker } from "../../agent-runtime/agent-invoker";
import type { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import type { MessageBroadcaster } from "@usecases/im/message-broadcaster";
import { streamEvents } from "../sse-streamer";
import type { SSEEvent } from "@contract/sse/events";

function isRestrictedExternalInvoke(invoke: Invoke): boolean {
  return invoke.metadata?.externalProfile === "restricted";
}

function roomReplayBlocked(invoke: Invoke): boolean {
  return invoke.metadata?.roomUserYieldCommitted === 1 || invoke.metadata?.roomRestartReviewReason === "restart_provenance_missing" ||
    typeof invoke.metadata?.roomTeamAttempt === "string" || invoke.metadata?.roomYieldFence !== undefined;
}

/**
 * invoke 只读查询端点。
 * Session 弹窗（invoke 列表 + 流式过程展开）与右侧栏状态面板刷新的数据源。
 * 只读——invoke 生命周期写入由 agent-invoker/orchestrator 负责（已建）。
 */

export class InvokeController {
  constructor(
    private readonly invokeRepo: InvokeRepository,
    private readonly logger: Logger,
    /** 彻底切换：invoke 中止（AgentInvoker） */
    private readonly agentInvoker?: AgentInvoker,
    /** 彻底切换：重试调度链（链引擎） */
    private readonly dispatchChainEngine?: DispatchChainEngine,
    /** 彻底切换：重试 SSE 流订阅（broadcaster） */
    private readonly messageBroadcaster?: MessageBroadcaster,
  ) {}

  /** GET /api/conversations/:id/invokes?limit=&before=&otterId= */
  async list(c: Context): Promise<Response> {
    try {
      const conversationId = param(c, "id");
      const limitRaw = c.req.query("limit");
      const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 200) : 50;
      const before = c.req.query("before") || undefined;
      const otterId = c.req.query("otterId") || undefined;
      const invokes = await this.invokeRepo.getInvokes(conversationId, {
        limit: limit + 1, // 多取 1 条判 hasMore
        before,
        otterId,
      });
      const hasMore = invokes.length > limit;
      const items = hasMore ? invokes.slice(0, limit) : invokes;
      return c.json({ invokes: items.map(toInvokeDTO), hasMore });
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** GET /api/invokes/:id/events（单次 invoke 的全部流式过程事件） */
  async getEvents(c: Context): Promise<Response> {
    try {
      const invokeId = param(c, "id");
      const invoke = await this.invokeRepo.getInvokeById(invokeId);
      if (!invoke) {
        return c.json({ error: "invoke not found" }, 404);
      }
      const events = await this.invokeRepo.getInvokeEvents(invokeId);
      return c.json({ invoke: toInvokeDTO(invoke), events: events.map(toInvokeEventDTO) });
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** POST /api/invokes/:id/abort——中止运行中 invoke（包括符合条件的续轮） */
  async abort(c: Context): Promise<Response> {
    try {
      const invokeId = param(c, "id");
      const invoke = await this.invokeRepo.getInvokeById(invokeId);
      if (!invoke) {
        return c.json({ error: "invoke not found" }, 404);
      }
      // 显式 409 + 可机读 code + 真实终态，前端据此提示「并非真实运行」
      // 并收敛气泡（delta：invoke_status 让前端等效补发错失的 invoke.end，见特性文档处置记录）
      if (invoke.status !== "running") {
        if (invoke.status === "completed" && this.agentInvoker?.abortCompletedContinuation(invoke)) {
          return c.json({ status: "aborted" }, 202);
        }
        return c.json(
          {
            error: `invoke already in terminal status: ${invoke.status}`,
            code: "invoke_not_running",
            invoke_status: invoke.status,
          },
          409,
        );
      }
      if (!this.agentInvoker) {
        return c.json({ error: "agent invoker not configured" }, 500);
      }
      // invokeId 兼任 SDK session 键控（agent-invoker 已把 messageId 语义切到 invokeId）
      if (this.agentInvoker.abort(invoke.otterId, invokeId) === false) {
        return c.json({ error: "Stop was not accepted during host shutdown", code: "invoke_stop_unavailable" }, 503);
      }
      return c.json({ status: "aborted" }, 202);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** POST /api/invokes/:id/retry
   * 彻底切换：invoke 重试 = 对该獭重新 invoke 一次（新 invoke 行 + 新时间线）。
   *  session 上下文已完整（原 invoke 的过程都在 session 里），重试 prompt 用简短续跑指令。
   *  SSE 流与正常发言链一致（entry.* / invoke.* 事件经 broadcaster 推送）。 */
  async retry(c: Context): Promise<Response> {
    try {
      const invokeId = param(c, "id");
      const invoke = await this.invokeRepo.getInvokeById(invokeId);
      if (!invoke) {
        return c.json({ error: "invoke not found" }, 404);
      }
      if (isRestrictedExternalInvoke(invoke)) {
        return c.json({
          error: 'restricted external invokes cannot be retried; send a new external event',
          code: 'external_invoke_retry_unsupported',
        }, 409);
      }
      if (invoke.status === "completed") {
        return c.json({ error: `invoke is not in a retryable status: ${invoke.status}` }, 409);
      }
      // 通用 retry 与 retryByOtter 判重一致：DB 行 running 或 SDK 仍活均 409。
      // DB 已 aborted/failed + SDK 已死时不误拦 abort→retry 的合法收敛窗口。
      const runningInvokes = await this.invokeRepo.getInvokes(invoke.conversationId, { otterId: invoke.otterId, status: "running", limit: 1 });
      if (runningInvokes.length > 0 || this.agentInvoker?.isRunning(invoke.otterId)) {
        this.logger.warn("通用 retry 请求被忙碌判重拦截", { invokeId, otterId: invoke.otterId, status: invoke.status });
        return c.json({ error: "Otter is busy, retry later", code: "otter_invoke_running" }, 409);
      }
      if (roomReplayBlocked(invoke)) return c.json({error:"交棒已提交，请核实效果，不要直接重放。",code:"room_yield_replay_blocked"},409);
      return this.retryOtter(c, invoke.conversationId, invoke.otterId, invokeId);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** POST /api/otters/:id/retry?conversationId=xxx
   * test17（搭档拍板）：獭锚重试——重试的是「该獭的 session」（上下文载体），
   *  invoke 只是 session 上的一次执行记录。invokeId 锚的「重试哪次」是伪精度（triggerMessageId
   *  在链引擎未被消费、retry prompt 不引用旧 invoke），故改为獭锚简化链路。
   *  定位：该獭最近一次非 completed invoke（无可重试目标 409）；session 上下文承载原始任务。
   *
   * 判重去重：「同獭 running 时重试/再派工」必须在判重层被拒，而不是下沉到
   *  session 锁 30s 超时后裸抛「[错误] Lock acquire timeout…」（现场：前端 116ms 双击重试
   *  按钮各放行一条，第二条撞锁超时）。判重语义三层（与 abort/retry 窗口竞态裁决一致）：
   *  ①invoke 库行 running → 明确在跑 → 409 otter_invoke_running
   *  ②DB 终态 + AgentInvoker.isRunning → SDK 层还在跑 → 409
   *  ③两者皆否 → 放行（abort 终态化收敛中重试合法，不得误拦） */
  async retryByOtter(c: Context): Promise<Response> {
    try {
      const otterId = param(c, "id");
      const conversationId = c.req.query("conversationId");
      if (!conversationId) {
        return c.json({ error: "conversationId is required" }, 400);
      }
      /** 最近一次非 completed invoke 作可重试校验 + 触发锚（无 targeted retry 语义，仅兜底校验） */
      const recent = await this.invokeRepo.getInvokes(conversationId, { otterId, limit: 1 });
      const latest = recent[0];
      if (!latest) {
        return c.json({ error: "no invoke found for this otter" }, 404);
      }
      if (isRestrictedExternalInvoke(latest)) {
        return c.json({
          error: 'restricted external invokes cannot be retried; send a new external event',
          code: 'external_invoke_retry_unsupported',
        }, 409);
      }
      // ①库行 running → 明确在跑 → 判重拒绝
      if (latest.status === "running") {
        return c.json(
          { error: "otter is currently running, retry rejected", code: "otter_invoke_running" },
          409,
        );
      }
      // ②DB 终态但 SDK 层还在跑（abort 终态化收敛中）→ 同样判重拒绝
      // 检视獭-1571 建议2：agentInvoker 未注入时②层静默失效（invoke 创建后、库行 running
      // 落账前的时序窗口只有②层能兜）——生产 wiring 恒注入，但降级必须显形不静默。
      if (!this.agentInvoker) {
        this.logger?.warn("retryByOtter: agentInvoker not injected, SDK-layer dedup (layer ②) silently degraded", { otterId });
      }
      if (this.agentInvoker?.isRunning(otterId)) {
        return c.json(
          { error: "otter is currently running, retry rejected", code: "otter_invoke_running" },
          409,
        );
      }
      if (latest.status === "completed") {
        return c.json({ error: `otter's latest invoke is not in a retryable status: ${latest.status}` }, 409);
      }
      if (roomReplayBlocked(latest)) return c.json({error:"交棒已提交，请核实效果，不要直接重放。",code:"room_yield_replay_blocked"},409);
      return this.retryOtter(c, conversationId, otterId, latest.id);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 重试核心：对指定獭重新 invoke 一次（session 上下文承载原始任务，SSE 流同正常发言链）。
   * test17：running（用户刚点中断、abort 终态化异步收敛中）也放行——
   *  消除「中断后立即重试撞 409」的窗口竞态。triggerAnchor 仅作链引擎记账原点（非差异化逻辑）。 */
  private retryOtter(c: Context, conversationId: string, otterId: string, triggerAnchor: string): Response {
    try {
      if (!this.agentInvoker || !this.dispatchChainEngine) {
        return c.json({ error: "retry pipeline not configured" }, 500);
      }

      const { response, push, close } = streamEvents(c);
      let unsubscribe: (() => void) | undefined;
      if (this.messageBroadcaster) {
        unsubscribe = this.messageBroadcaster.subscribeEvents(conversationId, (event: SSEEvent) => { push(event); });
      }

      // 链引擎续跑：目标 = 原獭；prompt = 重试续跑指令（session 上下文承载原始任务）
      const retryPrompt = "[系统] 上一次执行中断了。请基于会话中的上下文继续完成任务，用 speak 输出结论后 yield 交棒。";
      this.dispatchChainEngine.executeChain({
        conversationId,
        userMessageContent: retryPrompt,
        senderId: "user",
        initialTargets: [otterId],
        triggerMessageId: triggerAnchor,
        // 重试续跑指令是合成文本非用户消息——不进安全词扫描
        triggerSenderType: "system",
        invokeFn: (params) => this.agentInvoker!.invokeConversation({ ...params, retryCount: 1, manualRetry: true }),
      })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.error("invoke retry 调度异常", err instanceof Error ? err : new Error(msg), { otterId });
          push({ event: "error", data: { message: `重试失败: ${msg}`, otterId } });
        })
        .finally(() => {
          unsubscribe?.();
          setTimeout(() => { push({ event: "stream.end", data: {} }); close(); }, 100);
        });

      return response;
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }
}

/** Invoke 实体 → DTO（字段一一对应；tokenUsage 拆列已在实体内完成） */
function toInvokeDTO(inv: Invoke): InvokeDTO {
  return {
    id: inv.id,
    conversationId: inv.conversationId,
    otterId: inv.otterId,
    status: inv.status,
    ...(inv.metadata?.roomRestartReviewReason === "restart_provenance_missing" ? { recoveryReviewReason: "restart_provenance_missing" as const } : {}),
    triggerEntryId: inv.triggerEntryId,
    talkingStonePassedTo: inv.talkingStonePassedTo,
    startedAt: inv.startedAt,
    endedAt: inv.endedAt,
    toolCallCount: inv.toolCallCount,
    tokenUsageInput: inv.tokenUsageInput,
    tokenUsageOutput: inv.tokenUsageOutput,
    tokenUsageCacheRead: inv.tokenUsageCacheRead,
    tokenUsageCacheWrite: inv.tokenUsageCacheWrite,
    ctxWindowUsed: inv.ctxWindowUsed,
  };
}

function toInvokeEventDTO(ev: InvokeEvent): InvokeEventDTO {
  return {
    id: ev.id,
    invokeId: ev.invokeId,
    eventType: ev.eventType,
    payload: ev.payload,
    sequenceNum: ev.sequenceNum,
    createdAt: ev.createdAt,
  };
}
