import { resumeExactSignal, SerializeExactSignal, type ExactSignalDispatcher } from "./resume-handoff-signal";
import { resumeWatermark, type ExactWatermarkDispatcher } from "./resume-watermark";
import { classifySchedulerBinding, type SchedulerBindingVerdict } from "./resume-scheduler-binding";
import { isExactResumeKey } from "@entities/conversation/exact-resume-key";
import type { ConversationRepository } from "./conversation-repository";
import type { EntryRepository } from "./entry-repository";
import type { InvokeRepository } from "./invoke-repository";
import type { ResumePendingRepository } from "./resume-pending-repository";
import type { DispatchChainEngine, InvokeFn } from "./dispatch-chain-engine";
import type { Logger } from "@usecases/ports/logger";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";
import { randomUUID } from "node:crypto";
import { buildRemoteActionSummary } from "@usecases/execution/action-ledger-summary";
import type { RemoteActionRequest } from "@entities/execution/remote-action-request";
import type { ExecutionMachinePoolProvider } from "@usecases/execution/execution-machine-gate";
import { loadRecoveryActionChain, originalMachinesReady, type RecoveryActionChain } from "./recovery-routing";
import {
  buildRestartResumeMsg,
  buildRestartResumeFailedInvokeMsg,
} from "./agent-turn-orchestrator/retry-policy";

/** 恢复队列项（getPendingResumes 返回形态的最小消费面） */
interface ResumeQueueItem {
  invokeId: string;
  conversationId: string;
  otterId: string;
  triggerEntryId: string | null;
}

interface ResumeTrigger {
  /** connector 完成上线后的定向重查；缺省为进程重启恢复。 */
  deviceOnline?: string;
  handoffReady?: true;
}

/**
 * 服务重启自动恢复（invoke 模型重建版）。
 *
 * 8/28 同名机制（messages 模型）被 误删，本类按 invoke 模型
 * 重映射重建：
 * - 中断锚点：running invoke 行（原生有 trigger_entry_id / otter_id / conversation_id）
 * - 半截内容：entries 追加式天然保留，无需 prepareForRetry 保留逻辑
 * - done 判定：新 invoke 终态直读（链引擎 allSettled 吞错语义下，executeChain
 *   正常返回 ≠ invoke 成功——invokeId 捕获 + invoke 行终态直读是准确判据）
 * - 并发窗口数据源：entries 表（messages 表已退役）
 *
 * 移植旧实现（b1d11c5f^）的成熟逻辑：429/网络指数退避、跨会话并行同会话串行、
 * attempts CAS 认领、终态守卫、healing 台账落账。
 *
 * 信号补扫（rescanPending/rescanSignals）已删除——9/17 重启风暴
 * （682 invoke/656 failed）实证「扫历史消息补点火」是净负资产：已读标记在主流
 * 路径不写入导致全部历史消息误判未处理。恢复机制只认 restart_pending_resumes
 * 队列（被系统停止打断的 invoke），搭档裁决（修法排序③ deletion）。
 */
export class ResumeInterruptedService {
  /** 恢复触发前的等待窗口：错开启动尾段的装配/首条用户消息并发 */
  private static readonly RESUME_DELAY_MS = 3_000;
  /** 429 限流重试配置（移植） */
  private static readonly RATE_LIMIT_MAX_RETRIES = 3;
  private static readonly RATE_LIMIT_BASE_DELAY_MS = 5_000;
  /** 恢复摘要台账查询上限：远超真实单 invoke 动作量（个位数到几十），仅为拦截病态增长 */
  private static readonly LEDGER_SUMMARY_FETCH_LIMIT = 1_000;

  /** 本进程 boot 纪元（毫秒时间戳，构造时定格；进程内恒定、跨进程互异） */
  private readonly bootEpoch: number;
  /** 原机等待告警按恢复项与机器集去重；离线轮询不重复刷 healing。 */
  private readonly reportedMachineWaits = new Set<string>();
  private readonly serializeExactSignal = new SerializeExactSignal();

  constructor(
    private readonly deps: {
      conversationRepo: ConversationRepository;
      entryRepo: EntryRepository;
      invokeRepo: InvokeRepository;
      resumePendingRepo: ResumePendingRepository;
      dispatchChainEngine: DispatchChainEngine;
      /** invokeFn 在装配处闭包捕获 agentInvoker（旧模式沿用） */
      invokeFn: InvokeFn;
      /** Restrict exact consumption to the watermark work assembled by this hub. */
      exactWatermark?: ExactWatermarkDispatcher;
      exactSignal?: ExactSignalDispatcher;
      /** 失败/跳过的用户可见系统消息写入（装配处闭包 uc.sendEntry.createSystemEntry） */
      sendSystemEntry: (conversationId: string, body: string) => Promise<void>;
      /** （移植）：healing 台账写入（服务重启事件落账） */
      healingRepo?: HealingEventRepository;
      logger: Logger;
      /** 测试注入假时钟/立即触发 */
      delayMs?: number;
      /** 429 限流退避基础延迟（ms），测试可注入小值 */
      rateLimitBaseDelayMs?: number;
      /** 中央动作台账只读面：按 invoke 精确查询原执行机与五态。 */
      remoteActions?: { listByInvoke(invokeId: string, limit?: number): Promise<RemoteActionRequest[]> };
      /** 原机在线判定；与工具 gate 和感知工具共用机器池投影。 */
      machinePool?: ExecutionMachinePoolProvider;
      /** 本进程 boot 纪元（认领绑定；测试可注入固定值） */
      bootEpoch?: number;
      /** 旧持有者 pid 死活探针（重认领预检；测试可注入 fake，
       *  缺省 process.kill(pid, 0) 试探——ESRCH=死，EPERM=活着但权限不足） */
      isPidAlive?: (pid: number) => boolean;
      /** 认领进程 pid（写 claim_pid 供重认领预检；测试可注入） */
      pid?: number;
    },
  ) {
    this.bootEpoch = deps.bootEpoch ?? Date.now();
  }

  /** 入口：延迟后逐条恢复。fire-and-forget 调用（不阻塞服务就绪）。
   * 只恢复队列里的中断 invoke——不再做任何历史信号扫描。 */
  async resume(trigger?: ResumeTrigger): Promise<void> {
    const delay = trigger?.handoffReady ? 0 : (this.deps.delayMs ?? ResumeInterruptedService.RESUME_DELAY_MS);
    await new Promise(resolve => setTimeout(resolve, delay));
    try {
      const pending = await this.loadResumeBatch(trigger);

      // 三点裁决②：全并行恢复——同会话多 running 说明中断前就是并发
      // （生产实证：同会话同秒不同獭 running 真实存在）；串行是 messages 时代防 seq
      // 竞态的遗留，createEntryAtomic 原子序号后并发写不撞号。串行的实际代价：一只
      // 429 退避堵住同会话其余恢复。
      await Promise.allSettled(
        pending.map(async (item) => {
          try {
            await this.resumeItemSafe(item, trigger);
          } catch (err) {
            // 单条失败不阻塞其余（resumeItemSafe 已内吞异常，此处双保险）
            this.deps.logger.error(`Resume item ${item.invokeId} failed`, err instanceof Error ? err : new Error(String(err)));
          }
        }),
      );
      /* （沿用搭档 9/6 裁决）：成功路径零系统消息（静默成功）；
       * 失败/跳过路径的提示在 resumeItemSafe 各出口内发出。 */
    } catch (err) {
      this.deps.logger.error("Resume interrupted invokes failed", err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async loadResumeBatch(trigger?: ResumeTrigger): Promise<ResumeQueueItem[]> {
    const pending = await this.deps.resumePendingRepo.getPendingResumes();
    if (trigger?.handoffReady) return pending.filter(row => this.deps.exactSignal?.ready(row.invokeId));
    if (pending.length === 0) return pending;
    this.deps.logger.info(trigger?.deviceOnline ? "Rechecking interrupted invokes after device online" : "Resuming interrupted invokes after restart", {
      count: pending.length,
      deviceId: trigger?.deviceOnline,
    });
    // 设备上线重查不是新的服务重启，不重复写重启事件。
    if (!trigger?.deviceOnline) await this.recordRestartHealingEvent(pending.length);

    return pending;
  }

  /** （移植）：服务重启事件落 healing 台账（try/catch non-fatal） */
  private async recordRestartHealingEvent(pendingCount: number): Promise<void> {
    if (!this.deps.healingRepo) return;
    const severity = pendingCount >= 5 ? "high" : pendingCount >= 2 ? "medium" : "low";
    try {
      await this.deps.healingRepo.create({
        id: crypto.randomUUID(),
        messageId: "",
        conversationId: "",
        otterId: "",
        errorType: "other",
        severity,
        description: `服务重启导致 ${pendingCount} 条 invoke 中断，自动恢复流程已启动（F20260916b1ea）`,
        suggestion: "确认恢复终态消息是否正常到达对话；若恢复失败请检查 invoke 链路",
        context: { interruptedCount: pendingCount },
        status: "open",
        resolution: null,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      });
    } catch (err) {
      this.deps.logger.warn("Resume restart healing event write failed (non-fatal)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 原机不可达时给出可定位的人工对账信号；同进程同恢复项/机器集只报一次。 */
  private async reportOriginalMachineWait(item: ResumeQueueItem, machineIds: string[]): Promise<void> {
    const healingRepo = this.deps.healingRepo;
    if (!healingRepo) return;
    const required = [...machineIds].sort();
    const key = `${item.invokeId}:${required.join(",")}`;
    if (this.reportedMachineWaits.has(key)) return;
    // 先占位防并发重查双写；写失败则释放，下次仍可补报。
    this.reportedMachineWaits.add(key);
    try {
      await healingRepo.create({
        id: randomUUID(), messageId: item.invokeId, conversationId: item.conversationId, otterId: item.otterId,
        errorType: "tool_failure", severity: "medium",
        description: `恢复链 ${item.invokeId} 等待原执行机 ${required.join("、")}；离线或设备记录缺失期间保持 pending，未增加 attempts`,
        suggestion: "检查原机 connector 在线状态与设备记录；恢复前人工核对 unknown 动作和设备侧效果，禁止改派其他机器",
        context: { invokeId: item.invokeId, machineIds: required, reason: "resume-original-machines-unavailable" },
        status: "open", resolution: null, createdAt: new Date().toISOString(), resolvedAt: null,
      });
    } catch (err) {
      this.reportedMachineWaits.delete(key);
      throw err;
    }
  }

  /**
   * 单条 resume 的安全包装——捕获所有异常确保不崩循环。
   * 移植旧 resumeItemSafe 三分类语义（done/skipped/failed）。
   * 认领 token 在此生成并全程传递（并行恢复下不能走实例字段），
   * 持有者终态收口用 settleResumeHeld（token 校验）。
   */
  private async resumeExactItem(item: ResumeQueueItem, trigger?: ResumeTrigger): Promise<"done" | "skipped" | "failed"> {
    if (trigger?.deviceOnline) return "skipped";
    // F20261223schof 拍板④：exact 地址同样过绑定守卫（signal key/watermark 触发 entry 直查）
    if (await this.guardSchedulerBoundResume(item)) return "skipped";
    if (this.deps.exactSignal?.ready(item.invokeId)) return this.resumeSignalWithRecheck(item);
    if (!this.deps.exactWatermark) return "skipped";
    return resumeWatermark(this.deps, this.deps.exactWatermark, item, token => this.claimForResume(item, token));
  }

  private async resumeItemSafe(item: ResumeQueueItem, trigger?: ResumeTrigger): Promise<"done" | "skipped" | "failed"> {
    if (isExactResumeKey(item.invokeId)) return this.resumeExactItem(item, trigger);
    // F20261223schof 拍板④：绑定 scheduler 运行中断不自动续跑——根分类后挂起（有声，幂等）
    if (await this.guardSchedulerBoundResume(item)) return "skipped";
    // Close/hold unproven old room rows before any routing or execution-device wait.
    if (await this.deps.resumePendingRepo.settleRoomPendingReview?.(item.invokeId)) return 'skipped';
    const claimToken = randomUUID();
    const routingDeps = {
      invokeRepo: this.deps.invokeRepo,
      entryRepo: this.deps.entryRepo,
      remoteActions: this.deps.remoteActions,
      machinePool: this.deps.machinePool,
      onOriginalMachinesUnavailable: async (machineIds: string[]) => {
        await this.reportOriginalMachineWait(item, machineIds);
      },
      logger: this.deps.logger,
    };
    const chain = await loadRecoveryActionChain(
      routingDeps, item.invokeId, ResumeInterruptedService.LEDGER_SUMMARY_FETCH_LIMIT, trigger,
    );
    if (!chain || !(await originalMachinesReady(routingDeps, item.invokeId, chain.machineIds))) return "skipped";
    try {
      return await this.resumeOneWithRetry(item, claimToken, chain);
    } catch (err) {
      this.deps.logger.error("Resume item failed after retries", err instanceof Error ? err : new Error(String(err)), {
        invokeId: item.invokeId, conversationId: item.conversationId, otterId: item.otterId,
      });
      // F4 语义统一（移植）：可重试错误耗尽重试后仍标 failed（可手动重试），不说「永久放弃」。
      // 收尾异常不逃逸（对齐 markExhaustedSafe 纪律）——中断同会话剩余 items 是更坏结果。
      if (this.isRetryableNetworkError(err)) {
        await this.markFailedSafe(item, claimToken, err);
      } else {
        await this.markExhaustedSafe(item.invokeId, claimToken, err);
      }
      return "failed";
    }
  }

  private async resumeSignalWithRecheck(item: ResumeQueueItem): Promise<"done" | "skipped" | "failed"> {
    const result = await this.serializeExactSignal.run(item.otterId, () => resumeExactSignal(this.deps, item, token => this.claimForResume(item, token)));
    if (result !== "retry") return result;
    // If still blocked, the winning handoff's commit/wake owns the next attempt.
    // If release beat the failed claimant, re-enter the same consumer now, after returning ownership.
    if (this.deps.exactSignal?.ready(item.invokeId)) void this.resume({ handoffReady: true });
    return "skipped";
  }

  /** 绑定 scheduler 运行的恢复守卫（F20261223schof 拍板④）。
   *  返回 true = 本轮跳过（bound 已挂起 / unknown 保持 pending 待事件驱动再评估——
   *  临时读失败不误挂）；false = unbound 放行（legacy 语义不变）。 */
  private async guardSchedulerBoundResume(item: ResumeQueueItem): Promise<boolean> {
    const verdict: SchedulerBindingVerdict = await classifySchedulerBinding(
      { entryRepo: this.deps.entryRepo, invokeRepo: this.deps.invokeRepo },
      item.invokeId,
      item.triggerEntryId,
    ).catch((): SchedulerBindingVerdict => ({ kind: 'unknown' }));
    if (verdict.kind === 'unbound') return false;
    if (verdict.kind === 'bound') {
      await this.suspendSchedulerBoundRun(item, verdict);
    }
    return true;
  }

  /** 挂起绑定 scheduler 运行：failed 终态 + settle_reason 原子同写（原因可查——
   *  崩溃在终态后、提示前时原因仍可从队列行直查）+ 赢得方发提示（原子认领幂等）
   *  + healing 落账。提示尽力，终态可靠。 */
  private async suspendSchedulerBoundRun(
    item: ResumeQueueItem,
    verdict: Extract<SchedulerBindingVerdict, { kind: 'bound' }>,
  ): Promise<void> {
    const reason = `scheduler-bound:${verdict.machineIds.join(',')}`;
    const won = await this.deps.resumePendingRepo.suspendResumeItem?.(
      item.invokeId, reason, new Date().toISOString(),
    ).catch(() => false);
    if (!won) return; // 他人已认领/已终态——提示归赢家（幂等）
    const senderName = verdict.rootEntry.senderName ?? '';
    const taskName = senderName.startsWith('scheduler:') ? senderName.slice('scheduler:'.length) : null;
    const body = `[定时任务恢复挂起] ${taskName ? `定时任务「${taskName}」` : '一个绑定定时任务'}的中断运行未自动续跑：`
      + `目标机 ${verdict.machineIds.join(', ')} 离线或结果未确认。请人工核对执行效果后显式重跑`
      + `（挂起原因已持久留痕：${reason}）。`;
    try {
      await this.deps.sendSystemEntry(item.conversationId, body);
    } catch (err) {
      this.deps.logger.warn('scheduler-bound suspend notice failed (non-fatal, reason persisted)', {
        invokeId: item.invokeId, error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!this.deps.healingRepo) return;
    try {
      await this.deps.healingRepo.create({
        id: randomUUID(), messageId: '', conversationId: item.conversationId, otterId: item.otterId,
        errorType: 'other', severity: 'medium',
        description: `绑定定时任务中断运行已挂起（不自动续跑）：invoke ${item.invokeId}，目标机 ${verdict.machineIds.join(', ')}`,
        suggestion: '人工核对原执行效果后显式重跑；禁止改派其他机器',
        context: { invokeId: item.invokeId, reason, reasonCode: 'scheduler-bound-suspend' },
        status: 'open', resolution: null,
        createdAt: new Date().toISOString(), resolvedAt: null,
      });
    } catch (err) {
      this.deps.logger.warn('scheduler-bound suspend healing write failed', {
        invokeId: item.invokeId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 持有校验 settle：行被他人接管时 changes=0 不覆盖（交接管者
   *  负责闭环）；写库失败仅日志（收尾异常不逃逸纪律）。 */
  private async settleHeld(invokeId: string, claimToken: string, status: "done" | "failed" | "exhausted"): Promise<void> {
    try {
      const settled = await this.deps.resumePendingRepo.settleResumeHeld(invokeId, claimToken, status, new Date().toISOString());
      if (!settled) {
        this.deps.logger.warn("settle skipped: row held by another claimant", { invokeId, status });
      }
    } catch (err) {
      this.deps.logger.error(`Failed to settle resume as ${status}`, err instanceof Error ? err : new Error(String(err)), { invokeId });
    }
  }

  /** pid 死活探针（缺省 process.kill(pid, 0) 试探）。 */
  private checkPidAlive(pid: number): boolean {
    if (this.deps.isPidAlive) return this.deps.isPidAlive(pid);
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM=进程存在但权限不足（活着）；ESRCH=进程不存在（死）。其他异常保守判活（拒绝重认领，防双跑优先）。
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }

  private async reportResumeExhausted(item: ResumeQueueItem, attempts: number): Promise<void> {
    if (!this.deps.healingRepo) return;
    try {
      await this.deps.healingRepo.create({
        id: randomUUID(), messageId: "", conversationId: item.conversationId, otterId: item.otterId,
        errorType: "other", severity: "high",
        description: `恢复链已达 ${String(attempts)} 次上限，invoke ${item.invokeId} 已标记 exhausted，停止自动恢复`,
        suggestion: "人工核查该恢复链的原始错误与 unknown 动作；确认前禁止自动重放 unsafe 动作",
        context: { invokeId: item.invokeId, attempts, reason: "resume-chain-attempts-exhausted" },
        status: "open", resolution: null, createdAt: new Date().toISOString(), resolvedAt: null,
      });
    } catch (err) {
      this.deps.logger.warn("resume attempts exhausted healing write failed", {
        invokeId: item.invokeId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 安全标记 failed（可手动重试）+ 失败文案——收尾异常不逃逸 */
  private async markFailedSafe(item: ResumeQueueItem, claimToken: string, originalErr: unknown): Promise<void> {
    try {
      await this.settleHeld(item.invokeId, claimToken, "failed");
      await this.deps.sendSystemEntry(item.conversationId, buildRestartResumeFailedInvokeMsg());
    } catch {
      this.deps.logger.error("Failed to mark resume as failed", originalErr instanceof Error ? originalErr : new Error(String(originalErr)), { invokeId: item.invokeId });
    }
  }

  /** 安全标记 exhausted——写库失败不阻塞后续 */
  private async markExhaustedSafe(invokeId: string, claimToken: string, originalErr: unknown): Promise<void> {
    try {
      await this.settleHeld(invokeId, claimToken, "exhausted");
    } catch {
      this.deps.logger.error("Failed to mark resume as exhausted", originalErr instanceof Error ? originalErr : new Error(String(originalErr)), { invokeId });
    }
  }

  /** 旧持有者死活预检——旧纪元持有进程仍存活时不抢（防双跑）。
   *  CAS 互斥仍由 claimPendingResume 的 UPDATE 原子保证（预检只收紧旧纪元重认领准入）。 */
  private async isStaleHolderAlive(invokeId: string): Promise<boolean> {
    const holder = await this.deps.resumePendingRepo.getByInvokeId(invokeId).catch(() => null);
    if (holder?.status !== "pending" || holder.claimPid == null || holder.bootEpoch == null) return false;
    if (holder.bootEpoch === this.bootEpoch) return false; // 同 boot 归认领失败分支处理
    if (!this.checkPidAlive(holder.claimPid)) return false;
    this.deps.logger.warn("skip reclaim: stale-boot holder process still alive (anti dual-run)", {
      invokeId, holderPid: holder.claimPid, holderBootEpoch: holder.bootEpoch, bootEpoch: this.bootEpoch,
    });
    return true;
  }

  /** 认领段：预检 + CAS 认领 + 失败分支处置。返回 "claimed"（可续跑）或 "skipped"。 */
  private async claimForResume(item: ResumeQueueItem, claimToken: string): Promise<"claimed" | "skipped"> {
    if (await this.isStaleHolderAlive(item.invokeId)) return "skipped";

    // CAS 认领只在恢复入口一次（attempts 语义 = 跨重启恢复次数）；进程内 429/网络退避
    // 重试不再重认领——修复轮实证：认领放循环内时，1+3 次重试把 attempts 顶到上限
    // 与跨重启守卫撞车（「429 重试耗尽」用例 4 次调用只走了 3 次）。
    // 认领绑定 claim token + 本进程 boot 纪元——同 boot 内拒重认领，
    // 恢复者自身崩溃的旧纪元残留可被新开机重认领（attempts 继续累加，上限不放松）；
    // 认领同时写 pid（供后续开机做死活预检）。
    const claimed = await this.deps.resumePendingRepo.claimPendingResumeResult(item.invokeId, {
      token: claimToken,
      bootEpoch: this.bootEpoch,
      pid: this.deps.pid ?? process.pid,
    });
    if (claimed === "claimed") return "claimed";
    if (claimed === "source-not-eligible") return "skipped";

    // 认领失败三类：① attempts 达上限（pending 残留，跨重启无限重试守卫触发）→
    // exhausted 闭环；② 已终态（status 非 pending）→ 保持现状（那已是正确终态）；
    // ③ 同 boot 已认领（boot_epoch = 本纪元且 claim_token 已写入——同毫秒双路径
    // 并发 resume）→ 持有者仍在处理，保持 pending 不动（settle 会把在途恢复静默
    // 吞成终态，且 exhausted 无兜底重试）。〔检视 minor-1〕
    // ①场景若旧纪元持有者仍在途，其后续持有 settle 会覆盖这里的 exhausted（收口）。
    const row = await this.deps.resumePendingRepo.getByInvokeId(item.invokeId);
    if (row?.status === "pending") {
      const sameBootClaimed = row.claimToken != null && row.bootEpoch === this.bootEpoch;
      if (!sameBootClaimed) {
        await this.deps.resumePendingRepo.settleResume(item.invokeId, "exhausted", new Date().toISOString());
        // 链级上限终态必须可观测：exhausted 之外另落 healing，防静默 crash-loop 烧配额。
        this.deps.logger.warn("resume chain attempts exhausted", {
          invokeId: item.invokeId, conversationId: item.conversationId, attempts: row.attempts,
        });
        await this.reportResumeExhausted(item, row.attempts);
      } else {
        // claim_token 值消费——跳过时记录持有者令牌前缀（可观测：排查谁持有）
        this.deps.logger.warn("claim rejected: same-boot holder exists", {
          invokeId: item.invokeId, holderTokenPrefix: row.claimToken?.slice(0, 8), holderBootEpoch: row.bootEpoch,
        });
      }
    }
    return "skipped";
  }

  /** 429 限流/网络错误的指数退避重试包装（移植） */
  private async resumeOneWithRetry(item: ResumeQueueItem, claimToken: string, chain: RecoveryActionChain): Promise<"done" | "skipped" | "failed"> {
    if ((await this.claimForResume(item, claimToken)) === "skipped") return "skipped";

    let lastErr: unknown;
    const baseDelay = this.deps.rateLimitBaseDelayMs ?? ResumeInterruptedService.RATE_LIMIT_BASE_DELAY_MS;
    for (let attempt = 0; attempt <= ResumeInterruptedService.RATE_LIMIT_MAX_RETRIES; attempt++) {
      try {
        return await this.resumeOne(item, claimToken, chain);
      } catch (err) {
        lastErr = err;
        if (this.isRetryableNetworkError(err) && attempt < ResumeInterruptedService.RATE_LIMIT_MAX_RETRIES) {
          const delay = baseDelay * Math.pow(2, attempt);
          this.deps.logger.warn(`Resume network error, retrying after ${delay}ms`, {
            invokeId: item.invokeId,
            attempt: attempt + 1,
            maxRetries: ResumeInterruptedService.RATE_LIMIT_MAX_RETRIES,
            error: err instanceof Error ? err.message : String(err),
          });
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        throw err; // 非可重试错误或重试耗尽
      }
    }
    throw lastErr;
  }

  /** （移植）：判断是否为 429 限流错误 */
  private isRateLimitError(err: unknown): boolean {
    if (err instanceof Error) {
      return err.message.includes("429") || err.message.includes("rate_limit") || err.message.includes("rate limit");
    }
    const str = String(err);
    return str.includes("429") || str.includes("rate_limit") || str.includes("rate limit");
  }

  /** F2（移植）：判断是否为可重试的网络/连接错误 */
  private isRetryableNetworkError(err: unknown): boolean {
    if (this.isRateLimitError(err)) return true;
    const message = err instanceof Error ? err.message : String(err);
    return this.isRetryableNetworkErrorMessage(message);
  }

  /** F2（移植）：网络类可重试错误的文本模式匹配 */
  private isRetryableNetworkErrorMessage(message: string): boolean {
    const retryablePatterns = [
      "Connection error",
      "timeout",
      "ECONNRESET",
      "fetch failed",
      "network error",
      "ECONNREFUSED",
      "ETIMEDOUT",
    ];
    return retryablePatterns.some(pattern => message.toLowerCase().includes(pattern.toLowerCase()));
  }

  /** 恢复摘要与路由共用同一份完整祖先链台账，避免查询结果分裂。 */
  private buildLedgerSummary(chain: RecoveryActionChain): string | null {
    return buildRemoteActionSummary(chain.rows);
  }

  /** 跳过判据合并（participant 失效 → exhausted 静默；「獭已恢复」→ exhausted 静默）。
   * 「獭已恢复」（三点裁决③）：中断时刻之后该獭已有新 invoke
   *  （用户手动接上 / cron 重触发 / 其他恢复路径）→ 已在跑，系统不再碰。 */
  private async resolveSkipReason(item: ResumeQueueItem, claimToken: string): Promise<"skipped" | null> {
    const participant = await this.deps.conversationRepo.getParticipant(item.conversationId, item.otterId);
    if (!participant || participant.status !== "active") {
      await this.markExhaustedSafe(item.invokeId, claimToken, new Error("Participant inactive or missing"));
      return "skipped";
    }
    if (await this.isOtterAlreadyResumed(item)) {
      await this.settleHeld(item.invokeId, claimToken, "exhausted");
      return "skipped"; // 静默——獭已在跑，恢复目的已达成（成功路径静默语义）
    }
    return null;
  }

  /** 恢复轮 invoke 审计链追加（best-effort，失败仅日志）。
   * 改追加式——多次恢复全历史不丢（单槽覆盖消除）。 */
  private async appendRecoveryInvokeSafe(item: ResumeQueueItem, capture: { invokeId?: string }): Promise<void> {
    if (!capture.invokeId) return;
    try {
      await this.deps.resumePendingRepo.appendRecoveryInvoke(item.invokeId, capture.invokeId);
    } catch (err) {
      this.deps.logger.warn("recovery invoke append failed (non-fatal)", { invokeId: item.invokeId, error: String(err) });
    }
  }

  private async resumeOne(item: ResumeQueueItem, claimToken: string, chain: RecoveryActionChain): Promise<"done" | "skipped" | "failed"> {
    try {
      // 1. CAS 认领已上提至 resumeOneWithRetry 入口（attempts 语义 = 跨重启恢复次数，
      //    进程内退避重试不重认领——见 resumeOneWithRetry 注释）
      // 2. 受限外部 invoke 不自动恢复：旧队列可能在升级前已落库，消费侧仍需 fail-closed。
      //    新外部事件会重新建立当轮授权/bearer；合成 resume prompt 没有这些凭据。
      const interrupted = await this.deps.invokeRepo.getInvokeById(item.invokeId);
      if (interrupted?.metadata?.externalProfile === 'restricted') {
        await this.settleHeld(item.invokeId, claimToken, 'exhausted');
        await this.sendSystemSafe(item.conversationId, '受限外部会话的中断执行不会自动恢复，请由外部系统重新发送新事件。');
        return 'skipped';
      }

      // 3-4. 跳过检查合并提取（participant 失效 / 「獭已恢复」判据）
      const skip = await this.resolveSkipReason(item, claimToken);
      if (skip) return skip;

      // 5. 链引擎续跑：invokeFn 包装捕获首 hop invokeId + 终态（链 allSettled 吞错语义，
      //    executeChain 正常返回 ≠ invoke 成功——invoke 行终态直读是准确判据，F4 移植）。
      const capture: { invokeId?: string; rejected?: unknown } = {};
      let capturedInitialHop = false;
      const captureInvokeFn: InvokeFn = async params => {
        if (capturedInitialHop) return this.deps.invokeFn(params);
        capturedInitialHop = true;
        try {
          const result = await this.deps.invokeFn(params);
          capture.invokeId = result.messageId;
          return result;
        } catch (invokeErr) {
          capture.rejected = invokeErr;
          throw invokeErr;
        }
      };
      try {
        const ledgerSummary = this.buildLedgerSummary(chain);
        await this.deps.dispatchChainEngine.executeChain({
          conversationId: item.conversationId,
          userMessageContent: buildRestartResumeMsg(ledgerSummary, chain.machineIds),
          senderId: "",
          initialTargets: [item.otterId],
          triggerMessageId: item.invokeId,
          // 重启续跑指令是合成文本——不进安全词扫描
          triggerSenderType: "system",
          ...(chain.machineIds.length > 0 && { requiredExecutionMachineIds: chain.machineIds }),
          invokeFn: captureInvokeFn,
        });
        // 恢复轮 invoke 审计链追加（best-effort；改追加式）
        await this.appendRecoveryInvokeSafe(item, capture);
      } catch (chainErr) {
        // executeChain 自身抛错（链前置失败等）= 恢复失败；可重试错误上抛交退避层
        if (this.isRetryableNetworkError(chainErr)) throw chainErr;
        return this.settleChainError(item, claimToken, chainErr);
      }

      // 6. done 判定：invoke 终态直读
      return await this.settleResumedOutcome(item, claimToken, capture);
    } catch (err) {
      this.deps.logger.error("Resume one interrupted invoke failed", err instanceof Error ? err : new Error(String(err)), {
        invokeId: item.invokeId, conversationId: item.conversationId, otterId: item.otterId,
      });
      if (this.isRetryableNetworkError(err)) throw err;
      await this.settleHeld(item.invokeId, claimToken, "exhausted");
      await this.sendSystemSafe(item.conversationId, buildRestartResumeFailedInvokeMsg());
      return "failed";
    }
  }

  /** 链抛不可重试异常的终态收尾（F4 移植：标 failed 可手动重试） */
  private async settleChainError(item: ResumeQueueItem, claimToken: string, chainErr: unknown): Promise<"failed"> {
    this.deps.logger.error("Resume chain failed (invoke error)", chainErr instanceof Error ? chainErr : new Error(String(chainErr)), {
      invokeId: item.invokeId, conversationId: item.conversationId, otterId: item.otterId,
    });
    await this.settleHeld(item.invokeId, claimToken, "failed");
    await this.sendSystemSafe(item.conversationId, buildRestartResumeFailedInvokeMsg());
    return "failed";
  }

  /**
   * 链正常返回后的终态判定（F4 移植，invoke 模型版）。
   * 判据真相源 = 新 invoke 行终态直读（取代旧派发台账）：
   * - invokeFn 首 hop 拒绝（捕获到 rejected）→ invoke 失败；可重试错误上抛交退避层
   * - invoke 行 failed → 标 failed（可手动重试）+ 失败文案
   * - invoke 行 completed/查无行（观测缺失保守判成功——不因台账缺失误标失败）
   */
  private async settleResumedOutcome(
    item: ResumeQueueItem,
    claimToken: string,
    capture: { invokeId?: string; rejected?: unknown },
  ): Promise<"done" | "failed"> {
    if (capture.rejected !== undefined) {
      const invokeErr = capture.rejected;
      if (this.isRetryableNetworkError(invokeErr)) throw invokeErr;
      this.deps.logger.warn("Resume invoke rejected (non-retryable)", {
        invokeId: item.invokeId, conversationId: item.conversationId, otterId: item.otterId,
        error: invokeErr instanceof Error ? invokeErr.message : String(invokeErr),
      });
      await this.settleHeld(item.invokeId, claimToken, "failed");
      await this.sendSystemSafe(item.conversationId, buildRestartResumeFailedInvokeMsg());
      return "failed";
    }
    if (capture.invokeId) {
      const invoke = await this.deps.invokeRepo.getInvokeById(capture.invokeId).catch(() => null);
      if (invoke && invoke.status === "failed") {
        this.deps.logger.warn("Resume chain returned but invoke failed (terminal read = failed)", {
          invokeId: item.invokeId, conversationId: item.conversationId, otterId: item.otterId,
        });
        await this.settleHeld(item.invokeId, claimToken, "failed");
        await this.sendSystemSafe(item.conversationId, buildRestartResumeFailedInvokeMsg());
        return "failed";
      }
    }
    await this.settleHeld(item.invokeId, claimToken, "done");
    return "done";
  }

  /** 「獭已恢复」判据（三点裁决③）：中断时刻之后该獭已有新 invoke
   *  → 已被其他路径（用户手动接上 / cron 重触发 / 恢复链自身）接上，跳过。
   *  中断时刻 = 队列行 created_at（reconcile 标 failed 并入队的同一时刻）。
   *  查库失败按未恢复处理（保守点火——恢复是兜底，宁多恢复一次不漏）。 */
  private async isOtterAlreadyResumed(item: ResumeQueueItem): Promise<boolean> {
    const queueRow = await this.deps.resumePendingRepo.getByInvokeId(item.invokeId).catch(() => null);
    const interruptedAt = queueRow?.createdAt;
    if (!interruptedAt) return false;
    const newer = await this.deps.invokeRepo
      .getLatestInvokeByOtter(item.conversationId, item.otterId, interruptedAt)
      .catch(() => null);
    return !!newer && newer.id !== item.invokeId;
  }

  /** 系统消息发送的安全包装（失败仅日志——提示是增强面不是控制面） */
  private async sendSystemSafe(conversationId: string, body: string): Promise<void> {
    try {
      await this.deps.sendSystemEntry(conversationId, body);
    } catch (err) {
      this.deps.logger.warn("Resume system entry write failed (non-fatal)", {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
