/* eslint-disable max-lines -- 调度核心路径（触发/重试/healing 注入/指标/链看门狗）聚合于本文件，
   拆分需新建模块并移动多个私有方法，引入间接层而降低可读性；/增加活跃看门狗与记账校验已尽量精简 */
import type { ConversationRepository } from '@usecases/conversation/conversation-repository';
import type { SendEntry } from '@usecases/conversation/send-entry';
import type { EntryRepository } from '@usecases/conversation/entry-repository';
import type { MessageBroadcaster } from '@usecases/im/message-broadcaster';
import type { AgentTurnPort } from '@usecases/ports/agent-turn-port';
import type { ScheduledTaskRepository } from '@usecases/scheduled-task/scheduled-task-repository';
import type { ManageScheduledTask } from '@usecases/scheduled-task/manage-scheduled-task';
import type { OtterRepository } from '@usecases/otter/otter-repository';
import type { ScheduledTaskPendingItemRepository } from './pending-item-repository';
import { resolveExecutorOtter } from './resolve-executor-otter';
import type { ManageSession } from '@usecases/otter/manage-session';
import type { ScheduledTask, ScheduledTaskExecution } from '@entities/scheduled-task/scheduled-task';
import type {
  ScheduledExecutionEvidenceHandle,
  ScheduledFailureReason,
} from '@entities/execution/scheduled-evidence';
import { ScheduledEvidenceRegistry } from '@entities/execution/scheduled-evidence';
import type { Entry } from '@entities/conversation/entry';
import type { Logger } from '@usecases/ports/logger';
import type { HealingEventRepository } from '@usecases/healing/healing-event-repository';
import { healingAlertRegistry } from '@usecases/healing/healing-alert-registry';
import { classifyHealingErrorType, HEALING_ENVIRONMENT_TYPES, HEALING_FEEDBACK_TYPES } from '@entities/healing/healing-event';
import type { SchedulerMetricsPort } from './scheduler-metrics-port';
import type { DispatchChainEngine } from '@usecases/conversation/dispatch-chain-engine';
import type { SignalRouter } from '@usecases/conversation/signal-router';
import { DirectChainGatedError } from '@usecases/conversation/signal-router';
import type { FunctionRegistry } from './function-registry';
import type { ModelPoolLike } from '@usecases/ports/model-pool-like';
import { matchRateLimitError } from '@usecases/conversation/agent-turn-orchestrator/rate-limit-error';
import { DomainError, isSessionLockConflictError } from '@entities/errors';
import { reconcilePromptTemplates } from './prompt-template-reconciler';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getRepoRoot } from '@frameworks/repo-root';
import { haltRegistry } from '@usecases/signal/halt-registry';

/** once 任务重试参数 */
const ONCE_MAX_RETRIES = 3;
const ONCE_RETRY_DELAY_MS = 65_000; // 65 秒（避开 claimTask 60s 窗口）

/** 轮询间隔（5 分钟，2026-09-15 闹钟瘦身：30s→5min——任务最小粒度 1min 且全为日报/周报级，
 *  补触发晚 5 分钟无体感，循环频率降 10 倍；chen 15:09「后台循环太多」裁决）。
 * ⚠ 本值同时是「快路径触发去重窗」（防重复判据：lastTriggeredAt 在本窗口内视为已被
 *  setTimeout 快路径触发）——窗口从 30s 涨到 5min 后，setTimeout 快路径触发失败的回补延迟
 *  同步涨到最多 5min（可接受，见特性文档 timer-diet）。quartz/celery beat 模式：
 *  定时扫描 active 任务，比对墙钟，迟到即补触发 */
const POLL_INTERVAL_MS = 300_000;

/** running 执行体滞留挤占阈值（2h）。
 *  案发背景（10-11/12 生产现场）：watchExecutionByLedger 无静默窗（换轨路径专属）——
 *  闸门冻结/网关断连/进程 hang 时信号永不被点燃，isMessageSettled 永 false，
 *  看门狗空转 24h 硬上限才释放执行位；期间同任务后续触发全部被 claimAndValidateTask
 *  的 24h 防僵尸判定挡下（2 日 5 次 skip + 当日日报缺失）。
 *  三个消费点共享本阈值：
 *  ① 轮询级孤儿扫描（reapStaleRunningExecutions）——超阈值 → fail + halt + healing；
 *  ② claim 防僵尸判定（claimAndValidateTask）——2h 未清理即视为僵尸放行（阈值倒挂消除）；
 *  ③ 挤占 skip 落账（recordPreemptionSkipHealing）——触发被拒即见（此前 skip 行仅 DB 可查）。
 *  Why 2h：正常任务时长上限 ~1h（日报级），2h 留一倍余量；1h 内即便闸门锁死自愈失败，
 *  挤占 healing 也已落账可见（软路径），2h 是硬兜底的机械释放。 */
const RUNNING_STUCK_THRESHOLD_MS = 2 * 60 * 60 * 1000;
/** 空 messageId 执行回找 scheduler 锚点的触发时间匹配窗（5min）——锚点在触发时同步落账，
 *  正常偏差秒级；5min 足够容错同时避免把次日同名任务的锚点误配到本次执行。 */
const ANCHOR_MATCH_WINDOW_MS = 5 * 60 * 1000;
/** 挤占 skip 落 healing 的同任务节流窗（1h）——挤占态持续时多次触发
 *  （如每日补丁清单双触发）只落一条，防告警刷屏；节流状态存内存（重启重置可接受）。 */
const PREEMPTION_SKIP_HEALING_THROTTLE_MS = 60 * 60 * 1000;

/** 轮询 catch-up 每轮全局配额（所有对话合计）。
 * Why 3：建议同轮重任务 ≤3；跨对话风暴主要是资源压力，
 *  同对话堆积才是上下文爆炸主因（由 CATCHUP_CONV_QUOTA 另行限制）。 */
const CATCHUP_GLOBAL_QUOTA = 3;

/** 轮询 catch-up 每轮同对话配额。
 *  Why 1：多任务同对话同轮注入 = 每条任务指令都是完整上下文负担（6 份数据源+
 *  全量数据的10/1现场），且会被同一执行 session 串行消化；配 1 让同对话任务
 *  逐轮串行注入，每轮间隔一个 POLL_INTERVAL_MS。 */
const CATCHUP_CONV_QUOTA = 1;
/** 执行级看门狗轮询：任务触发后按此间隔探测「台账在途尝试 + 产出活性」。
 * 静默窗是「无产出才判死」的容忍窗；换轨后信号可能被闸门冻结（用户停机/限流熔断），
 *  静默窗判死会误杀「被闸门保留、等待恢复」的信号——判活优先看台账（in_progress 即活），
 *  闸门冻结由信号保留语义兜住（恢复后补扫点燃），不靠 scheduler 轮询硬等。 */
const LEDGER_WATCH_POLL_MS = 15_000;
/** 看门狗克制（2026-10-20 搭档定调）：定时任务允许漏一次执行（如系统停止期间），
 *  兜底/看门狗必须克制——看门狗职责从「判死仲裁」降级为「清坑保洁」，不再等满 24h 追求
 *  精确终态：静默窗无产出 / 持续活跃超窗即放弃等待（WatchdogAbandonedError → skipped，
 * 不计 consecutiveFailures，不触发 3 连败熔断——教训：误杀被熔断放大成静默停跑）。
 *  任务可于下次调度补跑、信号由补扫消化，放弃是常态操作不是异常。
 * 基线 2h：正常任务时长上限 ~1h（日报级），2h 留一倍余量（与 孤儿扫描阈值同源判断）。 */
const WATCH_ABANDON_BASELINE_MS = 2 * 60 * 60 * 1000;
/** 放弃窗口 = max(基线 2h, 2×静默窗)——timeoutMinutes 配大静默窗的任务留一倍余量。 */
function resolveAbandonWindowMs(silenceMs: number): number {
  return Math.max(WATCH_ABANDON_BASELINE_MS, silenceMs * 2);
}

/** 看门狗主动放弃等待（非任务失败）——落 skipped 不计熔断（同锁冲突/闸门拦截
 *  「非任务失败」分账语义）。「放弃」=不再等终态（任务可能仍在后台跑完、可能由补扫消化），
 *  与「失败」（链 settle 后报错 / 429 配额耗尽判死）分道。 */
export class WatchdogAbandonedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WatchdogAbandonedError';
  }
}

/** 绑定机离线 / 结果不可证。重跑守卫 assertAutoRerunAllowed 抛出，
 *  绕过重试链（once 递归/配额 fallback 均不得自动重跑）——总纲：原执行可能已产生效果
 *  就不自动重跑。once 任务遇此错保留 error+通知不删除（拍板③）；离线/未确认不计连败（拍板②）。 */
export class TargetMachineOfflineError extends Error {
  constructor(
    message: string,
    readonly reason: ScheduledFailureReason | 'evidence_unreadable',
  ) {
    super(message);
    this.name = 'TargetMachineOfflineError';
  }
}

/** 触发层结构化失败上下文：once 计时器把盒子交给 triggerTask，外层 catch 重抛前
 *  把本次触发事实写进盒子——不再向来路不明的抛出值挂属性（早先 error 携带方案的
 *  失守现场：非 Error 拒绝值挂不上；严格模式下向冻结 Error 赋值抛 TypeError 掩盖
 *  原错——两者都让计时器丢前驱转去「最新 finished」历史猜测，拿无关执行授权重跑）。
 *  三分流：executionEstablished=false = 确知未发起（execution 行未建立，守卫查最新
 *  finished 合法——本笔从未开始）；=true 且 executionId 在场 = 已开始，守卫只锚定
 *  本笔；=true 但 executionId 缺失 = 已开始但身份不可证（内部不变量破坏）→ fail-closed。 */
interface TriggerFailureContext {
  executionEstablished: boolean;
  executionId?: string;
}

/** 429/rate_limit 类错误的最大重试次数。超过此次数仍 429 → 判死（配额耗尽不会自愈，续期无意义） */
const MAX_429_RETRIES = 3;

/** 配额终态降级重试次数上限（每次触发预算 1 次）。
 *  语义：定时任务 invoke 因 quota-exhausted 失败时，restart 执行獭换 fallback 模型重试一次；
 *  重试再失败（任何原因）走既有 failure 记账，不再循环降级（fallback 也可能同池耗尽）。 */
const MAX_QUOTA_FALLBACK_RETRIES = 1;

/** 链超时参数。语义从「一刀切墙钟」改为「静默容忍窗 + 硬上限」：
 *  静默窗内链无任何新消息 → 判死；有新消息（流式/终态均算）→ 链活跃，续期等待。
 *  背景：8-24/25/26《每日 issue 处理》被 15 分钟一刀切误杀——链实际跑到 18:47 正常收尾，
 *  底层工作完成但账面记 failed，3 次熔断后 status=error 静默停跑。
 *  默认静默窗 15 分钟（resolveChainSilenceMs 内联），任务级 timeoutMinutes 可覆盖。 */
/** 硬上限（收口）：无论链是否活跃，总时长超过 resolveAbandonWindowMs(silenceMs)
 *  即放弃等待（防真死循环占住调度器；原恒 24h 等待退役）。 */
/** 非链降级路径（未注入 dispatchChainEngine）：单次 invoke 5 分钟一刀切（旧语义保留） */
const SINGLE_INVOKE_TIMEOUT_MS = 5 * 60 * 1000;

/** Cron 解析接口（由 frameworks 层实现）
 * 支持 referenceTime 参数用于轮询模式下计算从某时间点起的下次触发时间 */
export interface CronParser {
  getNextTime(cron: string, timezone: string, referenceTime?: Date): Date;
  /** 取 referenceTime 之前最近一次应触发时间（调度完整性对账用）。无实现时返回 null。 */
  getPrevTime?(cron: string, timezone: string, referenceTime?: Date): Date | null;
}

export interface SchedulerServiceOptions {
  /** 测试注入：替换轮询 tick 实现（生产不传，默认 tickReal）。
   * ⚠ 生产误传将导致 30s 轮询补触发静默失效（tickReal 被整体替换）——与 所修的
   *  「tick 死亡不可见」同一 failure mode，只是人为注入。仅测试装配使用。 */
  tickImpl?: () => Promise<void>;
  taskRepo: ScheduledTaskRepository;
  convRepo: ConversationRepository;
  /** 收尾批2：scheduler 内部信号唯一落点 = entries（system entry）。
   *  sendMessage（messages 表）退役；看门狗/记账校验同步改 entries */
  sendEntry: SendEntry;
  entryRepo: EntryRepository;
  agentInvokePort: AgentTurnPort;
  cronParser: CronParser;
  logger: Logger;
  /** 收尾批2：system entry 广播（entry.system SSE，前端时间线实时可见） */
  messageBroadcaster?: MessageBroadcaster;
  manageScheduledTask?: ManageScheduledTask;
  manageSession?: ManageSession;
  healingRepo?: HealingEventRepository;
  /** （层3）：healing 主对话 ID 异步解析器（settings 仓懒解析——
   *  healing 对话由 ensureHealingConversation 引导创建，构造期 settings 可能未就绪）。 */
  healingConversationIdResolver?: () => Promise<string | undefined>;
  /** 派发台账（可选）——看门狗台账终态判活 */
  /** 换轨：信号路由器（可选注入）。注入后定时任务触发 = 投信号 → 路由器点火
   *  （过闸门+台账记账）；未注入回退直连链（回滚面，与 sgpv 降级基线同语义）。 */
  signalRouter?: SignalRouter;
  metrics?: SchedulerMetricsPort;
  /** Why: 链外 invoke 路径不消费 yield 传递目标导致 yield 传递目标丢失（；
   * 起链引擎改读行级 tsp，不再消费 turn 级 aggregatedTargets）。
   *  注入后 invokeAgentWithTimeout 走 DispatchChainEngine.executeChain 续跑发言链。 */
  dispatchChainEngine?: DispatchChainEngine;
  /** 时钟注入：替代对 @frameworks/metrics nowMs 的直接依赖，测试可替换。
   *  默认保持原 nowMs 的单调钟语义（duration 计时不受 NTP 步进影响——
   *  首版误用 Date.now 墙钟）；与调度延迟计算的 Date.now 是两条时间线，注入方须保持一致语义 */
  now?: () => number;
  /** PR4: 函数注册表，用于 function executor */
  functionRegistry?: FunctionRegistry;
  /** 模型池（可选）——quota-exhausted 降级重试时解析默认模型/选 fallback。
   *  未注入时降级路径整体跳过（与 manageSession 缺失同语义：warn 后走原失败路径）。 */
  modelPool?: ModelPoolLike;
  /** 目标獭是否活跃执行中（可选）——孤儿 running 执行扫描的判活回调。
   *  未注入按「无存活」处理（保守清理）。 */
  isOtterRunning?: (otterId: string) => boolean;
  /** 角色 → 当前名册实例的实体查询，以及忙时待执行列表。 */
  otterRepo?: Pick<OtterRepository, 'getById'>;
  pendingItemRepo?: ScheduledTaskPendingItemRepository;
}

export class SchedulerService {
  private timers = new Map<string, NodeJS.Timeout>();
  /** 轮询定时器（唯一，全局扫描所有 active 任务） */
  private pollTimer: NodeJS.Timeout | undefined;
  /** 任务下次预期触发时间缓存（内存，避免每次从 cron 重算） */
  private nextExpectedTrigger = new Map<string, Date>();
  private readonly taskRepo: ScheduledTaskRepository;
  private readonly convRepo: ConversationRepository;
  /** 收尾批2：entries 唯一写入面（system entry）+ 读取面（看门狗/记账） */
  private readonly sendEntry: SendEntry;
  private readonly entryRepo: EntryRepository;
  private readonly messageBroadcaster?: MessageBroadcaster;
  private readonly agentInvokePort: AgentTurnPort;
  /** isRunning 委托（可选）——孤儿执行扫描判定「running 行是否有存活执行方」。
   *  缺省 = 无存活（最保守：判不出活就当死，机械清理比等 24h 安全）。
   *  生产由 AgentInvoker（委托 PiSessionFactory.isRunning）注入；测试注入假实现。 */
  private readonly isOtterRunning?: (otterId: string) => boolean;
  private readonly otterRepo?: Pick<OtterRepository, 'getById'>;
  private readonly pendingItemRepo?: ScheduledTaskPendingItemRepository;
  private readonly cronParser: CronParser;
  private readonly logger: Logger;
  private readonly healingRepo?: HealingEventRepository;
  /** 派发台账——看门狗台账终态判活的数据源（可选，未注入回退消息判定） */
  /** 换轨：信号路由器（可选）——注入后触发走投信号路径 */
  private signalRouter?: SignalRouter;
  /** 装配顺序注入点（路由器晚于 scheduler 诞生，构造期互指会循环依赖） */
  attachSignalRouter(router: SignalRouter): void {
    this.signalRouter = router;
    router.attachScheduledEvidenceRegistry?.(this.evidenceRegistry);
  }
  private readonly metrics?: SchedulerMetricsPort;
  private readonly dispatchChainEngine?: DispatchChainEngine;
  private readonly now: () => number;
  private readonly manageSession?: ManageSession;
  private readonly functionRegistry?: FunctionRegistry;
  private readonly modelPool?: ModelPoolLike;
  /** regression-verify 本轮 skip 的原因（resolveEffectiveBody 写入，skip 落账/心跳消费后清除）。
   *  实例字段而非返回值——resolveEffectiveBody 签名不变（调用方多），且原因只服务 skip 路径。 */
  private lastRegressionSkipReason?: 'gh-cli-failure' | 'no-due-assertions';
  /** （层3）：healing 主对话 ID 异步解析器（settings 仓懒解析）。 */
  private readonly healingConversationIdResolver?: () => Promise<string | undefined>;
  /** claim 因对话不存在/非 active 被拒时由 claimAndValidateTask 置位，
   *  catch 块据此跳过 skipped execution 落账（任务已 disable，落账无意义）。消费后清除。 */
  private conversationDisabledInClaim = false;
  /** 挤占 skip 落 healing 的节流时间戳（taskId → 上次落账 epoch ms）。
   *  内存态即可：进程重启后挤占现场已由孤儿扫描清理，重复落账风险随现场消失。 */
  private readonly preemptionSkipHealingAt = new Map<string, number>();
  /** 结果不可证旗标（内存快通道，按 executionId 归属）：证据句柄 record 落
   *  「不可证」类证据时置位——一次运行的证据不串到另一轮（任务级旗标只增不清曾误伤
   *  后续独立运行的 quota fallback）。重启后旗标消失由持久 failure_reason 兜底；
   *  写失败被吞+重启的极端窗失守是记录在案的残余风险（量级小：进程生命周期内
   *  定时任务执行量，Set 增长可忽略）。 */
  private readonly unprovableExecutions = new Set<string>();
  /** 证据句柄登记表——换轨路径（signalRouter fire-and-forget）的路由器投影取数口。 */
  private readonly evidenceRegistry = new ScheduledEvidenceRegistry();
  /** once 删除拦截 healing 去重（进程内——重启重复拦截再报一次，可接受）。 */
  private readonly onceDeleteBlockedReported = new Set<string>();

  constructor(options: SchedulerServiceOptions) {
    this.taskRepo = options.taskRepo;
    this.convRepo = options.convRepo;
    this.sendEntry = options.sendEntry;
    this.entryRepo = options.entryRepo;
    this.messageBroadcaster = options.messageBroadcaster;
    this.agentInvokePort = options.agentInvokePort;
    this.isOtterRunning = options.isOtterRunning;
    this.otterRepo = options.otterRepo;
    this.pendingItemRepo = options.pendingItemRepo;
    this.cronParser = options.cronParser;
    this.logger = options.logger;
    this.healingRepo = options.healingRepo;
    this.healingConversationIdResolver = options.healingConversationIdResolver;
    this.signalRouter = options.signalRouter;
    this.metrics = options.metrics;
    this.dispatchChainEngine = options.dispatchChainEngine;
    this.now = options.now ?? (() => performance.now());
    if (options.tickImpl) this.tickImpl = options.tickImpl;
    this.manageSession = options.manageSession;
    this.functionRegistry = options.functionRegistry;
    this.modelPool = options.modelPool;

    // 注册任务变更回调
    if (options.manageScheduledTask) {
      options.manageScheduledTask.onChange((taskId, action) => {
        // 使用 setImmediate 延迟执行异步操作
        setImmediate(async () => {
          try {
            if (action === 'deleted') {
              this.clearTaskTimer(taskId);
            } else if (action === 'updated') {
              this.clearTaskTimer(taskId);
              // 重新获取任务并调度
              const task = await this.taskRepo.getById(taskId);
              if (task?.status === 'active') {
                this.scheduleNext(task);
              }
            } else if (action === 'created') {
              // 获取新任务并调度
              const task = await this.taskRepo.getById(taskId);
              if (task?.status === 'active') {
                this.scheduleNext(task);
              }
            }
            // 任务规模变化后刷新 gauge（status/type 变更都可能影响分布）
            await this.refreshActiveTaskGauge();
          } catch (error) {
            this.logger.error(`Failed to handle task change: ${taskId} ${action}`, error as Error);
          }
        });
      });
    }
  }

  /** 重新统计 active 任务并刷新 scheduler_active_tasks gauge。
   *  Why：start() 只设一次会让 gauge 长期失效；onChange 后刷新保证数据可信。 */
  private async refreshActiveTaskGauge(): Promise<void> {
    if (!this.metrics) return;
    const tasks = await this.getAllActiveTasks();
    const counts: Record<'cron' | 'once', number> = { cron: 0, once: 0 };
    for (const t of tasks) counts[t.scheduleType]++;
    this.metrics.setActiveTasks('cron', counts.cron);
    this.metrics.setActiveTasks('once', counts.once);
  }

  /** 清理指定任务的 timer */
  private clearTaskTimer(taskId: string): void {
    const timer = this.timers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
  }

  /** 启动调度器 */
  async start(): Promise<void> {
    // 启动对账以执行侧证据为准：有近期产出≠僵尸，不能因行仍 running 误杀已落账工作。
    // 无证据的在同一 UPDATE 中翻篇，返回后 claim 立即可走，消除「已清行但仍被 running 拒」的缝。
    try {
      await this.reconcileRunningExecutionsOnStartup();
    } catch (err) {
      this.logger.warn('启动对账失败（不阻塞启动）', { error: err instanceof Error ? err.message : String(err) });
    }
    const tasks = await this.getAllActiveTasks();
    // prompt 启动对账（见 reconcilePromptBodies）
    await this.reconcilePromptBodies();
    // 调度完整性对账——active cron 任务的 last_triggered_at 落后于 cron 应触发时间时，
    // 落 healing event（errorType='other'，severity='low'）让静默日在台账可见。
    // 服务停机期间无进程可写，重启后对账是唯一可见性窗口；对账失败不阻塞启动。
    if (this.healingRepo && this.cronParser.getPrevTime) {
      try {
        await this.reconcileMissedWindows(tasks);
      } catch (err) {
        this.logger.warn('调度完整性对账失败（不阻塞启动）', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (this.metrics) {
      const counts: Record<string, number> = { cron: 0, once: 0 };
      for (const t of tasks) counts[t.scheduleType]++;
      (Object.keys(counts) as Array<'cron' | 'once'>).forEach(type =>
        this.metrics!.setActiveTasks(type, counts[type]),
      );
    }
    for (const task of tasks) {
      this.scheduleNext(task);
    }
    // 启动轮询定时器（quartz/celery beat 模式）
    this.startPolling();
  }

  /** prompt 启动对账——prompts/scheduled/*.md（git 真相源）与 DB body 漂移即同步。
   *  覆盖全量任务（含 disabled）；dynamic 模板、无模板任务天然豁免。失败不阻塞启动（仅日志）。 */
  private async reconcilePromptBodies(): Promise<void> {
    try {
      await reconcilePromptTemplates({ taskRepo: this.taskRepo, logger: this.logger });
    } catch (err) {
      this.logger.warn('prompt 启动对账失败（不阻塞启动）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 停止调度器（进程退出时调用） */
  stop(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    // 停止轮询定时器
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    // 清理轮询缓存
    this.nextExpectedTrigger.clear();
  }

  /** 启动轮询定时器。每 POLL_INTERVAL_MS 扫描一次 active 任务，
   *  比对 last_triggered_at 与 cron 应触发点，越过即触发（迟到即补跑）。
   *  Why 不依赖 setTimeout：macOS 长延迟 setTimeout 会漂移（App Nap/冻结窗口），
   *  轮询模式用 setInterval + 墙钟比对，迟到即补，不丢触发。 */
  private startPolling(): void {
    if (this.pollTimer) return; // 防重复启动
    this.pollTimer = setInterval(async () => {
      try {
        await this.tick();
      } catch (error) {
        this.logger.error('Polling tick failed', error as Error);
      }
    }, POLL_INTERVAL_MS);
    // 轮询 timer unref，不阻止进程自然退出（僵尸进程根因之二）。
    // unref 只影响"进程能否自然退出"，不影响 tick 触发——主进程生命周期由 HTTP 监听持有。
    this.pollTimer?.unref?.();
    // 立即执行一次 tick，捕获进程重启后的迟到任务（catch 防 unhandled rejection）
    void this.tick().catch(error => {
      this.logger.error('Initial polling tick failed', error as Error);
    });
  }

  /** 孤儿 running 执行扫描——轮询级兜底（启动对账 failAllRunningExecutions 只清
   *  重启现场，本扫描清「进程活着但执行假死」现场：闸门冻结/网关断连/进程 hang）。
   *  判定：running 且 triggeredAt 超 RUNNING_STUCK_THRESHOLD_MS 且目标獭无存活 session
   *  → execution 置 failed → 落 healing（high）。
   *  Why 不 halt：halt 是 invoke 作用域的人用停手令（halt-registry 头注释：消费对象是
   *  进行中的 invoke，打标前活跃性检查从入口杜绝孤儿指令）——reap 恰恰在「判定无存活
   *  执行现场」分支动手，此时 mark = 无消费对象的孤儿指令，会跨 invoke 残留 block 本 reap
   *  放行的新触发（tool_call 钩子全 session 生效），治的病以新形态复发。
   *  「执行方真活着但 isRunning 漏报」的低概率场景由 high healing 承担可见性。 */
  private async reapStaleRunningExecutions(): Promise<void> {
    let tasks: ScheduledTask[];
    try {
      tasks = await this.getAllActiveTasks();
    } catch (err) {
      this.logger.warn('孤儿扫描: 任务清单获取失败，本轮跳过（不阻塞 tick）', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const cutoff = Date.now() - RUNNING_STUCK_THRESHOLD_MS;
    for (const task of tasks) {
      try {
        await this.reapStaleRunningExecutionsForTask(task, cutoff);
      } catch (err) {
        this.logger.warn('孤儿扫描: 单任务扫描失败（继续其他任务）', {
          taskId: task.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** 锚点后是否有本执行的近期生命周期/发言证据。
   *  运行中的 execution.messageId 是系统锚点，不是 invokeId：先找锚点后的 invoke_start，
   *  再只认同一 invoke 的 start/speak。start 保住重启后尚未首次发言的当前执行；
   *  搭档发言及其他 invoke（包括同獭另一轮）不能给僵尸续命。 */
  private async hasExecutionFreshOutput(execution: ScheduledTaskExecution): Promise<boolean> {
    if (!execution.messageId) return false;
    try {
      const after = await this.entryRepo.getEntriesAfter(execution.messageId, 200);
      const invokeId = after.find(entry => entry.entryType === 'invoke_start' && entry.invokeId)?.invokeId;
      if (!invokeId) return false;
      return after.some(entry => (entry.entryType === 'invoke_start' || entry.entryType === 'speak')
        && entry.invokeId === invokeId
        && Date.now() - new Date(entry.createdAt).getTime() <= RUNNING_STUCK_THRESHOLD_MS);
    } catch (error) {
      this.logger.warn('执行侧产出证据查询失败（按无证据处理）', {
        executionId: execution.id, error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** 启动对账只保留有近期产出证据的 running；其余由仓储单次 UPDATE 原子翻篇。 */
  private async findRunningExecutionsWithFreshOutput(): Promise<string[]> {
    const running = await this.taskRepo.getRunningExecutions();
    const preserve: string[] = [];
    for (const execution of running) {
      if (await this.hasExecutionFreshOutput(execution)) preserve.push(execution.id);
    }
    return preserve;
  }

  /** 对账分级：先识别「已收尾但账面滞留 running」的执行（invoke_end 已落账但
   *  completeExecution 因进程重启未跑）——按 completed 翻篇，而非误标「执行被中断」；
   *  再对无近期产出证据的剩余 running 单次 UPDATE 翻篇为 failed。 */
  private async reconcileRunningExecutionsOnStartup(): Promise<void> {
    // 先修复历史误标：「执行被中断」但 invoke 已收尾的 failed 行按 completed 回补。
    const repaired = await this.repairCompletedFailedExecutions();
    const preserveExecutionIds = await this.findRunningExecutionsWithFreshOutput();
    const completedExecutions = await this.findCompletedRunningExecutions();
    for (const completed of completedExecutions) {
      await this.taskRepo.updateExecutionStatus(completed.id, {
        status: 'completed',
        completedAt: new Date().toISOString(),
        messageId: completed.messageId ?? null,
      });
    }
    const skipIds = new Set([...preserveExecutionIds, ...completedExecutions.map(c => c.id)]);
    const stale = await this.taskRepo.failAllRunningExecutions([...skipIds]);
    if (stale > 0 || completedExecutions.length > 0 || repaired > 0) {
      this.logger.warn(`启动对账：${stale} 条无近期产出证据的 running 执行已翻篇为 failed`, {
        stale, preserved: preserveExecutionIds.length, completed: completedExecutions.length, repaired,
      });
    }
  }

  /** 历史修复——扫描「执行被中断」failed 行，invoke 已收尾（invoke_end 已落账）者按
   *  completed 回补（completedAt 取 invoke_end entry 时间，messageId 回写锚点）。真实中断行不回补。 */
  private async repairCompletedFailedExecutions(): Promise<number> {
    const failed = await this.taskRepo.getReconciliationFailedExecutions();
    let repaired = 0;
    for (const execution of failed) {
      const task = await this.taskRepo.getById(execution.taskId);
      if (!task) continue;
      const anchorId = await this.resolveExecutionAnchor(execution, task);
      if (!anchorId) continue;
      const endEntry = await this.findInvokeEndEntry(anchorId);
      if (!endEntry) continue;
      await this.taskRepo.updateExecutionStatus(execution.id, {
        status: 'completed',
        completedAt: endEntry.createdAt,
        messageId: anchorId,
      });
      repaired++;
    }
    return repaired;
  }

  /** 找出「已结算但账面仍 running」的执行——按该次执行冻结的绑定证据分流：
   *  带失败原因的异常残留行保留原因，任何情况不翻成功；
   *  settled_at 非空（且无失败原因）认完成（防御性残留：旧版本混合写历史）；
   *  分流依据是执行的 attempt_machine_id（发起时冻结），不是任务当前绑定——
   *  改绑交错按发起时约束口径对账：绑定执行后来解绑仍从严，未绑定执行后来改绑不丢旧回补；
   *  未绑定执行维持旧对账语义——invoke_end 落账即补记 completed；
   *  绑定执行只认 settled_at——重启丢结算的一律走 stale fail+reconcile_stale。 */
  private async findCompletedRunningExecutions(): Promise<Array<{ id: string; messageId: string | null }>> {
    const running = await this.taskRepo.getRunningExecutions();
    const completed: Array<{ id: string; messageId: string | null }> = [];
    for (const execution of running) {
      if (execution.failureReason) continue; // 异常残留行保留失败原因，不翻成功
      if (execution.settledAt) {
        completed.push({ id: execution.id, messageId: execution.messageId });
        continue;
      }
      if (execution.attemptMachineId) continue; // 绑定执行（发起时冻结）：无 settled_at 不翻 completed
      const task = await this.taskRepo.getById(execution.taskId);
      if (!task) continue;
      // 未绑定执行：invoke_end 落账维持旧补记语义
      const anchorId = await this.resolveExecutionAnchor(execution, task);
      if (!anchorId) continue;
      const hasEnd = await this.hasInvokeEndAfter(anchorId);
      if (hasEnd) completed.push({ id: execution.id, messageId: anchorId });
    }
    return completed;
  }

  /** 解析执行对应的锚点 entry id：优先账面 messageId，空时按触发时间回找 scheduler 系统锚点。 */
  private async resolveExecutionAnchor(execution: ScheduledTaskExecution, task: ScheduledTask): Promise<string | null> {
    if (execution.messageId) return execution.messageId;
    try {
      // 按 senderName 取触发时间后最早一条 system entry（不设“最近 N 条”窗口——旧执行锚点
      // 可能远早于窗口；ASC 取最早 = 本次触发锚点，避免短窗双触发串锚）。
      const anchor = await this.entryRepo.getFirstSystemEntrySince(
        task.conversationId,
        `scheduler:${task.name}`,
        execution.triggeredAt,
      );
      if (!anchor) return null;
      return new Date(anchor.createdAt).getTime() - new Date(execution.triggeredAt).getTime() <= ANCHOR_MATCH_WINDOW_MS
        ? anchor.id
        : null;
    } catch (error) {
      this.logger.warn('执行锚点回找失败（按无锚点处理）', {
        executionId: execution.id, error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** 锚点后首个 invoke 的 invoke_end entry（=执行侧已收尾）；未收尾/查询失败返回 null。 */
  private async findInvokeEndEntry(anchorId: string): Promise<Entry | null> {
    try {
      const after = await this.entryRepo.getEntriesAfter(anchorId, 200);
      const invokeId = after.find(entry => entry.entryType === 'invoke_start' && entry.invokeId)?.invokeId;
      if (!invokeId) return null;
      return after.find(entry => entry.entryType === 'invoke_end' && entry.invokeId === invokeId) ?? null;
    } catch (error) {
      this.logger.warn('invoke 收尾对账查询失败（按未收尾处理）', {
        anchorId, error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** 锚点后首个 invoke 是否已有 invoke_end 落账（=执行侧已收尾）。 */
  private async hasInvokeEndAfter(anchorId: string): Promise<boolean> {
    return (await this.findInvokeEndEntry(anchorId)) !== null;
  }

  /** session 池只说明“疑似占用”；超龄行还须看执行侧证据，避免挂死 session 让 reap 永不 fire。 */
  private async isExecutionAlive(task: ScheduledTask, execution: ScheduledTaskExecution): Promise<boolean> {
    if (await this.hasExecutionFreshOutput(execution)) return true;
    const targetOtter = await this.resolveExecutorOtterId(task);
    if (!targetOtter || !this.isOtterRunning?.(targetOtter)) return false;
    // 无锚点的停机冻结形态保留旧保护；有锚点仍必须有产出证据，防残留 session 永久占位。
    return !execution.messageId;
  }

  /** 单任务孤儿清理（reapStaleRunningExecutions 抽取，控复杂度）。 */
  private async reapStaleRunningExecutionsForTask(task: ScheduledTask, cutoff: number): Promise<void> {
    const executions = await this.taskRepo.getRunningExecutions(task.id);
    for (const exec of executions) {
      if (new Date(exec.triggeredAt).getTime() > cutoff) continue;
      if (await this.isExecutionAlive(task, exec)) continue;
      // 账面翻篇 + high healing 落账，不 halt——halt 是 invoke 作用域的人用停手令
      //（halt-registry 头注释：无活跃 invoke 打标=孤儿指令，跨 invoke 残留污染下一次触发）。
      // 「执行方真活着但 isRunning 漏报」的低概率场景由 healing 落账承担可见性，不需要 halt 兜底。
      await this.taskRepo.mergeExecutionEvidence(exec.id, 'reconcile_stale', exec.attemptMachineId);
      await this.taskRepo.settleExecution(exec.id, {
        status: 'failed',
        completedAt: new Date().toISOString(),
        settledAt: new Date().toISOString(),
        errorMessage: `孤儿执行清理：running 滞留超 ${RUNNING_STUCK_THRESHOLD_MS / 3_600_000}h 且无存活执行方，轮询扫描机械释放`,
      });
      const targetOtter = await this.resolveExecutorOtterId(task);
      this.logger.warn('孤儿扫描: running 执行已机械释放', {
        taskId: task.id, executionId: exec.id, triggeredAt: exec.triggeredAt, targetOtter,
      });
      const kindleState = await this.kindleReapPending(task, exec);
      await this.recordReapHealing(task, exec.id, kindleState);
    }
  }

  /** 轮询机械释放补 pending 入列——「恢复后由补扫消化」的载体保证。
   *  仅轮询路径调用：挤占触发点翻篇后本轮立即放行新触发（新执行即当轮载体），
   *  此时 kindle 会赶在新行建立前入列，同槽「直发中 + pending 可消费」双载体并发
   *  （消费链覆盖重查只认 completed，running 窗口拦不住补做）——防双跑链断开，故不 kindle。
   *  现场（11-13 健康检查实证）：首触发 running 滞留（执行方冻结未消费注入），
   *  二次触发被同槽 running 抑制成不入列的账面 completed（message_id=NULL），
   *  轮询机械释放翻篇后当轮工作失去全部载体，当日任务目标丢失。
   *  判定：仅 agent 型（function 无 pending 角色通道，入列只会让獭把函数 body
   *  当任务展开）；同槽无其他 running 且无真直发 completed（抑制型不算覆盖）→ 入列；
   *  once 行触发后即删（FK 悬空）不入列；入列结果以状态枚举落 healing（可观测性：
   *  入列异常与正常去重/覆盖必须可区分，否则归因错误）。 */
  private async kindleReapPending(
    task: ScheduledTask,
    execution: ScheduledTaskExecution,
  ): Promise<'kindled' | 'covered' | 'deduped' | 'skipped' | 'error'> {
    if (!this.pendingItemRepo || task.scheduleType === 'once' || task.executorType !== 'agent') return 'skipped';
    try {
      if (await this.pendingItemRepo.hasExecutionInSlot(task.id, execution.triggeredAt, ['running'], execution.id)) return 'covered';
      if (await this.pendingItemRepo.hasDirectCompletionInSlot(task.id, execution.triggeredAt)) return 'covered';
      const enqueued = await this.pendingItemRepo.enqueue({
        id: crypto.randomUUID(),
        taskId: task.id,
        conversationId: task.conversationId,
        role: task.executorRole,
        triggeredAt: execution.triggeredAt,
        status: 'pending',
        consumedAt: null,
        resolution: null,
        resolutionReason: null,
      });
      if (enqueued) {
        this.logger.info('机械释放补 pending 入列：恢复后经 pending 通道重燃', {
          taskId: task.id, executionId: execution.id, slotTriggeredAt: execution.triggeredAt,
        });
        return 'kindled';
      }
      return 'deduped';
    } catch (err) {
      this.logger.warn('机械释放补 pending 入列失败（不阻塞释放本体）', {
        taskId: task.id, executionId: execution.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'error';
    }
  }

  /** 孤儿清理落 healing（high——日报缺失级事故，值得被看见）。失败仅日志。
   * kindleState 仅轮询路径传入（挤占路径不 kindle——新触发即载体），
   *  入列异常与正常去重/覆盖以状态枚举区分，suggestion 分叉由状态驱动。 */
  private async recordReapHealing(
    task: ScheduledTask,
    executionId: string,
    kindleState?: 'kindled' | 'covered' | 'deduped' | 'skipped' | 'error',
  ): Promise<void> {
    if (!this.healingRepo) return;
    try {
      await this.healingRepo.create({
        id: crypto.randomUUID(),
        messageId: '',
        conversationId: task.conversationId,
        otterId: task.talkingStonePassedTo[0] ?? '',
        errorType: 'other',
        severity: 'high',
        description: `定时任务「${task.name}」running 执行体滞留超 ${RUNNING_STUCK_THRESHOLD_MS / 3_600_000}h，轮询扫描机械释放`,
        suggestion: (() => {
          if (kindleState === 'kindled') return '已补 pending 入列，执行方恢复后经 pending 通道重燃补做；核查该时段是否用户停机/限流冻结';
          if (kindleState === 'error') return '补 pending 入列失败（enqueue/槽位查询异常），需人工核查 pending 队列；核查该时段是否用户停机/限流冻结';
          if (kindleState === 'covered' || kindleState === 'deduped' || kindleState === 'skipped') return '未入列（同槽已覆盖/索引去重/边界跳过），次日 cron 自然覆盖；核查该时段是否用户停机/限流冻结';
          return '翻篇即放行新触发，当轮载体由新执行承担；若新执行滞留，轮询释放时补 pending 入列';
        })(),
        context: {
          taskId: task.id,
          executionId,
          thresholdMs: RUNNING_STUCK_THRESHOLD_MS,
          reapedAt: new Date().toISOString(),
          ...(kindleState ? { pendingKindleState: kindleState } : {}),
        },
        status: 'open',
        resolution: null,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      });
    } catch (err) {
      this.logger.warn('孤儿扫描: healing 落账失败（不阻塞）', {
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 角色解析后的当前执行实例；旧字段只在名册解析失败时兜底。 */
  private async resolveExecutorOtterId(task: ScheduledTask): Promise<string | undefined> {
    const resolution = await resolveExecutorOtter(task, { convRepo: this.convRepo, otterRepo: this.otterRepo });
    return resolution.otter?.id;
  }

  /** 忙判 covered 的真直发判定（可选能力——降级装配/mock 未注入该方法时按
   *  无覆盖处理：宁多入列一条 pending 由部分唯一索引去重，不因能力缺失炸掉忙判主路径）。 */
  private async hasDirectCompletionInSlotSafe(taskId: string, triggeredAt: string): Promise<boolean> {
    const repo = this.pendingItemRepo as Partial<ScheduledTaskPendingItemRepository> | undefined;
    if (!repo?.hasDirectCompletionInSlot) return false;
    return repo.hasDirectCompletionInSlot(taskId, triggeredAt);
  }

  /** 宽口径忙判定：session 在池/在流，或该獭身上任何任务仍有 running execution（含本任务）。 */
  private async isExecutorBusy(task: ScheduledTask, executorOtterId: string, currentExecutionId?: string): Promise<boolean> {
    try {
      // 已 halt 的 session 由 reapPreempting 判死翻篇，不再把残留 streaming 当活跃占用。
      if (!haltRegistry.isHalted(executorOtterId) && this.isOtterRunning?.(executorOtterId)) return true;
      const executions = await this.taskRepo.getRunningExecutions();
      for (const execution of executions) {
        // 本任务历史 running 必须计入；只排除本轮刚建立、尚未点火的 execution 自身。
        if (execution.id === currentExecutionId) continue;
        // getById 含 disabled：disabled 任务的 running 残留同样是该獭的执行占用。
        const candidate = await this.taskRepo.getById(execution.taskId);
        if (!candidate) continue;
        const candidateExecutor = await this.resolveExecutorOtterId(candidate);
        if (candidateExecutor === executorOtterId) return true;
      }
      return false;
    } catch (error) {
      // 保持既有降级：忙判数据源故障不阻塞任务，重启/直发照常。
      this.logger.warn('执行獭忙判查询失败（保守放行）', {
        taskId: task.id, otterId: executorOtterId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async recordExecutorResolutionFailure(task: ScheduledTask): Promise<void> {
    this.logger.warn('定时任务执行者角色在名册中无匹配，旧实例 fallback 也不可用', {
      taskId: task.id,
      conversationId: task.conversationId,
      executorRole: task.executorRole,
    });
    if (!this.healingRepo) return;
    const now = new Date().toISOString();
    try {
      await this.healingRepo.create({
        id: crypto.randomUUID(),
        messageId: '',
        conversationId: task.conversationId,
        otterId: task.talkingStonePassedTo[0] ?? '',
        errorType: 'other',
        severity: 'low',
        description: `定时任务「${task.name}」执行者角色「${task.executorRole}」在对话名册中无匹配（no-such-role-in-roster）`,
        suggestion: '检查任务 executorRole 与对话 active 参与者；同名小獭不匹配大獭角色',
        context: { taskId: task.id, executorRole: task.executorRole, reason: 'no-such-role-in-roster' },
        status: 'open',
        resolution: null,
        createdAt: now,
        resolvedAt: null,
      });
    } catch (err) {
      this.logger.warn('执行者解析失败 healing 落账失败（不阻塞 skip 落账）', {
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 入列的 execution 直接以 completed 插入，绕开 completeExecution 的空 messageId FK 雷。
   *  忙判入列是「本轮已记账」的正常覆盖，正向证明由入列行为本身构成——settledAt 同写。 */
  private async createCompletedExecution(executionId: string, taskId: string, triggeredAt: string): Promise<void> {
    await this.taskRepo.createExecution({
      id: executionId,
      taskId,
      triggeredAt,
      completedAt: new Date().toISOString(),
      status: 'completed',
      errorMessage: null,
      messageId: null,
      attemptMachineId: null,
      failureReason: null,
      settledAt: new Date().toISOString(),
    });
  }

  /** 创建本轮执行的证据句柄。record 落仓储单调合并（只升不降）；
   *  「不可证」类证据同时置内存旗标（重跑守卫快通道）。 */
  private createEvidenceHandle(task: ScheduledTask, executionId: string): ScheduledExecutionEvidenceHandle {
    let unprovable = false;
    return {
      executionId,
      get hasUnprovableEvidence() { return unprovable; },
      record: async (reason, attemptMachineId) => {
        // 证据时序：先置旗标再写库——写失败时「结果不可证」必须已生效（保守方向）：
        // 否则闸/waiter 吞写错后模型正常收尾，成功结算与重跑均可穿透。
        // 代价是写成功前的短暂窗口旗标先行（单向 conservative，无害）。
        if (reason !== 'reconcile_stale') {
          unprovable = true;
          this.unprovableExecutions.add(executionId);
        }
        await this.taskRepo.mergeExecutionEvidence(executionId, reason, attemptMachineId);
        this.logger.warn('定时任务执行证据落账', { taskId: task.id, executionId, reason, attemptMachineId });
      },
    };
  }

  /** 重跑守卫：任何「重跑」决策点先验——旗标 → 可读性 → 持久 reason。
   *  禁则抛 TargetMachineOfflineError（绕过重试链）；无证据普通失败放行（原重试链不变，对照测试锁定）。
   *  @param rerunOfExecutionId 同笔重跑（quota fallback）时传本笔 id——只验本笔证据；
   *  @param previousExecutionId 新笔重跑（once 递归）锚定的「触发本次重试的那笔」——
   *    等待窗内的独立运行不得盖过原失败证据；缺省降级为查最新 finished（无链路径）。 */
  private async assertAutoRerunAllowed(
    task: ScheduledTask,
    rerunOfExecutionId?: string,
    previousExecutionId?: string,
  ): Promise<void> {
    if (rerunOfExecutionId) {
      await this.assertExecutionEvidenceClean(task, rerunOfExecutionId, '本笔');
      return;
    }
    if (previousExecutionId) {
      await this.assertExecutionEvidenceClean(task, previousExecutionId, '触发重试的那笔');
      return;
    }
    // 新笔重跑：上一笔 finished 执行的证据决定可否再跑（「同一逻辑任务的再次执行」继承其风险）
    let latest: ScheduledTaskExecution | undefined;
    try {
      const recent = await this.taskRepo.getExecutions(task.id, { limit: 5 });
      latest = recent.find(e => e.status !== 'running');
    } catch (err) {
      this.logger.error('重跑守卫证据读失败（fail-closed 禁跑）', err as Error, { taskId: task.id });
      await this.recordGuardUnreadableHealing(task, err);
      throw new TargetMachineOfflineError(
        `任务「${task.name}」执行证据读取失败，fail-closed 禁止自动重跑`,
        'evidence_unreadable',
      );
    }
    if (latest) {
      await this.assertExecutionEvidenceClean(task, latest.id, '上一笔', latest);
    }
  }

  /** 单笔执行证据洁净判定（守卫子步骤）：内存旗标 → 持久 reason（reconcile_stale 不算不可证）。 */
  private async assertExecutionEvidenceClean(
    task: ScheduledTask,
    executionId: string,
    label: string,
    row?: ScheduledTaskExecution,
  ): Promise<void> {
    if (this.unprovableExecutions.has(executionId)) {
      throw new TargetMachineOfflineError(
        `任务「${task.name}」${label}执行存在离线/结果未确认证据（内存旗标），禁止自动重跑——请人工核对后显式重跑`,
        'action_result_unknown',
      );
    }
    const execution = row ?? await this.taskRepo.getExecutionById(executionId).catch(() => {
      throw new TargetMachineOfflineError(
        `任务「${task.name}」${label}执行证据读取失败，fail-closed 禁止自动重跑`,
        'evidence_unreadable',
      );
    });
    // 指定笔查不到行=证据不可核——绑定任务「已开始但证据查不到」不得自动重跑（fail-closed）
    if (!execution) {
      throw new TargetMachineOfflineError(
        `任务「${task.name}」${label}执行行不存在（executionId=${executionId}），证据不可核，fail-closed 禁止自动重跑`,
        'evidence_unreadable',
      );
    }
    if (execution.failureReason && execution.failureReason !== 'reconcile_stale') {
      throw new TargetMachineOfflineError(
        `任务「${task.name}」${label}执行存在证据 ${execution.failureReason}（executionId=${executionId}），禁止自动重跑——请人工核对后显式重跑`,
        execution.failureReason,
      );
    }
  }

  /** 守卫先验读失败的 healing 落账（best-effort）。 */
  private async recordGuardUnreadableHealing(task: ScheduledTask, err: unknown): Promise<void> {
    if (!this.healingRepo) return;
    try {
      const now = new Date().toISOString();
      await this.healingRepo.create({
        id: crypto.randomUUID(),
        messageId: '',
        conversationId: task.conversationId,
        otterId: task.talkingStonePassedTo[0] ?? '',
        errorType: 'other',
        severity: 'high',
        description: `定时任务「${task.name}」重跑守卫证据读失败，fail-closed 禁跑`,
        suggestion: '检查 scheduled_task_executions 表可读性（DB 故障或锁）；恢复后人工显式重跑',
        context: { taskId: task.id, reason: 'evidence_unreadable', error: err instanceof Error ? err.message : String(err) },
        status: 'open',
        resolution: null,
        createdAt: now,
        resolvedAt: null,
      });
    } catch { /* 落账失败不阻断禁跑 */ }
  }

  /** once 触发未执行的有声通知（触发后任务行即删，通知是唯一留痕）。
   *  Why 参数化 reason：busy（正忙）与 roster miss（名册不可见）共用通道但根因不同，
   *  搭档看到通知需知道该等一等还是该查名册。 */
  private async notifyOnceSkipUnavailable(task: ScheduledTask, reasonClause: string): Promise<void> {
    const body = `[定时任务未执行] 一次性任务「${task.name}」触发时${reasonClause}，本轮已记 skipped；任务将按 once 语义删除，承诺未执行。请需要时重新创建任务或手动补执行。`;
    await this.publishTaskNotice(task, body);
  }

  private async publishTaskNotice(task: ScheduledTask, body: string): Promise<void> {
    const { entry } = await this.sendEntry.createSystemEntry({ conversationId: task.conversationId, body });
    this.messageBroadcaster?.broadcastEvent(task.conversationId, {
      event: 'entry.system',
      data: { entryId: entry.id, content: entry.body, sequenceNum: entry.sequenceNum, createdAt: entry.createdAt },
    });
  }

  /** roster miss 的自愈降级：执行者暂不可见不等于任务该丢。
   *  Why：miss 多为执行者暂时不在名册（重启/恢复窗口——误解散事故当天三任务
   *  全部 skipped 丢轮、次日 cron 才补跑实证）。cron 任务入 pending 队列，执行者
   *  就位后经 manage_scheduled_task_pending 提醒补执行（部分唯一索引保证同任务
   *  仅一条 pending 在队）；once 行触发后即删（pending FK 会悬空），有声通知代替。
   *  healing 只在降级通道本身失败时记（fail-closed）：正常降级是已进入自愈通道的
   *  预期态，不是需要人工处置的缺陷——每天白记 low event 只会污染账本。 */
  private async degradeRosterMissToPending(task: ScheduledTask, triggeredAt: string): Promise<void> {
    this.logger.warn('定时任务执行者角色在名册中无匹配，降级等待执行者就位', {
      taskId: task.id,
      conversationId: task.conversationId,
      executorRole: task.executorRole,
    });
    if (task.scheduleType === 'once') {
      try {
        await this.notifyOnceSkipUnavailable(task, `执行獭「${task.executorRole}」不在对话名册中（暂无法解析执行实例）`);
        return;
      } catch (err) {
        this.logger.warn('roster miss 的 once 有声通知失败，回退 healing 记账', {
          taskId: task.id,
          error: err instanceof Error ? err.message : String(err),
        });
        await this.recordExecutorResolutionFailure(task);
        return;
      }
    }
    let channelFailed = false;
    if (!this.pendingItemRepo) {
      channelFailed = true;
    } else {
      try {
        // 返回 false = 部分唯一索引去重命中（同任务已有 pending 在队）——自愈通道
        // 已激活的正常态，不是通道故障；只有抛错或未注入 repo 才需要人工看。
        await this.pendingItemRepo.enqueue({
          id: crypto.randomUUID(),
          taskId: task.id,
          conversationId: task.conversationId,
          role: task.executorRole,
          triggeredAt,
          status: 'pending',
          consumedAt: null,
          resolution: null,
          resolutionReason: null,
        });
      } catch (err) {
        this.logger.warn('roster miss 降级入 pending 失败，回退 healing 记账', {
          taskId: task.id,
          error: err instanceof Error ? err.message : String(err),
        });
        channelFailed = true;
      }
    }
    if (channelFailed) await this.recordExecutorResolutionFailure(task);
  }

  /** 挤占 skip 落 healing（low）——触发被拒即见，不等 2h 硬兜底。
   *  同任务 1h 节流防刷屏；失败不阻塞（skip 行已落 DB，本通道是可见性增强）。
   *  @param reason 跳过根因：'挤占'=claim 锁被同任务 running 执行拒绝；
   * '互斥保护'=守卫为保护他任务在途执行主动放弃本轮（restartBeforeInvoke 路径）。 */
  private async recordPreemptionSkipHealing(task: ScheduledTask, reason: '挤占' | '互斥保护' = '挤占'): Promise<void> {
    if (!this.healingRepo) return;
    const last = this.preemptionSkipHealingAt.get(task.id) ?? 0;
    if (Date.now() - last < PREEMPTION_SKIP_HEALING_THROTTLE_MS) return;
    this.preemptionSkipHealingAt.set(task.id, Date.now());
    try {
      await this.healingRepo.create({
        id: crypto.randomUUID(),
        messageId: '',
        conversationId: task.conversationId,
        otterId: task.talkingStonePassedTo[0] ?? '',
        errorType: 'other',
        severity: 'low',
        description: `定时任务「${task.name}」触发跳过（根因：${reason}；与错过窗口对账互补：对账管错过窗口，本条管跳过根因）`,
        suggestion: `若连续出现，说明有执行体滞留——轮询扫描将在 ${RUNNING_STUCK_THRESHOLD_MS / 3_600_000}h 阈值机械释放；人工排查可核查目标獭是否被闸门冻结`,
        context: {
          taskId: task.id,
          skippedAt: new Date().toISOString(),
        },
        status: 'open',
        resolution: null,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      });
    } catch (err) {
      this.logger.warn('挤占 skip healing 落账失败（不阻塞）', {
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 轮询 tick——扫描所有 active 任务，比对预期触发时间与墙钟，
   *  越过即触发（迟到即补跑），记录 drift 值用于可观测性。 */
  /** 可注入 tick（测试替换为 noop，隔离轮询补触发干扰，专注对账定时器验证） */
  private tickImpl: () => Promise<void> = this.tickReal.bind(this);

  private async tick(): Promise<void> {
    return this.tickImpl();
  }

  private async tickReal(): Promise<void> {
    // 孤儿 running 执行扫描先于任务扫描——上轮 tick 注入的任务若已滞留，
    // 本轮先释放其执行位，避免本轮 catch-up 被自己上一轮的僵尸挡住。
    await this.reapStaleRunningExecutions();
    const tasks = await this.getAllActiveTasks();
    const now = Date.now();
    // catch-up 配额闸门——停机/冻结恢复后首轮 tick 会扫到全部 overdue 任务，
    // 无配额则同轮全部 fire-and-forget（10/1 现场：9 任务同秒注入同一对话 → 上下文爆炸 +
    // 循环守卫熔断）。配额双重：每轮全局 CATCHUP_GLOBAL_QUOTA（跨对话总量），每轮同对话
    // CATCHUP_CONV_QUOTA（防单对话堆积——风暴危害主要是同对话注入，跨对话只是资源压力）。
    // 超额任务自然留到下轮 tick（POLL_INTERVAL_MS=5min 节拍），自然错峰。
    let globalQuotaLeft = CATCHUP_GLOBAL_QUOTA;
    const convQuotaLeft = new Map<string, number>();
    for (const task of tasks) {
      // once 任务走 setTimeout，轮询不干预
      if (task.scheduleType === 'once') continue;

      // 获取或计算下次预期触发时间
      let expected = this.nextExpectedTrigger.get(task.id);
      if (!expected) {
        // 首次 tick 或缓存丢失：从 last_triggered_at 计算
        const ref = task.lastTriggeredAt ? new Date(task.lastTriggeredAt) : undefined;
        expected = this.cronParser.getNextTime(task.cron, task.timezone, ref);
        this.nextExpectedTrigger.set(task.id, expected);
      }

      // 根修之二：expected 已过但 lastTriggeredAt 已被刷新（无对应 execution 的
      // trigger——如 claim 后被 skip/前置炸）→ 旧 expected 已失效，必须重算（getNextTime(now)）。
      expected = this.refreshStaleExpected(task, expected, now);

      // 比对墙钟：预期触发时间已过 → 迟到，补触发
      // 防重复：lastTriggeredAt 在 POLL_INTERVAL_MS 内 → 已被 setTimeout 快路径触发，跳过
      if (expected.getTime() <= now && (!task.lastTriggeredAt || now - new Date(task.lastTriggeredAt).getTime() > POLL_INTERVAL_MS)) {
        // 配额闸门——超额任务不丢，留到下轮 tick 自然错峰（迟到≠立即）
        if (!this.tryConsumeCatchupQuota(task, globalQuotaLeft, convQuotaLeft)) continue;
        globalQuotaLeft = this.consumeGlobalQuota(globalQuotaLeft);
        const driftMs = now - expected.getTime();
        this.logger.info(`Polling: task ${task.id} overdue by ${driftMs}ms, triggering catch-up`, {
          taskId: task.id,
          expectedAt: expected.toISOString(),
          driftMs,
        });
        // 补触发（不阻塞后续任务扫描）
        this.fireCatchup(task);
      } else {
        // 未到期：记录下次预期时间（可观测性）
        this.logger.debug(`Polling: task ${task.id} next expected at ${expected.toISOString()}`);
      }
    }
  }

  /** 根修之二（tickReal 抽取）：expected 已过但 lastTriggeredAt 已被刷新
   *  （无对应 execution 的 trigger——如 claim 后被 skip/前置炸）→ 旧 expected 已失效，
   *  必须重算（getNextTime(now)），否则本 tick 静默放过、而 expected 缓存永不更新
   *  = 任务永久饿死（9/6 现场主根因）。 */
  private refreshStaleExpected(task: ScheduledTask, expected: Date, now: number): Date {
    if (!(expected.getTime() <= now && task.lastTriggeredAt && now - new Date(task.lastTriggeredAt).getTime() <= POLL_INTERVAL_MS)) {
      return expected;
    }
    // lastTriggeredAt 比 expected 新：有人触发过（无论成败）→ expected 重算推进
    const refreshed = this.cronParser.getNextTime(task.cron, task.timezone);
    if (refreshed.getTime() !== expected.getTime()) {
      this.nextExpectedTrigger.set(task.id, refreshed);
      this.logger.info(`Polling: task ${task.id} expected refreshed after recent trigger`, {
        taskId: task.id, nextExpectedAt: refreshed.toISOString(),
      });
      return refreshed;
    }
    return expected;
  }

  /** 配额检查与消耗（tickReal 抽取，控 complexity）。
   *  返回 false = 配额已尽应跳过（缓存保持 overdue 留到下轮）；true = 已消耗额度放行。
   *  Why 仅消耗同对话额度：globalQuotaLeft 是 tickReal 局部变量（每轮重置），
   *  内联减比传引用/返回 tuple 更直白，故拆两步。 */
  private tryConsumeCatchupQuota(task: ScheduledTask, globalQuotaLeft: number, convQuotaLeft: Map<string, number>): boolean {
    const convQuota = convQuotaLeft.get(task.conversationId) ?? CATCHUP_CONV_QUOTA;
    if (globalQuotaLeft <= 0 || convQuota <= 0) {
      this.logger.info(`Polling: catch-up quota exhausted for task ${task.id}, deferring to next tick`, {
        taskId: task.id,
        conversationId: task.conversationId,
        globalQuotaLeft,
        convQuotaLeft: convQuota,
      });
      return false;
    }
    convQuotaLeft.set(task.conversationId, convQuota - 1);
    return true;
  }

  /** 全局配额递减（tickReal 抽取，语义显式化） */
  private consumeGlobalQuota(current: number): number {
    return current - 1;
  }

  /** fire-and-forget 补触发 + 触发后重算缓存与 setTimeout 快路径（tickReal 抽取）。 */
  private fireCatchup(task: ScheduledTask): void {
    void this.triggerTask(task).catch(error => {
      this.logger.error(`Polling: catch-up trigger failed for task ${task.id}`, error as Error);
    }).then(() => {
      // 触发后重新计算下次预期时间（无论成功失败都重算）
      try {
        const nextExpected = this.cronParser.getNextTime(task.cron, task.timezone);
        this.nextExpectedTrigger.set(task.id, nextExpected);
        // 同步刷新 setTimeout 快路径
        this.scheduleNext(task);
      } catch (e) {
        this.logger.error(`Polling: failed to reschedule task ${task.id}`, e as Error);
      }
    });
  }

  /** 手动触发任务 */
  async trigger(taskId: string): Promise<{ executionId: string }> {
    const task = await this.taskRepo.getById(taskId);
    if (!task) {
      throw new DomainError(`ScheduledTask not found: ${taskId}`, 'not_found');
    }
    if (task.status !== 'active') {
      throw new DomainError(`Cannot trigger task with status: ${task.status}`, 'validation');
    }
    return this.triggerTask(task);
  }

  /** 为单个任务调度下次触发 */
  private scheduleNext(task: ScheduledTask): void {
    // 清除已有 timer
    const existing = this.timers.get(task.id);
    if (existing) {
      clearTimeout(existing);
    }

    // Why: once 类型任务走独立分支，不经过 CronParser
    if (task.scheduleType === 'once') {
      this.scheduleOnce(task);
      return;
    }

    const nextTrigger = this.cronParser.getNextTime(task.cron, task.timezone);
    // 更新轮询缓存（下次预期触发时间）
    this.nextExpectedTrigger.set(task.id, nextTrigger);
    const delay = nextTrigger.getTime() - Date.now();

    // 如果延迟超过 24 小时，使用 24 小时后重新计算
    const maxDelay = 24 * 60 * 60 * 1000;
    const actualDelay = Math.min(delay, maxDelay);
    // 标记是否被截断到 24h
    const wasCapped = delay > maxDelay;

    const timer = setTimeout(async () => {
      // 冻结唤醒 drift 检查。mac 睡眠期间 setTimeout 全部冻结，唤醒瞬间
      // 同批多个任务的 timer 同秒到期 fire——若真实触发时刻落后预期超过一个轮询周期
      // （POLL_INTERVAL_MS），说明这是冻结后补偿而非准时触发：放弃直发（直发 = 同轮
      // 9 任务风暴注入同一对话，10/1 现场 12:04:07 同秒 9 execution 实证），
      // 把 expected 缓存回填为已过时刻，交给 tick 配额闸门分轮补触发（每轮全局≤3、
      // 同对话≤1）。drift 在一个轮询周期内 = 正常调度抖动，照旧直发。
      const driftMs = nextTrigger.getTime() - Date.now();
      if (driftMs < -POLL_INTERVAL_MS) {
        this.logger.info(`Task ${task.id} timer fired with drift ${-driftMs}ms (suspected freeze/thaw), deferring to tick quota`, {
          taskId: task.id,
          expectedAt: nextTrigger.toISOString(),
          driftMs: -driftMs,
        });
        // 缓存回填已过时刻：下轮 tick 扫描到 overdue 走配额补触发；
        // 不重排 setTimeout（重排的 next 仍可能是过去时刻 → 再 fire 再拦的空转循环）
        this.nextExpectedTrigger.set(task.id, nextTrigger);
        return;
      }
      if (wasCapped) {
        // 24h 截断后只重新调度，不触发任务。
        // 原代码在此处调用 triggerTask 会导致月级/周级 cron 任务
        // 在中间每 24h 都被真实触发一次，浪费 LLM token 且打扰用户。
        const updatedTask = await this.taskRepo.getById(task.id);
        if (updatedTask?.status === 'active') {
          this.scheduleNext(updatedTask);
        }
      } else {
        try {
          await this.triggerTask(task);
        } catch (error) {
          this.logger.error(`Failed to trigger task ${task.id}`, error as Error);
        }
        // 触发后重新调度下一次
        const updatedTask = await this.taskRepo.getById(task.id);
        if (updatedTask?.status === 'active') {
          this.scheduleNext(updatedTask);
          // 触发后更新轮询缓存
          const newNextTrigger = this.cronParser.getNextTime(updatedTask.cron, updatedTask.timezone);
          this.nextExpectedTrigger.set(updatedTask.id, newNextTrigger);
        }
      }
    }, actualDelay);

    this.timers.set(task.id, timer);
  }

  /** once 任务调度：计算 delay，过期则删除，否则 setTimeout */
  private scheduleOnce(task: ScheduledTask): void {
    const triggerTime = new Date(task.triggerAt!).getTime();
    const delay = triggerTime - Date.now();

    if (delay <= 0) {
      // 过期装载删除同样过正向证明守卫——绑定 once 到期遇进程中断，
      // 启动对账把 running 翻 failed 后，过期删除会把失败/未确认历史级联带走（打回现场）。
      this.metrics?.recordExpired();
      this.deleteOnceIfProvenSuccess(task, 'expired-load')
        .catch(err => {
          this.logger.error(`Failed to delete expired once task ${task.id}`, err as Error);
        });
      return;
    }

    const timer = setTimeout(async () => {
      // 失败上下文盒子随本次触发走——前驱身份不再依赖 error 形态
      const failure: TriggerFailureContext = { executionEstablished: false };
      try {
        const { executionId } = await this.triggerTask(task, { failureContext: failure });
        // 删除依赖本笔可核成功（completed+settledAt 正向证明，
        // 按本次 executionId 精确判定——旧成功不得充当当前槽的成功）
        // 清理失败≠执行失败——删除抛错只 log，绝不进执行重试（已成功不能重跑）
        await this.deleteOnceIfProvenSuccess(task, 'trigger-success', executionId).catch(err => {
          this.logger.error(`Once task ${task.id} delete failed after success (no retry)`, err as Error);
        });
      } catch (error) {
        if (error instanceof WatchdogAbandonedError) {
          this.logger.info(`Once task ${task.id} wait abandoned, starting retry`, { reason: error.message });
        } else {
          this.logger.error(`Failed to trigger once task ${task.id}, starting retry`, error as Error);
        }
        // 重试链内部抛错不能从定时器回调逃逸成未处理的 rejection。
        // 锚定触发本次重试的 executionId（触发层结构化盒子，无陈旧窗）
        await this.continueOnceRetryChain(task, ONCE_MAX_RETRIES, error, failure).catch(err => {
          this.logger.error(`Once task ${task.id} retry chain crashed`, err as Error);
        });
      }
    }, delay);

    this.timers.set(task.id, timer);
  }

  /** 单任务错过窗口落账（best-effort，失败仅日志） */
  private async recordMissedWindow(task: ScheduledTask, prevDue: Date, now: Date): Promise<void> {
    try {
      await this.healingRepo!.create({
        id: crypto.randomUUID(),
        messageId: '',
        conversationId: task.conversationId,
        otterId: task.talkingStonePassedTo[0] ?? '',
        errorType: 'other',
        severity: 'low',
        description: `定时任务「${task.name}」错过触发窗口（调度完整性对账）`,
        suggestion: '检查服务停机时段；如需补跑手动触发',
        context: {
          taskId: task.id,
          cron: task.cron,
          missedWindowAt: prevDue.toISOString(),
          lastTriggeredAt: task.lastTriggeredAt,
          reconciledAt: now.toISOString(),
        },
        status: 'open',
        resolution: null,
        createdAt: now.toISOString(),
        resolvedAt: null,
      });
      this.logger.warn('调度完整性对账：任务错过触发窗口', {
        taskId: task.id, cron: task.cron, missedWindowAt: prevDue.toISOString(),
      });
    } catch (err) {
      this.logger.warn('错过窗口 healing 落账失败（继续其他任务）', {
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 巡检职责入口——运行时对账单轮（PatrolWorker 每小时调用）。
   * 原 独立 1h 定时器已并入 PatrolWorker（四个扫台账循环合并，8→5）。 */
  async reconcileMissedWindowsNow(): Promise<void> {
    const tasks = await this.getAllActiveTasks();
    await this.reconcileMissedWindows(tasks);
  }

  /** 调度完整性对账——active cron 任务的 lastTriggeredAt 落后于应触发时间 → 落 healing。
   *  判定：getPrevTime(cron, tz, now) 为 now 之前最近一次应触发时间；若参照点（lastTriggeredAt
   *  ?? createdAt）早于该时间，则该窗口被错过。
   *  每个任务只报最近一次错过窗口（服务停机可能跨多个窗口，逐窗口报会刷屏；最近一次已含
   *  「有静默」的全部信息，更早窗口在日报对账时由 cron 表人工/LLM 核对）。 */
  private async reconcileMissedWindows(tasks: ScheduledTask[]): Promise<void> {
    const now = new Date();
    // 去重——同一错过窗口重复重启不得重复落账。一次性取 open 的 other
    // 事件，按 (taskId, missedWindowAt) 建集合；落账前查重。错过窗口的 lastTriggeredAt
    // 不会因对账而更新（对账不触发任务），不去重则每次重启都重落同一窗口事件。
    let existingKeys: Set<string>;
    try {
      const openOther = await this.healingRepo!.findOpen();
      existingKeys = new Set(
        openOther
          .filter(e => e.errorType === 'other')
          .map(e => {
            const ctx = e.context as Record<string, unknown> | null;
            return `${ctx?.taskId ?? ''}\0${ctx?.missedWindowAt ?? ''}`;
          }),
      );
    } catch {
      existingKeys = new Set(); // 查重失败降级为不去重（多落一条优于不落）
    }
    for (const task of tasks) {
      if (task.scheduleType !== 'cron' || !task.cron) continue;
      const prevDue = this.cronParser.getPrevTime!(task.cron, task.timezone, now);
      if (!prevDue) continue;
      const reference = task.lastTriggeredAt ? new Date(task.lastTriggeredAt)
        : task.createdAt ? new Date(task.createdAt) : null;
      // 已触发过且 reference >= prevDue - 容差 → 无错过；从未触发但 createdAt >= prevDue - 容差 → 未到首个窗口。
      // 容差 5s 覆盖准时触发的调度抖动（现场 5 条误报 lastTriggeredAt 仅比窗口
      // 早 0.3-1.6s，毫秒级比较把正常抖动判成「错过」，狼来了效应淹没真实信号）
      const MISSED_WINDOW_TOLERANCE_MS = 5_000;
      if (!reference || reference.getTime() >= prevDue.getTime() - MISSED_WINDOW_TOLERANCE_MS) continue;
      const dedupKey = `${task.id}\0${prevDue.toISOString()}`;
      if (existingKeys.has(dedupKey)) continue; // 已落账过该窗口，跳过
      await this.recordMissedWindow(task, prevDue, now);
      existingKeys.add(dedupKey); // 同轮多任务同窗口的后续不再重复
    }
  }

  /** once 重跑守卫裁决（自 triggerOnceWithRetry 拆出控复杂度）：守卫拦截时
   *  finishOnceRetries 保留 error+通知并返回 true；守卫异常非 TargetMachineOfflineError 继续抛。 */
  private async finishOnceIfGuardBlocks(
    task: ScheduledTask,
    current: ScheduledTask,
    previousExecutionId?: string,
  ): Promise<boolean> {
    try {
      await this.assertAutoRerunAllowed(current, undefined, previousExecutionId);
      return false;
    } catch (guardError) {
      if (!(guardError instanceof TargetMachineOfflineError)) throw guardError;
      this.logger.warn(`Once task ${task.id} rerun blocked by guard`, { reason: guardError.reason });
      await this.finishOnceRetries(current, guardError);
      return true;
    }
  }

  /** once 删除守卫（拍板③）：删除必须绑定**本次**执行的
   *  正向完成证明（completed+settledAt），不得拿旧成功充当当前槽的成功。
   *  @param executionId 本次触发的执行 id（首发/重试成功路径必传）；
   *    缺省（过期装载）查执行历史——无任何记录时保持存量行为直接删（从未触发就过期，
   *    无失败/未确认历史可保护）；有记录非正向完成则保留+healing。 */
  private async deleteOnceIfProvenSuccess(task: ScheduledTask, context: string, executionId?: string): Promise<void> {
    const latest = await this.resolveOnceDeleteProof(task, executionId);
    // 过期装载判定（无 executionId）：独立出口——存量删除与绑定保留语义自包含
    if (!executionId) {
      await this.resolveExpiredOnceDelete(task, context, latest ?? null);
      return;
    }
    if (latest?.status === 'completed' && latest.settledAt) {
      await this.deleteOnceTask(task, `proven success (${context}, executionId=${executionId ?? latest.id})`);
      return;
    }
    // skipped = 可证未执行（忙判/roster miss：invoke 未发生，执行行本身就是正向证据）——
    // 守卫拦的是「成功不可证」，不是「未执行已可证」；有声通知已承诺「任务将按 once 语义
    // 删除」，拦下会让任务变僵尸（过期装载再拦、每 boot 落 healing）。仅限本路径：过期装载
    // 出口（resolveExpiredOnceDelete）的绑定保留语义不受此放行影响。
    if (latest?.status === 'skipped') {
      await this.deleteOnceTask(task, `proven skipped (${context}, executionId=${executionId ?? latest.id})`);
      return;
    }
    await this.reportOnceDeleteBlocked(task, context, executionId, latest ?? undefined);
  }

  /** 过期装载删除判定（自 deleteOnceIfProvenSuccess 拆出控复杂度）：
   * 无执行记录→删（存量行为）；绑定 once 有历史一律保留（手动成功≠预定槽证明——
   *  共享 source:'scheduler' 锚点形态无法区分，删除会级联清掉失败/未确认历史）；
   *  未绑定维持现状（最新正向完成才删）。 */
  private async resolveExpiredOnceDelete(
    task: ScheduledTask,
    context: string,
    latest: ScheduledTaskExecution | null,
  ): Promise<void> {
    if (!latest) {
      await this.deleteOnceTask(task, `expired with no executions (${context})`);
      return;
    }
    if (task.targetMachineId) {
      await this.reportOnceDeleteBlocked(task, context, latest.id, latest);
      return;
    }
    if (latest.status === 'completed' && latest.settledAt) {
      await this.deleteOnceTask(task, `proven success (${context}, executionId=${latest.id})`);
      return;
    }
    await this.reportOnceDeleteBlocked(task, context, latest.id, latest);
  }

  /** 删除拦截报告（warn+healing；自 deleteOnceIfProvenSuccess 拆出控复杂度）。 */
  private async reportOnceDeleteBlocked(
    task: ScheduledTask,
    context: string,
    executionId: string | null,
    latest: ScheduledTaskExecution | undefined,
  ): Promise<void> {
    this.logger.warn(`Once task ${task.id} delete blocked by guard (${context}): execution not positively settled`, {
      taskId: task.id, executionId,
      latestStatus: latest?.status ?? 'none', settledAt: latest?.settledAt ?? null,
    });
    await this.recordOnceDeleteBlockedHealing(task, context, latest);
  }

  /** 删除证明解析（自 deleteOnceIfProvenSuccess 拆出控复杂度）：有 executionId 查本笔；
   *  缺省（过期装载）查最新一笔（不存在=调用方按存量行为删）。
   * 查询异常原样上抛（fail-closed 保留）——历史查询失败不得当「从未执行」，
   *  否则过期装载会把失败记录级联清掉；调用点各自 catch 只 log。 */
  private async resolveOnceDeleteProof(
    task: ScheduledTask,
    executionId?: string,
  ): Promise<ScheduledTaskExecution | null | undefined> {
    if (executionId) {
      return this.taskRepo.getExecutionById(executionId);
    }
    return (await this.taskRepo.getExecutions(task.id, { limit: 1 }))[0];
  }

  /** once 任务删除执行点（缓存清理+库删除+日志，单出口）。 */
  private async deleteOnceTask(task: ScheduledTask, reason: string): Promise<void> {
    this.nextExpectedTrigger.delete(task.id); // 清理缓存条目，防长期泄漏
    await this.taskRepo.delete(task.id);
    this.logger.info(`Once task ${task.id} deleted: ${reason}`);
  }

  /** once 删除拦截 healing（进程内去重；自 deleteOnceIfProvenSuccess 拆出控复杂度）。 */
  private async recordOnceDeleteBlockedHealing(
    task: ScheduledTask,
    context: string,
    latest: ScheduledTaskExecution | undefined,
  ): Promise<void> {
    if (!this.healingRepo || this.onceDeleteBlockedReported.has(task.id)) return;
    this.onceDeleteBlockedReported.add(task.id);
    const now = new Date().toISOString();
    await this.healingRepo.create({
      id: crypto.randomUUID(),
      messageId: '',
      conversationId: task.conversationId,
      otterId: task.talkingStonePassedTo[0] ?? '',
      errorType: 'other',
      severity: 'medium',
      description: `once 任务「${task.name}」删除被守卫拦下（${context}）：最新执行非正向完成（status=${latest?.status ?? 'none'}），任务与执行历史保留待人工核对`,
      suggestion: '核对执行历史后手动删除任务，或修复后显式重跑',
      context: { taskId: task.id, reasonCode: 'once-delete-blocked', latestExecutionId: latest?.id ?? null },
      status: 'open',
      resolution: null,
      createdAt: now,
      resolvedAt: null,
    }).catch(() => { /* 落账失败不阻断保留语义 */ });
  }

  /** once 任务重试：次数预算和失败计数分开；耗尽时保留最终执行结果的分类。 */
  private async triggerOnceWithRetry(
    task: ScheduledTask,
    retriesLeft: number,
    lastError: unknown,
    previousExecutionId?: string,
  ): Promise<void> {
    if (retriesLeft > 0) {
      this.metrics?.recordRetry('once');
      await new Promise(r => setTimeout(r, ONCE_RETRY_DELAY_MS));
    }

    // 等待或执行期间可能改期；旧时隙不能继续触发，也不能给新时隙标终态。
    const current = await this.taskRepo.getById(task.id);
    if (!current || current.status !== 'active' || current.scheduleType !== 'once' || current.triggerAt !== task.triggerAt) {
      this.logger.info(`Once task ${task.id} schedule no longer matches, stopping retry chain`);
      return;
    }
    if (retriesLeft <= 0) {
      await this.finishOnceRetries(current, lastError);
      return;
    }

    // 重跑守卫（once 首发进链 + 递归入口）：上一笔有离线/结果未确认证据 →
    // 不自动重跑，直接 finishOnceRetries 保留 error+通知（拍板③ once 离线不删除）。
    if (await this.finishOnceIfGuardBlocks(task, current, previousExecutionId)) return;

    // 失败上下文盒子随本笔重试走——catch 段前驱身份不依赖 error 形态
    const failure: TriggerFailureContext = { executionEstablished: false };
    try {
      // once 任务重试时跳过 handleExecutionFailure 的 consecutiveFailures 追踪，
      // 让 triggerOnceWithRetry 独立控制重试/error 语义。
      const { executionId } = await this.triggerTask(current, { skipConsecutiveFailureTracking: true, failureContext: failure });
      // 重试成功删除同样过正向证明守卫（按本次 executionId 判定）
      // 清理失败≠执行失败——删除抛错只 log，不递归重试
      await this.deleteOnceIfProvenSuccess(current, 'retry-success', executionId).catch(err => {
        this.logger.error(`Once task ${task.id} delete failed after retry success (no retry)`, err as Error);
      });
    } catch (error) {
      if (error instanceof TargetMachineOfflineError) {
        // 绑定机离线/结果不可证——绕过重试链：保留 error+通知（拍板③），不自动重跑
        this.logger.warn(`Once task ${task.id} halted by offline guard`, { reason: error.reason });
        await this.finishOnceRetries(task, error);
        return;
      }
      if (error instanceof WatchdogAbandonedError) {
        this.logger.info(`Once task ${task.id} wait abandoned (${retriesLeft - 1} retries left)`, { reason: error.message });
      } else {
        this.logger.error(`Once task ${task.id} retry failed (${retriesLeft - 1} left)`, error as Error);
      }
      // 本笔失败身份由触发层结构化盒子给出——递归继续锚定它
      await this.continueOnceRetryChain(task, retriesLeft - 1, error, failure);
    }
  }

  /** 前驱身份解析（三分流）：确知未发起 → undefined（守卫查最新 finished 合法——
   *  本笔从未建立，最新 finished 才是真正的上一笔）；已开始且身份在场 → 本笔 id；
   *  已开始但身份缺失 → 'unverifiable'（内部不变量破坏，调用方 fail-closed）。 */
  private static predecessorOf(failure: TriggerFailureContext): string | undefined | 'unverifiable' {
    if (!failure.executionEstablished) return undefined;
    return failure.executionId ?? 'unverifiable';
  }

  /** once 失败进重试链的公共入口：前驱身份三分流——「已开始但身份不可证」
   *  fail-closed（保留 error+通知，拍板③形态，不拿无关历史授权）；其余照常进守卫
   *  裁决的递归。 */
  private async continueOnceRetryChain(
    task: ScheduledTask,
    retriesLeft: number,
    error: unknown,
    failure: TriggerFailureContext,
  ): Promise<void> {
    const previousExecutionId = SchedulerService.predecessorOf(failure);
    if (previousExecutionId === 'unverifiable') {
      // 已开始但身份不可证 ≠ 未发起——fail-closed：禁止自动重跑
      this.logger.error(`Once task ${task.id} started but failure identity unverifiable, fail-closed (no auto rerun)`);
      await this.finishOnceRetries(task, new TargetMachineOfflineError(
        `任务「${task.name}」已开始执行但失败身份不可证，fail-closed 禁止自动重跑`,
        'evidence_unreadable',
      ));
      return;
    }
    await this.triggerOnceWithRetry(task, retriesLeft, error, previousExecutionId);
  }

  private async finishOnceRetries(task: ScheduledTask, lastError: unknown): Promise<void> {
    // 看门狗放弃并不证明上次没跑完；用既有暂停状态保留记录，也不承诺有下一时隙。
    const waitAbandoned = lastError instanceof WatchdogAbandonedError;
    const updated = await this.taskRepo.updateStatusForActiveOnceSlot(
      task.id, task.triggerAt, waitAbandoned ? 'disabled' : 'error', new Date().toISOString(),
    );
    if (!updated) {
      this.logger.info(`Once task ${task.id} schedule no longer matches, dropping old retry outcome`);
      return;
    }

    if (!waitAbandoned) {
      this.logger.error(`Once task ${task.id} exhausted all retries, marked as error`);
      await this.notifyTaskErrored(task.id, { attempts: ONCE_MAX_RETRIES + 1 }, 'once task exhausted all retries');
      return;
    }

    const body = `[定时任务结果未确认] 一次性任务「${task.name}」的最后一次尝试已停止等待。任务已暂停并保留执行记录，不会自动补跑。请先核对是否已完成，再决定是否重新安排。`;
    try {
      await this.publishTaskNotice(task, body);
    } catch (error) {
      this.logger.warn('Once task outcome notice failed (non-fatal)', {
        taskId: task.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 触发单个任务。
   * @param options.skipConsecutiveFailureTracking - once 任务重试时跳过 consecutiveFailures 追踪，
   *    由 triggerOnceWithRetry 独立控制重试/error 语义，避免两层机制冲突。 */
  // eslint-disable-next-line max-statements, complexity, max-lines-per-function -- restartBeforeInvoke + skipConsecutiveFailureTracking + PR4 function executor
  private async triggerTask(task: ScheduledTask, options?: { skipConsecutiveFailureTracking?: boolean; failureContext?: TriggerFailureContext }): Promise<{ executionId: string }> {
    const now = new Date().toISOString();
    // Why 默认 'failed'：任何路径抛错（resolveEffectiveBody/createExecution DB 错等）
    //   未显式置 status 时，记 'failed' 比 'completed' 误导更小。
    //   claim/healing null 才显式置 'skipped'，完整走完才置 'completed'。
    let status: 'completed' | 'failed' | 'skipped' = 'failed';
    // execution 阶段开始时间：只测量 sendMessage/invoke/complete/reset 耗时，
    //   不含 claim/resolve/createExecution 前置操作（更准确反映 agent 执行耗时）。
    let executionStartMs = 0;

    // claim 成功后、execution 行建立前的失败窗口标记。
    // Why：前置阶段（resolveEffectiveBody/createExecution）炸时 execution 行不存在，
    // 无法走 handleTaskExecutionFailure（它要 update execution 状态）——此前这段
    // 失败完全静默（外层 try 无 catch，异常直抛调用方只 logger.error），2026-09-14
    // 生产现场 4 任务 catch-up 连炸零痕迹（搭档体感「对话几天没跑」但无告警）。
    // 修复：窗口内炸点落 healing event 后 rethrow，self-healing 分析至少能现形。
    // Why 不计入 consecutiveFailures：前置炸点未产生 execution，失败计数器挂在
    // execution 生命周期上；且 已修 FK 主因，此处是兑底可见性不是重试治理。
    let executionEstablished = false;
    // quota-exhausted 降级重试预算（每次触发 1 次，函数内可变状态）
    let quotaFallbackAttempts = 0;

    // executionId 提前生成——动态 skip / claim 被拒也要落 skipped execution 行。
    // Why：9/18–9/29 生产现场 regression-verify 每天 11:00 触发→resolveEffectiveBody 返 null
    //   （上游无断言段 issue / gh 故障）→ skip 不落 execution、不刷 last_triggered_at
    // → last_triggered_at 永远 NULL → 调度对账误报「错过触发窗口」5+ 条，
    //   prompt-discipline skipped-24h-ratio 指标全盲——「任务死了」与「没事干」不可区分。
    //   修复：任何 skip 路径都落 skipped execution 行（含触发时间与跳过原因），并刷新
    //   last_triggered_at（reconcile 的 reference 点），把静默空转变成可见的 skipped 记录。
    // Why 不移回 createExecution 之后：executionId 只是 UUID，提前生成无副作用；
    //   execution 行建立仍只在 skip/claim 成功后（下方 createExecution 调用点不变）。
    const executionId = crypto.randomUUID();

    try {
      // 根修之一：resolveEffectiveBody 先于 claim——动态跳过（如 self-healing-analysis
      // 无 open events）不再消耗 claim。9/6 现场：skip 吞掉 claim 但不建 execution、不更新
      // lastTriggeredAt 之外的任何记录 → Polling 下个 tick 看 expected 已过 + lastTriggeredAt
      // 已新 → 不重算 expected → 永不补触发，任务静默饿死（详见特性文档）。
      const effectiveBody = await this.resolveEffectiveBody(task);
      if (effectiveBody === null) {
        // claim 占位（刷 last_triggered_at，让 reconcile 知道本轮已跑过）。
        //   占位被拒（如 running execution 冲突）也照常落 skipped 行——记录本轮触发事实。
        //   例外：对话不存在/非 active → 任务已被 disable（conversationDisabledInClaim 置位），
        //   skip 落账无意义（任务已停），不落行（与「对话校验」测试锁定的排除语义一致）。
        const isRegression = task.body.includes('[regression-verify]');
        const skipReason = isRegression
          ? this.lastRegressionSkipReason ?? 'dynamic skip: no pending items'
          : 'dynamic skip: effective body resolved to null (no pending items)';
        await this.claimAndValidateTask(task, now).catch(() => { /* 占位失败不阻塞 skip 落账 */ });
        // 旗标消费后立即复位（不依赖外层 catch——本路径提前 return，复位点不可达）
        const conversationDisabled = this.conversationDisabledInClaim;
        this.conversationDisabledInClaim = false;
        if (!conversationDisabled) {
          // claim 被拒（如 running execution 前置拦截）时 last_triggered_at
          //   未刷新——显式幂等补刷，让 reconcile 知道本轮已跑过（与外层 catch 同型兜底）。
          await this.taskRepo.claimTask(task.id, now, now).catch(() => { /* 幂等兜底 */ });
          status = 'skipped';
          await this.createExecution(executionId, task.id, now);
          executionEstablished = true;
          await this.handleExecutionSkipped(executionId, new Error(skipReason));
          // ②：regression-verify 专属心跳——「活着但没活干」可见（写入即 resolved 先例）。
          if (isRegression) {
            await buildRegressionVerifyHeartbeat(task, this.healingRepo, this.lastRegressionSkipReason === 'gh-cli-failure' ? 'gh-cli-failure' : 'no-due-assertions');
          }
        }
        this.lastRegressionSkipReason = undefined; // 消费后清除，防串任务污染
        this.logger.info(`Task ${task.id} skipped before claim (dynamic skip)`, { taskId: task.id });
        return { executionId };
      }

      await this.claimAndValidateTask(task, now).catch(err => {
        status = 'skipped';
        throw err;
      });

      // PR4: function executor 分支——纯代码执行，无 LLM 会话
      if (task.executorType === 'function') {
        await this.createExecution(executionId, task.id, now);
        executionEstablished = true;
        if (!this.functionRegistry) {
          throw new DomainError('Function registry not injected', 'validation');
        }
        if (!task.functionName) {
          throw new DomainError('functionName is required for executorType=function', 'validation');
        }

        executionStartMs = this.now();
        try {
          // 解析 body 中的参数（JSON 格式）
          let params: Record<string, unknown> = {};
          try {
            params = JSON.parse(task.body);
          } catch {
            this.logger.warn('Failed to parse task body as JSON, using empty params', { taskId: task.id });
          }

          // 执行函数
          const result = await this.functionRegistry.execute(task.functionName, params);

          // Why 不走 completeExecution：function executor 无 LLM 会话、不产生消息和 turn。
          // completeExecution 会写入 messageId=''（空串非 NULL，SQLite FK 不豁免——messages 表
          // 无 id=''，FOREIGN KEY constraint failed）并关联 getActiveTurn 的无关 turn。
          // 直接落 completed，messageId 留 NULL（FK 豁免，语义正确：无消息可关联）。
          await this.taskRepo.settleExecution(executionId, {
            status: 'completed',
            completedAt: new Date().toISOString(),
            settledAt: new Date().toISOString(),
          });
          try {
            await this.taskRepo.resetConsecutiveFailures(task.id, now);
          } catch (resetErr) {
            this.logger.warn('resetConsecutiveFailures failed (non-fatal)', {
              taskId: task.id,
              error: resetErr instanceof Error ? resetErr.message : String(resetErr),
            });
          }
          status = 'completed';
          this.logger.info('Function executor completed', { taskId: task.id, functionName: task.functionName, result });
          return { executionId };
        } catch (error) {
          await this.handleTaskExecutionFailure(executionId, task.id, error, options?.skipConsecutiveFailureTracking);
          throw error;
        }
      }

      // agent 任务在建立 running 行之前解析/忙判：入列路径只直插 completed，避免同 ID 双插。
      const resolution = await resolveExecutorOtter(task, { convRepo: this.convRepo, otterRepo: this.otterRepo });
      if (!resolution.otter) {
        status = 'skipped';
        await this.createExecution(executionId, task.id, now);
        executionEstablished = true;
        await this.handleExecutionSkipped(executionId, new Error('no-such-role-in-roster'));
        await this.degradeRosterMissToPending(task, now);
        return { executionId };
      }
      const executorOtterId = resolution.otter.id;
      const busy = await this.isExecutorBusy(task, executorOtterId, executionId);

      if (task.scheduleType === 'once' && busy) {
        // once 行在 triggerTask 正常返回后删除，不能入 pending（FK 会悬空）；有声删除保留可见性。
        status = 'skipped';
        await this.createExecution(executionId, task.id, now);
        executionEstablished = true;
        await this.handleExecutionSkipped(executionId, new Error('once task skipped: executor otter is busy'));
        await this.notifyOnceSkipUnavailable(task, `执行獭「${task.executorRole}」正忙`);
        return { executionId };
      }

      if (task.scheduleType !== 'once' && busy) {
        // 同槽位 running/真直发 completed 已覆盖本轮，failed/skipped 不抑制（pending 兜失败重试）。
        // 抑制型 completed（message_id=NULL，忙判自身的账面落款）不算覆盖——
        // 否则「A 滞留翻篇 + B 抑制型在场 + C 遇忙」的现场会三行全空载体（failed + 两笔
        // NULL-completed，无 running 无 pending），11-13 事故形态复发；连续遇忙由
        // 部分唯一索引去重防 pending 爆炸（同任务仅一条在队）。
        const covered = this.pendingItemRepo
          ? (await this.pendingItemRepo.hasExecutionInSlot(task.id, now, ['running'], executionId))
            || (await this.hasDirectCompletionInSlotSafe(task.id, now))
          : false;
        if (!covered && this.pendingItemRepo) {
          await this.pendingItemRepo.enqueue({
            id: crypto.randomUUID(),
            taskId: task.id,
            conversationId: task.conversationId,
            role: task.executorRole,
            triggeredAt: now,
            status: 'pending',
            consumedAt: null,
            resolution: null,
            resolutionReason: null,
          });
        }
        await this.createCompletedExecution(executionId, task.id, now);
        executionEstablished = true;
        status = 'completed';
        this.logger.info('Task trigger recorded in pending list (executor busy)', {
          taskId: task.id, executionId, executorOtterId, suppressedDuplicate: covered,
        });
        return { executionId };
      }

      await this.createExecution(executionId, task.id, now, task.targetMachineId);
      executionEstablished = true;

      // 仅确认执行獭空闲后才允许触发前重启，避免焚毁在途上下文。
      if (task.restartBeforeInvoke) {
        if (!this.manageSession) {
          this.logger.warn('restartBeforeInvoke skipped: manageSession not injected', { taskId: task.id, otterId: executorOtterId });
        } else {
          try {
            await this.manageSession.restartSession(executorOtterId,
              `定时任务「${task.name}」触发前自动重启，保持干净上下文`);
            this.logger.info('Pre-trigger restart completed', { taskId: task.id, otterId: executorOtterId });
          } catch (err) {
            // Why 降级：重启失败不阻塞任务执行，记日志即可
            this.logger.error('Pre-trigger restart failed, continuing with task', err as Error, { taskId: task.id, otterId: executorOtterId });
          }
        }
      }

      executionStartMs = this.now();
      const evidenceHandle = this.createEvidenceHandle(task, executionId);
      try {
        const anchor = await this.createSystemSignalEntry(task, effectiveBody, executorOtterId);
        await this.attachExecutionAnchor(executionId, anchor.id);
        // 换轨路径（signalRouter fire-and-forget）：句柄按锚点登记，路由器投影时取回
        if (this.signalRouter) this.evidenceRegistry.set(anchor.id, evidenceHandle);
        try {
          // Why 传入锚点 entry id：链看门狗用它探测链活性，记账校验用它圈定执行窗口
          await this.invokeAgentWithTimeout(task, effectiveBody, anchor.id, executorOtterId, evidenceHandle);
        } finally {
          this.evidenceRegistry.delete(anchor.id);
        }
        // invoke 正常 resolve 不代表 agent 成功——orchestrator 的 failTerminal/abortTerminal
        // 将 invoke 置 failed 后正常返回 TurnResult，链引擎 allSettled 消化 rejection，
        // 锁超时/agent 异常无法经由 reject 传递到 scheduler 层。
        // 以最终 invoke 状态为唯一事实源：锚点后出现 failed 的 otter 产出 → 抛错走 failure 记账，
        // 不再盲目记 completed。
        await this.assertNoFailedInvokes(task.conversationId, anchor.id);
        await this.completeExecution(executionId, task.conversationId, anchor.id, evidenceHandle);
        // resetConsecutiveFailures 在 completeExecution 之后执行，
        // 如果抛 DB 错不应覆写已 completed 的 execution record。
        // 吞掉错误，记录 warning 而不 throw。
        try {
          await this.taskRepo.resetConsecutiveFailures(task.id, now);
        } catch (resetErr) {
          this.logger.warn('resetConsecutiveFailures failed (non-fatal)', {
            taskId: task.id,
            error: resetErr instanceof Error ? resetErr.message : String(resetErr),
          });
        }
        status = 'completed';
        return { executionId };
      } catch (error) {
        // quota-exhausted 终态降级——执行獭模型配额耗尽时 restart 换 fallback 模型重试一次。
        // 判据用 matchRateLimitError 同族正则（orchestrator 侧 429 整改单一真相源），
        // exhausted=true 才降级（瞬时限流可能自愈，换模型是过激反应）。
        const quotaFallback = await this.tryQuotaExhaustedFallback(task, error, quotaFallbackAttempts);
        if (quotaFallback.retried) {
          quotaFallbackAttempts++;
          this.logger.warn('Quota-exhausted fallback: retrying with new model', {
            taskId: task.id,
            fallbackModel: quotaFallback.fallbackModel,
          });
          try {
            // 重跑守卫（配额 fallback 入口）：同笔 execution 重跑前先验——
            // 闸已拒/结果未知的执行可能已产生效果，禁止自动重跑
            await this.assertAutoRerunAllowed(task, executionId);
            await this.retryInvokeAfterQuotaFallback(task, effectiveBody, executionId, now);
            status = 'completed';
            this.logger.info('Quota-exhausted fallback succeeded', { taskId: task.id, fallbackModel: quotaFallback.fallbackModel });
            return { executionId };
          } catch (retryError) {
            // 降级重试失败（含 fallback 模型同池耗尽）——走原失败路径，error 换为重试错误（更接近现场）
            this.logger.error('Quota-exhausted fallback retry failed', retryError as Error, { taskId: task.id });
            // fallback 重试同样可能被看门狗放弃——与主路径同账（skipped 不计熔断），
            // 否则放弃经由重试路径会重新耦合进 3 连败熔断（二阶伤害从后门回流）。
            status = await this.finishFallbackRetry(executionId, task.id, retryError, options?.skipConsecutiveFailureTracking);
            throw retryError;
          }
        }
        // session 锁冲突 = 并发冲突（目标会话被活跃方持有，如人工调查/并行任务），
        // 非任务本身失败——execution 记 skipped、不 increment consecutiveFailures、不触发 3 连败熔断。
        // 判据：锁超时错误从 agent 调用链抛出（非链路径 rethrow，或锁链路径经 assertNoFailedMessages
        // 从 failed 消息反推，两者 message 均含锁超时前缀）。
        // Why 仍 rethrow：调用方语义各异（once 重试/手动触发者感知），锁冲突不算触发成功。
        if (isSessionLockConflictError(error)) {
          status = 'skipped';
          await this.handleExecutionSkipped(executionId, error);
          throw error;
        }
        // 调度闸门拦截（用户 halt / 限流熔断）——与锁冲突同类的「环境冲突
        // 非任务失败」：execution 记 skipped、不 increment consecutiveFailures、不触发熔断；
        // 信号已由路由器保留在台账，恢复窗口由补扫消化。Why 仍 rethrow：手动触发者需感知。
        if (error instanceof DirectChainGatedError) {
          status = 'skipped';
          await this.handleExecutionSkipped(executionId, error);
          throw error;
        }
        // 看门狗主动放弃（静默判死/超放弃窗口）=「停止等待」而非「任务失败」——
        // 与锁冲突/闸门拦截同族的「非任务失败」：记 skipped、不计 consecutiveFailures、
        // 不触发 3 连败熔断。Why 仍 rethrow：调用方需感知本轮没等到终态。
        if (error instanceof WatchdogAbandonedError) {
          status = 'skipped';
          await this.handleExecutionSkipped(executionId, error);
          throw error;
        }
        await this.handleTaskExecutionFailure(executionId, task.id, error, options?.skipConsecutiveFailureTracking);
        throw error;
      }
    } catch (error) {
      // 进 catch 第一件事——本次触发事实同步写进调用方的结构化盒子
      // （TriggerFailureContext），不再向抛出的 error 挂属性（非 Error 拒绝值挂不上；
      // 冻结 Error 赋值在严格模式下抛 TypeError 掩盖原错）。Why 在 catch 入口同步写：
      // 下方落账 handler 自身再炸（DB 级联故障）时盒子已反映 catch 入口真相——
      // 「已开始」不会因 handler 二炸被谎报成「未发起」转去历史猜测。
      // 确知未发起（executionEstablished=false）盒子只记 false——守卫走「最新 finished」
      // 判定合法（本笔从未建立）。claim 被拒补落 skipped 行属账面落款非「已开始执行」，
      // 不再像早先方案那样事后回填 id（两路守卫结论一致：skipped 行无证据均放行）。
      if (options?.failureContext) {
        options.failureContext.executionEstablished = executionEstablished;
        if (executionEstablished) options.failureContext.executionId = executionId;
      }
      // claim 成功后、execution 行建立前的前置炸点（见 executionEstablished 声明处注释）。
      // claim 被拒（status='skipped'）也要落 skipped execution 行（触发事实可见）。
      // resolveEffectiveBody 返 null 已在上方提前 return 并落账，此处只补 claim 被拒路径。
      // 例外：对话不存在/非 active → 任务被 disable，skip 落账无意义（任务已停），不落。
      if (!executionEstablished && status === 'skipped' && !this.conversationDisabledInClaim) {
        // claim 被拒时 claimTask 未必执行（如 running execution 检查在前置拦截），
        //   last_triggered_at 可能未刷新——显式补刷，让 reconcile 知道本轮已跑过。
        await this.taskRepo.claimTask(task.id, now, now).catch(() => { /* 已拒过，幂等兜底 */ });
        await this.createExecution(executionId, task.id, now);
        executionEstablished = true;
        await this.handleExecutionSkipped(executionId, error);
      }
      this.conversationDisabledInClaim = false; // 消费后清除，防串任务污染（含提前 return 路径——skip 分支内另有消费点，此处为兜底）
      // claim 被拒（status='skipped'）与 resolveEffectiveBody 返回 null 属正常跳过，
      // 不走前置 healing 分支（它们不抛错或已 return / 已落 skipped execution）。
      if (!executionEstablished && status !== 'skipped') {
        status = 'failed';
        await this.recordPreExecutionFailureHealing(task, error);
      }
      throw error;
    } finally {
      this.metrics?.recordTrigger(task.scheduleType, status);
      // executionStartMs=0 表示前置阶段就抛错，不计入 histogram（无可观测的执行耗时）
      if (executionStartMs > 0) {
        this.metrics?.observeExecutionDuration(task.scheduleType, this.now() - executionStartMs);
      }
    }
  }

  /** 超龄 unbound high 识别 + 提醒推送（不处置）。
   * （层3）原实现的 age-out 会把超龄 high 置 dismissed——
   * 判定为与设计意图相悖（high 不被时间静默/bind≠resolve层3 硬规则），收窄为：
   *  findAgedUnboundHigh 只读识别 → 推 alert-registry 引导 bind_issue 归口 → 事件保持
   *  open。resolver 解析前置保留（提醒通道仍是前置条件）；enqueueBatchAggregated 保留
   *  （A/B 判据语义仍成立，只是「先 dismiss 后提醒」改为「只提醒不 dismiss」）。 */
  private async notifyAgedHighEvents(): Promise<void> {
    if (!this.healingRepo) return;
    // 先解析提醒目的地：不可达（healing 主对话未就绪等）则本轮跳过（只读识别无副作用，
    // 无需再防「已 dismissed 但提醒没送出」——该风险随 dismiss 一并移除）
    const targetConversationId = await this.healingConversationIdResolver?.();
    if (!targetConversationId) {
      this.logger.warn('healing 提醒目的地不可达，跳过本轮 high 超龄提醒（事件保持 open 等下轮）');
      return;
    }
    const agedHigh = await this.healingRepo.findAgedUnboundHigh(2);
    if (agedHigh.length === 0) return;
    healingAlertRegistry.enqueueBatchAggregated(
      targetConversationId,
      agedHigh.map(e => ({
        eventId: e.id,
        conversationId: e.conversationId,
        otterId: e.otterId,
        errorType: e.errorType,
        description: `[high 超龄 48h 未归口，待 bind_issue] ${e.description}`,
        createdAt: e.createdAt,
      })),
    );
    this.logger.warn('healing unbound high 事件超龄 48h 未归口，已推送提醒（事件保持 open）', {
      count: agedHigh.length,
      ids: agedHigh.map(e => e.id),
      alertPushed: true,
    });
  }

  /** 解析任务实际触发的 body：含 [self-healing-analysis] 占位符时动态替换为 healing 分析 prompt。
   * 含 [regression-verify] 占位符时替换为验证断言回查 prompt。
   *  返回 null 表示跳过本次触发（无待处理项）。 */
  private async resolveEffectiveBody(task: ScheduledTask): Promise<string | null> {
    if (task.body.includes('[regression-verify]')) {
      const body = await buildRegressionVerifyBody();
      if (body === REGRESSION_GH_FAILED) {
        // gh 故障——记 warn（区别于「无到期断言」的正常跳过），本轮跳过但不静默
        this.logger.warn('Regression verify skipped: gh CLI failure (auth/network)——回归验证管道失效，需人工检查 gh 状态');
        this.lastRegressionSkipReason = 'gh-cli-failure'; // 供 skip 落账 + 心跳分类
        return null;
      }
      if (body === null) {
        this.logger.info('Regression verify skipped: no due assertions');
        this.lastRegressionSkipReason = 'no-due-assertions'; // 供 skip 落账 + 心跳分类
      }
      return body;
    }
    if (!this.healingRepo || !task.body.includes('[self-healing-analysis]')) {
      return task.body;
    }
    try {
      // autoStaleDismiss 排除 high（low/medium 可时间静默）不变；high 超龄走
      // 独立识别通道——findAgedUnboundHigh(2) 只读取回后推 healing-alert-registry，提醒
      // 大獭「该事件超龄 48h 未归口，请 bind_issue 跟进」，事件保持 open（不再 dismiss）。
      // 推送目的地固定 healing 主对话（定时任务对话结束后该对话仍是大獭在场的主通道）。
      await this.healingRepo.autoStaleDismiss(30);
      await this.notifyAgedHighEvents();
    } catch (err) {
      this.logger.warn('autoStaleDismiss failed, continuing with analysis', { error: err instanceof Error ? err.message : String(err) });
    }
    const body = await buildHealingAnalysisBody(this.healingRepo);
    if (body === null) {
      this.logger.info('Healing analysis skipped: no open events');
    }
    return body;
  }

  private async claimAndValidateTask(task: ScheduledTask, now: string): Promise<void> {
    // 检查是否存在未超时的 running execution，避免重复触发竞态
    // 同 task 存在 running execution → 拒绝 claim，记 skipped（非 failed）
    const stuckExecutions = await this.taskRepo.getRunningExecutions(task.id);
    // 僵尸判定阈值从 24h（MAX_CHAIN_TIMEOUT_MS）收紧到 2h（RUNNING_STUCK_THRESHOLD_MS）——
    //   轮询扫描（reapStaleRunningExecutions）每 5min 会在 2h 阈值机械清理滞留执行体，
    //   此处 2h 未清理即视为「扫描未及」的僵尸直接放行（阈值倒挂消除：防僵尸窗 ≤ 清理窗）。
    //   双轨执行（触发内 24h 看门狗 + 轮询 2h 清理）让「真卡住」与「假卡住」窗口相差 12 倍，
    //   挤占 skip 不再静默到次日。
    //   顺序：先即时清理超龄僵尸（reap 内部只对超阈值且无存活执行方的行动手），
    //   再判 2h 内活跃行——「该挡的挡住、僵尸不挡路」两个语义一次达成。
    await this.reapPreemptingExecutions(task, stuckExecutions);
    const hasRunning = stuckExecutions.some(exec =>
      exec.status === 'running' &&
      Date.now() - new Date(exec.triggeredAt).getTime() < RUNNING_STUCK_THRESHOLD_MS
    );
    if (hasRunning && task.executorType === 'function') {
      // function executor 无 pending 角色通道，保留互斥避免同一代码函数双跑。
      void this.recordPreemptionSkipHealing(task);
      throw new DomainError('Task already has a running execution, skipping this trigger', 'validation');
    }
    // agent 任务不再在 claim 阶段 skip：后续宽口径忙判将本轮转为 pending（入列即完成）。

    const claimed = await this.taskRepo.claimTask(task.id, now, now);
    if (!claimed) {
      throw new DomainError('Task already triggered recently', 'validation');
    }

    const conversation = await this.convRepo.getById(task.conversationId);
    if (!conversation || conversation.status !== 'active') {
      this.conversationDisabledInClaim = true; // 告知 catch 块本任务已 disable，skip 落账无意义
      await this.taskRepo.updateStatus(task.id, 'disabled', now);
      throw new DomainError('Conversation is not active', 'validation');
    }
  }

  /** 挤占触发点即时清理（claimAndValidateTask 抽取）。
   *  与轮询扫描同判据 + 一道额外保险：已被 halt 打标的执行方直接判死（halt=已发停手令，
   *  isRunning 残留的 streaming session 只是未收尾的尸身）。
   *  用户停机/限流冻结场景 isRunning=true 且未 halt → 不动它（信号保留语义由补扫消化）。 */
  private async reapPreemptingExecutions(
    task: ScheduledTask,
    runningExecutions: ScheduledTaskExecution[],
  ): Promise<void> {
    const cutoff = Date.now() - RUNNING_STUCK_THRESHOLD_MS;
    for (const exec of runningExecutions) {
      if (new Date(exec.triggeredAt).getTime() > cutoff) continue;
      const targetOtter = await this.resolveExecutorOtterId(task);
      const halted = targetOtter ? haltRegistry.isHalted(targetOtter) : false;
      if (!halted && await this.isExecutionAlive(task, exec)) continue;
      // 账面翻篇 + healing，不 halt（同 reapStaleRunningExecutionsForTask 头注释——
      // halt 无活跃 invoke 消费=孤儿指令，会 block 本 reap 放行的新触发，治的病以新形态复发）。
      await this.taskRepo.mergeExecutionEvidence(exec.id, 'reconcile_stale', exec.attemptMachineId);
      await this.taskRepo.settleExecution(exec.id, {
        status: 'failed',
        completedAt: new Date().toISOString(),
        settledAt: new Date().toISOString(),
        errorMessage: `孤儿执行清理（挤占触发点）：running 滞留超 ${RUNNING_STUCK_THRESHOLD_MS / 3_600_000}h 且无存活执行方，即时释放`,
      });
      this.logger.warn('挤占触发点：孤儿 running 执行已即时释放', {
        taskId: task.id, executionId: exec.id, triggeredAt: exec.triggeredAt, targetOtter, halted,
      });
      // 挤占路径不 kindle——翻篇后本轮立即放行新触发（新执行即当轮载体）；
      // 此处入列会赶在新行建立前完成，同槽「直发中 + pending 可消费」双载体并发（消费链
      // 覆盖重查只认 completed，running 窗口拦不住补做）。若新执行再滞留，2h 轮询释放时补列。
      await this.recordReapHealing(task, exec.id);
    }
  }

  /** 在 invoke 前持久化锚点：进程崩溃留下的 running 才能在重启后按同一 invoke 证据对账。 */
  private async attachExecutionAnchor(executionId: string, messageId: string): Promise<void> {
    await this.taskRepo.updateExecutionStatus(executionId, { status: 'running', messageId });
  }

  private async createExecution(
    executionId: string,
    taskId: string,
    now: string,
    attemptMachineId: string | null = null,
  ): Promise<void> {
    await this.taskRepo.createExecution({
      id: executionId,
      taskId,
      triggeredAt: now,
      completedAt: null,
      status: 'running',
      errorMessage: null,
      messageId: null,
      attemptMachineId,
      failureReason: null,
      settledAt: null,
    });
  }

  /** 收尾批2：内部信号落 entries（system entry，yieldTargets 即目标）。
   *  原 createSystemMessage 写 messages（senderType='system'）已退役。
   *  广播 entry.system SSE（前端时间线居中系统条目实时可见；无 broadcaster 时静默降级）。
   *  scheduled_tasks.sender_id 保留原值不动——它是「任务归谁」的业务字段，不是信号发出者。 */
  private async createSystemSignalEntry(task: ScheduledTask, body: string | undefined, executorOtterId: string): Promise<{ id: string; body: string | null }> {
    const effectiveBody = body ?? task.body;
    const { entry } = await this.sendEntry.createSystemEntry({
      conversationId: task.conversationId,
      body: effectiveBody,
      yieldTargets: [executorOtterId],
      senderName: `scheduler:${task.name}`,
      // 服务端写入的可信根标记 + 触发快照冻结的绑定约束。
      // 调度器零机器决策——只把声明值冻进锚点 metadata；执行机决策全在闸（fail-closed）。
      // execution 行 attempt_machine_id 同源同值作佐证；删行不降级（可信根在 entry metadata）。
      metadata: {
        source: 'scheduler',
        ...(task.targetMachineId ? { requiredExecutionMachineIds: [task.targetMachineId] } : {}),
      },
    });
    // 广播（best-effort，不阻塞触发链）
    try {
      this.messageBroadcaster?.broadcastEvent(task.conversationId, {
        event: "entry.system",
        // 契约收口：字段名统一 sequenceNum（与 entry.user/entry.speak 一致）
        // senderName 随广播透出（scheduler:<任务名>）——前端据此把定时任务触发消息
        // 识别为可折叠长消息（默认收起一行，点开看全文）。历史接口（entry-controller DTO）本就透传，
        // 此处只补 SSE 实时链路，避免实时/刷新后渲染形态漂移。
        data: { entryId: entry.id, content: entry.body, sequenceNum: entry.sequenceNum, createdAt: entry.createdAt, senderName: entry.senderName },
      });
    } catch { /* 广播失败不影响触发 */ }
    return { id: entry.id, body: entry.body };
  }

  private async invokeAgentWithTimeout(
    task: ScheduledTask,
    body: string | undefined,
    anchorMessageId: string | undefined,
    executorOtterId: string,
    evidenceHandle?: ScheduledExecutionEvidenceHandle,
  ): Promise<void> {
    // 换轨（最优先分支）：注入路由器时投信号 → 路由器点火。
    // - 闸门生效：用户停机/限流熔断期间信号保留（skipped_halted/skipped_rate_limited），
    //   等用户显式恢复/窗口过后补扫点燃——不再绕过闸门（09-03 ihlt 同形态盲区封死）。
    // - 记账即销账：路由器点火即写 attempt（in_progress），与全系统唯一账本对齐；
    //   判据清零后本条 system 消息（带 tsp）本身就在路由器 pending 判据内，投信号后
    // 补扫也能兜底——双跑被幂等记账+阻尼挡住。
    // - 看门狗：静默窗判死会误杀「被闸门冻结等待恢复」的信号，改为执行级
    //   台账判活轮询（in_progress 即活），闸门冻结期不判死（闸门拦截在直投处抛
    //   DirectChainGatedError 记 skipped，不会进入等待循环）。
    // 回滚面：摘除 platforms.ts 的 signalRouter 注入即回直连链（降级基线不变）。
    if (this.signalRouter) {
      if (anchorMessageId) {
        // 直投通道（原点独占点火权）。Why 不用 routePendingSignals：
        // ① 整会话扫描会把任务锚点外的历史 pending 也点爁（触发面失控）；
        // ② 闸门拦截时静默保留信号会让本方法空转轮询到硬上限（执行假死一天）——
        //    直投被闸门拒时抛 DirectChainGatedError，调用方记 skipped（非 failed），
        //    信号保留在台账，恢复后由补扫/下次触发消化。
        // 补扫兜底：若路由器点火前进程崩溃，锚点消息无账，重启补扫按台账判据点燃（双跑被幂等记账+阻尼挡住）。
        await this.signalRouter.routeDirectSignal(task.conversationId, anchorMessageId, executorOtterId);
        await this.watchExecutionByLedger(task, anchorMessageId);
        return;
      }
      // 防御：无锚点/无目标（不应发生——createSystemMessage 必有 id，tsp 创建时必填）回退直连链路径
      this.logger.warn('scheduler 换轨路径缺少锚点或目标，回退直连链', { taskId: task.id, anchorMessageId: anchorMessageId ?? 'none' });
    }
    // Why: 有 dispatchChainEngine 时走链引擎续跑发言链（；起
    // 链引擎读行级 tsp，不再消费 turn 级 aggregatedTargets），
    // 否则降级为直接 invoke（兼容未注入的旧装配）。超时语义分路径：
    // - 链路径：静默容忍窗 + 硬上限。窗口内链无新消息才判死；有新消息即续期。
    // 任务级 timeoutMinutes 覆盖静默窗（默认 15 分钟）；硬上限 收口为
    //   max(2h, 2×静默窗)。判死/超上限 = 放弃等待（skipped 落账），非任务失败。
    //   链 settle 即返回，不与链竞速——短任务不被拖到静默窗满。
    // - 非链路径：单次 invoke 5 分钟一刀切（旧语义保留，无链可观测）。
    // 链引擎不按资源形状停止正常协作；这里只负责 scheduler 自身的等待超时，不代表链已终止。
    if (this.dispatchChainEngine) {
      const chainPromise = this.dispatchChainEngine.executeChain({
        conversationId: task.conversationId,
        userMessageContent: body ?? task.body,
        senderId: task.senderId,
        initialTargets: [executorOtterId],
        // 触发快照冻结的绑定约束（强制冷 invoke/热池旁路由闸保障）+ 证据句柄
        requiredExecutionMachineIds: task.targetMachineId ? [task.targetMachineId] : undefined,
        scheduledEvidence: evidenceHandle,
        // 定时任务 prompt 是 scheduler 合成文本（senderType='system'）——
        // 不进安全词扫描（案发源头：雷达 prompt 自带「停下，」被误扫）。此路径永不触发 L2 急停提醒。
        triggerSenderType: "system",
        // 定时任务链记账——trigger 为任务锚点消息（anchorMessageId
        // 由调用方注入；无锚时首 hop 不记账，仅 hop 2+ 按 yield 出处记，不阻断）
        triggerMessageId: anchorMessageId,
        invokeFn: async (params) => this.agentInvokePort.invokeConversation(params),
      });
      await this.watchChainWithActivity(task, anchorMessageId, chainPromise);
      return;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      // 直连兜底补游标推进——此前不传 batchMaxSeq → pushCursorOnStartup 永不触发，
      // 定时任务消息反复当未读重注入。点火前算一次本批未读最大 seq（含锚点消息自身）。
      // 降级：entryRepo 无 getUnreadEntries（旧装配/测试 mock 最小面）时不推进，行为与修复前持平。
      // 语义变化声明：invoke 启动成功（首事件到达）即推游标——若 invoke 中途失败，
      // 已消费的消息不再重注入（原口径：失败保持未读重注入）。取舍理由：启动成功=消息已进 LLM 上下文，
      // 中途失败重注入会重复消费；失败场景由 invoke 级重试/告警承接，不靠游标回退。
      const unread = this.entryRepo.getUnreadEntries
        ? await this.entryRepo.getUnreadEntries(task.conversationId, executorOtterId)
        : [];
      const batchMaxSeq = unread.length > 0 ? Math.max(...unread.map(e => e.sequenceNum)) : undefined;
      await Promise.race([
        this.agentInvokePort.invokeConversation({
          otterId: executorOtterId,
          conversationId: task.conversationId,
          userMessageContent: body ?? task.body,
          senderId: task.senderId,
          batchMaxSeq,
          // 直连/降级路径同等保约束（方案：不得降级丢约束）
          requiredExecutionMachineIds: task.targetMachineId ? [task.targetMachineId] : undefined,
          scheduledEvidence: evidenceHandle,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Agent invocation timeout')), SINGLE_INVOKE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 链活跃看门狗。与链 promise 竞速：链 settle（成功/失败）→ 透传返回/抛错；
   *  静默窗（silenceMs）到 → 探测锚点消息之后是否有新消息（任一状态都算链活跃）：
   *  - 有 → 链活跃，续期等待下一个静默窗口
   * - 无（含探测失败）→ 判死，抛 WatchdogAbandonedError（放弃≠失败）
   *  总时长恒受 resolveAbandonWindowMs(silenceMs) 放弃窗口约束，防真死循环占住调度器。
   *  Why 含探测失败判死：链消息流不可读（DB 故障等）时链产出无从验证，继续等待只会永远占位。 */
  /** 执行级台账判活看门狗（换轨路径专用）。
  /** 克制化：换轨执行看门狗——判活靠消息终态，放弃靠静默窗。
   *  与 watchChainWithActivity（静默窗判死）的本质区别：链路径握着 chainPromise 能等 settle；
   *  换轨后点火是路由器 fire-and-forget，无法握 promise——判活只能靠消息终态：
   *  - 锚点目标全部有终态消息 → 执行收工
   *  - 仍有产出（任一状态）→ 活着，续期
   *  - 静默窗零产出 → 放弃等待（原「保守等下一轮、24h 硬上限兜底」退役） */
  private async watchExecutionByLedger(task: ScheduledTask, anchorMessageId: string): Promise<void> {
    // 静默窗判死 + 放弃窗口收口（原「无产出保守等到 24h 硬上限」是 issue 根因签名：
    // 10-12 三条 execution 各等满 24h+12s 才落账）。放弃 ≠ 失败：超窗即停等，落 skipped。
    const silenceMs = this.resolveChainSilenceMs(task);
    const deadline = this.now() + resolveAbandonWindowMs(silenceMs);
    let lastProgressAt = this.now();
    while (this.now() < deadline) {
      await new Promise(r => setTimeout(r, LEDGER_WATCH_POLL_MS));
      // 从 dispatch_attempts 台账改为消息终态判定
      const settled = await this.isMessageSettled(task.conversationId, anchorMessageId);
      if (settled) return;
      // 静默窗：锚点后有新产出 = 链仍有进展（与 isChainStillActive「任一状态都算链
      // 活跃」同语义）；静默窗内零产出（含探测失败——判不出活按死处理，同「机械清理比
      // 等 24h 安全」的判断）→ 放弃等待。闸门冻结保留的信号由补扫点燃兜住，不靠本看门狗
      // 硬等（原 注释的「保守等」被搭档克制原则取代：漏一次可接受）。
      const progressed = await this.hasFreshOutputAfter(anchorMessageId, silenceMs);
      if (progressed) {
        lastProgressAt = this.now();
      } else if (this.now() - lastProgressAt >= silenceMs) {
        throw new WatchdogAbandonedError(
          `看门狗放弃：锚点后 ${Math.round(silenceMs / 60_000)} 分钟无新产出，停止等待（本轮结果未确认，不代表任务失败）`,
        );
      }
    }
    throw new WatchdogAbandonedError(
      `看门狗放弃：执行持续活跃超 ${resolveAbandonWindowMs(silenceMs) / 3_600_000} 小时未 settle，停止等待（防假死占位）`,
    );
  }

  /** 信号终态判定（批2 切 entries）——锚点目标是否全部有终态产出。
   *  新模型判据：锚点后每个目标獭的产出 = invoke_end entry（invokeId 关联）或 speak entry。
   *  invoke 终态真相源在 invokes 表，这里用「锚点后有该目标任一产出 entry」近似——
   *  精确终态由 watchExecutionByLedger 外层轮询兜底。 */
  private async isMessageSettled(conversationId: string, anchorMessageId: string): Promise<boolean> {
    try {
      const anchor = await this.entryRepo.getEntryById(anchorMessageId);
      if (!anchor) return true; // 信号不存在 = 无需等待
      const targets = (anchor.yieldTargets ?? []).filter(t => t !== "user");
      if (targets.length === 0) return true;

      // 检查锚点后是否有新 entry（任何类型都算链活跃）
      const after = await this.entryRepo.getEntriesAfter(anchorMessageId, targets.length + 1);
      if (!Array.isArray(after) || after.length === 0) return false; // 无产出 = 等待

      // 检查所有目标是否已有产出（speak entry = 该獭的发言产出锚）
      for (const targetId of targets) {
        const hasOutput = after.some(e => e.senderId === targetId);
        if (!hasOutput) return false; // 某个目标还没有产出
      }
      return true;
    } catch {
      return false; // 查询失败 = 保守等待
    }
  }

  /** 锚点后最近产出是否落在静默窗内（进展探测）。
   *  与 isChainStillActive「任一状态都算链活跃」同语义；查询失败按无进展处理（判不出活按死）。
   *  Why cutoff 用 Date.now()（墙钟）：entry.createdAt 是墙钟时间戳，比较必须墙钟对墙钟——
   *  this.now() 是单调钟（performance.now，进程启动起算，供看门狗窗口计时防墙钟跳变），
   *  两者零点不同不可混比，否则 cutoff 恒小于 createdAt、探测恒报「有进展」（W4 回归用例）。
   *  Why limit 200：取末条判 recency 需要窗口内条目序列，上限截爆量；getEntriesAfter 按
   *  sequence_num ASC 返回（sqlite-entry-repository 实现），末条=返回集内最新。截断时（锚点后
   *  >200 条）末条可能偏旧 → 保守判无进展 → 提前放弃——可漏原则下可接受（skipped 不计熔断）。
   *  isChainStillActive 的 limit=1 是存在性探测（任一条即算活跃），语义不同故不同值。 */
  private async hasFreshOutputAfter(anchorMessageId: string, silenceMs: number): Promise<boolean> {
    try {
      const after = await this.entryRepo.getEntriesAfter(anchorMessageId, 200);
      if (!Array.isArray(after) || after.length === 0) return false;
      const latest = after[after.length - 1]!;
      return new Date(latest.createdAt).getTime() > Date.now() - silenceMs;
    } catch {
      return false;
    }
  }

  private async watchChainWithActivity(
    task: ScheduledTask,
    anchorMessageId: string | undefined,
    chainPromise: Promise<unknown>,
  ): Promise<void> {
    // 链 settle 观察者：settle 后 chainSettled 有值，race 立即胜出
    let chainSettled: { ok: true; value: unknown } | { ok: false; error: unknown } | undefined;
    const settled = chainPromise.then(
      value => { chainSettled = { ok: true, value }; },
      error => { chainSettled = { ok: false, error }; },
    );

    if (!anchorMessageId) {
      // 防御：无锚点无法探测活性，退化为静默窗一刀切（不应发生——createSystemMessage 必有 id）
      await Promise.race([settled, new Promise(r => setTimeout(r, this.resolveChainSilenceMs(task)))]);
      if (this.settleOutcome(chainSettled)) return;
      throw new WatchdogAbandonedError('看门狗放弃：静默窗内链无新产出，停止等待（本轮结果未确认，不代表任务失败）');
    }

    const silenceMs = this.resolveChainSilenceMs(task);
    const deadline = Date.now() + resolveAbandonWindowMs(silenceMs);
    // 429 重试计数器——连续 429 超过 MAX_429_RETRIES 次即判死
    let consecutive429Count = 0;
    while (Date.now() < deadline) {
      // 检查链是否 settle（成功/失败）
      if (this.settleOutcome(chainSettled)) return;

      // 静默窗等待：链 settle 或静默窗到
      const winner = await this.waitForSilenceOrSettle(settled, silenceMs);
      if (winner === 'chain') {
        this.settleOutcome(chainSettled);
        return;
      }

      // 静默窗到：探测链活性（台账终态优先，回退消息存在性）
      const alive = await this.isChainAliveByLedger(anchorMessageId)
        ?? await this.isChainStillActive(anchorMessageId);
      if (!alive) {
        if (this.settleOutcome(chainSettled)) return;
        // 判死即放弃（放弃≠失败——教训：误杀被 3 连败熔断放大成静默停跑）
        throw new WatchdogAbandonedError('看门狗放弃：静默窗内锚点后无新产出，停止等待（本轮结果未确认，不代表任务失败）');
      }

      // 检测链是否卡在 429 重试循环
      consecutive429Count = await this.check429Retry(
        anchorMessageId, task.id, consecutive429Count,
      );
    }
    throw new WatchdogAbandonedError(
      `看门狗放弃：链持续活跃超 ${resolveAbandonWindowMs(silenceMs) / 3_600_000} 小时未 settle，停止等待（防假死占位）`,
    );
  }

  /** 等待静默窗或链 settle。提取为 helper 减少 watchChainWithActivity 语句数。 */
  private async waitForSilenceOrSettle(
    settled: Promise<void>,
    silenceMs: number,
  ): Promise<'chain' | 'silence'> {
    let timer: NodeJS.Timeout | undefined;
    const silence = new Promise<'silence'>(r => {
      timer = setTimeout(() => r('silence'), silenceMs);
    });
    const winner = await Promise.race([settled.then(() => 'chain' as const), silence]);
    if (timer) clearTimeout(timer);
    return winner;
  }

  /** 检测链是否卡在 429 重试循环。提取为 helper 减少 watchChainWithActivity 语句数。 */
  private async check429Retry(
    anchorMessageId: string,
    taskId: string,
    consecutive429Count: number,
  ): Promise<number> {
    if (await this.isChainStuckOn429(anchorMessageId)) {
      const newCount = consecutive429Count + 1;
      this.logger.warn(`Chain watchdog: 429 retry detected (${newCount}/${MAX_429_RETRIES})`, {
        taskId,
        anchorMessageId,
      });
      if (newCount >= MAX_429_RETRIES) {
        throw new Error(`Agent invocation timeout: chain stuck on 429 rate limit (${newCount} retries, quota exhausted)`);
      }
      return newCount;
    }
    return 0; // 非 429 活跃，重置计数器
  }

  /** 链 settle 结果透传：未 settle → false；settle 成功 → true（调用方正常返回）；
   *  settle 失败 → 原样上抛（走 execution failure 记账） */
  private settleOutcome(
    chainSettled: { ok: true; value: unknown } | { ok: false; error: unknown } | undefined,
  ): boolean {
    if (!chainSettled) return false;
    if (!chainSettled.ok) throw chainSettled.error;
    return true;
  }

  /** 链活性探测——锚点之后有任意新消息（任何状态）即活跃。
   *  探测失败（DB 异常）视为死亡：链产出无从验证，继续等待只会永远占位。 */
  /** 台账终态判活（看门狗）。
   *  @returns true=锚点 attempt 全终态（收工→alive=false 语义由调用方取反——注意本方法返回
   *           「链活跃与否」：true=有 in_progress 活跃；false=全终态收工；undefined=回退） */
  private async isChainAliveByLedger(anchorMessageId: string | undefined): Promise<boolean | undefined> {
    if (!anchorMessageId) return undefined;
    try {
      // 批2：entries 存在性判定（锚点后有产出 entry 即活）
      const after = await this.entryRepo.getEntriesAfter(anchorMessageId, 5);
      return Array.isArray(after) && after.length > 0;
    } catch {
      return undefined;
    }
  }

  private async isChainStillActive(anchorMessageId: string): Promise<boolean> {
    try {
      const entries = await this.entryRepo.getEntriesAfter(anchorMessageId, 1);
      return Array.isArray(entries) && entries.length > 0;
    } catch {
      return false;
    }
  }

  /** 检测链是否卡在 429 重试循环。
   *  429/rate_limit 类错误的特征：错误文本包含429/status_code/配额/limit 等关键词。
   *  链活跃但最近产出全是 429 重试 → 返回 true（应判死）；否则返回 false（真活跃）。
   * 批2 切 entries：判据 = 锚点后最近 entries 的 body（speak/invoke_end
   *  的错误文本均落在 body）；最近全部含 429 特征 → 卡死。 */
  private async isChainStuckOn429(anchorMessageId: string): Promise<boolean> {
    try {
      // 获取锚点后的最近几条 entry（DESC，最新在前）
      const entries = await this.entryRepo.getEntriesAfter(anchorMessageId, 3);
      if (!Array.isArray(entries) || entries.length === 0) return false;

      // 检查最近 entry 是否包含 429/rate_limit 特征（body 为空的居中条目不算卡 429）
      const rateLimitPatterns = [
        /429/i,
        /rate.?limit/i,
        /quota/i,
        /配额.{0,10}耗尽/i,
        /too many requests/i,
      ];

      const recent = entries.slice(-3);
      // 全部为空 body（无产出纯居中条目）不判 429；含文本且全部命中 429 特征 → 卡死
      const textual = recent.filter(e => (e.body ?? "").trim().length > 0);
      if (textual.length === 0) return false;
      return textual.every(e => {
        const content = e.body ?? "";
        return rateLimitPatterns.some(pattern => pattern.test(content));
      });
    } catch {
      return false;
    }
  }

  /** 任务级静默窗取值——timeoutMinutes 配置优先，缺省 15 分钟 */
  private resolveChainSilenceMs(task: ScheduledTask): number {
    return (task.timeoutMinutes ?? 15) * 60 * 1000;
  }

  /** 执行窗口记账校验（批2 切 entries）。
   *  锚点 entry 之后存在 failed 的 invoke（invoke_end entry 带 metadata.invokeStatus='failed'，
   *  或链路写入的失败 system entry）时抛错，将「agent 真失败但 execution 记 completed」
   *  的记账错位纠正为 failed。
   *  Why 局限于锚点之后：同一会话旧轮次的 failed（已熔断/已人工处理）不应牵连本次执行。 */
  private async assertNoFailedInvokes(conversationId: string, anchorMessageId: string): Promise<void> {
    // 防御：查询抛错/返回异常值不阻塞记账（校验失败视为通过，交给既有 failure 路径兜底）
    let after: Entry[] = [];
    try {
      after = await this.fetchEntriesAfterPaged(anchorMessageId);
    } catch { /* best-effort */ }
    const failed = after.find(e => {
      // invoke 终态真相源：invoke_end 的 metadata.invokeStatus
      if (e.entryType === "invoke_end" && e.metadata?.invokeStatus === "failed") return true;
      // 链路写入的失败 system entry（错误文本落入 body）
      if (e.entryType === "system" && (e.body ?? "").includes("失败")) return true;
      return false;
    });
    if (failed) {
      const preview = (failed.body ?? "").slice(0, 200);
      throw new Error(`Agent invocation failed: entry ${failed.id} indicates failure${preview ? ` (${preview})` : ""}`);
    }
  }

  /** 分页拉取锚点后全部 entries（批2：messages → entries）。
   *  单页 100 条上限会漏检深层失败（entry 量 >100 且 failed
   *  在 100 条之后时误记 completed）。getEntriesAfter 按 sequence_num 升序返回，
   *  以最后一条 entry id 为游标推进直到取空。 */
  private async fetchEntriesAfterPaged(anchorMessageId: string): Promise<Entry[]> {
    const out: Entry[] = [];
    let cursorId = anchorMessageId;
    const pageSize = 100;
    // 防御性硬上限 100 页（1 万条）：链受 24h 硬上限约束，单窗口 entry 量远低于此，超限属异常现场
    for (let page = 0; page < 100; page++) {
      const res = await this.entryRepo.getEntriesAfter(cursorId, pageSize);
      if (!Array.isArray(res) || res.length === 0) break;
      out.push(...res);
      const next = res[res.length - 1].id;
      if (next === cursorId) break; // 防御：游标未推进（异常数据），避免死循环
      cursorId = next;
    }
    return out;
  }

  /** messageId 为 null：function executor 无消息（PR4）；LLM executor 传 anchor 消息 id。
   * 防御空串——未来新增 executor 类型若传 ''，归 null 不炸 FK */
  private async completeExecution(
    executionId: string,
    conversationId: string,
    messageId: string | null,
    evidenceHandle?: ScheduledExecutionEvidenceHandle,
  ): Promise<void> {
    const now = new Date().toISOString();
    // 正向结算证明：status+settled_at 原子同写；成功写条件化——
    // 行内已有证据（闸拒绝/结果未知）时 completed 写被拒，降级 failed+settlement_unconfirmed。
    // 模型正常结束+invoke_end 不构成完成依据（总纲：原执行可能已产生效果就不认成功）。
    // 结算降级：先查句柄旗标——证据写失败被闸/waiter 吞掉时 DB 行无 reason（SQL 条件化放行），
    // 但旗标先置（record 先置后写）保证「写失败=结果不可证」在此同样拦下成功结算。
    if (evidenceHandle?.hasUnprovableEvidence) {
      await this.taskRepo.mergeExecutionEvidence(executionId, 'settlement_unconfirmed', null);
      await this.taskRepo.settleExecution(executionId, {
        status: 'failed',
        completedAt: now,
        settledAt: now,
        errorMessage: '结算窗内存在离线/结果未确认证据（含写失败保守判定），正向完成证明缺失（settlement_unconfirmed）',
        messageId: messageId || null,
      });
      throw new TargetMachineOfflineError(
        '正向完成证明缺失：执行期间已落离线/结果未确认证据（含证据写失败保守判定），按 settlement_unconfirmed 记失败',
        'settlement_unconfirmed',
      );
    }
    const settled = await this.taskRepo.settleExecution(executionId, {
      status: 'completed',
      completedAt: now,
      settledAt: now,
      messageId: messageId || null,
    });
    if (settled) return;
    await this.taskRepo.mergeExecutionEvidence(executionId, 'settlement_unconfirmed', null);
    await this.taskRepo.settleExecution(executionId, {
      status: 'failed',
      completedAt: now,
      settledAt: now,
      errorMessage: '结算窗内存在离线/结果未确认证据，正向完成证明缺失（settlement_unconfirmed）',
      messageId: messageId || null,
    });
    throw new TargetMachineOfflineError(
      '正向完成证明缺失：执行期间已落离线/结果未确认证据，按 settlement_unconfirmed 记失败',
      'settlement_unconfirmed',
    );
  }

  /** 锁冲突跳过记账——execution 记 skipped（非 failed），不 increment consecutiveFailures、
   *  不触发 3 连败熔断。errorMessage 留下锁冲突痕迹供面板/排查可见。 */
  /** fallback 重试失败的记账分道——看门狗放弃 → skipped（不计熔断），其余 → 失败记账。
   *  返回落账状态供调用方同步 status（拆 helper 另为控 max-depth）。 */
  private async finishFallbackRetry(
    executionId: string,
    taskId: string,
    retryError: unknown,
    skipConsecutiveFailureTracking?: boolean,
  ): Promise<'skipped' | 'failed'> {
    if (retryError instanceof WatchdogAbandonedError) {
      await this.handleExecutionSkipped(executionId, retryError);
      return 'skipped';
    }
    await this.handleTaskExecutionFailure(executionId, taskId, retryError, skipConsecutiveFailureTracking);
    return 'failed';
  }

  private async handleExecutionSkipped(executionId: string, error: unknown): Promise<void> {
    const errorMessage = error instanceof Error ? error.message : String(error);
    try {
      await this.taskRepo.updateExecutionStatus(executionId, {
        status: 'skipped',
        completedAt: new Date().toISOString(),
        errorMessage,
      });
    } catch (updateErr) {
      // 防御：记账失败不吞掉原始锁冲突错误（调用方语义更重要）
      this.logger.warn('updateExecutionStatus(skipped) failed for lock conflict (non-fatal)', {
        executionId,
        error: updateErr instanceof Error ? updateErr.message : String(updateErr),
      });
    }
  }

  private async handleExecutionFailure(executionId: string, taskId: string, error: unknown): Promise<void> {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const now = new Date().toISOString();

    await this.taskRepo.updateExecutionStatus(executionId, {
      status: 'failed',
      completedAt: now,
      errorMessage,
    });

    // 单次失败即落 healing 台账（此前仅 ≥3 次熔断停跑才落——9/2 健康检查单次失败
    // 未达 3 次阈值，台账零记录，根因悬置 6 天）。healing 是问题发现第一入口，
    // 单次失败也值得分析视野；定时任务按天/周低频触发，等 3 次可能要 3 天。
    // best-effort：落账失败不阻断失败处理主路径。
    await this.recordSingleFailureHealing(taskId, executionId, errorMessage, now);

    // 拍板②：离线/结果未确认不计连败——failure_reason 非空的失败归因在环境（目标机离线、
    // 结果不可证、对账收敛），不在任务本身，不得推进 3 连败熔断。
    const execution = await this.taskRepo.getExecutionById(executionId).catch(() => null);
    if (execution?.failureReason) {
      this.logger.info('失败归因环境（离线/未确认/对账），不计连败（拍板②）', {
        taskId, executionId, failureReason: execution.failureReason,
      });
      return;
    }

    const failures = await this.taskRepo.incrementConsecutiveFailures(taskId, now);
    if (failures >= 3) {
      await this.taskRepo.updateStatus(taskId, 'error', now);
      // error 不再静默——置 error 的同时在任务所属对话注入系统消息 + 写 healing event，
      // 消灭「3 次熔断停跑、用户看板偶遇才发现」的静默死亡。通知失败不阻塞状态变更本身。
      await this.notifyTaskErrored(taskId, { consecutiveFailures: failures }, errorMessage);
    }
  }

  /** 任务进入 error 状态的通知；一次性任务耗尽的是尝试次数，不一定都是失败。 */
  private async notifyTaskErrored(
    taskId: string,
    counts: { consecutiveFailures: number } | { attempts: number },
    errorMessage: string,
  ): Promise<void> {
    const task = await this.taskRepo.getById(taskId).catch(() => null);
    if (!task) {
      this.logger.warn('notifyTaskErrored: task not found, skipping notification', { taskId });
      return;
    }
    const now = new Date().toISOString();
    const onceRetriesExhausted = 'attempts' in counts;
    const body = onceRetriesExhausted
      ? `[定时任务错误] 一次性任务「${task.name}」已用尽 ${counts.attempts} 次尝试，任务已停跑。请核对各次执行记录，再决定是否重新安排。`
      : `[定时任务错误] 「${task.name}」连续 ${counts.consecutiveFailures} 次执行失败，已自动停跑（status=error）。最近错误：${errorMessage}。请检查任务配置或手动恢复（update status='active'）后重试。`;

    try {
      await this.publishTaskNotice(task, body);
    } catch (err) {
      this.logger.warn('notifyTaskErrored: system entry failed (non-fatal)', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // 2) healing event（errorType='performance'：调度健康问题，进入 self-healing 分析视野）
    if (this.healingRepo) {
      try {
        await this.healingRepo.create({
          id: crypto.randomUUID(),
          messageId: '',
          conversationId: task.conversationId,
          otterId: task.talkingStonePassedTo[0] ?? '',
          errorType: 'performance',
          severity: 'high',
          description: onceRetriesExhausted
            ? `一次性任务「${task.name}」用尽 ${counts.attempts} 次尝试后停跑`
            : `定时任务「${task.name}」连续 ${counts.consecutiveFailures} 次失败停跑`,
          suggestion: onceRetriesExhausted
            ? '按各次执行记录区分失败与结果未确认，再决定是否重新安排。'
            : `检查任务执行日志与错误「${errorMessage}」，修复后手动恢复 active`,
          context: { taskId, executionError: errorMessage, ...counts },
          status: 'open',
          resolution: null,
          createdAt: now,
          resolvedAt: null,
        });
      } catch (err) {
        this.logger.warn('notifyTaskErrored: healing event write failed (non-fatal)', {
          taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** 单次执行失败落 healing 台账（medium）。扩展：once 重试路径
   *  （skipConsecutiveFailureTracking 分支）同样调用——重试中间失败也值得台账可见。
   * errorMessage 截断 2000 字符防御（context JSON 无大小限制）。 */
  /** claim 成功后、execution 建立前的前置炸点落 healing（与 recordSingleFailureHealing
   *  同语义但不依赖 executionId——前置失败时 execution 行不存在）。best-effort：落账失败不阻断 rethrow。 */
  private async recordPreExecutionFailureHealing(task: ScheduledTask, error: unknown): Promise<void> {
    if (!this.healingRepo) return;
    try {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const truncated = errorMessage.length > 2000 ? errorMessage.slice(0, 2000) + '…[truncated]' : errorMessage;
      await this.healingRepo.create({
        id: crypto.randomUUID(),
        messageId: '',
        conversationId: task.conversationId,
        otterId: task.talkingStonePassedTo[0] ?? '',
        errorType: 'other',
        severity: 'medium',
        description: `定时任务「${task.name}」触发前置阶段失败（claim 后 execution 建立前，无 execution 行）`,
        suggestion: '检查 scheduled_task_executions 是否无行而 last_triggered_at 已更新；错误摘要见 context.triggerError',
        context: { taskId: task.id, stage: 'pre-execution', triggerError: truncated },
        status: 'open',
        resolution: null,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      });
    } catch (err) {
      this.logger.warn('recordPreExecutionFailureHealing: healing event write failed (non-fatal)', {
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async recordSingleFailureHealing(taskId: string, executionId: string, errorMessage: string, now: string): Promise<void> {
    if (!this.healingRepo) return;
    try {
      const task = await this.taskRepo.getById(taskId).catch(() => null);
      const truncated = errorMessage.length > 2000 ? errorMessage.slice(0, 2000) + '…[truncated]' : errorMessage;
      await this.healingRepo.create({
        id: crypto.randomUUID(),
        messageId: '',
        conversationId: task?.conversationId ?? '',
        otterId: task?.talkingStonePassedTo[0] ?? '',
        errorType: 'performance',
        severity: 'medium',
        description: `定时任务「${task?.name ?? taskId}」执行失败`,
        suggestion: `查看 execution ${executionId} 的 errorMessage 定位根因`,
        context: { taskId, executionId, executionError: truncated },
        status: 'open',
        resolution: null,
        createdAt: now,
        resolvedAt: null,
      });
    } catch (err) {
      this.logger.warn('recordSingleFailureHealing: healing event write failed (non-fatal)', {
        taskId, executionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 统一执行失败处理入口，根据 skipConsecutiveFailureTracking 选择路径。
   *  once 任务重试时只更新 execution record，不走 consecutiveFailures/status 标记，
   *  让 triggerOnceWithRetry 独立控制重试/error 语义。 */
  private async handleTaskExecutionFailure(
    executionId: string,
    taskId: string,
    error: unknown,
    skipConsecutiveFailureTracking?: boolean,
  ): Promise<void> {
    if (skipConsecutiveFailureTracking) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      try {
        await this.taskRepo.updateExecutionStatus(executionId, {
          status: 'failed',
          completedAt: new Date().toISOString(),
          errorMessage,
        });
      } catch (updateErr) {
        this.logger.warn('updateExecutionStatus failed in once-retry path (non-fatal)', {
          executionId,
          error: updateErr instanceof Error ? updateErr.message : String(updateErr),
        });
      }
      // once 重试中间失败同样落 healing 台账（与单次失败同语义）
      await this.recordSingleFailureHealing(taskId, executionId, errorMessage, new Date().toISOString());
    } else {
      await this.handleExecutionFailure(executionId, taskId, error);
    }
  }

  /** 降级 restart 后的重试 invoke 完整路径（提取为 helper 控制 executeTask 嵌套深度）。
   *  与主路径同语义：锚点 entry → invoke → 记账校验 → completeExecution → resetConsecutiveFailures。 */
  private async retryInvokeAfterQuotaFallback(
    task: ScheduledTask,
    effectiveBody: string,
    executionId: string,
    now: string,
  ): Promise<void> {
    const executorOtterId = await this.resolveExecutorOtterId(task);
    if (!executorOtterId) throw new DomainError('no-such-role-in-roster', 'validation');
    const retryHandle = this.createEvidenceHandle(task, executionId);
    const retryAnchor = await this.createSystemSignalEntry(task, effectiveBody, executorOtterId);
    await this.attachExecutionAnchor(executionId, retryAnchor.id);
    if (this.signalRouter) this.evidenceRegistry.set(retryAnchor.id, retryHandle);
    try {
      await this.invokeAgentWithTimeout(task, effectiveBody, retryAnchor.id, executorOtterId, retryHandle);
    } finally {
      this.evidenceRegistry.delete(retryAnchor.id);
    }
    await this.assertNoFailedInvokes(task.conversationId, retryAnchor.id);
    await this.completeExecution(executionId, task.conversationId, retryAnchor.id, retryHandle);
    try {
      await this.taskRepo.resetConsecutiveFailures(task.id, now);
    } catch (resetErr) {
      this.logger.warn('resetConsecutiveFailures failed (non-fatal)', {
        taskId: task.id,
        error: resetErr instanceof Error ? resetErr.message : String(resetErr),
      });
    }
  }

  /** 获取所有 active 任务（直接查询，避免 N+1） */
  private async getAllActiveTasks(): Promise<ScheduledTask[]> {
    return this.taskRepo.getAllActive();
  }

  /** quota-exhausted 终态降级——执行獭模型配额耗尽时，restart 换 fallback 模型。
   *  返回 { retried: true, fallbackModel } 表示已 restart 可重试；否则 retried=false 走原失败路径。
   *
   *  触发条件（全部满足才降级，任一不满足即跳过）：
   *  1. 错误文本命中 matchRateLimitError 且 exhausted=true（终态配额耗尽；瞬时限流可能自愈，换模型过激）
   *  2. 本次触发尚未用过降级预算（MAX_QUOTA_FALLBACK_RETRIES=1）
   *  3. manageSession + modelPool 已注入（缺一则 warn 降级路径整体跳过）
   *  4. 执行獭可确定（talkingStonePassedTo[0]）
   *  5. 存在可用 fallback 模型（≠ 当前默认模型；取 getModelInfos() 第一个非默认项——
   *     无偏好配置，机制预算最小化，验证断言只看「不团灭」不看「选最优」）
   *
   *  Why 只有 restartBeforeInvoke 任务也生效：本路径 restart 是「配额耗尽后换模型复活」，
   *  与任务配置的「触发前保持干净上下文」语义独立——两者可叠加（先 restartBeforeInvoke 重启，
   *  配额死了再 fallback restart），不冲突。 */
  private async tryQuotaExhaustedFallback(
    task: ScheduledTask,
    error: unknown,
    alreadyAttempted: number,
  ): Promise<{ retried: boolean; fallbackModel?: string }> {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const rateLimit = matchRateLimitError(errorMessage);
    if (!rateLimit?.exhausted) return { retried: false };
    if (alreadyAttempted >= MAX_QUOTA_FALLBACK_RETRIES) return { retried: false };
    if (!this.manageSession || !this.modelPool) {
      this.logger.warn('Quota-exhausted fallback skipped: manageSession/modelPool not injected', { taskId: task.id });
      return { retried: false };
    }
    const executorOtterId = await this.resolveExecutorOtterId(task);
    if (!executorOtterId) return { retried: false };

    const defaultAlias = this.modelPool.getDefaultAlias();
    const fallback = this.modelPool.getModelInfos().find(m => m.alias !== defaultAlias);
    if (!fallback) {
      this.logger.warn('Quota-exhausted fallback skipped: no alternative model in pool', { taskId: task.id, defaultAlias });
      return { retried: false };
    }

    try {
      await this.manageSession.restartSession(
        executorOtterId,
        `定时任务「${task.name}」模型配额耗尽（${defaultAlias}），自动降级重启为 ${fallback.alias}`,
        fallback.alias,
      );
      return { retried: true, fallbackModel: fallback.alias };
    } catch (restartErr) {
      // restart 失败不阻断原失败路径——记 error 后返回 retried=false
      this.logger.error('Quota-exhausted fallback restart failed', restartErr as Error, { taskId: task.id, otterId: executorOtterId });
      return { retried: false };
    }
  }
}

const MAX_PROMPT_LENGTH = 8000;

/** self-healing-analysis 模板路径（静态文案的 git 真相源，动态部分由 {{HEALING_DATA}} 占位符填充） */
export const HEALING_ANALYSIS_TEMPLATE_PATH = 'prompts/scheduled/self-healing-analysis.md';

/** 回退文案（模板缺失时用）。必须与模板静态部分保持一致——
 *  守卫测试 tests/usecases/scheduler/healing-analysis-template.test.ts 锁定同步，改任一处须同步另一处。 */
// ⚠️ 双源同步：本常量与 prompts/scheduled/self-healing-analysis.md 静态部分逐字节一致
// （守卫测试 tests/usecases/scheduler/healing-analysis-template.test.ts 机械校验）。
// 改任一侧必须同步另一侧——本次锚点剥除即因漏同步被守卫抓住。
export const HEALING_FALLBACK_PROMPT = `## Self-Healing 定期分析任务

{{HEALING_DATA}}

## 样本下钻

样本行格式：\`- [severity] 类型×计数｜事件id前8位｜msg=messageId前8位｜描述首段\`。同形事件（描述前 30 字相同）已归并，计数为族内总条数（含所示最新样本）。处置锚点用事件 id 前 8 位（manage_healing_events 接受短锚），按 messageId 查对应对话消息。建议（suggestion）不随行——详情经 manage_healing_events(action=query) 获取。

## 处置权检查（前置，口径协议）

**high severity 硬规则**：severity 为 high 的 open 事件**必须** bind_issue 归口到 GitHub issue（按 R2 写明案发现场与影响；方案仅在排查后给出，未经排查标假设），并保持 open 到修复合入后才能 resolve。不得直接 dismiss，也不得把「证据已写入 issue」当成已修复。确属误报时须先建 issue 说明误判理由，由搭档在 issue 内判断后再处置事件。

处置任何 open 事件前，先检查其是否已被其他任务处置过口径：
- 事件已通过 resolutionNotes 或绑定关系关联 daily-review issue → **不重复处置、不推翻**——首个消费它的任务（通常是 9:00 健康检查）拥有处置权；发现其处置存疑时，在对应 issue 评论说明，**不改事件状态**。**只在 issue body 找到事件证据不算已绑定、已完成处置**，仍须按本条下一款补齐后续动作
- **原子性兑底**：若事件仍 open、\`created_at\` 早于今日 09:00 且无 resolutionNotes，先查今日 daily-review issue body 是否含该事件的 messageId。命中说明 9:00 已写入证据但未完成后续动作：非 high 可由本任务代为 resolve（notes 引用 issue + 代处置说明）；**high 只补 bind，仍须等修复合入后 resolve**。无命中则按下方步骤正常处置
- 无关联 issue 的 open 事件 → 按下方步骤正常处置

请执行以下步骤：
1. 分析上述问题的根因，识别是否有重复/聚类模式
2. 对于你有能力直接修复的（术语、记忆类），提出具体建议
3. 对于需要修改 prompt 或代码的，生成清晰的修复描述
4. 与搭档讨论，达成共识后记录决策

## 工具使用感受反馈

error_type 为 \`tool_use_feedback\` 的事件是海獭主动报的工具痛点（description 以 \`[tool:工具名]\` 前缀标识）。处理规则：

- 按 \`[tool:<name>]\` 前缀聚合
- **独立判定**：不同 otter_id 的反馈视为独立；同一 otter 对同一工具的多条反馈取最新一条参与判定
- 同工具 **≥2 条独立反馈** → 自动建 GitHub issue（标签 tool-feedback），body 引用事件证据（messageId/description）；非 high 在 resolutionNotes 引用 issue 编号后 resolve，high 只补绑定并保持 open 到修复合入
- 单条/低质量反馈（如把任务失败归咎工具）→ 非 high 可 dismiss（resolutionNotes 写明驳回理由）或保留 open 等更多证据；high 不得直接 dismiss，按本节顶部硬规则处理`;

/** 读取模板文件，去掉 frontmatter。文件缺失时返回 null（调用方回退到内置文案）。 */
function loadHealingTemplate(): string | null {
  // Why: 模板路径基于代码位置解析，cwd 非项目根（systemd/容器）也能读到
  const path = resolve(getRepoRoot(), HEALING_ANALYSIS_TEMPLATE_PATH);
  try {
    const content = readFileSync(path, 'utf8');
    const fm = content.match(/^---\n([\s\S]*?)\n---\n/);
    return fm ? content.slice(fm[0].length) : content;
  } catch {
    return null;
  }
}

/** regression-verify 模板路径（静态文案的 git 真相源，动态部分由 {{REGRESSION_DATA}} 占位符填充） */
export const REGRESSION_VERIFY_TEMPLATE_PATH = 'prompts/scheduled/regression-verify.md';

/** 读取 regression-verify 模板文件，去掉 frontmatter。文件缺失时返回 null。 */
function loadRegressionVerifyTemplate(): string | null {
  const path = resolve(getRepoRoot(), REGRESSION_VERIFY_TEMPLATE_PATH);
  try {
    const content = readFileSync(path, 'utf8');
    const fm = content.match(/^---\n([\s\S]*?)\n---\n/);
    return fm ? content.slice(fm[0].length) : content;
  } catch {
    return null;
  }
}

/** 从 issue body 中提取「验证断言」段的到期日期（YYYY-MM-DD）。无断言段/无到期行 → null。 */
export function extractAssertionDueDate(body: string): string | null {
  const section = body.match(/##\s*验证断言([\s\S]*?)(\n##\s|$)/);
  if (!section) return null;
  const due = section[1].match(/到期[：:]\s*(\d{4}-\d{2}-\d{2})/);
  return due ? due[1] : null;
}

/** 构建 regression-verify 任务的动态 prompt。返回 null 表示无到期断言。
 *  扫描近 62 天 closed 的 daily-review issue（30 天到期 + 32 天余量），提取「验证断言」段到期日期，
 *  只留今天及以前到期的。
 *  失败路径区分：gh 执行失败 → 返回 'GH_FAILED' 哨兵（调用方记 warn 告警，
 *  与「真无到期断言」的静默 skip 区分开）；JSON 解析失败同样哨兵。 */
export const REGRESSION_GH_FAILED = 'GH_FAILED' as const;

interface RegressionIssueRow { number: number; title: string; body: string; closedAt: string }
type RegressionGhRunner = (command: string, args: string[], options: { maxBuffer: number }) => Promise<{ stdout: string }>;

async function defaultRegressionGhRunner(command: string, args: string[], options: { maxBuffer: number }): Promise<{ stdout: string }> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  return promisify(execFile)(command, args, options);
}

/** 调 gh 拉近 62 天 closed 的 daily-review issue。任何失败（auth/网络/未装/JSON 坏）→ null。 */
async function fetchClosedDailyReviewIssues(runGh: RegressionGhRunner): Promise<RegressionIssueRow[] | null> {
  const since = new Date(Date.now() - 62 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  try {
    const { stdout } = await runGh('gh', [
      'issue', 'list', '--state', 'closed', '--label', 'daily-review',
      '--search', `closed:>=${since}`, '--limit', '100',
      '--json', 'number,title,body,closedAt',
    ], { maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(stdout) as RegressionIssueRow[];
  } catch (err) {
    // eslint-disable-next-line no-console -- logger 在类实例上，此处是模块级函数；console.warn 与脚本输出风格一致
    console.warn('[regression-verify] gh fetch failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** 每个完整 marker 内绑定解析 issue + verdict；同 issue 以最后一个明确 verdict 为准。 */
function latestRegressionVerifyVerdict(comments: Array<{ body?: unknown }>, issueNumber: number): string | null {
  let latest: string | null = null;
  for (const comment of comments) {
    if (typeof comment.body !== 'string') continue;
    for (const match of comment.body.matchAll(/<!--\s*regression-verify:\s*([\s\S]*?)-->/g)) {
      const issue = match[1].match(/\bissue=(\d+)\b/);
      const verdict = match[1].match(/\bverdict=([a-z]+)\b/);
      if (Number(issue?.[1]) === issueNumber && verdict?.[1]) latest = verdict[1];
    }
  }
  return latest;
}

/** 同 issue 最新 verdict=pass 才排除；查询失败返回 null，调用方 fail-closed。 */
async function fetchRegressionVerifyResult(issueNumber: number, runGh: RegressionGhRunner): Promise<boolean | null> {
  try {
    const { stdout } = await runGh('gh', [
      'issue', 'view', String(issueNumber), '--json', 'comments',
    ], { maxBuffer: 16 * 1024 * 1024 });
    const parsed = JSON.parse(stdout) as { comments?: Array<{ body?: unknown }> };
    return latestRegressionVerifyVerdict(parsed.comments ?? [], issueNumber) === 'pass';
  } catch (err) {
    // eslint-disable-next-line no-console -- 模块级函数无类 logger；与 issue 列表失败路径一致
    console.warn(`[regression-verify] comments fetch failed for issue #${issueNumber}:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

export async function buildRegressionVerifyBody(runGh: RegressionGhRunner = defaultRegressionGhRunner): Promise<string | null | typeof REGRESSION_GH_FAILED> {
  const issues = await fetchClosedDailyReviewIssues(runGh);
  if (issues === null) return REGRESSION_GH_FAILED;

  const today = new Date().toISOString().slice(0, 10);
  const due = issues
    .map(i => ({ ...i, dueDate: extractAssertionDueDate(i.body ?? '') }))
    .filter((i): i is RegressionIssueRow & { dueDate: string } => i.dueDate !== null && i.dueDate <= today);

  if (due.length === 0) return null;

  // 顺序查询：到期项最多 100，不能无界并发启动 gh 子进程或触发 API 限流。
  const pending: Array<RegressionIssueRow & { dueDate: string }> = [];
  for (const issue of due) {
    const hasResult = await fetchRegressionVerifyResult(issue.number, runGh);
    if (hasResult === null) return REGRESSION_GH_FAILED;
    if (!hasResult) pending.push(issue);
  }
  if (pending.length === 0) return null;

  let dataSection = `以下是验证断言已到期且尚无回查判定的 closed daily-review issue（共 ${pending.length} 条，今天 ${today}；已排除已回查 ${due.length - pending.length} 条）：\n\n`;
  for (const i of pending) {
    dataSection += `- issue #${i.number}「${i.title}」（closed ${i.closedAt.slice(0, 10)}，断言到期 ${i.dueDate}）\n`;
  }
  dataSection += '\n逐条按下方步骤回查。\n';

  const template = loadRegressionVerifyTemplate();
  if (template?.includes('{{REGRESSION_DATA}}')) {
    return template.replace('{{REGRESSION_DATA}}', dataSection);
  }
  // 模板缺失时的最小回退（保证机制可用，静态文案的完整真相源在模板文件）
  return `## 验证断言回查任务\n\n${dataSection}\n\n逐条：gh issue view 读断言段 → 执行检查方式 → 判定 ✅/❌/⚠️ → 评论回写（含 <!-- regression-verify: ... --> 标记）；❌ 已关闭的重开并升级优先级。`;
}

/** regression-verify 心跳可见性——「活着但没活干」可查询。
 *  生产现场 9/18–9/29：任务每天 11:00 触发但每天跳过（无到期断言 / gh 故障），
 *  既不落 execution 也无任何心跳——与「死了」在指标上不可区分。
 *
 * 写入形态：**写入即 resolved**（心跳语义先例 circuit-break-support.ts:92-101——
 *  「探针是心跳不是问题」，落账只为管道自证，不进 open 池等待处置）。
 *  Why resolved 而非 open：open 事件会被次日 9:00 self-healing-analysis 的 findOpen(20)
 *  消费（废掉其「no open events」skip 机制）、污染 dismiss 率统计；心跳是状态记录，
 *  不是要处置的问题。
 *  去重：查近期（findAll('resolved', 100) 回看窗，实测约 12h 视 resolved 池流速）内同 taskId + 同 reason 的已落心跳，有则跳过。
 *  gh-cli-failure 与 no-due-assertions 独立计数不互压（前者是故障信号，后者是正常空转）。
 *  Why 放模块级：与 buildRegressionVerifyBody 同生命周期，不依赖类实例状态。 */
export async function buildRegressionVerifyHeartbeat(
  task: ScheduledTask,
  healingRepo: HealingEventRepository | undefined,
  reason: 'gh-cli-failure' | 'no-due-assertions',
): Promise<void> {
  if (!healingRepo) return;
  const now = new Date();
  const dedupWindowMs = 24 * 3600_000;
  try {
    // 查近期同 taskId + 同 reason 的心跳（resolved 状态，findOpen 查不到，用 findAll）
    const recentResolved = await healingRepo.findAll('resolved', 100);
    const hasRecent = recentResolved.some(e => {
      if (e.errorType !== 'other') return false;
      const ctx = e.context as Record<string, unknown> | null;
      if (ctx?.taskId !== task.id || ctx?.reason !== reason) return false;
      const at = typeof ctx?.heartbeatAt === 'string' ? new Date(ctx.heartbeatAt).getTime() : 0;
      return now.getTime() - at < dedupWindowMs;
    });
    if (hasRecent) return;
    const nowIso = now.toISOString();
    await healingRepo.create({
      id: crypto.randomUUID(),
      messageId: '',
      conversationId: task.conversationId,
      otterId: task.talkingStonePassedTo[0] ?? '',
      errorType: 'other',
      severity: 'low',
      description: `定时任务「${task.name}」回归验证心跳：本轮跳过（${reason === 'gh-cli-failure' ? 'gh CLI 故障' : '无到期断言'}）——任务活着但没活干，连续多日需排查上游断言覆盖`,
      suggestion: reason === 'gh-cli-failure'
        ? '检查 gh CLI 认证与网络状态'
        : '确认 daily-review issue 的验证断言段覆盖率；长期无到期断言考虑收窄 cron 频率',
      context: { taskId: task.id, reason, heartbeatAt: nowIso },
      status: 'resolved',
      resolution: {
        action: 'no_action',
        decidedBy: 'agent',
        decidedAt: nowIso,
        notes: '心跳写入即 resolved（健康探针同型）：心跳是状态记录不是要处置的问题，不进 open 池',
      },
      createdAt: nowIso,
      resolvedAt: nowIso,
    });
  } catch (err) {
    // best-effort：心跳落账失败不阻塞 skip 主路径
    // eslint-disable-next-line no-console -- 模块级函数无类实例 logger；console.warn 与既有 fetchClosedDailyReviewIssues 风格一致
    console.warn('[regression-verify] heartbeat write failed (non-fatal):', err instanceof Error ? err.message : String(err));
  }
}

/** 构建 healing 分析任务的动态 prompt。返回 null 表示无待处理事件。
 * 静态文案来自 prompts/scheduled/self-healing-analysis.md（git 化），
 *  文件缺失时回退到内置文案保证可用性。 */
/** 数据区线索化——样本行带锚点（id 短锚 + msg 前缀）、同形聚类带计数、
 *  描述截断保留差异信息、建议不随行（下钻获取）、总预算控制（2K 字符硬顶）。
 *  样本选取：findOpen 上限内的最新事件；同形归并仅作用于样本内（description
 *  前 30 字相同 = 同形族），非全库聚类——全库分布由 stats 行提供。 */
const HEALING_DATA_SECTION_BUDGET = 2000;
const HEALING_SAMPLE_DESC_LIMIT = 80;
const HEALING_CLUSTER_PREFIX_LEN = 30;

interface HealingClassCounts {
  environment: number;
  capability: number;
  feedback: number;
}

function buildHealingDataSection(
  stats: { open: number; resolved: number; dismissed: number; byType: Record<string, number>; bySeverity: Record<string, number> },
  openEvents: Array<{ id: string; messageId: string; errorType: string; severity: string; description: string; suggestion: string | null }>,
  byClass: HealingClassCounts & { envList: string; fbList: string },
): string {
  // header 序列化 top-N 截断：byType/bySeverity 是 JSON 全量序列化，
  // 错误类型理论上无上限——300 类时 header 就 6K+，预算硬顶整体失效且 MAX_PROMPT_LENGTH
  // 截断会吃掉后续静态段（含下钻指引）。top-8 + +N 溢出标记，保 header 可预测地有界。
  const topEntries = (obj: Record<string, number>, max = 8): Record<string, number> => {
    const keys = Object.keys(obj);
    if (keys.length <= max) return obj;
    const sortedKeys = keys.sort((a, b) => obj[b] - obj[a]).slice(0, max);
    const sorted: Record<string, number> = {};
    for (const k of sortedKeys) sorted[k] = obj[k];
    sorted[`+${keys.length - max} more`] = 0;
    return sorted;
  };
  const header = `当前系统健康概况：
- 待处理: ${stats.open} 个
- 已解决: ${stats.resolved} 个
- 已忽略: ${stats.dismissed} 个
- 按类型分布: ${JSON.stringify(topEntries(stats.byType))}
- 按严重程度分布: ${JSON.stringify(topEntries(stats.bySeverity))}
- 二维分账: 环境/系统失败 ${byClass.environment} 条 / 獭能力失败 ${byClass.capability} 条 / 主动反馈 ${byClass.feedback} 条（口径：${byClass.envList}=环境，${byClass.fbList}=反馈独立列，其余=能力）

待处理样本（最新 ${openEvents.length} 条，同形已归并；详情按 id 查 manage_healing_events）：

`;

  // 同形聚类：description 前 30 字相同 → 同族，保留最新一条 + 计数
  const clusters = new Map<string, { count: number; latest: (typeof openEvents)[number] }>();
  for (const e of openEvents) {
    const key = `${e.errorType}·${e.description.slice(0, HEALING_CLUSTER_PREFIX_LEN)}`;
    const c = clusters.get(key);
    if (c) c.count++;
    else clusters.set(key, { count: 1, latest: e });
  }

  const lines: string[] = [];
  for (const { count, latest } of clusters.values()) {
    const desc = latest.description.length > HEALING_SAMPLE_DESC_LIMIT
      ? latest.description.slice(0, HEALING_SAMPLE_DESC_LIMIT) + '…'
      : latest.description;
    const id = latest.id.slice(0, 8);
    const msg = latest.messageId.slice(0, 8);
    lines.push(`- [${latest.severity}] ${latest.errorType}${count > 1 ? `×${count}` : ''}｜${id}｜msg=${msg}｜${desc}`);
  }

  let section = header + lines.join('\n') + '\n';
  // 预算硬顶：超出时逐行丢弃（保最新——lines 按事件序已最新在前）并标注
  if (section.length > HEALING_DATA_SECTION_BUDGET) {
    const kept: string[] = [];
    let used = header.length;
    for (const line of lines) {
      if (used + line.length + 1 > HEALING_DATA_SECTION_BUDGET - 64) break; // 预留 64 字符给尾注（dropped 3 位数时尾注 61 字符）
      kept.push(line);
      used += line.length + 1;
    }
    const dropped = lines.length - kept.length;
    section = header + kept.join('\n') + `\n…（样本预算 ${HEALING_DATA_SECTION_BUDGET} 字符已满，${dropped} 条未展示——按类型分布行用 manage_healing_events 查全量）\n`;
  }
  return section;
}

async function buildHealingAnalysisBody(healingRepo: HealingEventRepository): Promise<string | null> {
  const stats = await healingRepo.getStats();
  const openEvents = await healingRepo.findOpen(20);

  if (openEvents.length === 0) {
    return null;
  }

  // 二维分账（环境/系统 vs 獭能力）——混排会让分析任务把工具故障误读成獭不行。
  // tool_use_feedback 返回 null 不入分账（主动反馈信号，独立计数）；口径文案从实体清单拼接防漂移
  const byClass = openEvents.reduce(
    (acc, e) => {
      const cls = classifyHealingErrorType(e.errorType);
      if (cls === null) acc.feedback++;
      else acc[cls]++;
      return acc;
    },
    { environment: 0, capability: 0, feedback: 0 },
  );
  const envList = HEALING_ENVIRONMENT_TYPES.join('/');
  const fbList = HEALING_FEEDBACK_TYPES.join('/');

  const dataSection = buildHealingDataSection(stats, openEvents, { environment: byClass.environment, capability: byClass.capability, feedback: byClass.feedback, envList, fbList });

  const template = loadHealingTemplate();
  let prompt: string;
  if (template?.includes('{{HEALING_DATA}}')) {
    prompt = template.replace('{{HEALING_DATA}}', dataSection);
  } else {
    // 回退：模板缺失或无占位符时用内置文案（与模板内容保持一致，守卫测试锁定同步）。
    //  Why 留痕：静默回退会让「模板丢了」无人知晓，git 化目标落空——warn 日志是最低成本的可观测性。
    // cwd 非项目根时模板会读不到，这条日志是定位线索。
    const path = resolve(getRepoRoot(), HEALING_ANALYSIS_TEMPLATE_PATH);
    // eslint-disable-next-line no-console -- logger 在类实例上，此处是模块级函数；console.warn 与脚本输出风格一致
    console.warn(`[healing-template] 模板缺失或无占位符（${path}），回退内置文案——若非预期请检查 cwd/部署路径`);
    prompt = HEALING_FALLBACK_PROMPT.replace('{{HEALING_DATA}}', dataSection);
  }

  if (prompt.length > MAX_PROMPT_LENGTH) {
    prompt = prompt.slice(0, MAX_PROMPT_LENGTH) + '\n\n... (内容过长已截断，请使用 manage_healing_events 工具查询更多)';
  }

  return prompt;
}
