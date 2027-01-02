import { HostShutdownInterruption } from "@usecases/ports/host-shutdown-interruption";
/**
 * AgentTurnOrchestrator - 发言轮编排（usecase 层）
 *
 * 彻底切换：turn 生命周期从 messages 行剥离到 invokes 行。
 * - invoke 是行动主体：TurnInput.invokeId 必填；普通回合在自然退出时凭已提交的 yield 落成功终态
 * - 状态机操作对象：updateInvokeStatus / createInvokeEndEntry（无 message 态回调）
 * - SSE 只发 entry / invoke 事件（message 类事件已退役）
 * - 重试不再建新 message：同 invoke 内重试（retryMsg 进 userMessageContent）
 *
 * 反强编排原则：attemptDriver 回调仅限“重执行当前轮”，
 * 接口注释显式声明防扩写成流程引擎。
 */
/* eslint-disable max-lines */ // orchestrator consolidates retry/abort/metrics logic; splitting prematurely would harm readability

import type { AgentMetricsPort, InvokeOutcomeRecord } from "@usecases/ports/agent-metrics-port";
import type { Logger } from "@usecases/ports/logger";
import { toRetryLabel } from "@usecases/ports/agent-metrics-port";
import { getTraceContext } from "@usecases/ports/trace-context";
import type { ExitReason } from "./exit-classifier";
import { classifyExit, exitKindToOutcome } from "./exit-classifier";
import { isRetryableGuardAbort, isTimeoutGuardReason, buildRetryFailBody, buildGuardAbortBody, buildUserAbortBody, buildYieldRetryMsg, buildNoYieldFailBody, buildAutoRetryMsg, buildCircuitBreakFailBody, buildCircuitBreakSystemMsg, GUARD_BOUNCE_MAX, GUARD_BOUNCE_WINDOW_MS, buildGuardBounceMsg, buildGuardBounceFailBody, buildGuardBounceEscalationMsg, buildTimeoutRetryExhaustedMsg, buildGuardBounceSuspectedFpMsg, buildGuardBounceSuspectedFpRetryMsg } from "./retry-policy";
// api_error 终态限流识别 + 告警文案（配额黑盒修复）
import { matchRateLimitError, buildRateLimitSystemMsg, buildRateLimitDescription } from "./rate-limit-error";
// api_error 终态窗口超限识别 + 告警文案（注入超窗黑盒修复——与 同骨架）
import { matchContextOverflowError, buildContextOverflowSystemMsg, buildContextOverflowDescription } from "./context-overflow-error";
import { isContentFilterError } from "./content-filter-error";
// high 级 context_overflow 事件入 C3 高警队列——大獭不在场时 sendSystem 错过，
// 下一次 invoke 的 DynamicContext 补送达（复用既有管道，process 级单例直引，
// 与 persistHealingIssues 同模式；usecase 内部互引无跨层问题）。
// 配额耗尽终态已按搭档 2026-11-19 边界拍板降级 low、落地即 resolved、
// 不再入 C3——「token 用完跟系统无关」，high 告警与 open 消费链均不消费该族。
import { healingAlertRegistry } from "@usecases/healing/healing-alert-registry";
import type { AgentStreamEvent } from "@usecases/ports/sdk-invoke-port";
import type { ErrorWithToolCallCount, InvokeResultShape, TurnInput, TurnResult, AttemptDriver, TurnCallbacks, RouteContext, TerminalContext, FirstDumbInfo } from "./types";
import { resolveSpeakerName } from "@usecases/conversation/speaker-resolver";
import { addTokenUsage } from "../token-usage";

export class AgentTurnOrchestrator {
  /**
   * 已进入终态的 invoke 集合（abort/fail 防重入——同 invoke 不得二次终态化）。
   * 键从 messageId 换成 invokeId。
   */
  private readonly terminalInvokes = new Set<string>();
  /**
   * 已记录 metrics 的 attempt 键（invokeId:retryCount）。
   * 防御 routeByReason 抛错 → 外层 catch 重入 classifyAndRoute 的双计。
   */
  private readonly recordedAttempts = new Set<string>();

  constructor(
    private readonly logger: Logger,
    private readonly metrics?: AgentMetricsPort,
  ) {}

  /**
   * 执行一轮发言：分类退出、按策略重试、守护终态。
   *
   * 核心循环：invoke → classify → route（可能重试 → 再 invoke）。
   * 递归重入改为循环 + driver.invoke，避免栈溢出。
   */
  // eslint-disable-next-line max-lines-per-function, max-statements, complexity -- executeTurn is the core retry loop; splitting would obscure control flow（+rate_limit err 元数据保留分支；+model 归属记录分支）
  async executeTurn(
    input: TurnInput,
    driver: AttemptDriver,
    callbacks: TurnCallbacks,
  ): Promise<TurnResult> {
    const startTime = Date.now();
    let currentInput = input;
    let tokenUsageDelta: TurnResult["tokenUsageDelta"];
    let tokenUsageComplete = true;
    // 同一 invoke 跨 attempt 累计工具调用数——终态文案用（见 buildNoYieldFailBody 注释）
    let cumulativeToolCallCount = 0;

    // 主循环：重试时更新 currentInput 继续
    while (true) {
      const attemptStartTime = Date.now();
      let result: InvokeResultShape;
      let toolCallCount: number;
      let err: unknown;
      const attemptKey = this.attemptKey(currentInput.invokeId, currentInput.retryCount);

      try {
        const attempt = await driver.invoke(currentInput, (event) => {
          this.recordStreamEventMetrics(event);
        });
        result = attempt.result;
        toolCallCount = attempt.toolCallCount;
      } catch (e) {
        const hostInterrupted = e instanceof HostShutdownInterruption;
        // Only host-only interruption may leave running. For an accepted stop,
        // let the normal user-abort route claim the durable terminal transaction.
        if (hostInterrupted && !driver.isUserAborted(currentInput.invokeId)) {
          return { invokeId: currentInput.invokeId, duration: Date.now() - startTime };
        }
        err = hostInterrupted ? undefined : e; // The host marker is not an underlying API failure.
        // err 路径保留 _modelAlias——rate_limit 落账需要模型标识（与 toolCallCount 同模式提取）
        const errMeta = e as ErrorWithToolCallCount;
        result = {
          text: '',
          ...(errMeta._modelAlias && { modelAlias: errMeta._modelAlias }),
          ...(errMeta._tokenUsageDelta && { tokenUsageDelta: errMeta._tokenUsageDelta }),
        };
        // 无 _toolCallCount ⟺ 抛错发生在首个工具调用之前（_acquirePooled 阶段：
        // 嵌套撞 streaming / config 缺失 / lock 超时；以及 attachGuards 后、内层 try
        // 前的准备段——该窗口已过 attachGuards 但同样零调用）⟺ 本 invoke
        // 零次工具调用 → ?? 0 即真实值。原 Map 重查兜底（getToolCallCount）
        // 已退役：它对经 factory catch 的错误恒不触发（后 _toolCallCount 恒为
        // number，死链），对首工具前抛错则重查裸 otterId 键——读到同 otter 其他
        // 活跃 invoke 的计数（跨 invoke 污染，比 0 更糟）。
        toolCallCount = errMeta._toolCallCount ?? 0;
      } finally {
        // 清理当前 attempt 的去重键，防止内存泄漏
        this.recordedAttempts.delete(attemptKey);
      }

      if (result.tokenUsageDelta === undefined) tokenUsageComplete = false;
      tokenUsageDelta = addTokenUsage(tokenUsageDelta, result.tokenUsageDelta);
      cumulativeToolCallCount += toolCallCount;
      // Classify exit reason
      const userAbortedSet = new Set<string>();
      if (driver.isUserAborted(currentInput.invokeId)) {
        userAbortedSet.add(currentInput.invokeId);
      }
      let reason = classifyExit(
        { messageId: currentInput.invokeId, result, err, toolCallCount },
        userAbortedSet,
        (id) => driver.getInternalAbortReason(id) ?? undefined,
      );

      // 先排除异常、守卫中断和委托排队；只有自然停手才查交棒，不能让先前的路由吞掉错误。
      if (reason.kind === 'no_yield') {
        const completedResult = await this.tryCompleteInvoke(
          currentInput, result, driver, { callbacks, startTime, attemptStartTime, toolCallCount, tokenUsageComplete }, tokenUsageDelta,
        );
        if (completedResult) return completedResult;
        if (driver.isUserAborted(currentInput.invokeId)) reason = { kind: 'user_abort', toolCallCount };
        else if (result.contextHandoff) return this.completeContextHandoffPark(currentInput, result, { callbacks, startTime, tokenUsageDelta, tokenUsageComplete });
      }

      const committed = reason.kind === 'user_abort' ? undefined : await callbacks.getInvokeById(currentInput.invokeId);
      if (committed?.roomUserYieldCommitted || committed?.roomTeamYieldCommitted) {
        // The route is already durable. Missing proof or guard/SDK error cannot replay the model or the yield.
        return this.settleRoomUserEndUnconfirmed(currentInput,callbacks,startTime,tokenUsageDelta,tokenUsageComplete);
      }

      // user_abort 且 err 通道无底层错误时，查 retry 观测窗——429 backoff 期间
      // abort 的 errorMessage 被 SDK retry 层抹掉，但 auto_retry_start 事件留有原文。
      // 有值即确证「abort 发生在 retry backoff 等待中」，归因文案主路径恢复可达。
      if (reason.kind === 'user_abort' && !reason.underlyingError) {
        const retryError = driver.getRetryErrorMessage?.(currentInput.invokeId);
        if (retryError) {
          reason.underlyingError = { kind: 'api_error', errorMessage: retryError };
        }
      }

      // 旁白流失检测——LLM 输出了直出文本但未调 speak
      const hasOrphanText = this.detectOrphanText(reason, result);

      // Record failed attempt
      this.recordFailedAttempt(reason, currentInput, result, err, { callbacks, attemptStartTime });
      // model 归属落 invoke metadata（err 路径）——成功路径在 tryCompleteInvoke 写
      this.recordInvokeModelSafe(callbacks, currentInput.invokeId, result.modelAlias ?? (err as ErrorWithToolCallCount)?._modelAlias);
      if (hasOrphanText) {
        this.recordNoYieldWithOrphanText(currentInput.otterId, currentInput, callbacks);
        this.logger.info('Orphan text detected: LLM output direct text without calling speak', {
          invokeId: currentInput.invokeId,
          otterId: currentInput.otterId,
          orphanTextLength: result.directText?.trim().length ?? 0,
        });
      }

      // Route by reason
      const routeCtx: RouteContext = {
        input: currentInput,
        result,
        toolCallCount,
        cumulativeToolCallCount,
        driver,
        callbacks,
        startTime,
        hasOrphanText,
        tokenUsageDelta,
        tokenUsageComplete,
      };
      const routeResult = await this.routeByReason(reason, routeCtx);

      if (routeResult) {
        // guard/circuit-break 终链也要把本 attempt 的增量带回 invoker；成功路径在 tryCompleteInvoke 已返回。
        routeResult.tokenUsageDelta = routeCtx.tokenUsageDelta;
        routeResult.tokenUsageComplete = routeCtx.tokenUsageComplete;
        return routeResult as TurnResult;
      }

      // If routeByReason returns null, retry with updated input
      // 按退出原因使用匹配的重试文案（timeout 用超时提醒，no_yield 用 yield 提醒）
      // 同 invoke 内重试——retryMsg 走 userMessageContent，不再建新 message
      currentInput = {
        ...currentInput,
        retryCount: 1,
        userMessageContent: this.buildRetryMsg(reason, toolCallCount, hasOrphanText),
      };
    }
  }

  private async completeRunningAttempt(
    input: TurnInput,
    result: InvokeResultShape,
    invoke: NonNullable<Awaited<ReturnType<TurnCallbacks["getInvokeById"]>>>,
    otter: Awaited<ReturnType<TurnCallbacks["getOtterById"]>>,
    ctx: { callbacks: TurnCallbacks; startTime: number; tokenUsageComplete: boolean; tokenUsageDelta: TurnResult["tokenUsageDelta"] },
  ): Promise<{ end?: Awaited<ReturnType<TurnCallbacks["completeYieldedInvoke"]>>; early?: TurnResult | Promise<TurnResult> }> {
    try {
      const end = invoke.roomUserYieldCommitted
        ? (result.roomUserNaturalEnd && ctx.callbacks.completeRoomUserInvoke?.(input, otter?.name ?? input.otterId, result.roomUserNaturalEnd))
        : await ctx.callbacks.completeYieldedInvoke(input, otter?.name ?? input.otterId, result.roomTeamNaturalEnd);
      return { end: end || undefined };
    } catch (error) {
      // 写入失败不等于没交棒。不能因此重跑模型、重派工作或发布假终态。
      this.warnTerminalWrite(input.invokeId, error);
      if (invoke.roomUserYieldCommitted) return { early: this.settleRoomUserEndUnconfirmed(input,ctx.callbacks,ctx.startTime,ctx.tokenUsageDelta,ctx.tokenUsageComplete) };
      return { early: { invokeId: input.invokeId, duration: Date.now() - ctx.startTime, tokenUsageDelta: ctx.tokenUsageDelta, tokenUsageComplete: ctx.tokenUsageComplete } };
    }
  }

  /** 末次交棒后的尾随发言无需再交棒。已完成的房间移交不重复写终态。 */
  private async tryCompleteInvoke(
    input: TurnInput,
    result: InvokeResultShape,
    driver: AttemptDriver,
    ctx: { callbacks: TurnCallbacks; startTime: number; attemptStartTime: number; toolCallCount: number; tokenUsageComplete: boolean },
    tokenUsageDelta: TurnResult["tokenUsageDelta"],
  ): Promise<TurnResult | undefined> {
    const invoke = await ctx.callbacks.getInvokeById(input.invokeId);
    if (!invoke || !["running", "completed"].includes(invoke.status)) return undefined;
    const otter = await ctx.callbacks.getOtterById(input.otterId).catch(() => null);
    if (driver.isUserAborted(input.invokeId)) return undefined;
    let end;
    if (invoke.status === "running") {
      const completion = await this.completeRunningAttempt(input, result, invoke, otter, { ...ctx, tokenUsageDelta });
      if (completion.early) return completion.early;
      if (!completion.end) return undefined;
      end = completion.end;
    }

    try {
      // token usage 落 invoke 行（整 turn 聚合，预算/账本唯一口径）：多 attempt
      // turn 写末次 attempt 终态快照会漏计前几轮真实消耗；末次快照仅供 SSE/诊断
      // （emitInvokeEnd 的 tokenUsage 字段），不落账。telemetry 缺口（delta 缺失）
      // 不用快照伪造——四列留 null，由账本 usageGap 显式计出。
      if (ctx.tokenUsageComplete) await this.persistCompletedTurnTokenUsage(ctx.callbacks, input.invokeId, tokenUsageDelta);
      // model 归属落 invoke metadata（成功路径）
      this.recordInvokeModelSafe(ctx.callbacks, input.invokeId, result.modelAlias);

      void this.recordAttempt({
        invokeId: input.invokeId,
        otterId: input.otterId,
        result,
        outcome: 'success',
        retryCount: input.retryCount,
        manualRetry: input.manualRetry,
        startTime: ctx.attemptStartTime,
      }, ctx.callbacks);
    } catch (error) {
      this.logger.warn('Invoke completed but telemetry failed', { invokeId: input.invokeId, error: String(error) });
    }
    const duration = Date.now() - ctx.startTime;
    this.logger.info('Agent invocation completed', { otterId: input.otterId, conversationId: input.conversationId,
      invokeId: input.invokeId, duration, tokenUsage: result.tokenUsage, status: 'success' });
    try {
      ctx.callbacks.emitInvokeEnd(input.invokeId, "completed", duration, this.successStats(ctx.toolCallCount, result.tokenUsage, otter, end));
    } catch { /* 已提交成功，展示异常不能触发 no_yield 重试。 */ }
    this.safeEmitEvent(ctx.callbacks, { event: "turn.complete", data: {} });
    return { invokeId: input.invokeId, duration, tokenUsage: result.tokenUsage, tokenUsageDelta, tokenUsageComplete: ctx.tokenUsageComplete };
  }

  private successStats(
    toolCallCount: number, tokenUsage: InvokeResultShape["tokenUsage"],
    otter: Awaited<ReturnType<TurnCallbacks["getOtterById"]>>,
    end: Awaited<ReturnType<TurnCallbacks["completeYieldedInvoke"]>> | undefined,
  ) {
    return {
      toolCallCount, tokenUsage, otterName: otter?.name, otterType: otter?.type, otterColor: otter?.color ?? null,
      ...(end && { invokeEndEntryId: end.id, endBody: end.body ?? '' }),
    };
  }

  private async persistCompletedTurnTokenUsage(
    callbacks: TurnCallbacks,
    invokeId: string,
    usage: TurnResult["tokenUsageDelta"],
  ): Promise<void> {
    if (!usage) return;
    await callbacks.updateInvokeTokenUsage?.(invokeId, usage.input, usage.output, usage.cacheRead, usage.cacheWrite);
  }

  /** 上下文触顶停车收尾：invoke 标 completed 防滞留 running，不伪造 turn.complete/invoke_end 也不原地重试。 */
  private async completeContextHandoffPark(
    input: TurnInput,
    result: InvokeResultShape,
    ctx: { callbacks: TurnCallbacks; startTime: number; tokenUsageDelta?: TurnResult["tokenUsageDelta"]; tokenUsageComplete: boolean },
  ): Promise<TurnResult> {
    this.terminalInvokes.add(input.invokeId);
    await ctx.callbacks.updateInvokeStatus(input.invokeId, 'completed');
    if (ctx.tokenUsageComplete) await this.persistCompletedTurnTokenUsage(ctx.callbacks, input.invokeId, ctx.tokenUsageDelta);
    this.recordInvokeModelSafe(ctx.callbacks, input.invokeId, result.modelAlias);
    this.logger.info('Agent invocation parked for context handoff', {
      otterId: input.otterId,
      invokeId: input.invokeId,
      ctxTokens: result.contextHandoff?.ctxTokens,
      threshold: result.contextHandoff?.threshold,
    });
    return {
      invokeId: input.invokeId,
      duration: Date.now() - ctx.startTime,
      tokenUsage: result.tokenUsage,
      tokenUsageDelta: ctx.tokenUsageDelta,
      tokenUsageComplete: ctx.tokenUsageComplete,
      _contextHandoff: result.contextHandoff,
    };
  }

  /** Route by classified exit reason */
  private async routeByReason(
    reason: ExitReason,
    ctx: RouteContext,
  ): Promise<TurnResult | null> {
    switch (reason.kind) {
      case 'user_abort':
        return this.handleUserAbort(ctx, reason);
      case 'guard_abort':
        return this.routeGuardAbort(reason, ctx);
      case 'api_error':
        // api_error 终态限流识别——配额黑盒修复点。
        // 识别失败/写入失败不阻断 failTerminal（主路径），告警尽力而为。
        return this.handleApiError(reason, ctx);
      case 'queued':
        return this.handleQueued(ctx);
      case 'no_yield':
        return this.handleYieldRetry(ctx);
      default:
        return { invokeId: ctx.input.invokeId, duration: Date.now() - ctx.startTime, tokenUsageDelta: ctx.tokenUsageDelta };
    }
  }

  /** queued 不等于 yield 成功，也不等于 no_yield：当前等待者退出，持有者续轮负责发言与交棒。
   *  不伪造 turn.complete / invoke_end，防止链误读成一次已完成的 hop。 */
  private async handleQueued(ctx: RouteContext): Promise<TurnResult> {
    this.terminalInvokes.add(ctx.input.invokeId);
    // 等待者必须离开 running，否则永远被 retry 判重扣留。completed 在此只表示
    // 「本次等待有界收敛」，不代表 yield 或模型已发言；绝不发 turn.complete/invoke_end。
    await ctx.callbacks.updateInvokeStatus(ctx.input.invokeId, 'completed');
    await ctx.callbacks.sendSystem(
      ctx.input.conversationId,
      `目标海獭正忙，本次消息已排队，将随当前任务结束后继续处理（invoke=${ctx.input.invokeId}）。`,
    );
    this.logger.info('Agent invocation delegated to session queue', {
      otterId: ctx.input.otterId,
      conversationId: ctx.input.conversationId,
      invokeId: ctx.input.invokeId,
      queued: true,
    });
    return { invokeId: ctx.input.invokeId, duration: Date.now() - ctx.startTime, tokenUsageDelta: ctx.tokenUsageDelta };
  }

  /**
   * api_error 终态处理——限流识别 → 落账 + 通知 → failTerminal。
   *
   * Why 在 orchestrator 而非 SDK 层：这里是错误消息的终端汇聚点（api_error 分类后）
   * 且 callbacks（sendSystem/recordHealingEvent/emitEvent）齐全；pi-session-factory
   * 层拿不到 sendSystem。识别是纯函数（matchRateLimitError），可单测。
   *
   * Why 不重试：SDK（agent-session）已内置 maxRetries=4 指数退避，能上抛到这里的
   * 429 要么是终态配额耗尽（isTerminalRateLimitError 判定不可重试），要么重试
   * 预算已耗尽——otter 层再叠加重试只会续期静默窗（教训：重试无限续期 = 看门狗失明）。
   */
  private async handleApiError(
    reason: ExitReason & { kind: 'api_error' },
    ctx: RouteContext,
  ): Promise<TurnResult> {
    let match: ReturnType<typeof matchRateLimitError> = null;
    try {
      match = matchRateLimitError(reason.errorMessage);
    } catch (err) {
      ctx.callbacks.logger.warn('rate limit pattern match failed (non-fatal)', {
        invokeId: ctx.input.invokeId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (match) {
      // 落账 + 通知均非致命：任一失败不阻断 failTerminal 主路径
      await this.recordRateLimitHealingEvent(ctx, match, reason).catch(() => { /* 已在内部记日志 */ });
      await this.notifyRateLimit(ctx, match).catch(() => { /* 通知失败不阻断 */ });
    }

    // 窗口超限识别（先限流后超窗——词族互斥，串行判定互不干扰）。
    // 落账 + 通知同模式：均非致命，任一失败不阻断 failTerminal 主路径
    const ctxMatch = matchContextOverflowError(reason.errorMessage);
    if (ctxMatch) {
      await this.recordContextOverflowHealingEvent(ctx, ctxMatch, reason).catch(() => { /* 已在内部记日志 */ });
      await this.notifyContextOverflow(ctx, ctxMatch).catch(() => { /* 通知失败不阻断 */ });
    }

    // 内容过滤不是普通静默 api_error——落独立 high 事件并上抛恢复信号。
    const contentFilter = isContentFilterError(reason.errorMessage);
    if (contentFilter) await this.recordContentFilterHealingEvent(ctx);

    // 首哑判定（exhausted 分支内、healing 落账后）。
    // Why 在 failTerminal 之前判定：failTerminal 会把 failed invoke 入库，count 查询须在其后——
    // 此处 await failTerminal 再查计数语义相同（同 invoke 幂等），先判定可避免 failTerminal
    // 内部异常导致信号丢失——先构造 _firstDumb，再 {...result, _firstDumb} 合并返回。
    const result = await this.failTerminal(ctx.input, reason.errorMessage, ctx.callbacks, ctx.startTime);
    if (match?.exhausted) {
      const firstDumb = await this.detectFirstDumb(ctx, match, reason).catch((err: unknown) => {
        ctx.callbacks.logger.warn('first-dumb detection failed (non-fatal)', {
          invokeId: ctx.input.invokeId,
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      });
      if (firstDumb) return { ...result, _firstDumb: firstDumb };
    }
    if (contentFilter) {
      return {
        ...result,
        _contentFilter: {
          otterId: ctx.input.otterId,
          conversationId: ctx.input.conversationId,
          modelAlias: this.resolveModelAlias(ctx),
          errorMessage: reason.errorMessage.slice(0, 500),
          originalUserMessage: ctx.input.originalUserMessage.slice(0, 500),
          failedInvokeId: ctx.input.invokeId,
          retryCount: ctx.input.retryCount,
        },
      };
    }
    return result;
  }

  /** 内容过滤独立落账；写入失败不阻断既有 failTerminal 主路径。 */
  private async recordContentFilterHealingEvent(ctx: RouteContext): Promise<void> {
    const modelAlias = this.resolveModelAlias(ctx);
    await ctx.callbacks.recordHealingEvent({
      invokeId: ctx.input.invokeId,
      conversationId: ctx.input.conversationId,
      otterId: ctx.input.otterId,
      errorType: "content_filter",
      severity: "high",
      description: `模型 ${modelAlias} 返回 content_filter（retry=${ctx.input.retryCount}）`,
      suggestion: "首次失败自动换备用模型续跑一次；仍失败或无备用模型时立即通知大獭改派/换段",
      context: { layer: "orchestrator", retryCount: ctx.input.retryCount, modelAlias },
    }).catch((err: unknown) => {
      ctx.callbacks.logger.error("content_filter healing_event write FAILED", err instanceof Error ? err : new Error(String(err)), {
        invokeId: ctx.input.invokeId,
        otterId: ctx.input.otterId,
      });
    });
  }

  /**
   * 首哑判定——新建小獭首次 invoke 即配额型终态。
   * 口径：getInvokeCount(conversationId, otterId) === 1（当前 failed invoke 已入库，
   * count==1 即首次；retry 走同 invoke 不增 count，天然幂等）+ otter type === 'small'
   * （undefined 视为非 small 不命中）。判定失败不抛错——回到现状（静默终链）。
   */
  private async detectFirstDumb(
    ctx: RouteContext,
    match: NonNullable<ReturnType<typeof matchRateLimitError>>,
    reason: ExitReason & { kind: 'api_error' },
  ): Promise<FirstDumbInfo | undefined> {
    const count = await ctx.callbacks.getInvokeCount(ctx.input.conversationId, ctx.input.otterId);
    if (count !== 1) return undefined;
    const otter = await ctx.callbacks.getOtterById(ctx.input.otterId);
    if (otter?.type !== 'small') return undefined;
    return {
      otterId: ctx.input.otterId,
      conversationId: ctx.input.conversationId,
      modelAlias: this.resolveModelAlias(ctx),
      ...(match.resetHint && { resetHint: match.resetHint }),
      errorMessage: reason.errorMessage.slice(0, 500),
      originalUserMessage: ctx.input.originalUserMessage.slice(0, 500),
      failedInvokeId: ctx.input.invokeId,
    };
  }

  /** rate_limit healing 落账（severity 按配额耗尽/瞬时分级）。
   *  搭档 2026-11-19 边界拍板（沿 11-17「token 用完跟系统无关」）：配额耗尽终态（exhausted）
   *  降级 high→low、落地即 resolved（initialStatus）、不入 C3 高警队列——配额属资源侧正常耗尽，
   *  high 通道/大獭告警/超限聚合/open 消费链（每日分析与消费即处置）均不再消费
   *  （曾周数十条挤占真信号，回查实证）。
   *  边界内功能保留：create_otter 的 24h 改派提示改扫 open+resolved（新小獭触发边界）；
   *  瞬时限流（SDK 重试耗尽）维持 medium 与 open；会话内 sendSystem 告警维持（现场上下文）。 */
  private async recordRateLimitHealingEvent(
    ctx: RouteContext,
    match: NonNullable<ReturnType<typeof matchRateLimitError>>,
    reason: ExitReason & { kind: 'api_error' },
  ): Promise<void> {
    const modelAlias = this.resolveModelAlias(ctx);
    try {
      await ctx.callbacks.recordHealingEvent({
        invokeId: ctx.input.invokeId,
        conversationId: ctx.input.conversationId,
        otterId: ctx.input.otterId,
        errorType: "rate_limit",
        severity: match.exhausted ? "low" : "medium",
        initialStatus: match.exhausted ? "resolved" : undefined,
        description: buildRateLimitDescription({ modelAlias, exhausted: match.exhausted }),
        suggestion: match.exhausted
          ? "配额重置前该模型不可用：改派其他模型的獭，或等待重置时间后重试"
          : "短时限流：稍后重试或改派",
        context: {
          layer: "orchestrator",
          modelAlias,
          exhausted: match.exhausted,
          resetHint: match.resetHint ?? null,
          errorMessage: reason.errorMessage.slice(0, 500),
        },
      });
      // 配额耗尽不入 C3 高警队列（降级 low 后 high 语义不复存在；
      // context_overflow 的入队维持——体积超窗是注入侧终态问题，属系统信号）
    } catch (err) {
      ctx.callbacks.logger.error('rate_limit healing_event write FAILED',
        err instanceof Error ? err : new Error(String(err)),
        { otterId: ctx.input.otterId, invokeId: ctx.input.invokeId },
      );
    }
  }

  /** 会话内告警（sendSystem + SSE）——检视席空转黑盒的主出口 */
  private async notifyRateLimit(
    ctx: RouteContext,
    match: NonNullable<ReturnType<typeof matchRateLimitError>>,
  ): Promise<void> {
    const otter = await ctx.callbacks.getOtterById(ctx.input.otterId);
    const modelAlias = this.resolveModelAlias(ctx);
    const msg = buildRateLimitSystemMsg({
      otterName: resolveSpeakerName("otter", ctx.input.otterId, otter?.name) ?? ctx.input.otterId,
      modelAlias,
      exhausted: match.exhausted,
      resetHint: match.resetHint,
    });
    await ctx.callbacks.sendSystem(ctx.input.conversationId, msg);
  }

  /** context_overflow healing 落账（注入超窗是体积问题，重试无意义 → severity:high）。
   * high 级落账成功后入 C3 高警队列，大獭不在场时补送达 */
  private async recordContextOverflowHealingEvent(
    ctx: RouteContext,
    match: NonNullable<ReturnType<typeof matchContextOverflowError>>,
    reason: ExitReason & { kind: 'api_error' },
  ): Promise<void> {
    const modelAlias = this.resolveModelAlias(ctx);
    try {
      await ctx.callbacks.recordHealingEvent({
        invokeId: ctx.input.invokeId,
        conversationId: ctx.input.conversationId,
        otterId: ctx.input.otterId,
        errorType: "context_overflow",
        severity: "high",
        description: buildContextOverflowDescription({ modelAlias, match }),
        suggestion: "缩减注入体积（缩短任务简报/systemPrompt）或改派大窗口模型（kimi/glm 1M 档）——重试同一注入无意义",
        context: {
          layer: "orchestrator",
          modelAlias,
          requestedTokens: match.requestedTokens ?? null,
          windowTokens: match.windowTokens ?? null,
          errorMessage: reason.errorMessage.slice(0, 500),
        },
      });
      // C3 高警入队：体积超窗是终态（重试无意义），与配额耗尽同级处置
      healingAlertRegistry.enqueue(ctx.input.conversationId, {
        eventId: crypto.randomUUID(),
        conversationId: ctx.input.conversationId,
        otterId: ctx.input.otterId,
        errorType: "context_overflow",
        description: buildContextOverflowDescription({ modelAlias, match }),
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      ctx.callbacks.logger.error('context_overflow healing_event write FAILED',
        err instanceof Error ? err : new Error(String(err)),
        { otterId: ctx.input.otterId, invokeId: ctx.input.invokeId },
      );
    }
  }

  /** 会话内告警（sendSystem + SSE）——注入超窗黑盒的主出口 */
  private async notifyContextOverflow(
    ctx: RouteContext,
    match: NonNullable<ReturnType<typeof matchContextOverflowError>>,
  ): Promise<void> {
    const otter = await ctx.callbacks.getOtterById(ctx.input.otterId);
    const modelAlias = this.resolveModelAlias(ctx);
    const msg = buildContextOverflowSystemMsg({
      otterName: resolveSpeakerName("otter", ctx.input.otterId, otter?.name) ?? ctx.input.otterId,
      modelAlias,
      match,
    });
    await ctx.callbacks.sendSystem(ctx.input.conversationId, msg);
  }

  /** 模型标识解析——err 路径由 executeTurn catch 块保留在 result.modelAlias */
  private resolveModelAlias(ctx: RouteContext): string {
    return ctx.result?.modelAlias ?? 'unknown';
  }

  /** Handle user abort: 成功检测 → abort terminal */
  private async handleUserAbort(ctx: RouteContext, reason?: ExitReason & { kind: 'user_abort' }): Promise<TurnResult> {
    return this.abortTerminal({ input: ctx.input, toolCallCount: ctx.toolCallCount, callbacks: ctx.callbacks, startTime: ctx.startTime, kind: 'user', underlyingError: reason?.underlyingError });
  }

  /** Route guard abort: degenerate circuit break → auto-retry → guard bounce → abort terminal */
  private async routeGuardAbort(
    reason: ExitReason & { kind: 'guard_abort' },
    ctx: RouteContext,
  ): Promise<TurnResult | null> {
    const { guardReason } = reason;
    const { retryCount } = ctx.input;

    if (guardReason === 'degenerate_output') {
      await this.recordDegenerateHealingEvent(ctx);
    }

    // 超时类 guard 疑似睡眠冻结 → healing 落痕迹（M-a8f8f080 定案：睡眠是正常场景，
    // 恢复闭环（guard→abort→auto-retry）已存在且工作；痕迹仅让「环境冻结」与「真挂起」可区分，
    // 不告警不升级）
    const freezeNote = await this.traceSleepFreeze(reason, ctx);

    // 首次退化直接熔断（跳过无效重试，自愈更快更省）
    // 例外：session 由熔断创建且在 2h 窗口内——直接熔断会撞上限走 abort，保留重试作为唯一自愈机会
    if (guardReason === 'degenerate_output' && retryCount === 0) {
      let isCircuitBreakSession = false;
      try {
        isCircuitBreakSession = await ctx.callbacks.isSessionCircuitBreakCreated(ctx.input.otterId);
      } catch (err) {
        ctx.callbacks.logger.warn('isSessionCircuitBreakCreated check failed in routing, assuming false', {
          otterId: ctx.input.otterId,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (isCircuitBreakSession) {
        // 保留路径：熔断创建的 session 在 2h 窗口内——重试是上限保护下唯一的自愈机会
        return this.handleAutoRetry(ctx, guardReason);
      }

      this.logger.info('First degenerate output: skip retry, direct circuit break (F20260831dgrt)', {
        invokeId: ctx.input.invokeId,
        otterId: ctx.input.otterId,
      });
      return this.handleCircuitBreak(ctx);
    }

    // 带污重试再次退化 → 熔断重启（上限判定在 handleCircuitBreak）
    if (guardReason === 'degenerate_output' && retryCount > 0) {
      return this.handleCircuitBreak(ctx);
    }

    if (retryCount === 0 && isRetryableGuardAbort(guardReason)) {
      this.logger.info('Auto-retry on guard abort', {
        invokeId: ctx.input.invokeId,
        otterId: ctx.input.otterId,
        guardReason,
      });
      return this.handleAutoRetry(ctx, guardReason, freezeNote);
    }

    // bash 守卫二拦终态自动回发——拦截是反馈信号不是断头台（事故 C：终态后行动权悬空只能等用户手动拉起）
    if (this.shouldGuardBounce(guardReason, retryCount)) {
      return this.handleGuardBounce(reason, ctx);
    }
    return this.abortTerminal({ input: ctx.input, toolCallCount: ctx.toolCallCount, callbacks: ctx.callbacks, startTime: ctx.startTime, kind: 'guard', guardReason });
  }

  /** 从 ExitReason 判断是否应走 guard bounce（终态前最后一道判定，独立降复杂度）
   * `bash_sleep:` 纳入 bounce 全链（与 kill 域同纪律——拦截是反馈信号
   *  不是断头台，顽固裸 sleep 也应见人；多类命令共享同一额度，混类共用 GUARD_BOUNCE_MAX）。 */
  private shouldGuardBounce(guardReason: string, retryCount: number): boolean {
    return (guardReason.startsWith('bash_safety:') || guardReason.startsWith('bash_sleep:'))
      && retryCount > 0
      && isRetryableGuardAbort(guardReason);
  }


  /** 睡眠冻结痕迹——判定+落账+返回重试提醒附注（独立方法控 routeGuardAbort 复杂度）。
 *  判定：guardSuspectedFreeze 且 guardReason 属超时类（degenerate 等其他 guard 无 timeout 语义） */
  private async traceSleepFreeze(
    reason: ExitReason & { kind: 'guard_abort' },
    ctx: RouteContext,
  ): Promise<string | undefined> {
    if (!reason.guardSuspectedFreeze || !isTimeoutGuardReason(reason.guardReason)) return undefined;
    await this.recordSleepFreezeHealingEvent(ctx, reason.guardReason, reason.guardTimeoutElapsedMs);
    // 文案只写确证事实（空窗+熔断接管），不断言「已恢复」——重试耗尽路径同样成立，
    // 避免恢复失败时 healing 留下错误事实
    return `检测到约 ${Math.round((reason.guardTimeoutElapsedMs ?? 0) / 60000)} 分钟事件空窗（疑似系统睡眠冻结），已由超时熔断接管（guard→abort→自动重试）`;
  }

  /** 睡眠冻结痕迹落 healing（与 recordDegenerateHealingEvent 同模式）——
   *  errorType=sleep_freeze、low：睡眠是正常生活场景（搭档 2026-11-11 裁决 fact 8cfbbb82），
   *  不告警不自动处置，痕迹仅用于区分「环境冻结」与「真挂起」，替代人工挖两小时日志 */
  private async recordSleepFreezeHealingEvent(ctx: RouteContext, guardReason: string, elapsedMs?: number): Promise<void> {
    try {
      await ctx.callbacks.recordHealingEvent({
        invokeId: ctx.input.invokeId,
        conversationId: ctx.input.conversationId,
        otterId: ctx.input.otterId,
        errorType: "sleep_freeze",
        severity: "low",
        description: `疑似系统睡眠冻结：超时 guard（${guardReason}）实际耗时约 ${Math.round((elapsedMs ?? 0) / 60000)} 分钟远超预算，已由超时熔断接管（guard→abort→自动重试）`,
        suggestion: "睡眠是正常场景无需处置；痕迹用于区分环境冻结与真挂起（M-a8f8f080 定案）",
        context: {
          guardReason,
          timeoutElapsedMs: elapsedMs,
          retryCount: ctx.input.retryCount,
          toolCallCount: ctx.toolCallCount,
        },
      });
    } catch (err) {
      ctx.callbacks.logger.error('sleep_freeze healing_event write FAILED — non-fatal',
        err instanceof Error ? err : new Error(String(err)),
        {
          component: 'AgentTurnOrchestrator',
          errorType: 'sleep_freeze',
          otterId: ctx.input.otterId,
        },
      );
    }
  }

  /** degenerate guard 每次触发都落 healing_events（二级触发与观测的数据源，非致命） */
  private async recordDegenerateHealingEvent(ctx: RouteContext): Promise<void> {
    try {
      await ctx.callbacks.recordHealingEvent({
        invokeId: ctx.input.invokeId,
        conversationId: ctx.input.conversationId,
        otterId: ctx.input.otterId,
        errorType: "degenerate",
        severity: "high",
        description: `检测到输出异常重复（retry=${ctx.input.retryCount}）`,
        suggestion: "连续退化将触发熔断重启（F20260818cbkr）",
        context: {
          retryCount: ctx.input.retryCount,
          toolCallCount: ctx.toolCallCount,
        },
      });
    } catch (err) {
      // error 级别 + 完整上下文——让健康检查链路可观测
      ctx.callbacks.logger.error('degenerate healing_event write FAILED — circuit breaker data source degraded',
        err instanceof Error ? err : new Error(String(err)),
        {
          component: 'AgentTurnOrchestrator',
          errorType: 'degenerate',
          otterId: ctx.input.otterId,
          invokeId: ctx.input.invokeId,
          conversationId: ctx.input.conversationId,
          retryCount: ctx.input.retryCount,
        },
      );
    }
  }

  /**
   * 一级熔断：degenerate retry 本身再次退化。
   * 当前 invoke 收尾为 failed + 熔断说明；熔断信号跨层上抛（executeTurn 不消费），
   * 由 agent-invoker 执行 restartSession + 写 circuit_break 事件 + 全新 invoke。
   */
   
  private async handleCircuitBreak(ctx: RouteContext): Promise<TurnResult> {
    // 熔断依赖 healing_events 状态载体（上限/二级判定）；不可用时降级为旧 abort 语义
    if (!ctx.callbacks.isCircuitBreakerEnabled()) {
      return this.abortTerminal({ input: ctx.input, toolCallCount: ctx.toolCallCount, callbacks: ctx.callbacks, startTime: ctx.startTime, kind: 'guard', guardReason: 'degenerate_output' });
    }

    this.logger.info('Circuit break triggered', {
      invokeId: ctx.input.invokeId,
      otterId: ctx.input.otterId,
      conversationId: ctx.input.conversationId,
    });

    // 熔断上限：当前 session 已由熔断创建，再退化说明非上下文污染问题 → 直接终态
    let circuitBreakCreated = false;
    try {
      circuitBreakCreated = await ctx.callbacks.isSessionCircuitBreakCreated(ctx.input.otterId);
    } catch (err) {
      ctx.callbacks.logger.warn('circuit break session check failed, treating as not created', {
        otterId: ctx.input.otterId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (circuitBreakCreated) {
      this.logger.warn('Circuit break limit reached, aborting', {
        invokeId: ctx.input.invokeId,
        otterId: ctx.input.otterId,
      });
      // 上限命中时发系统消息通知搭档（现状是静默死，搭档 8 小时后才发现）
      try {
        await ctx.callbacks.sendSystem(
          ctx.input.conversationId,
          '[系统保护] 该獭连续输出退化且已达熔断上限，发言已中断。如需恢复请重启该獭。',
        );
      } catch {
        // 通知失败不影响 abort 流程
      }
      return this.abortTerminal({ input: ctx.input, toolCallCount: ctx.toolCallCount, callbacks: ctx.callbacks, startTime: ctx.startTime, kind: 'guard', guardReason: 'degenerate_output' });
    }

    /**
     * sendSystem 是通知性 IO——失败仅留痕,不放弃 restartSession(治疗动作)。
     * (不回退 abortTerminal:invoke 已 failed,再广播 aborted 会与熔断文案矛盾)
     */
    try {
      await ctx.callbacks.sendSystem(ctx.input.conversationId, buildCircuitBreakSystemMsg());
    } catch (err) {
      this.logger.warn('sendSystem failed during circuit break (non-fatal, restart continues)', {
        invokeId: ctx.input.invokeId,
        otterId: ctx.input.otterId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // invoke 终态化 failed（invoke_end entry + 行状态）
    await this.finalizeInvokeFailed(ctx.input, buildCircuitBreakFailBody(), ctx.callbacks, ctx.startTime);

    return {
      invokeId: ctx.input.invokeId,
      duration: Date.now() - ctx.startTime,
      _circuitBreak: {
        otterId: ctx.input.otterId,
        conversationId: ctx.input.conversationId,
        originalUserMessage: ctx.input.originalUserMessage,
        failedInvokeId: ctx.input.invokeId,
        toolCallCount: ctx.toolCallCount,
      },
    };
  }

  /** invoke 终态化 failed（invoke_end entry + 行状态 + SSE）——熔断/degenerate 路径共用 */
  private async finalizeInvokeFailed(
    input: TurnInput,
    failBody: string,
    callbacks: TurnCallbacks,
    startTime: number,
  ): Promise<void> {
    if (this.terminalInvokes.has(input.invokeId)) return;
    this.terminalInvokes.add(input.invokeId);
    try {
      // 失败说明走系统消息通道（搭档拍板 2026-12-22：失败终态是系统消息，不应挂獭名下）；
      // invoke_end body 置空，前端回退「先休息一下～」，归属与语义一致。
      const endEntry = await callbacks.createInvokeEndEntry(input.invokeId, 'failed', '');
      if (endEntry === null) return;
      if (failBody) {
        try {
          await callbacks.sendSystem(input.conversationId, failBody);
        } catch (err) {
          // 通知性 IO——失败仅留痕，终态已落库；死因随异常丢失时至少有日志可查。
          this.logger.warn('failed terminal system notice write failed', { invokeId: input.invokeId, error: err instanceof Error ? err.message : String(err) });
        }
      }
      // 终态事件补 otter 身份
      const endOtter = await callbacks.getOtterById(input.otterId).catch(() => null);
      try {
        callbacks.emitInvokeEnd(input.invokeId, 'failed', Date.now() - startTime, { toolCallCount: 0, invokeEndEntryId: endEntry.entryId, endBody: endEntry.body, otterName: endOtter?.name, otterType: endOtter?.type, otterColor: endOtter?.color ?? null });
      } catch { /* Presentation is independent of the recorded terminal state. */ }
    } catch (error) { this.warnTerminalWrite(input.invokeId, error); }
  }

  /** Handle auto-retry: fail 过渡 + 系统提醒 + 同 invoke 重试
   * 不再 failMessage/prepareForRetry（messages 状态机已退役）——
   *  发系统提醒 entry + 返回 null 让主循环重试
   * freezeNote（睡眠冻结空窗说明）非空时附在系统提醒末尾——
   *  搭档/后续诊断一眼看出空窗是环境冻结而非挂起 */
  private async handleAutoRetry(ctx: RouteContext, reason: string, freezeNote?: string): Promise<TurnResult | null> {
    const failBody = `[系统] ${buildRetryFailBody(reason)}${freezeNote ? `。${freezeNote}` : ''}, 正在自动重试`;

    // 系统提醒（entry.system SSE 由 sendSystem 内部发射）
    try {
      await ctx.callbacks.sendSystem(ctx.input.conversationId, failBody);
    } catch (err) {
      this.logger.warn('sendSystem failed during auto-retry (non-fatal)', {
        invokeId: ctx.input.invokeId,
        otterId: ctx.input.otterId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // entry.retry SSE（前端唯一重试信号；message.retry 已退役）
    const otter = await ctx.callbacks.getOtterById(ctx.input.otterId);
    this.safeEmitEvent(ctx.callbacks, {
      event: 'entry.retry',
      data: { entryId: ctx.input.invokeId, invokeId: ctx.input.invokeId, otterId: ctx.input.otterId, otterName: resolveSpeakerName("otter", ctx.input.otterId, otter?.name) ?? ctx.input.otterId, reason: buildRetryFailBody(reason), attempt: ctx.input.retryCount + 1 },
    });

    return null;
  }

  /**
   * bash 守卫二拦终态自动回发控制信号（guard bounce）。
   *
   * 路径：上限判定（滑窗内已回发次数 ≥ GUARD_BOUNCE_MAX → abortTerminal 升级）
   * → sendSystem 写入对话流（搭档可见）→ 返回 null 主循环继续重试（同 invoke）。
   *
   * 计数载体：healing_events（errorType=guard_intercept 且 context.bounced=true）——
   * process 级内存计数在 invoker 单例生命周期外无意义，DB 是唯一跨消息真相源。
   * 查询经 TurnCallbacks.getRecentGuardBounces（不 fail-open：台账失明时宁可走升级路径，
   * 防御「写失败 → 计数失明 → 无限自循环」）。
   */
  // bounce 主路径——上限判定/升级/回发三段，复杂度与回发执行已拆出子方法
  private async handleGuardBounce(
    reason: ExitReason & { kind: 'guard_abort' },
    ctx: RouteContext,
  ): Promise<TurnResult | null> {
    const { guardReason } = reason;

    // 有界防护：滑窗内 bounce 次数查询（写前查询——上限判定用，不依赖事后计数）；
    // 写前失败则计数不可信，走升级路径（fail-closed，不 fail-open）
    let priorBounces = 0;
    let countQueryFailed = false;
    try {
      priorBounces = await ctx.callbacks.getRecentGuardBounces(ctx.input.otterId, GUARD_BOUNCE_WINDOW_MS);
    } catch (err) {
      countQueryFailed = true;
      this.logger.error('guard bounce count query FAILED — fail-closed to escalation',
        err instanceof Error ? err : new Error(String(err)),
        { otterId: ctx.input.otterId, conversationId: ctx.input.conversationId },
      );
    }

    const otter = await ctx.callbacks.getOtterById(ctx.input.otterId);
    const otterName = resolveSpeakerName("otter", ctx.input.otterId, otter?.name) ?? ctx.input.otterId;

    // 超限且滑窗内 bounce 全部命中同一规则（ruleId 同且非 unknown）
    // → 判「疑似误拦」走降级通道（通知搭档 + 引导獭换写法），而非静默 abort——
    // 同规则命中说明命令形态稳定（獭在正确命令上反复撞墙），abort 是错杀。
    // 真违规（异规则反复撞 / unknown 无法归类）仍走原 escalateGuardBounce abort 终态。
    if (!countQueryFailed && priorBounces >= GUARD_BOUNCE_MAX) {
      const sameRule = await this.detectSameRuleBounce(ctx, guardReason);
      if (sameRule) {
        return this.deescalateGuardBounceSuspectedFp(ctx, guardReason, otterName, sameRule, priorBounces);
      }
    }

    // 超限 / 计数不可信 → 停止自动回发，升级上报（healing high 由 abortTerminal 终态分支落）
    // （层1 打断）：升级附守卫生态指引——e8e21216 案例显示即使升级后
    // 獭仍会继续撞墙（6 分钟 7 次），在消息里给出正道出口比静默 abort 更能止撞。
    if (countQueryFailed || priorBounces >= GUARD_BOUNCE_MAX) {
      return this.escalateGuardBounce(ctx, guardReason, otterName, priorBounces, countQueryFailed);
    }

    // bounce 计数落账（下一轮上限判定的数据源；失败仅日志——本轮回发照常，下轮查询兜底）
    // （A 口径拆分）：guard_bounce_flow 独立类型——bounce 是流程动作非规则拦截，
    // 混入 guard_intercept 口径会虚增拦截计数（escalation 误升 high）并制造「无指纹盲区」假象
    try {
      await ctx.callbacks.recordHealingEvent({
        invokeId: ctx.input.invokeId,
        conversationId: ctx.input.conversationId,
        otterId: ctx.input.otterId,
        errorType: "guard_bounce_flow",
        severity: "medium",
        description: `bash 守卫二拦终态自动回发控制信号（第 ${priorBounces + 1}/${GUARD_BOUNCE_MAX} 次）`,
        suggestion: "LLM 已收到拦截原因与正道引导；若后续仍持续被拦将升级上报",
        context: { layer: "orchestrator", bounce: true, guardReason, bounceAttempt: priorBounces + 1 },
      });
    } catch { /* 计数落账失败不阻断回发；上限判定失明时下轮 fail-closed 升级 */ }

    return this.executeGuardBounce(ctx, guardReason, otterName, priorBounces + 1);
  }

  /**
   * 判定滑窗内拦截是否全部命中与本轮同一 ruleId（疑似误拦）。
   * 数据源 getRecentGuardBounceEvents（拦截结构化事件——每条对应一轮拦截，含
   * ruleId/ruleLayer/commandHead；含首轮首拦，比 bounce 计数多一轮，判定语义更严）。
   * 不可用/查询失败返回 null（fail-closed 回 abort 升级，不误判误拦放行真违规）。
   */
  private async detectSameRuleBounce(
    ctx: RouteContext,
    guardReason: string,
  ): Promise<{ ruleId: string; ruleLayer?: string; commandHead: string } | null> {
    if (!ctx.callbacks.getRecentGuardBounceEvents) return null;
    let events: Array<{ ruleId?: string; ruleLayer?: string; commandHead?: string; currentRuleId?: string; currentRuleLayer?: string }>;
    try {
      events = await ctx.callbacks.getRecentGuardBounceEvents(ctx.input.otterId, GUARD_BOUNCE_WINDOW_MS, guardReason);
    } catch (err) {
      this.logger.error('guard bounce ruleId query FAILED — fail-closed to abort escalation',
        err instanceof Error ? err : new Error(String(err)),
        { otterId: ctx.input.otterId, conversationId: ctx.input.conversationId },
      );
      return null;
    }
    if (events.length === 0) return null;
    // currentRuleId 由 agent-invoker 侧分类（classifyGuardInterceptReason 在 frameworks 层，
    // usecases 禁直 import——分层约束，分类动作在回调实现内完成，orchestrator 只消费结果）
    const currentRule = events[0].currentRuleId;
    if (!currentRule || currentRule === "unknown") return null; // 本轮规则不可归类 → 无法判同，保守走 abort
    const sameRuleId = events.every(e => e.ruleId === currentRule);
    if (!sameRuleId) return null;
    // events 是 DESC 序（最新在前，sqlite-healing-event-repository
    // ORDER BY created_at DESC）——commandHead 取 events[0]（最新一次被拦命令），非 events 末尾（最旧）。
    const latest = events[0];
    return {
      ruleId: currentRule,
      ruleLayer: latest.currentRuleLayer,
      commandHead: latest.commandHead ?? "（无命令摘要）",
    };
  }

  /**
   * 疑似误拦降级通道——中断自动重试循环（本轮不再回发），
   * 搭档侧发「疑似误拦」通知（含命令摘要+命中规则+重试次数，请人工核实/临时放行），
   * 会话内给獭降级提示（下一轮 invoke context，引导换写法/报告搭档而非继续撞同一规则）。
   * 不 abort 终态：invoke 保持 failed（可手动重试），区别于 escalateGuardBounce 的 aborted。
   */
  private async deescalateGuardBounceSuspectedFp(
    ctx: RouteContext,
    guardReason: string,
    otterName: string,
    sameRule: { ruleId: string; ruleLayer?: string; commandHead: string },
    priorBounces: number,
  ): Promise<TurnResult> {
    this.logger.warn('Guard bounce same-rule suspected false positive — deescalating to partner notification', {
      otterId: ctx.input.otterId,
      conversationId: ctx.input.conversationId,
      ruleId: sameRule.ruleId,
      priorBounces,
    });
    // ① 搭档侧「疑似误拦」通知（含三要素：命令摘要/命中规则/重试次数；高危层中性化）
    try {
      await ctx.callbacks.sendSystem(
        ctx.input.conversationId,
        buildGuardBounceSuspectedFpMsg(otterName, sameRule.ruleId, sameRule.commandHead, priorBounces + 1, sameRule.ruleLayer),
      );
    } catch { /* 通知失败不阻断降级流程 */ }
    // ② invoke 终态化 failed（非 aborted——保留手动重试空间，且与真违规 abort 语义区分）
    await this.finalizeInvokeFailed(ctx.input, buildGuardBounceSuspectedFpRetryMsg(sameRule.ruleId, sameRule.ruleLayer), ctx.callbacks, ctx.startTime);
    // ③ 落账 suspected_false_positive 事件（severity high——疑似误拦是守卫可信度问题，需人工跟进）
    // （A 口径拆分）：降级处置记录归 guard_bounce_flow 流程族（非规则拦截本体），
    // 防被 recentGuardBounceEvents 当拦截结构化事件收编（处置记录≠拦截记录）
    try {
      await ctx.callbacks.recordHealingEvent({
        invokeId: ctx.input.invokeId,
        conversationId: ctx.input.conversationId,
        otterId: ctx.input.otterId,
        errorType: "guard_bounce_flow",
        severity: "high",
        description: `疑似误拦降级：${otterName} 连续 ${priorBounces + 1} 次 bounce 命中同一规则 ${sameRule.ruleId}，命令摘要：${sameRule.commandHead}`,
        suggestion: "请人工核实守卫是否误拦该命令形态；确认误拦可临时放行或修规则。疑似误拦会错杀獭发言（#1353）。",
        context: { layer: "orchestrator", suspectedFalsePositive: true, ruleId: sameRule.ruleId, commandHead: sameRule.commandHead, bounceCount: priorBounces + 1, guardReason },
      });
    } catch { /* 落账失败不阻断降级通道 */ }
    return {
      invokeId: ctx.input.invokeId,
      duration: Date.now() - ctx.startTime,
    };
  }

  /** bounce 超限升级——停止自动回发，abort 终态 + 会话内用户可见通知 */
  private async escalateGuardBounce(
    ctx: RouteContext,
    guardReason: string,
    otterName: string,
    priorBounces: number,
    countQueryFailed: boolean,
  ): Promise<TurnResult> {
    this.logger.warn('Guard bounce limit reached (or count unavailable), escalating to abort', {
      otterId: ctx.input.otterId,
      conversationId: ctx.input.conversationId,
      priorBounces,
      countQueryFailed,
    });
    try {
      await ctx.callbacks.sendSystem(ctx.input.conversationId, buildGuardBounceEscalationMsg(otterName, guardReason));
    } catch { /* 通知失败不阻断 abort 流程 */ }
    return this.abortTerminal({ input: ctx.input, toolCallCount: ctx.toolCallCount, callbacks: ctx.callbacks, startTime: ctx.startTime, kind: 'guard', guardReason });
  }

  /** 执行回发——sendSystem 写入对话流 + 同 invoke 重试（与 degenerate retry 同构） */
  private async executeGuardBounce(
    ctx: RouteContext,
    guardReason: string,
    otterName: string,
    attempt: number,
  ): Promise<TurnResult | null> {
    // 回发消息写入对话流：搭档可见、新 invoke 可读（sendSystem 是 entry 实体，不是 SSE 幻影）
    const bounceMsg = buildGuardBounceMsg(guardReason, attempt);
    try {
      await ctx.callbacks.sendSystem(ctx.input.conversationId, bounceMsg);
    } catch (err) {
      this.logger.warn('sendSystem failed during guard bounce, falling back to abort', {
        invokeId: ctx.input.invokeId,
        otterId: ctx.input.otterId,
        error: err instanceof Error ? err.message : String(err),
      });
      return this.abortTerminal({ input: ctx.input, toolCallCount: ctx.toolCallCount, callbacks: ctx.callbacks, startTime: ctx.startTime, kind: 'guard', guardReason });
    }

    // entry.retry SSE + 返回 null 主循环同 invoke 重试
    this.safeEmitEvent(ctx.callbacks, {
      event: 'entry.retry',
      data: { entryId: ctx.input.invokeId, invokeId: ctx.input.invokeId, otterId: ctx.input.otterId, otterName, reason: buildGuardBounceFailBody(guardReason), attempt },
    });

    return null;
  }

  /** Handle yield retry: 系统提醒 + 同 invoke 重试 */
  private async handleYieldRetry(ctx: RouteContext): Promise<TurnResult | null> {
    if (ctx.result.contextHandoff) return this.completeContextHandoffPark(ctx.input, ctx.result, ctx);
    if (ctx.input.retryCount === 0) {
      // 首轮 no_yield：系统提醒 + entry.retry + 重试（speak 内容若已有，entries 天然保留）
      const otter = await ctx.callbacks.getOtterById(ctx.input.otterId);
      const otterName = resolveSpeakerName("otter", ctx.input.otterId, otter?.name) ?? ctx.input.otterId;
      this.safeEmitEvent(ctx.callbacks, {
        event: 'entry.retry',
        data: { entryId: ctx.input.invokeId, invokeId: ctx.input.invokeId, otterId: ctx.input.otterId, otterName, reason: 'no_yield', attempt: ctx.input.retryCount + 1 },
      });
      return null;
    }

    // 失败文案带真实死因——lastStopReason=length 时写明「输出被 token 上限截断」，
    // 不再用误导性的「未调用 yield」（9/22 事故：开口即截断的 no_yield 死循环，文案完全误导排查方向）；
    // toolCallCount>0 时区分「有调用但未交棒」（12/09 实证，现场见当日特性文档：
    // yield 连续被校验拒绝，终态气泡「未调用 yield」再次误导排查方向）
    const failBody = buildNoYieldFailBody({
      truncated: ctx.result.lastStopReason === 'length',
      toolCallCount: ctx.cumulativeToolCallCount ?? ctx.toolCallCount,
    });

    this.logger.warn('Yield retry exhausted, failing invoke', {
      invokeId: ctx.input.invokeId,
      otterId: ctx.input.otterId,
      conversationId: ctx.input.conversationId,
      lastStopReason: ctx.result.lastStopReason,
    });

    // 发言石回传触发者（终态时无 yield 目标）
    const recorded = await this.finalizeInvokeFailedWithTsp(ctx.input, failBody, [ctx.input.senderId], ctx.callbacks, ctx.startTime);
    if (!recorded) return { invokeId: ctx.input.invokeId, duration: Date.now() - ctx.startTime };
    // entry.failed 补 otter 身份（前端 failed 占位消息/重试按钮数据源）——body 置空，死因只走系统消息通道，
    // 否则实时处理器会把 body 投影成挂獭名下的 otter 气泡（与落库通道同一归属问题）。
    const failOtter = await ctx.callbacks.getOtterById(ctx.input.otterId).catch(() => null);
    this.safeEmitEvent(ctx.callbacks, {
      event: 'entry.failed',
      data: { entryId: ctx.input.invokeId, invokeId: ctx.input.invokeId, otterId: ctx.input.otterId, body: '', otterName: failOtter?.name, otterType: failOtter?.type, otterColor: failOtter?.color ?? null },
    });

    return {
      invokeId: ctx.input.invokeId,
      failureReturn: { kind: "no-yield-exhausted", invokeId: ctx.input.invokeId },
      duration: Date.now() - ctx.startTime,
      tokenUsage: ctx.result.tokenUsage,
      tokenUsageDelta: ctx.tokenUsageDelta,
    };
  }

  /** invoke 终态化 failed + 发言石回传（no_yield 耗尽路径） */
  private async finalizeInvokeFailedWithTsp(
    input: TurnInput,
    failBody: string,
    talkingStonePassedTo: string[],
    callbacks: TurnCallbacks,
    startTime: number,
  ): Promise<boolean> {
    if (this.terminalInvokes.has(input.invokeId)) return false;
    this.terminalInvokes.add(input.invokeId);
    try {
      // 失败说明走系统消息通道（同 finalizeInvokeFailed）；invoke_end body 置空回退休息文案。
      const endEntry = await callbacks.createInvokeEndEntry(input.invokeId, 'failed', '', talkingStonePassedTo);
      if (endEntry === null) return false;
      if (failBody) {
        try {
          await callbacks.sendSystem(input.conversationId, failBody);
        } catch (err) {
          // 通知性 IO——失败仅留痕，终态已落库；死因随异常丢失时至少有日志可查。
          this.logger.warn('failed terminal system notice write failed', { invokeId: input.invokeId, error: err instanceof Error ? err.message : String(err) });
        }
      }
      // 终态事件补 otter 身份
      const endOtter = await callbacks.getOtterById(input.otterId).catch(() => null);
      try {
        callbacks.emitInvokeEnd(input.invokeId, 'failed', Date.now() - startTime, { invokeEndEntryId: endEntry.entryId, endBody: endEntry.body, otterName: endOtter?.name, otterType: endOtter?.type, otterColor: endOtter?.color ?? null });
      } catch { /* Presentation is independent of the recorded terminal state. */ }
      return true;
    } catch (error) {
      this.warnTerminalWrite(input.invokeId, error);
      return false;
    }
  }

  /** Safe emitEvent wrapper - emitEvent is a user callback that can throw */
  private safeEmitEvent(callbacks: TurnCallbacks, event: { event: string; data: Record<string, unknown> }): void {
    try {
      callbacks.emitEvent(event);
    } catch {
      // Ignore SSE downstream failures - non-fatal
    }
  }

  /** Abort terminal: invoke 终态化 aborted + invoke_end entry + SSE */
  // eslint-disable-next-line complexity -- +终态事件 otter 身份查询分支（guard bounce 判定/终态化/观测写入同内聚）
  private async abortTerminal(ctx: TerminalContext): Promise<TurnResult> {
    const { invokeId, otterId } = ctx.input;

    if (this.terminalInvokes.has(invokeId)) {
      return { invokeId, duration: Date.now() - ctx.startTime };
    }

    this.terminalInvokes.add(invokeId);

    // 编排层 high——同 invoke 二拦终态（retry>0）＝ LLM 无视首次引导自纠失败的前兆（事故 C 形态）
    if (this.isGuardBounceTerminal(ctx)) {
      this.recordGuardBounceTerminal(invokeId, otterId, ctx);
    }

    const exhaustedTimeout = this.isTimeoutRetryExhaustedTerminal(ctx);
    if (exhaustedTimeout) void this.recordTimeoutRetryExhausted(ctx);
    const actualToolCallCount = ctx.toolCallCount || 0;
    // The linked invoke_end is the only public terminal, not a separate system notice.
    const body = exhaustedTimeout
      ? buildTimeoutRetryExhaustedMsg(ctx.guardReason ?? 'unknown')
      : await this.buildAbortBody(ctx, actualToolCallCount);

    let endEntry;
    try {
      endEntry = await ctx.callbacks.createInvokeEndEntry(invokeId, 'aborted', body, ctx.input.senderId ? [ctx.input.senderId] : []);
      if (endEntry === null) {
        if (ctx.kind === 'user' && (await ctx.callbacks.getInvokeById(invokeId))?.status === 'completed') {
          this.safeEmitEvent(ctx.callbacks, { event: "turn.complete", data: {} });
        }
        return { invokeId, duration: Date.now() - ctx.startTime };
      }
    } catch (error) {
      this.warnTerminalWrite(invokeId, error);
      return { invokeId, duration: Date.now() - ctx.startTime };
    }

    // 终态事件补 otter 身份（前端 aborted 气泡 upsert 占位用）
    const abortOtter = await ctx.callbacks.getOtterById(otterId).catch(() => null);
    try {
      ctx.callbacks.emitInvokeEnd(invokeId, 'aborted', Date.now() - ctx.startTime, { toolCallCount: actualToolCallCount, invokeEndEntryId: endEntry.entryId, endBody: endEntry.body, otterName: abortOtter?.name, otterType: abortOtter?.type, otterColor: abortOtter?.color ?? null });
    } catch { /* Presentation is independent of the recorded terminal state. */ }

    return { invokeId, duration: Date.now() - ctx.startTime, failureReturn: { kind: "aborted", invokeId } };
  }

  /** bash 守卫二拦终态判定（自 abortTerminal 拆出控复杂度）。
   * `bash_sleep:` 同列——sleep 二拦终态归类不漂移。 */
  private isGuardBounceTerminal(ctx: TerminalContext): boolean {
    return ctx.kind === 'guard'
      && !!ctx.guardReason
      && (ctx.guardReason.startsWith('bash_safety:') || ctx.guardReason.startsWith('bash_sleep:'))
      && ctx.input.retryCount > 0;
  }

  /** 超时类重试耗尽终态判定——三个确证超时的 guard 原因 + retryCount>0 + 非手动重试，
   *  即 L1 自动重试确已发生仍失败、走到 L2 硬中断。排除项：
   * - bash_safety：走 bounce 升级，不在此列；
   *  - degenerate：isRetryableGuardAbort=false，不在超时枚举内；
   *  - circuit_break:ignored_steer 等非超时 trigger（tool-call-circuit-breaker.ts:259）：非超时不进新枚举；
   *  - manualRetry（invoke-controller.ts:166 retryCount:1+manualRetry:true）：该 invoke 内从未发生 L1 自动重试，
   *    升级文案「自动重试后仍未恢复」将是不实陈述。 */
  private isTimeoutRetryExhaustedTerminal(ctx: TerminalContext): boolean {
    return ctx.kind === 'guard'
      && !!ctx.guardReason
      && isTimeoutGuardReason(ctx.guardReason)
      && ctx.input.retryCount > 0
      && !ctx.input.manualRetry;
  }

  /** 超时重试耗尽 L3：独立于终态写入和发布，只尝试一次，不等待诊断写入。 */
  private async recordTimeoutRetryExhausted(ctx: TerminalContext): Promise<void> {
    const guardReason = ctx.guardReason ?? 'unknown';
    try {
      await ctx.callbacks.recordHealingEvent({
        invokeId: ctx.input.invokeId,
        conversationId: ctx.input.conversationId,
        otterId: ctx.input.otterId,
        errorType: "timeout_retry_exhausted",
        severity: "medium",
        description: `超时自动重试耗尽终态（guardReason=${guardReason}, retry=${ctx.input.retryCount}）：L1 自动重试后仍超时，已硬中断`,
        suggestion: "可手动重试该消息；若持续出现请检查模型服务连通性",
        context: { layer: "orchestrator", guardReason, retryCount: ctx.input.retryCount, toolCallCount: ctx.toolCallCount },
      });
    } catch (err) {
      this.logger.error('timeout_retry_exhausted healing_event write FAILED — L3 escalation data source degraded',
        err instanceof Error ? err : new Error(String(err)),
        { component: 'AgentTurnOrchestrator', otterId: ctx.input.otterId, invokeId: ctx.input.invokeId, guardReason },
      );
    }
  }

  /** abort body 构造（自 abortTerminal 拆出控复杂度）：guard 原因 / 用户中断 */
  private async buildAbortBody(ctx: TerminalContext, actualToolCallCount: number): Promise<string> {
    if (ctx.kind === 'guard') return buildGuardAbortBody(ctx.guardReason);
    return buildUserAbortBody(actualToolCallCount, await ctx.callbacks.getPartnerLabel(), ctx.underlyingError);
  }

  /** bash 守卫二拦终态观测写入（自 abortTerminal 拆出控复杂度；非致命）。
   * （A 口径拆分）：guard_bounce_flow 独立类型（流程动作非规则拦截） */
  private recordGuardBounceTerminal(invokeId: string, otterId: string, ctx: TerminalContext): void {
    ctx.callbacks.recordHealingEvent({
      invokeId,
      conversationId: ctx.input.conversationId,
      otterId,
      errorType: "guard_bounce_flow",
      severity: "high",
      description: `bash 守卫同消息二拦终态（retry=${ctx.input.retryCount}）：LLM 无视首次引导再次尝试，自纠失败`,
      suggestion: "查看对话定位该 otter 的任务是否涉及进程管理；必要时人工介入",
      context: { layer: "orchestrator", guardReason: ctx.guardReason },
    }).catch(() => { /* 观测写入非致命，失败不阻断终态 */ });
  }

  /** Fail terminal: invoke 终态化 failed + invoke_end entry + SSE error */
  private async failTerminal(
    input: TurnInput,
    errorMessage: string,
    callbacks: TurnCallbacks,
    startTime: number,
  ): Promise<TurnResult> {
    const { invokeId, otterId } = input;

    if (this.terminalInvokes.has(invokeId)) {
      return { invokeId, duration: Date.now() - startTime };
    }

    this.terminalInvokes.add(invokeId);

    try {
      // 失败说明走系统消息通道（同 finalizeInvokeFailed）；invoke_end body 置空回退休息文案。
      const endEntry = await callbacks.createInvokeEndEntry(invokeId, 'failed', '');
      if (endEntry) {
        try {
          await callbacks.sendSystem(input.conversationId, `[错误] ${errorMessage}`);
        } catch (err) {
          this.logger.warn('failed terminal system notice write failed', { invokeId, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (endEntry) {
        const endOtter = await callbacks.getOtterById(otterId).catch(() => null);
        try {
          callbacks.emitInvokeEnd(invokeId, 'failed', Date.now() - startTime, { invokeEndEntryId: endEntry.entryId, endBody: endEntry.body, otterName: endOtter?.name, otterType: endOtter?.type, otterColor: endOtter?.color ?? null });
        } catch { /* Presentation is independent of the recorded terminal state. */ }
      }
    } catch (error) { this.warnTerminalWrite(invokeId, error); }
    return { invokeId, duration: Date.now() - startTime };
  }

  private async settleRoomUserEndUnconfirmed(input: TurnInput, callbacks: TurnCallbacks, startTime: number,
    tokenUsageDelta: TurnResult['tokenUsageDelta'], tokenUsageComplete: boolean): Promise<TurnResult> {
    const body='交棒已提交，但未确认结束；没有自动重跑。请先核实已产生的效果，不要直接重放。';
    const duration=Date.now()-startTime;
    let persisted=false;
    try {
      // 失败说明走系统消息通道（同 finalizeInvokeFailed）；invoke_end body 置空回退休息文案。
      const failure=await callbacks.createInvokeEndEntry(input.invokeId,'failed','');
      if (failure) {
        persisted=true;
        try {
          await callbacks.sendSystem(input.conversationId, body);
        } catch (err) {
          this.logger.warn('unconfirmed terminal system notice write failed', { invokeId: input.invokeId, error: err instanceof Error ? err.message : String(err) });
        }
        try { callbacks.emitInvokeEnd(input.invokeId,'failed',duration,{invokeEndEntryId:failure.entryId,endBody:failure.body}); } catch { /* DB is authoritative. */ }
      }
    } catch (error) {
      this.warnTerminalWrite(input.invokeId,error);
      // An entry-specific failure must not leave the source running if a system notice can still be written.
      try {
        const notice=callbacks.markRoomUserEndUnconfirmed?.(input,body);
        if (notice) {
          persisted=true;
          try { callbacks.emitInvokeEnd(input.invokeId,'failed',duration,{endBody:body}); } catch { /* DB is authoritative. */ }
        }
      } catch (second) { this.warnTerminalWrite(input.invokeId,second); }
    }
    if (!persisted) this.safeEmitEvent(callbacks,{event:'turn.error',data:{error:body+'未能确认故障记录已落库。'}});
    return {invokeId:input.invokeId,duration,tokenUsageDelta,tokenUsageComplete,endUnconfirmed:{persisted,message:body}};
  }

  /** No terminal event can stand in for a rolled-back terminal transaction. */
  private warnTerminalWrite(invokeId: string, error: unknown): void {
    this.logger.warn('Invoke terminal write failed; no terminal event emitted', { invokeId, error: String(error) });
  }

  /** 流事件埋点 - metrics 由 invoker 层 recordStreamEventMetrics 统一处理 */
  private recordStreamEventMetrics(_e: AgentStreamEvent): void {
    // Metrics recording is handled by the invoker's onEvent callback.
    // This method is intentionally a no-op to avoid double-counting.
  }

  /** 构建重试时的系统提醒消息（按退出原因匹配文案） */
  private buildRetryMsg(reason: ExitReason, toolCallCount: number, hasOrphanText: boolean): string {
    if (reason.kind === 'guard_abort') {
      return buildAutoRetryMsg(reason.guardReason);
    }
    return buildYieldRetryMsg(toolCallCount, hasOrphanText);
  }

  /** attempt 记录去重键 */
  private attemptKey(invokeId: string, retryCount: number): string {
    return `${invokeId}:${retryCount}`;
  }

  /** model 归属落 invoke metadata（fire-and-forget，失败仅日志）。
   * err 路径 result 可能为空壳，model 从 errMeta._modelAlias 取；无则不写（归 unknown 桶） */
  private recordInvokeModelSafe(callbacks: TurnCallbacks, invokeId: string, model: string | undefined): void {
    if (!model || !callbacks.updateInvokeModel) return;
    callbacks.updateInvokeModel(invokeId, model).catch(err => {
      callbacks.logger.warn('updateInvokeModel failed (non-fatal)', {
        invokeId,
        model,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** 记录一次 attempt 的 metrics */
  private async recordAttempt(
    p: {
      invokeId: string;
      otterId: string;
      result?: InvokeResultShape;
      err?: unknown;
      outcome: string;
      retryCount: number;
      manualRetry: boolean;
      startTime: number;
    },
    callbacks: TurnCallbacks,
  ): Promise<void> {
    if (!callbacks.metrics) return;
    const key = this.attemptKey(p.invokeId, p.retryCount);
    if (this.recordedAttempts.has(key)) return;
    this.recordedAttempts.add(key);

    try {
      const otter = await callbacks.getOtterById(p.otterId);
      const record = this.buildInvokeRecord(p, otter?.type);

      if (p.result?.sessionRebuilt) callbacks.metrics.recordSessionRebuild();
      callbacks.metrics.recordInvoke(record);
    } catch (err) {
      callbacks.logger.warn('metrics recording failed (non-fatal)', {
        otterId: p.otterId,
        outcome: p.outcome,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 组装 attempt 记录 */
  private buildInvokeRecord(
    p: { otterId: string; result?: InvokeResultShape; err?: unknown; outcome: string; retryCount: number; manualRetry: boolean; startTime: number },
    otterType?: string,
  ): InvokeOutcomeRecord {
    const errMeta = p.err as ErrorWithToolCallCount | undefined;
    const model = p.result?.modelAlias ?? errMeta?._modelAlias ?? "unknown";
    const firstByteLatencyMs = this.getFirstByteLatency(p.result, errMeta);

    return {
      otterId: p.otterId,
      model,
      otterType: otterType ?? "unknown",
      source: getTraceContext().source ?? "direct",
      outcome: p.outcome as InvokeOutcomeRecord["outcome"],
      retry: toRetryLabel(p.retryCount, p.manualRetry),
      durationMs: Date.now() - p.startTime,
      tokenUsage: p.result?.tokenUsageDelta,
      ctxTokens: p.result?.ctxTokens,
      firstByteLatencyMs,
    };
  }

  /** 获取首字节延迟 */
  private getFirstByteLatency(result?: InvokeResultShape, errMeta?: ErrorWithToolCallCount): number | undefined {
    return result?.outputGuardMetadata?.firstByteLatencyMs
      ?? errMeta?._outputGuardMetadata?.firstByteLatencyMs;
  }

  /** 失败 attempt 记录 */
  private recordFailedAttempt(
    reason: ExitReason,
    input: TurnInput,
    result: InvokeResultShape | undefined,
    err: unknown,
    ctx: { callbacks: TurnCallbacks; attemptStartTime: number },
  ): void {
    if (!ctx.callbacks.metrics) return;
    if (this.recordedAttempts.has(this.attemptKey(input.invokeId, input.retryCount))) return;

    const errMeta = err as ErrorWithToolCallCount | undefined;

    if (reason.kind === 'guard_abort') {
      try {
        ctx.callbacks.metrics.recordGuardAbort(
          result?.modelAlias ?? errMeta?._modelAlias ?? "unknown",
          reason.guardReason,
        );
      } catch (e) {
        ctx.callbacks.logger.warn('metrics recordGuardAbort failed (non-fatal)', {
          reason: reason.guardReason,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    this.recordRetryIntent(reason, input.retryCount, ctx.callbacks);

    void this.recordAttempt({
      invokeId: input.invokeId,
      otterId: input.otterId,
      result,
      err,
      outcome: exitKindToOutcome(reason.kind, input.retryCount),
      retryCount: input.retryCount,
      manualRetry: input.manualRetry,
      startTime: ctx.attemptStartTime,
    }, ctx.callbacks);
  }

  /** 重试意图计数 */
  private recordRetryIntent(
    reason: ExitReason,
    retryCount: number,
    callbacks: TurnCallbacks,
  ): void {
    if (retryCount !== 0) return;

    const recordRetrySafe = (kind: string) => {
      if (!callbacks.metrics) return;
      try {
        callbacks.metrics.recordRetry(kind as Parameters<AgentMetricsPort["recordRetry"]>[0]);
      } catch (err) {
        callbacks.logger.warn('metrics recordRetry failed (non-fatal)', {
          kind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    if (reason.kind === 'no_yield') {
      recordRetrySafe("no_yield");
      return;
    }
    if (reason.kind !== 'guard_abort') return;
    if (reason.guardReason === 'degenerate_output') {
      // 新路由下首次退化直接熔断（不重试），此处记录的是"退化检测"而非"实际重试"
      // 改用 degenerate_detected 以保持 retries 指标的语义清晰——只计真正的重试意图
      recordRetrySafe("degenerate_detected");
      return;
    }
    if (isRetryableGuardAbort(reason.guardReason)) {
      // `bash_sleep:` 补记账分支——否则落 else 把整段拦截文案当指标标签
      const kind = reason.guardReason.startsWith('circuit_break:')
        ? 'circuit_break'
        : reason.guardReason.startsWith('bash_safety:')
          ? 'bash_safety'
          : reason.guardReason.startsWith('bash_sleep:')
            ? 'bash_sleep'
            : reason.guardReason as 'streaming_timeout' | 'first_byte_timeout';
      recordRetrySafe(kind);
    }
  }

  /** 旁白流失检测——LLM 输出了直出文本但未调 speak */
  private detectOrphanText(reason: ExitReason, result: InvokeResultShape): boolean {
    return reason.kind === 'no_yield'
      && !!result.directText?.trim()
      && result.directText.trim().length >= 20;
  }

  /** 旁白流失 metrics——LLM 输出了直出文本但未调 speak */
  private recordNoYieldWithOrphanText(
    otterId: string,
    input: TurnInput,
    callbacks: TurnCallbacks,
  ): void {
    if (!callbacks.metrics) return;
    try {
      callbacks.metrics.recordNoYieldWithOrphanText(otterId);
    } catch (err) {
      callbacks.logger.warn('metrics recordNoYieldWithOrphanText failed (non-fatal)', {
        invokeId: input.invokeId,
        otterId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 中断 Agent 生成 */
  requestAbort(otterId: string, invokeId: string, driver: AttemptDriver): void {
    driver.abort(otterId, invokeId);
  }
}
