/* eslint-disable max-lines -- 启动解耦新增 postListenInit 后 465 行（限 450），拆分另开 PR（Composition Root 集中装配是既有设计） */
/**
 * buildApp：可测试的系统装配入口（基于 bootstrap 模块）。
 * main.ts 是生产薄入口；bootstrap/* 是零件，本模块按序组装 + 提供测试接缝。
 * 全局副作用（配置/日志/auth/飞书/调度器/静态路由）均可经 options 注入或关闭。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type Database from "better-sqlite3";
import type { Hono } from "hono";

import { loadConfig, initConfig, resolveConfigPath, type AppConfig } from "@frameworks/config";
import { createServiceTokenVerifier, resolveServiceToken } from "@interface-adapters/http/auth/service-token";
import { getRepoRoot } from "@frameworks/repo-root";
import { createAgentSessionStore } from "@frameworks/agent/agent-session-store";
import { PinoLogger } from "@frameworks/logger";
import type { Logger } from "@usecases/ports/logger";
import type { ModelPool } from "@frameworks/llm/model-pool";
import type { Model, Api } from "@earendil-works/pi-ai";
import type { EmbeddingGateway } from "@usecases/memory/embedding-gateway";
import { readEmbeddingHealth } from "@usecases/memory/embedding-health";
import { auditMemoryVec } from "@frameworks/db/memory/memory-vec-hygiene";
import { createDurableUsageSource } from "@frameworks/agent/durable-health-usage-source";
import type { PiSessionFactory } from "@frameworks/agent/pi-session-factory";
import { HandoffWriteFence } from "@frameworks/agent/handoff-write-fence";
import { hasAcceptedHandoffWork, SqliteHandoffSignals } from "@frameworks/db/conversation/sqlite-handoff-signals";
import { KeyedHandoffRegistration } from "@frameworks/agent/keyed-handoff-registration";
import type { AgentInvoker } from "@interface-adapters/agent-runtime/agent-invoker";
import type { SchedulerService } from "@usecases/scheduler/scheduler-service";
import { SignalRouter } from "@usecases/conversation/signal-router";
import type { SignalRouterSessionFactory } from "@usecases/conversation/signal-router";
import { AttachmentInjectionService } from "@usecases/conversation/attachment-injection-service";
import { ResumeInterruptedService } from "@usecases/conversation/resume-interrupted-service";

import { listenNativeConnector, verifyMacPeer } from "@frameworks/execution/native-mcp-connector";
import { isolatedMcpOAuthDir, nativeMcpDeployment, trustedMacPixsoEnabled } from "@frameworks/agent/mcp-oauth-deployment";
import { NodeWorkspaceGateway } from "@frameworks/file-system/node-workspace-gateway";
import { ExecutionMachineRegistry } from "@usecases/execution/execution-machine-registry";
import { machinePoolSnapshot } from "@usecases/execution/execution-machine-pool";
import type { ExecutionMachine } from "@usecases/ports/execution-machine";
import { HubConnectorSupervisor } from "@frameworks/execution/hub-connector-supervisor";
import { parseHubConnectorMode } from "@frameworks/execution/hub-connector-mode";
import { SqliteConnectorRegistryRepository } from "@frameworks/db/execution/sqlite-connector-registry-repository";
import { ConnectorWsGateway } from "@frameworks/execution/connector-ws-gateway";
import { RemoteExecutionMachine } from "@frameworks/execution/remote-execution-machine";
import { SqliteRemoteActionRegistry } from "@frameworks/db/execution/sqlite-remote-action-registry";
import { ConnectorPairController } from "@interface-adapters/http/controllers/connector-pair-controller";
import { ConnectorOnboardingController, versionFromAppFileName } from "@interface-adapters/http/controllers/connector-onboarding-controller";
import { IssueConnectorPairingCode } from "@usecases/execution/issue-connector-pairing-code";
import { DEPRECATED_OWNER_PASSWORD_ENV, resolveOwnerPassword, verifyOwnerPassword } from "@interface-adapters/http/auth/owner-password";
import { createSessionSigner } from "@interface-adapters/http/auth/session-cookie";
import { AuthController } from "@interface-adapters/http/controllers/auth-controller";

import {
  syncApiKeyToAgentAuth, initDatabaseAndModels, initRepositoriesWithDb,
  postInitDatabase, postSyncMigrations, validateModelAliases, shutdownDatabase,
  verifyEmbeddingVersion,
} from "./bootstrap/database";
import { setupDelayedReconcile, createInvokeOrphanReconcileDuty } from "./bootstrap/invoke-reconcile";
import { createMemoryIndex, syncDocuments, createAndStartRetryWorker, createEntryProjectionWorker } from "./bootstrap/memory";
import { initUseCases } from "./bootstrap/usecases";
import { QueryOtterProfile } from "@usecases/otter/query-otter-profile";
import { RoutineRetirement } from "@usecases/otter/routine-retirement";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { SqliteStatsQuery } from "@frameworks/db/stats/sqlite-stats-query";
import { buildOtterToolClient, capSyncErrorDetails } from "./bootstrap/clients";
import {
  createAgentGateway, createDispatchChainEngine, initAgentAndScheduler,
  initPlatforms,
  hotStartWeixinAccount, ensureWeixinConfig,
} from "./bootstrap/platforms";
import { MessageBroadcaster } from "@usecases/im/message-broadcaster";
import { PartnerResolver } from "@usecases/im/partner-resolver";
import { setupFeishuScanChannels } from "./bootstrap/feishu-scan";
import { WeixinAccountStore } from "@frameworks/weixin/account-store";
import { WeixinLoginSessionManager } from "@frameworks/weixin/login-session-manager";
import type { WeixinPollingChannel } from "@frameworks/weixin/polling-channel";
import { initControllers } from "./bootstrap/controllers";
import { buildHttpApp } from "./bootstrap/server";
import { initMetricsRegistry } from "@frameworks/metrics/registry";
import { SchedulerMetrics } from "@frameworks/metrics/scheduler-metrics";
import { AgentMetrics } from "@frameworks/metrics/agent-metrics";
import type { Repositories, UseCases } from "./bootstrap/types";
import type DatabaseType from "better-sqlite3";
import type { Logger as LoggerType } from "@usecases/ports/logger";
import type { RhiScanWorker as RhiScanWorkerType } from "@usecases/health/rhi-scan-worker";
import { RhiScanWorker } from "@usecases/health/rhi-scan-worker";
import { SignalPipeline } from "@usecases/health/signal-pipeline";
import { SignalAgingWorker } from "@usecases/signal/signal-aging-worker";
import { RhiSignalAgingWorker } from "@usecases/health/rhi-signal-aging-worker";
import { PatrolWorker } from "@usecases/health/patrol-worker";
import { RsiScanService } from "@usecases/rsi/scan-service";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import { collectHealingEvents } from "@usecases/health/healing-collector";
import type { AgentSessionSource } from "@usecases/health/cost-output-collector";
import type { CreateSnapshotRow } from "@usecases/health/snapshot-rows";
import { readSkillBody, readSystemSections, listAllToolSummaries } from "@frameworks/agent/codex-sources";

async function stopEntryProjectionWorker(worker: ReturnType<typeof createEntryProjectionWorker> | null): Promise<void> {
  if (!worker) return;
  await worker.stop();
}

/** 创建 PinoLogger 实例（stdout + 文件持久化），logDir 不存在时创建 */
export function createLogger(logDir: string): PinoLogger {
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "otter-buddy.log");
  return new PinoLogger({
    level: process.env.LOG_LEVEL || "info",
    transport: {
      targets: [
        { target: "pino/file", level: process.env.LOG_LEVEL || "info", options: { destination: 1 } },
        { target: "pino/file", level: process.env.LOG_LEVEL || "info", options: { destination: logFile, mkdir: true } },
      ],
    },
  });
}
/** buildApp 的可选项：所有路径/副作用均可注入，测试用临时目录 + 关闭全局副作用 */
export interface BuildAppOptions {
  /**
   * 运行时配置对象（测试注入）。与 configPath 的关系：
   * - 都传：config 决定内存中的运行时配置（模型池/端口等）；configPath 决定配置文件读写落点
   *   （设置页保存默认模型时写回该文件）。测试必须从同一个文件派生 config，
   *   否则会出现「运行时对象与磁盘配置不一致」。
   * - 只传 config：读写落点回落仓库默认 config/config.yaml。
   * - 只传 configPath：从该文件读取。
   * - 都不传：读仓库默认 config/config.yaml。
   */
  config?: AppConfig;
  /** config.yaml 路径覆盖（读入来源 + 设置页写回目标；相对路径按启动 cwd 解析） */
  configPath?: string;
  /** Logger 注入；默认 createLogger(`${dataDir}/logs`) */
  logger?: Logger;
  /** 数据目录（logs/sessions 的父目录），默认 ./data */
  dataDir?: string;
  /** pi session 文件目录，默认 `${dataDir}/sessions` */
  sessionDir?: string;
  /** Otter 身份文案目录，默认 ./prompts/identity */
  identityPromptDir?: string;
  /** 文档同步根目录，默认 process.cwd() */
  rootDir?: string;
  /** 静态页面根目录；false = 不挂载静态路由（测试），默认 ./web/dist */
  staticRoot?: string | false;
  /** 同步 apiKey 到 ~/.pi/agent/auth.json（全局用户态副作用），默认 true；测试必须传 false */
  syncAuth?: boolean;
  /** 启动调度器，默认 true */
  startScheduler?: boolean;
  /** RHI 扫描 worker 启动开关（对齐 startScheduler 模式；测试/CI 可关） */
  startRhiWorker?: boolean;
  /** 重启自动恢复服务启动开关（对齐 startScheduler 模式；测试/CI 可关） */
  startResume?: boolean;
  /** Isolation only: enable new exact watermarks. False still drains previously accepted work. */
  enableExactWatermarkRecovery?: boolean;
  /** 启动窗口期孤儿 invoke 延迟 reconcile 开关（对齐 startRhiWorker 模式；测试/CI 可关） */
  enableDelayedReconcile?: boolean;
  /** 测试注入预构建模型（如 initFauxModels），跳过 initModels */
  models?: { model: Model<Api>; modelPool?: ModelPool };
}
/** buildApp 的返回：完整装配好的系统 + dispose 清理 */
export interface BuiltApp {
  app: Hono;
  db: Database.Database;
  config: AppConfig;
  logger: Logger;
  controllers: ReturnType<typeof initControllers>;
  usecases: UseCases;
  repos: Repositories;
  agentGateway: PiSessionFactory;
  agentInvoker: AgentInvoker;
  schedulerService: SchedulerService;
  /** 查询 lane（search_memory，延迟优先） */
  queryEmbedding: EmbeddingGateway;
  /** 实时写 lane（store-memory，fail-fast） */
  liveEmbedding: EmbeddingGateway;
  /** 回填 lane（retry worker，持续 progress） */
  backfillEmbedding: EmbeddingGateway;
  /** 既有调用方使用的实时写入口 */
  embeddingService: EmbeddingGateway;
  modelPool: ModelPool;
  /** embedding 重试 worker（vec 禁用时为 null）。getter 经 ref 读——worker 在 listen 后才创建 */
  get retryWorker(): { stopSync(): void; stop(): Promise<void> } | null;
  /** worker 的 ref 容器（getter 数据源，dispose 停表用） */
  retryWorkerRef: { current: { stopSync(): void; stop(): Promise<void> } | null };
  /** listen 成功后异步初始化（document sync + retry worker + 暗化迁移）。main.ts 在 listen 回调 fire-and-forget；失败不炸进程（内部已 catch 落日志） */
  postListenInit: () => Promise<void>;
  /** connector WSS 网关（main 传给 listen 挂 upgrade；dispose 关通道） */
  connectorGateway: ConnectorWsGateway;
  /** 执行机注册表（Registry 内存投影；能力测试以本机内联机器注入的接缝——只读引用，无副作用） */
  readonly executionMachines: ExecutionMachineRegistry;
  /** 停止调度器、释放 embedding worker、关闭 DB、flush 日志 + metric。幂等。 */
  dispose(): Promise<void>;
}
/** 装配 RhiScanWorker（依赖注入集中在此，app.ts 主体只调 start/stop） */
function createRhiScanWorker(deps: {
  db: DatabaseType.Database;
  repos: Repositories;
  embeddingService: EmbeddingGateway;
  logger: LoggerType;
  sessionDir: string;
}): RhiScanWorkerType {
  const pipeline = new SignalPipeline(deps.db, deps.repos.memoryWriter, deps.repos.memoryQueue, deps.embeddingService, deps.logger);

  // healing 事件源：open 状态全部取（behavior_defect 检测数据面）
  const healingSource = async () => collectHealingEvents(await deps.repos.healingEvent.findOpen(1000));
  // 指标快照落库端口（Fix A）：scanOnce 计算指标写 health_snapshots
  // 改从 Repositories DI 消费（healthSnapshot），不再直实例化
  const snapshotRepo = deps.repos.healthSnapshot;
  const snapshotSink = deps.db.transaction((snapshotDate: string, rows: CreateSnapshotRow[]) => {
    // Overview is independent: an unavailable transcript must not erase today's usable costs.
    for (const type of ["overview", "distribution", "health_index", "fix_interval", "memory_vec"]) {
      snapshotRepo.replaceForDate(snapshotDate, rows.filter(row => row.metricType === type), type);
    }
  });

  // 健康评分 输入：open 信号计数（PR1）。
  // 改从 Repositories DI 消费（rhiSignal，与 signalEvent 獭间语义池区分），不再直实例化
  const signalRepo = deps.repos.rhiSignal;
  // 成本/产出快照落库端口：同 repo 的 replaceForDate，独立 metric_type
  const costOutputSink = (snapshotDate: string, rows: Array<{ snapshotDate: string; metricType: string; metricKey: string; metricValue: number; metadata?: string }>, metricType?: string) =>
    snapshotRepo.replaceForDate(snapshotDate, rows.map(r => ({
      snapshotDate: r.snapshotDate,
      metricType: r.metricType,
      metricKey: r.metricKey,
      metricValue: r.metricValue,
      metadata: r.metadata,
    })), metricType);

  // session → otter 映射源：查询 agent_sessions + otters 表
  const agentSessionSource: AgentSessionSource = async () => {
    const rows = deps.db.prepare(`
      SELECT a.pi_session_id AS piSessionId, a.otter_id AS otterId,
             o.name AS otterName, o.type AS otterType
      FROM agent_sessions a
      JOIN otters o ON o.id = a.otter_id
    `).all() as Array<{ piSessionId: string; otterId: string; otterName: string; otterType: string }>;
    return rows;
  };

  // 日界换轨（UTC→Asia/Shanghai）+ provider 元数据入库——旧口径行一次性
  // 失效。幂等判据：仍存在 metadata 无 provider 字段的 cost_output per-model 行即旧口径；
  // 新口径行全带 provider（含 unknown 显式标记），清完后条件永假（零开销直查索引命中）。
  const costOutputInvalidateAll = () => {
    const stale = deps.db.prepare(`
      SELECT COUNT(*) AS c FROM health_snapshots
      WHERE metric_type = 'cost_output' AND metric_key = 'total_tokens'
        AND (metadata IS NULL OR JSON_EXTRACT(metadata, '$.provider') IS NULL)
    `).get() as { c: number };
    if (stale.c === 0) return;
    deps.db.exec("DELETE FROM health_snapshots WHERE metric_type = 'cost_output'");
    deps.logger.info("cost_output snapshots invalidated for Shanghai-date rekey + provider metadata", { staleRows: stale.c });
  };

  // RHI 扫描的 Git 工作目录绑定项目根（getRepoRoot——基于代码位置定位，
  // 与 process.cwd() 无关），不绑定 rootDir/隔离数据根。alpha 隔离实例以数据根为 cwd
  // 启动（非 Git 仓库），此前 repoPath 落到数据根导致 git log 报 `fatal: not a git repository`。
  // 会话目录则共享运行时的数据根，不从仓库目录或 cwd 猜测。
  return new RhiScanWorker(getRepoRoot(), pipeline, healingSource, deps.logger, {
    snapshotSink, signalRepo, costOutputSink, sessionsDir: deps.sessionDir, agentSessionSource, costOutputDb: deps.db,
    durableUsageSource: createDurableUsageSource(deps.sessionDir),
    costOutputInvalidateAll,
    memoryVecAudit: () => auditMemoryVec(deps.db),
  });
}
// eslint-disable-next-line max-lines-per-function, max-statements, complexity -- Composition Root 集中装配逻辑
export async function buildApp(options: BuildAppOptions = {}): Promise<BuiltApp> {
  // Why：部署枚举先于文件、数据库与监听等副作用解析，错误配置不能半启动后静默回退受管模式。
  const hubConnectorMode = parseHubConnectorMode(process.env.OTTER_HUB_CONNECTOR_MODE);
  const trustedLocalPixso = trustedMacPixsoEnabled();
  const mcpOAuthDir = isolatedMcpOAuthDir();
  const nativeMcp = mcpOAuthDir && process.platform === "darwin" ? nativeMcpDeployment(process.env) : undefined;
  const verifyPeer = nativeMcp ? verifyMacPeer(nativeMcp.executorUid) : undefined;
  const dataDir = options.dataDir ?? "./data";
  const sessionDir = options.sessionDir ?? (mcpOAuthDir && process.platform === "linux" ? "/data/sessions" : path.join(dataDir, "sessions"));
  const logger = options.logger ?? createLogger(path.join(dataDir, "logs"));

  /** initConfig 必须先于一切 init：PiSessionFactory 构造时捕获全局 config 单例的 circuitBreaker */
  /**
   * 运行时配置路径（解析为绝对路径）：读（loadConfig）与写（默认模型写回）必须同源。
   * Why：写回曾固定落仓库内 config/config.yaml，与 `--config` 外部路径脱节。
   */
  const resolvedConfigPath = resolveConfigPath(options.configPath);
  const config = options.config ?? loadConfig(logger, resolvedConfigPath);
  initConfig(config);

  // prompt 缓存长留存。pi-ai 的 anthropic-messages 适配器读
  // PI_CACHE_RETENTION 环境变量（getProviderEnvValue），值为 "long" 时 cache_control
  // 携带 ttl="1h"，缓存命中窗口从默认 5 分钟扩到 1 小时（实测 miss 里 47.9% 来自
  // 5 分钟 TTL 过期）。必须在首个 LLM 调用前注入；显式设 false 时尊重外部环境。
  if (config.llm.cacheLongRetention !== false && !process.env.PI_CACHE_RETENTION) {
    process.env.PI_CACHE_RETENTION = 'long';
  }
  // 记录 1h TTL 实际生效状态，后续排查缓存命中率时有直接证据
  logger.info('Prompt cache long retention', {
    piCacheRetention: process.env.PI_CACHE_RETENTION ?? '(sdk-default 5m)',
  });

  if (options.syncAuth ?? true) {
    syncApiKeyToAgentAuth(config.llm, logger);
  }
  // ── 数据层初始化 ──
  const {
    db, otterConfigProvider, model, modelPool,
    queryEmbedding, liveEmbedding, backfillEmbedding,
    dispose: disposeEmbedding,
  } = await initDatabaseAndModels(config, logger, options.models);
  const repos = initRepositoriesWithDb(db, logger);
  for (const service of new Set([queryEmbedding, liveEmbedding, backfillEmbedding])) {
    service.setHealingReporter?.((failure) => {
      void repos.healingEvent.create({
        id: crypto.randomUUID(),
        messageId: "",
        conversationId: "",
        otterId: "",
        errorType: "circuit_break",
        severity: "high",
        description: `embedding ${failure.lane} lane 连续重启失败并熔断`,
        suggestion: "检查 worker ready/progress 日志与宿主机算力；恢复前该 lane 降级",
        context: { ...failure },
        status: "open",
        resolution: null,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      }).catch(err => logger.error("Embedding healing event write failed", err));
    });
  }
  await postInitDatabase(db, repos, logger);

  // Embedding 版本锚校验（在 memory index 写入前完成）
  // 模型/维度不一致时禁用 vec 路径（降级状态经检索结果 vecCoverage 暴露）
  const embeddingVersionCheck = await verifyEmbeddingVersion(queryEmbedding, repos, logger);
  if (!embeddingVersionCheck.vecEnabled) {
    logger.warn(`Embedding vec path disabled due to ${embeddingVersionCheck.reason}`);
  }
  // ── 记忆索引 + 文档同步 ──
  // 写入 lane 服务 store/sync（吞吐），查询 lane 只服务 search（延迟）
  // 检视处置（严重）：onBulkEnqueued 弱触发——doc sync
  // 运行中入库的 chunk 任务不再等 patrol 1h，落库即触发 retry worker 消费（worker
  // 未就绪时静默，启动 tickNow/patrol 周期兜底）。ref 桥接 worker 的延迟创建。
  const retryWorkerRef: { current: Awaited<ReturnType<typeof createAndStartRetryWorker>> } = { current: null };
  const projectionWorkerRef: { current: ReturnType<typeof createEntryProjectionWorker> | null } = { current: null };
  const memoryIndex = createMemoryIndex(repos, liveEmbedding, logger, () => {
    const w = retryWorkerRef.current;
    if (!w) return; // worker 未就绪：启动 tickNow 会吃掉已落库任务
    void w.tickNow().catch(() => { /* 触发失败不炸生产者；patrol 周期兜底 */ });
  });
  // 启动解耦：document sync + postSyncMigrations + 暗化迁移 + retry worker
  // 全部延后到 HTTP listen 成功后异步执行（postListenInit，见 BuiltApp 字段，
  // main.ts 在 listen 回调里 fire）。此前 syncDocuments（全库逐文档 chunk + embed）
  // 与 scanDarkEntries 迁移（全表扫描 + 逐条 INSERT）堵在 buildApp 内、listen 之前
  // —— 10-23 雪崩启动期间 health 端点 30s 无响应触发外部重启，重启又重扫，死循环。
  // listen 先行后：health 最先可用；迁移分批限流（bootstrap/memory.ts）不再堵事件循环。

  // embedding 重试 worker
  // worker 启动与存量迁移延后到 listen 后（postListenInit）。
  // vec 版本校验/模型加载等重开销仍在 buildApp 内（listen 前完成，避免带着未就绪的
  // embedding 服务接流量）。
  // worker 本体不再自持定时器——由下方 PatrolWorker 统一驱动（tickNow 巡检）
  // retryWorker 由 postListenInit 创建（listen 后），PatrolWorker/dispose
  // 经 ref 闭包延迟绑定——启动时序解耦后 worker 可能晚于 patrolWorker 构造。
  const appRootDir = options.rootDir ?? process.cwd();
  /** listen 成功后异步初始化（document sync + retry worker + 暗化迁移）。
   *  失败不炸进程：sync/迁移失败只落 error 日志（与原 buildApp 内 await 失败即
   *  启动失败相比，listen 后失败不该拖垮已就绪的 HTTP 服务） */
  const postListenInit = async (): Promise<void> => {
    try {
      projectionWorkerRef.current = createEntryProjectionWorker(db, repos, liveEmbedding, logger);
      await projectionWorkerRef.current.reconcileNow();
    } catch (err) {
      logger.error("Post-listen entry projection worker init failed", err instanceof Error ? err : new Error(String(err)));
    }
    try {
      const syncResult = await syncDocuments(repos, memoryIndex, logger, appRootDir, { canonicalRootDir: appRootDir });
      postSyncMigrations(db, logger, syncResult);
    } catch (err) {
      logger.error("Post-listen document sync failed", err instanceof Error ? err : new Error(String(err)));
    }
    try {
      retryWorkerRef.current = await createAndStartRetryWorker(repos, backfillEmbedding, logger);
    } catch (err) {
      logger.error("Post-listen retry worker init failed", err instanceof Error ? err : new Error(String(err)));
    }
  };
  // RHI 定时采集 worker——每小时跑一轮 采集→链→信号→记忆通道
  // 对齐 startScheduler 开关模式，测试/CI 可关（否则 buildApp 每次起 setInterval + git 采集副作用）
  const rhiScanWorker = createRhiScanWorker({
    db, repos, embeddingService: liveEmbedding, logger,
    sessionDir,
  });
  // 獭间信号老化扫描——独立于 daily review 调度链（9/10-9/13 断档期唯一消费方停摆的教训），
  // pending objection/blocked 悬置 >24h 落 medium healing。
  const signalAgingWorker = new SignalAgingWorker(
    () => repos.signalEvent,
    () => repos.healingEvent,
    logger,
  );

  // RHI 信号老化扫描——signals 表超龄未接单/归口停滞自动落聚合 healing。
  // 独立于调度链（与獭间 aging 同教训）；聚合限流（同 signal_type 一轮 1 条）防存量告警风暴。
  // 编排防线：存量批量出清（大獭合入后执行）先于本 worker 首次 tick 的存量命中。
  const rhiSignalAgingWorker = new RhiSignalAgingWorker(
    () => repos.rhiSignal,
    () => repos.healingEvent,
    logger,
  );

  // 四个「扫台账」同构循环合并为单一巡检 worker（8→5 常驻循环）——
  // 运行时对账/ Signal Aging/ RHI Scan/ Embedding Retry。
  // + invoke 孤儿 reconcile（pid 归属判据，周期 1h 兜底；
  //  判据语义：非本进程 pid 的 running = 旧进程遗留，清理；本 pid 卡死 running 不在其范围——
  //  旧 bootTs 守卫对「旧进程晚写入」事故形态永远跳过，pid 判据下 1h 兜底真正生效）。
  // 失败隔离：一家炸了不影响后续家；周期 1h（四家原节奏已对齐，无时钟语义变化）。
  // 遗留问题2：构造保持原位（duty 闭包延迟绑定），但 start() 必须移到
  // initAgentAndScheduler（schedulerService 初始化）之后——PatrolWorker.start 立即同步跑首轮
  // tick，'scheduler-reconcile' duty 在 schedulerService TDZ 期内执行会抛
  // "Cannot access 'schedulerService' before initialization"（9/30 启动日志实证）。
  // retry worker 缺失告警限频擂脏（每 patrol 周期 1h 最多一条）
  let lastRetryWorkerNullWarnAt = 0;
  // RSI v1 独立软指标服务（只读本地快照 + 独立 data/rsi 存储；不作硬闸，不动 health_snapshots）
  let rsiSkillsIndexFn: (() => string) | null = null;
  const rsiScanService = new RsiScanService({
    rootDir: process.cwd(),
    dataDir,
    logger,
    getModelThresholds: () => config.llm.models.map((m) => ({
      alias: m.alias,
      contextWindow: modelPool?.getContextWindow(m.alias) ?? m.contextWindow ?? 0,
      handoffThresholdTokens: modelPool?.getHandoffThresholdTokens(m.alias) ?? m.handoffThresholdTokens,
      sdkOverflowReserveTokens: config.contextQuality?.sdkOverflowReserveTokens ?? 50_000,
    })),
    getSkillsIndexText: () => (rsiSkillsIndexFn ? rsiSkillsIndexFn() : ""),
    getToolDescriptions: () => listAllToolSummaries(),
  });
  const patrolWorker = new PatrolWorker([
    // RSI 放最末位：1h 巡检串行收尾才跑全量扫描（12–20s 子进程不占主循环），避免阻塞其他台账职责
    { name: 'scheduler-reconcile', run: () => schedulerService.reconcileMissedWindowsNow() },
    { name: 'signal-aging', run: async () => { await signalAgingWorker.scanOnce(); } },
    // RHI 信号老化（聚合限流 + 孤儿 healing 清理）——并入巡检循环
    { name: 'rhi-signal-aging', run: async () => { await rhiSignalAgingWorker.scanOnce(); } },
    { name: 'rhi-scan', run: async () => { await rhiScanWorker.scanOnce(); } },
    createInvokeOrphanReconcileDuty(db, repos, logger),
    { name: 'entry-projection', run: async () => {
      const worker = projectionWorkerRef.current;
      if (!worker) {
        logger.warn('entry-projection duty: worker not ready; durable outbox rows remain pending');
        return;
      }
      await worker.reconcileNow();
    } },
    // 经 ref 读——worker 由 postListenInit 创建，可能晚于 PatrolWorker 构造；
    // late-bind duty 每轮 tick 动态查 ref（worker 未就绪时空转，就绪后自动接管），
    // 不再用展开时快照条件——那会在 worker 未创建时永久丢掉该 duty
    { name: 'embedding-retry', run: async () => {
      // 动态查 ref——worker 由 postListenInit 创建（listen 后），
      // 可能晚于 PatrolWorker 构造；未就绪时空转，就绪后自动接管。
      // 告警：ref 持续为 null = retry 能力静默缺失，只有一条
      // postListenInit 的 error 日志后无任何周期信号——每轮 duty 限频 warn 一次，
      // 让「worker 起不来」可从日志周期性发现（非新增拦截层，可观测性补全）。
      const w = retryWorkerRef.current;
      if (!w) {
        const now = Date.now();
        if (now - lastRetryWorkerNullWarnAt > 3600_000) {
          lastRetryWorkerNullWarnAt = now;
          logger.warn("embedding-retry duty: retry worker not ready (postListenInit failed or pending); dark entries will not be retried", { action: "embedding_retry_worker_missing" });
        }
        return;
      }
      await w.tickNow();
    } },
    { name: 'rsi-scan', run: async () => { await rsiScanService.scanOnce(); } },
  ], logger);
  // 启动窗口期孤儿 invoke 兜底——延迟 10s 补跑一次 reconcile（pid 归属判据，
  //  旧进程晚写入的孤儿不再被时间戳守卫跳过）；fire-and-forget 不阻塞启动，失败仅日志。
  const delayedReconcileTimer = setupDelayedReconcile(options, db, repos, logger);
  // 遗留问题2：patrolWorker.start 原在此处（startRhiWorker 分支）——移至
  // initAgentAndScheduler 之后（见下）消除 schedulerService TDZ。
  if (modelPool) validateModelAliases(db, modelPool, logger);
  
  // ── 对话工作区与执行机注册表 ──
  // 统一注册制：中枢机器无内置特例——本机执行能力由 supervisor 拉起本机 connector
  // 注册（见 connector 装配段），Registry 初始为空、只收 connector 投影。
  // workspaceGateway 仍服务中枢侧对话工作区管理（对话创建/路径解析）；
  // 动作执行面全部经 connector 通道（workspace.* 由设备侧解析到 dataDir/workspaces 同路径）。
  const workspaceGateway = new NodeWorkspaceGateway(dataDir);
  const executionMachines = new ExecutionMachineRegistry();

  // ── Agent + UseCases（解决 OtterToolClient 循环依赖）──
  // 工具动作面直接走 Registry（统一注册制：无对话级回退路由——显式目标必填，
  // fail-closed 报错含机器池清单）。
  const toolActionRunner = executionMachines;
  const admitNewWatermarks = options.enableExactWatermarkRecovery === true && options.startResume !== false;
  const handoffWriteFence = admitNewWatermarks || hasAcceptedHandoffWork(db) ? new HandoffWriteFence(db) : undefined;
  const { agentGateway, resolveOtterToolClient, resolveManageScheduledTask, resolveAttachmentUpload } = await createAgentGateway({
    repos, otterConfigProvider, model, modelPool, db, logger,
    handoffWriteFence, sessionDir, mcpOAuthDir, trustedLocalPixso,
    identityPromptDir: options.identityPromptDir,
    // 执行机池感知数据源：与 /api/execution-machines 同源
    // （connectorRegistry 设备全量含离线），单一投影实现在 usecases 层。
    machinePool: () => machinePoolSnapshot(() => connectorRepo.listDeviceOnlineStatus()),
    executionMachines: toolActionRunner,
    toolActionRunner,
    dataDir,
  });
  const uc = initUseCases({
    repos, entryRepo: repos.entry, invokeRepo: repos.invoke, agentGateway,
    embeddingService: queryEmbedding, memoryIndex, appConfig: config, logger,
    workspaceGateway, otterConfigProvider, modelPool,
    routineRetirement: new RoutineRetirement(new SqliteRoutineRetirement(db, (otterId) => {
      // 解散事务内的宿主绑定删除：agent_sessions 映射 + otter 配置行，与归档/退场/状态
      // 同一原子事务——回滚时配置不丢（三审发现的「配置已删、事务回滚」半态根治）。
      createAgentSessionStore(db).delete(otterId);
      otterConfigProvider.deleteConfig(otterId);
    }), agentGateway),
    onEntryProjectionEnqueued: () => {
      const worker = projectionWorkerRef.current;
      if (!worker) return;
      void worker.tickNow().catch((err) => logger.warn('Entry projection trigger failed; patrol will retry', {
        error: err instanceof Error ? err.message : String(err),
      }));
    },
  });
  // sync_docs 工具注入——海獭写完文档可立即触发同步入库
  // rootDir 透传——worktree 流程下文槛在 worktree，海獭可传 worktree 绝对路径
  // agentInvoker 延迟绑定容器——buildOtterToolClient 先于 agentInvoker 构造
  // （同 setOtterToolClient 时序先例），闭包经 ref 读最新值
  const agentInvokerRef: { current?: Pick<AgentInvoker, "restartWithUnifiedHandoff"> } = {};
  resolveOtterToolClient(buildOtterToolClient(uc, {
    syncDocs: async (rootDir, filePath) => {
      // canonical 守卫仍由同步用例掌握，避免 worktree 或单篇视角误归档主仓文档。
      const r = await syncDocuments(repos, memoryIndex, logger, rootDir ?? options.rootDir ?? process.cwd(), {
        canonicalRootDir: appRootDir, filePath,
      });
      return {
        synced: r.synced, updated: r.updated, skipped: r.skipped, archived: r.archived,
        errors: r.errors.length,
        errorDetails: capSyncErrorDetails(r.errors),
      };
    },
    /** dispatch 工具指向派工台账正式表 */
    dispatchRepo: repos.dispatchRecord,
    /** restart_otter 工具统一交接入口（延迟绑定） */
    agentInvoker: {
      restartWithUnifiedHandoff: (otterId, params) => {
        if (!agentInvokerRef.current) {
          return Promise.reject(new Error("agentInvoker not yet initialized"));
        }
        return agentInvokerRef.current.restartWithUnifiedHandoff(otterId, params);
      },
    },
  }));
  resolveManageScheduledTask(uc.manageScheduledTask);
  // upload_device_file 显式上传通道回填（同 manageScheduledTask 延迟注入模式）
  resolveAttachmentUpload(uc.attachmentUpload);

  // ── Metric 框架（prom-client + JSONL 文件持久化）──
  const metricsRegistry = initMetricsRegistry(logger, { dir: path.join(dataDir, "metrics") });
  const schedulerMetrics = new SchedulerMetrics(metricsRegistry);
  const agentMetrics = new AgentMetrics(metricsRegistry);

  // ── 调度引擎 + 平台集成 ──
  const globalPartnerResolver = PartnerResolver.forIdentity(undefined, config.weixin?.partnerUserId); // 渲染 resolver 外置——扫码首号运行时写入。feishu.partnerOpenId 随静态段退役移除，飞书搭档锚一律扫码首号
  const dispatchChainEngine = createDispatchChainEngine(repos, uc, config, logger, { agentMetrics, agentGateway, partnerResolver: globalPartnerResolver });
  /** 广播总线无条件创建（平台无关），飞书出站作为 channel 注册——
   *  旧实现 messageBroadcaster: feishu?.broadcaster 导致 web-only 部署流式链路断流 */
  const messageBroadcaster = new MessageBroadcaster(logger);
  // （搭档拍板）：feishu 静态凭证残留全量移除——扫码为唯一接入方式。
  // config.yaml 残留 feishu 段被静默忽略（config-service 已不读入），无迁移告警。

  const { agentInvoker, cronParser, schedulerService } = await initAgentAndScheduler({ repos, uc, agentGateway, messageBroadcaster, logger, workspaceGateway, metrics: schedulerMetrics, agentMetrics, dispatchChainEngine, db, appConfig: config, modelPool, otterConfigProvider });
  // 统一交接入口回填（otter tool client 延迟绑定）
  agentInvokerRef.current = agentInvoker;

  // patrolWorker.start 移至 schedulerService 初始化之后（TDZ 修复，
  // 构造块原位——闭包延迟绑定不随位置变化）。
  if (options.startRhiWorker ?? true) {
    patrolWorker.start();
  }

  // ── 信号路由器重挂（v2 语义：pending = 派发台账）──
  // rbsg 回滚的两大根因已在 v2 消除：
  // ① 「未读 ≠ 待行动」语义混淆 → v2 判据 = 已投递 ∧ 无 dispatch_attempts 记录
  //    （行动义务由台账记账，游标回归上下文本职）；
  // ② 存量批量点火 → backfill 墓碑已于 一次性翻篇（起带一次性守卫，
  //    不再每次重启重跑），切换瞬间 pending=0，此后只增真实欠账。
  // 可选注入降级面保持：出问题摘除本构造块 + 下方注入点即回直连链（回滚通道）。
  // 恢复的入口范围：web MC / 飞书 ADS / 微信 / RIS 启动补扫（scheduler/retry 仍直连，
  // 其派发经链引擎记账，无双触发账面歧义）。
  // 多模态收口：附件注入服务——路由器消费信号时从 attachments 持久投影重建 InjectionPayload
  //（entries 重构误删装配后补回：web 带附件消息在路由器路径曾退化为纯文本）。
  const attachmentInjection = new AttachmentInjectionService({
    attachmentRepo: repos.attachment,
    storageRoot: config.attachments?.storageRoot ?? "./data/attachments",
    logger,
  });
  const handoffSignals = handoffWriteFence && new SqliteHandoffSignals(db);
  if (handoffSignals) {
    if (!repos.entry.attachHandoffSignalAdmission) throw Error("Exact Web admission requires transactional entry storage");
    repos.entry.attachHandoffSignalAdmission(entry => handoffSignals.admit(entry));
  }
  const signalRouter = new SignalRouter({
    handoffOwnsTarget: handoffSignals && ((room, otter, entry) => handoffSignals.ownOrAdmitAtRoute(room, otter, entry)),
    conversationRepo: repos.conversation,
    entryRepo: repos.entry,
    queryOtter: uc.queryOtter,
    dispatchChainEngine,
    invokeFn: (params) => agentInvoker.invokeConversation(params),
    logger,
    healingRepo: repos.healingEvent,
    settingsRepo: repos.settings,
    // dispatchAttemptRepo/attachmentInjection/agentGateway 退役，改用 factory。
    // 整合轮修复：显式 adapter 替代 as unknown as 双重绕过——三个方法
    // 编译期可见，再丢（如合并误删）tsc 直接报错（steerSession 曾被合并丢过，靠运行时才发现）
    factory: {
      isRoomConversation: (id) => agentGateway.isRoomConversation(id),
      isRunning: (otterId: string) => agentGateway.isRunning(otterId),
      followUp: (otterId: string, text: string) => agentGateway.followUp(otterId, text),
      steerSession: (otterId, text, options) => agentGateway.steerSession(otterId, text, options),
    } satisfies SignalRouterSessionFactory,
    attachmentInjection,
  });
  // scheduler 换轨接线——路由器晚于 scheduler 诞生（initAgentAndScheduler
  // 内部依赖链更长），构造后注入；scheduler 触发从此过闸门+台账，与五入口同一调度纪律。
  schedulerService.attachSignalRouter(signalRouter);
  const { processInboundRecruit, inboundApiKey, getBridgeStatus, healingInit, recruitingInit, weixinPollers, registry } =
    await initPlatforms({ appConfig: config, repos, uc, agentInvoker, dispatchChainEngine, logger, messageBroadcaster, signalRouter, otterConfigProvider });

  // ── 微信 web 登录：零配置可用 ──
  // config 无 weixin 段时也能发起扫码（登录会话用默认网关 + 默认 stateDir）；
  // 登录成功后：ensureWeixinConfig 补写 config.yaml + 热启动轮询，重启后常驻生效。
  // 注：账号删除后的轮询停止由 controller 层回调处理（此处闭包注入 stop 逻辑）
  const weixinAccountStore = new WeixinAccountStore(config.weixin ?? {});
  const extraWeixinPollers: WeixinPollingChannel[] = [];
  // 停掉并注销同 accountId 的旧轮询（替换语义）。热启动重登录虽生成新
  // accountId，但同账号重登/极窗内并发登录可产生同 id 场景；registry 条目
  // 同步清（对齐 stopStalePollersForUser 的做法：stop() 内部会写回状态，
  // 必须先 stop 再 remove，否则被覆盖）
  const stopWeixinPoller = (accountId: string, pool: WeixinPollingChannel[]): boolean => {
    const idx = pool.findIndex((p) => p.accountId === accountId);
    if (idx >= 0) {
      pool[idx].stop();
      registry?.remove(`weixin-${pool[idx].accountId}`);
      messageBroadcaster.unregisterOutboundChannel(`weixin-${pool[idx].accountId}`);
      pool.splice(idx, 1);
      return true;
    }
    return false;
  };
  // 修复 4：重新扫码后回收同扫码人的旧轮询。账号 id 每次扫码新生成
  //（weixin-<时间戳>），旧 token 的轮询若在 -14 的 1h 暂停 sleep 里，不回收就成了
  // 每小时醒一次吃 -14 再睡回去的僵尸循环——直到下次重启才消失。按 ilinkUserId
  // （扫码人）识别旧轮询；两个池都清（冷启动池 + 热启动池），与账号删除的停法同构。
  const stopStalePollersForUser = (ilinkUserId: string): number => {
    let stopped = 0;
    for (const pool of [extraWeixinPollers, weixinPollers ?? []]) {
      for (let i = pool.length - 1; i >= 0; i--) {
        if (pool[i].ilinkUserId === ilinkUserId) {
          pool[i].stop();
          // 鬼影回收时同步清 registry 条目（防残留状态误导 UI）
          // 必须在 stop() 之后——stop() 内部会写回状态，先清会被覆盖
          registry?.remove(`weixin-${pool[i].accountId}`);
          // 出站通道同步注销——旧 poller 停了但 channel 还挂在 broadcaster
          // 上，一条消息仍会投给旧 token（大概率 -14 报错吞在通道 catch 里）
          messageBroadcaster.unregisterOutboundChannel(`weixin-${pool[i].accountId}`);
          pool.splice(i, 1);
          stopped++;
        }
      }
    }
    return stopped;
  };
  const weixinLoginSessions = new WeixinLoginSessionManager({
    baseUrl: config.weixin?.baseUrl,
    accountStore: weixinAccountStore,
    logger,
    onSuccess: (accountId, ilinkUserId) => {
      // partnerUserId = 命令门禁锚定的扫码人（命令重启后仍生效）；config 无 weixin 段时兜底注入
      // Bugfix：补写目标必须与读入路径一致——此前缺省 "./config.yaml" 而真实
      // 配置在 config/config.yaml，写回 ENOENT 静默失败，重启后 weixin 段丢失、轮询拉不起来。
      // 与主配置同源：用解析后的运行时路径，避免回落到仓库默认 config/config.yaml。
      ensureWeixinConfig({ configPath: resolvedConfigPath, stateDir: config.weixin?.stateDir, logger });
      const account = weixinAccountStore.getAccount(accountId);
      if (!account) return;
      // 替换语义：同 accountId 的旧 poller 先停再重启（防同账号并发轮询
      // 消费同游标致重复投递）；stopStalePollersForUser 负责同扫码人旧账号的
      // 僵尸循环回收（-14 暂停 sleep 监听 abort，stop 即醒即退）。两道去重
      // 独立生效：前者管「同 id」，后者管「同人不同 id」
      const stoppedSameAccount = stopWeixinPoller(accountId, extraWeixinPollers)
        || (weixinPollers ? stopWeixinPoller(accountId, weixinPollers) : false);
      if (stoppedSameAccount) logger.info("Weixin: replaced poller with same accountId on re-login", { accountId });
      const stoppedStale = stopStalePollersForUser(account.ilinkUserId ?? ilinkUserId ?? "");
      if (stoppedStale > 0) logger.info("Weixin: stopped stale poller(s) after re-login", { ilinkUserId, count: stoppedStale });
      const poller = hotStartWeixinAccount({
        appConfig: config, repos, uc, agentInvoker, dispatchChainEngine, messageBroadcaster, logger,
        accountStore: weixinAccountStore,
        // config 无 weixin 段时用默认配置 + 扫码人作为 partner（命令门禁锚定）
        weixinConfig: config.weixin ?? { partnerUserId: account.ilinkUserId ?? ilinkUserId },
        account,
        registry,
      });
      if (poller) extraWeixinPollers.push(poller);
    },
  });

  // ── HTTP 层 ──
  // 飞书扫码接入（装配在 bootstrap/feishu-scan.ts）
  const feishuScan = setupFeishuScanChannels({ config, uc, repos, agentInvoker, dispatchChainEngine, messageBroadcaster, logger, registry, signalRouter, globalPartnerResolver });

  // PR-2：创建 profile 聚合 use case（warmup 后 ResourceLoader 可用）
  const resourceLoader = agentGateway.getResourceLoader();
  rsiSkillsIndexFn = resourceLoader ? () => formatSkillsForPrompt(resourceLoader.getSkills().skills) : null;
  const statsQuery = new SqliteStatsQuery(db);
  const queryOtterProfile = new QueryOtterProfile(repos.otter, otterConfigProvider, modelPool, logger, { resourceLoader: resourceLoader as any, statsQuery });

  /** + 删号清理链——释放 bot 锚绑定（重扫建新线可绑）
   *  + 删号即删线（搭档指令 9/22）。归属判定双源：metadata.assistantConversationId
   *  （provision 写入，精确归属）优先，存量 connection 无此键兑底当前活跃绑定
   * （delta 否则存量线删号恒漏删）。占用护栏：目标被别的连接绑定跳过
   *  归档。archived 对话不可再被 /in（enterConversation 状态校验），无后续受害者。 */
  const releaseWeixinConnectionAndArchiveLine = async (accountId: string): Promise<void> => {
    try {
      const conn = await repos.connection.getByExternalId(accountId);
      if (!conn) return;
      const session = await repos.connection.getActiveSession(conn.id);
      const owned = conn.metadata?.assistantConversationId;
      const ownedConversationId = typeof owned === "string" ? owned : session?.conversationId;
      if (ownedConversationId) {
        const occupying = await repos.connection.getActiveSessionByConversation(ownedConversationId);
        if (occupying && occupying.connectionId !== conn.id) {
          logger.info("Weixin account deleted; conversation occupied by another connection, skip archive", { accountId, conversationId: ownedConversationId });
        } else {
          await uc.manageConversation.archive(ownedConversationId).catch((err) => {
            logger.warn("Weixin account deleted; assistant conversation archive failed", { accountId, conversationId: ownedConversationId, error: err instanceof Error ? err.message : String(err) });
          });
        }
      }
      if (session) await repos.connection.releaseSession(session.id, new Date().toISOString());
    } catch (err) {
      // 清理失败不阻断删号主链（下次删号/重扫可重试）；留日志供诊断
      logger.warn("Weixin account deleted; connection release failed", { accountId, error: err instanceof Error ? err.message : String(err) });
    }
  };

  // 能力库数据源（扩展 body=SKILL.md 正文，读失败降级 ''）；warmup 前 null → 空列表
  const skillDirectory = resourceLoader
    ? { list: async () => (await resourceLoader.getSkills()).skills.map((s: { name: string; description: string }) => ({ name: s.name, description: s.description, body: readSkillBody(s.name) })) }
    : undefined;

  // 卷首心法总纲（SYSTEM.md 按 ## 切分）+ 卷末兵器谱（createTools 真实全集）；读失败降级空
  const promptDirectory = {
    getSystemSections: async () => readSystemSections(),
    listTools: async () => listAllToolSummaries(),
  };

  const controllers = initControllers({
    rsiScanService,
    uc, repos, agentInvoker, appConfig: config, modelPool, settingsRepo: repos.settings,
    /** 默认模型写回的目标路径（与读路径同源） */
    configPath: resolvedConfigPath,
    otterConfigProvider,
    queryOtterProfile,
    schedulerService, cronParser, dispatchChainEngine, messageBroadcaster,
    featureRepo: repos.feature, researchRepo: repos.research, embeddingGateway: queryEmbedding,
    getEmbeddingHealth: () => readEmbeddingHealth(
      { live: liveEmbedding, backfill: backfillEmbedding },
      repos.memoryQueue,
    ),
    processInboundRecruit, inboundApiKey, getBridgeStatus,
    // RHI 面板 API 依赖
    rhiScanWorker,
    // RHI 面板 API 依赖改从 Repositories DI 消费
    signalRepo: repos.rhiSignal,
    healthSnapshotRepo: repos.healthSnapshot,
    // 消息徽章数据源（signal_events 表，与 RHI 的 health 语义池区分）
    signalEventRepo: repos.signalEvent,
    // 信号路由器重挂（web 主入口换轨；未注入时 MC 降级直连链）
    signalRouter,
    // 三麻将局域装配（db + PiSessionFactory 作为 SdkInvokePort）
    mahjongDeps: { db, sdkPort: agentGateway },
    // 麻将默认陪打獭/獭可用性校验依赖（settings + otter repo）
    mahjongOtterDeps: { settingsRepo: repos.settings, otterRepo: repos.otter },
    // 多模态 （修复）：显式传递附件 repo——漏传会导致附件路由生产 404
    attachmentRepo: repos.attachment,
    // 微信连接管理
    weixinLoginSessions,
    feishuScan: { ...feishuScan, onAppDeleted: async (appId) => { if (!disposed) feishuScan.onAppDeleted(appId); } },
    weixinAccountStore,
    // 扫码后按名开助理线（必填名；闭环封装 ensureConnection + 开户）
    // userName 不走本闭包——controller 建线后直接写 metadata（与 PATCH user-name 对称）
    provisionWeixinAssistantLine: async (accountId, name) => {
      // 微信连接 externalId = 账号 id（与消息 ingress 的 ensureConnection 同键，幂等汇合）
      const connection = await uc.manageConnection.ensureConnection(accountId, accountId, "weixin");
      // 建线即刻记录出站目标（扫码人 ilinkUserId）——不依赖
      // 「用户先发一条消息」才恢复出站（无消息期也从 Web 侧发起对话的场景）
      const account = weixinAccountStore.getAccount(accountId);
      if (account?.ilinkUserId) {
        // 失败仅降级为「等用户首发消息重建锚」——记 warn 供诊断（不静默吞错）
        await uc.manageConnection.noteChatId(connection.id, account.ilinkUserId).catch((err) => {
          logger.warn("Weixin provision: noteChatId failed（出站锚待用户首发消息重建）", { accountId, error: err instanceof Error ? err.message : String(err) });
        });
      } else {
        logger.warn("Weixin provision: account missing ilinkUserId（出站锚待用户首发消息重建）", { accountId });
      }
      // 已有 active 绑定 = 已建过线（幂等：不重复建，返回当前）
      const existing = await uc.manageConnection.getCurrentConversation(connection.id);
      if (existing) {
        // 幂等分支补写归属 metadata（存量 connection 断键续接）
        if (typeof connection.metadata?.assistantConversationId !== "string") {
          await repos.connection.mergeMetadata(connection.id, { assistantConversationId: existing.id }).catch((err) => {
            logger.warn("Weixin provision: assistantConversationId backfill failed（删号归档将走绑定兑底）", { accountId, error: err instanceof Error ? err.message : String(err) });
          });
        }
        return { conversationId: existing.id, title: existing.title };
      }
      const conv = await uc.assistantSession.ensureAssistantConversation({
        connectionId: connection.id,
        channel: "weixin",
        displayName: name,
        ...(config.im?.assistant?.modelAlias && { modelAlias: config.im.assistant.modelAlias }),
      });
      if (!conv) throw new Error("助理线创建失败");
      // 记录「这条线建出来的对话」归属——删号时按此归档
      // 失败后果 = 删号时该对话残留（可手动归档），记 warn 供诊断
      await repos.connection.mergeMetadata(connection.id, { assistantConversationId: conv.id }).catch((err) => {
        logger.warn("Weixin provision: assistantConversationId metadata write failed（删号时对话将残留）", { accountId, conversationId: conv.id, error: err instanceof Error ? err.message : String(err) });
      });
      return { conversationId: conv.id, title: conv.title };
    },
    onWeixinAccountDeleted: async (accountId) => {
      // 账号删除：停轮询（热启动池 + 初始启动池都查；初始池删除后无法 splice
      // 因为 weixinPollers 在别处持有——stop 即可，数组残留无害：进程生命周期内
      // 它不再拉起新轮询，长轮询 35s 超时后自然停止）
      const stopped = stopWeixinPoller(accountId, extraWeixinPollers);
      if (!stopped && weixinPollers) stopWeixinPoller(accountId, weixinPollers);
      await releaseWeixinConnectionAndArchiveLine(accountId);
      // 清理关联的活跃登录会话——开着登录页又去删账号的竞态场景，不清理
      // 的话扫码确认后账号重新落盘（「删了又复活」）。非终态会话置 cancelled；
      // 若扫码已在后台完成（accountId 已回填）连带清同扫码人的其它会话。已终态
      // （success/error/expired/cancelled）的不动——终态语义不可变更。
      const account = weixinAccountStore.getAccount(accountId);
      const sessionsCancelled = weixinLoginSessions.cancelByAccountId(accountId);
      const userCancelled = account?.ilinkUserId
        ? weixinLoginSessions.cancelByIlinkUserId(account.ilinkUserId)
        : 0;
      if (sessionsCancelled + userCancelled > 0) {
        logger.info("Weixin account deleted; cancelled in-flight login sessions", { accountId, sessionsCancelled, userCancelled });
      }
      logger.info("Weixin account deleted; poller stopped", { accountId });
    },
    // 通道状态注册表（统一 IM 页 + 真实健康状态）
    registry,
    // 能力库真数据源
    skillDirectory,
    // 能力库全书——系统提示词分节 + 工具清单
    promptDirectory,
  }, logger);

  const mahjongRoot = options.staticRoot === false ? false : path.resolve(import.meta.dirname, "../..", "web-mahjong");
  // ── 统一接入：登录口令 → HMAC 会话签名器 → auth 三端点 + 中间件会话优先 ──
  // 旧 env 值源已废弃：仍留在环境里时明确提示「不生效」，避免排障时以为配的是它。
  if ((process.env[DEPRECATED_OWNER_PASSWORD_ENV] ?? "").trim() !== "") {
    logger.warn("环境变量已废弃并被忽略：登录口令只认 config auth.ownerPassword 或数据目录下的口令文件", {
      envKey: DEPRECATED_OWNER_PASSWORD_ENV,
    });
  }
  const ownerPassword = resolveOwnerPassword({ dataDir, logger, configuredPassword: config.auth?.ownerPassword });
  const sessionSigner = createSessionSigner(ownerPassword);
  const authController = new AuthController({
    verifyOwnerPassword: (password) => verifyOwnerPassword(ownerPassword, password),
    signSession: (identity) => sessionSigner.sign(identity, Date.now()),
  });
  /** 服务令牌（可选）：集成方跳反代/跳主机时唯一可编程凭据（见 auth/service-token 模块注释）。 */
  const serviceToken = resolveServiceToken({ env: process.env, configured: config.auth?.serviceToken });
  const verifyServiceToken = serviceToken === undefined ? undefined : createServiceTokenVerifier(serviceToken);

  // ── + （执行通道）：connector 装配 ──
  // repo（总闸唯一事实源）→ WSS 网关（upgrade 鉴权/协议 v1/先库后内存）→ 配对端点；
  // 启动清扫：上一运行周期残留的 online 行落 offline/hub-restart（await——
  // 清扫完成前不接受新连接语义上更干净，且代价仅一行 UPDATE）。
  // 上线投影换真 RemoteExecutionMachine（总闸三道→登记→下发→等待/超时落 unknown）。
  const connectorRepo = new SqliteConnectorRegistryRepository(db);
  // 定时任务 target_machine_id 存在性/在线状态目录（devices 台账含离线设备）。
  // 装配顺序注入（connectorRepo 晚于 usecases 诞生——同 attachSignalRouter 先例）。
  uc.manageScheduledTask.attachMachineDirectory({
    getOnlineStatus: async (machineId) => {
      const all = await connectorRepo.listDeviceOnlineStatus();
      const found = all.find(d => d.deviceId === machineId);
      return found ? { name: found.name, online: found.online } : null;
    },
  });
  const connectorPackageRoot = getRepoRoot();
  const connectorCliVersion = (JSON.parse(fs.readFileSync(path.join(connectorPackageRoot, "package.json"), "utf8")) as { version: string }).version;
  const connectorCliFileName = `otter-buddy-connector-${connectorCliVersion}.tgz`;
  // 可执行安装包：文件名规则与 scripts/package-connector-app.mjs 保持一致
  // （构建机=hub 机；平台段跟随部署机 process.platform——双源常量与 CLI tarball 口径同构，
  // 末端一致性由下载端点缺包 503 兑底，由 e2e 断言头/字节核对）
  const connectorAppPlatform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform;
  const connectorAppArchLabel = process.platform === "darwin" ? "universal" : process.arch;
  const connectorAppFileName = `otter-connector-${connectorAppPlatform}-${connectorAppArchLabel}-${connectorCliVersion}.zip`;
  // 多平台清单（U1=b：设备按平台下载；部署面往 release 目录放其他平台的 zip 即可被扫到；
  // 扫描失败/目录缺失 → 只降级为 hub 自有平台单包，不影响既有下载路径）
  let connectorAppArtifacts: Array<{ filePath: string; fileName: string; version: string }> = [];
  try {
    const releaseDir = path.join(connectorPackageRoot, "packages", "connector", "release");
    connectorAppArtifacts = fs.readdirSync(releaseDir)
      .filter(f => /^otter-connector-(macos|windows|linux)-[a-z0-9]+-[\d.]+\.zip$/.test(f))
      // version 从文件名提取（如实标注部署面包体自身版本；异版 zip 不谎报 hub 版本）；
      // filter 已保证形态，fallback 仅为防御双 regex 间窗口
      .map(f => ({ filePath: path.join(releaseDir, f), fileName: f, version: versionFromAppFileName(f) ?? connectorCliVersion }));
  } catch {
    logger.warn?.("connector app release dir scan failed — multi-platform download degraded to hub-platform only", {});
  }
  const remoteActionRegistry = new SqliteRemoteActionRegistry(db); // 登记落点 + 摘要数据源
  const hubBootEpoch = Date.now(); // actionId 前缀纪元（跨重启防碰撞）
  // Origin 白名单：OTTER_WS_ALLOWED_ORIGINS 逗号分隔 exact match；未配置=空
  // （fail-closed 拒所有带 Origin 请求——connector node 客户端不发 Origin 不受影响）。
  // 公网部署后若引入浏览器 WS 客户端，将页面 origin 列入即可。
  const wsAllowedOrigins = (process.env.OTTER_WS_ALLOWED_ORIGINS ?? "")
    .split(",").map(s => s.trim()).filter(Boolean);
  /** 投影单例缓存（重连=同 device 新会话：同实例 replace 幂等；wireChannel 只接一次，
   *  避免 gateway handler 数组随重连累积——空转 handler 也是泄漏） */
  const remoteMachines = new Map<string, RemoteExecutionMachine>();
  // 统一注册制的最高优先级掉线告警挂点：中枢本机 connector 会话下线即 high healing
  // （不等动作 fail 才暴露）。判定：offline 设备 id 与 supervisor 管理的身份文件一致。
  // 其余设备掉线保持既有语义（仅日志，不入 open 池）。
  const hubConnectorIdentityFile = path.join(dataDir, "hub-connector-home", ".otter", "connector", "device.json");
  const reportHubConnectorOffline = (deviceId: string, reason: string): void => {
    void (async () => {
      try {
        const identity = JSON.parse(await fs.promises.readFile(hubConnectorIdentityFile, "utf8")) as { deviceId?: string };
        if (identity.deviceId !== deviceId) return; // 非中枢本机 connector，不告警
        const externallyManaged = hubConnectorMode === "external";
        await repos.healingEvent.create({
          id: crypto.randomUUID(),
          // 系统级事件：messageId 列语义锚 invoke——无 invoke 上下文用固定占位（TEXT 列无约束）
          messageId: "system",
          conversationId: "system",
          otterId: "system",
          errorType: "tool_failure",
          severity: "high",
          description: externallyManaged
            ? `中枢本机 connector 会话下线（reason=${reason}）——统一注册制下中枢机器执行能力受影响（外部 unit 恢复窗口内动作 fail-closed 报错含机器池清单）`
            : `中枢本机 connector 会话下线（reason=${reason}）——统一注册制下中枢机器执行能力受影响（supervisor 自动重启兑底；重启窗口内动作 fail-closed 报错含机器池清单）`,
          suggestion: externallyManaged
            ? "检查外部 connector unit 状态与 journal，排查端口可达性、凭据撤销、协议版本和资源限额；本进程不会拉起受管副本"
            : "查看中枢日志 hub-connector 段；反复掉线时排查端口可达性/凭据撤销/子进程崩溃原因（连败 ≥5 另有 supervisor 告警）",
          context: { deviceId, reason, layer: externallyManaged ? "hub-connector-external" : "hub-connector-supervisor" },
          status: "open",
          resolution: null,
          createdAt: new Date().toISOString(),
          resolvedAt: null,
        }).catch(() => { /* 告警落账失败不阻断通道收尾 */ });
      } catch {
        // 身份文件不存在（connector 未首次配对完成）——静默（此时不可能有会话下线误报）
      }
    })();
  };
  const connectorGateway = new ConnectorWsGateway(connectorRepo, executionMachines, logger, {
    allowedOrigins: wsAllowedOrigins,
    verifyPeer,
    onDeviceOffline: reportHubConnectorOffline,
    makeMachineProjection: (deviceId: string, deviceName: string): ExecutionMachine => {
      const existing = remoteMachines.get(deviceId);
      if (existing) return existing;
      const machine = new RemoteExecutionMachine(deviceId, deviceName, {
        channel: connectorGateway, // 闭包引用：回调仅在连接建立时调用（构造完成后，无 TDZ）
        remoteActions: remoteActionRegistry,
        connectorRegistry: connectorRepo,
        hubBootEpoch,
        warn: (message, meta) => logger.warn(message, { deviceId, ...meta }), // 收尾失败等排障线索
      });
      machine.wireChannel();
      remoteMachines.set(deviceId, machine);
      return machine;
    },
  });
  await connectorGateway.sweepStaleSessionsOnBoot().catch((err) => {
    logger.warn("connector stale session sweep failed (non-fatal)", { error: err instanceof Error ? err.message : String(err) });
  });
  // （检视）：硬崩溃重启收口——残留 requested 行真相不明落 unknown（与 online 行清扫同位）
  await remoteActionRegistry.sweepStaleRequested(new Date().toISOString()).then((swept) => {
    if (swept > 0) logger.info("swept stale remote action requests on boot", { swept });
  }).catch((err) => {
    logger.warn("remote action request sweep failed (non-fatal)", { error: err instanceof Error ? err.message : String(err) });
  });

  // ── 统一注册制：中枢本机 connector supervisor ──
  // 中枢机器无内置特例——自动拉起本机 connector 子进程注册（首启自动配对/
  // 凭据自愈/掉线重启退避/连败 high 告警/停止级联；孤儿双保险：--managed ppid watch）。
  // workspace root 指回 dataDir：中枢 connector 的 workspace.* 落点与原内置执行机
  // 同路径，存量对话工作区零迁移；HOME 隔离身份/锁/设备台账（<dataDir>/hub-connector-home）。
  // 启动时序：中枢 HTTP 未 listen 前子进程连不上属预期——connector 自带退避重连，
  // listen 后自然上线（与「启动窗口内按目标机器离线同构处理」的设计一致）。
  const hubConnectorSupervisor = new HubConnectorSupervisor({
    repo: connectorRepo,
    issuePairingCode: new IssueConnectorPairingCode(connectorRepo),
    hubUrl: `http://127.0.0.1:${String(config.server.port)}`,
    connectorEntry: path.resolve(import.meta.dirname, "connector", "main.js"),
    homeDir: path.join(dataDir, "hub-connector-home"),
    workspaceRoot: dataDir,
    deviceName: `hub-${os.hostname()}`,
    logger,
    onSustainedFailure: async (description, context) => {
      await repos.healingEvent.create({
        id: crypto.randomUUID(),
        messageId: "system",
        conversationId: "system",
        otterId: "system",
        errorType: "tool_failure",
        severity: "high",
        description,
        suggestion: "排查 hub-connector 子进程秒退原因（入口路径/Node 环境/端口占用/身份目录权限）；恢复后 supervisor 自动重置退避",
        context: { ...context, layer: "hub-connector-supervisor" },
        status: "open",
        resolution: null,
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      });
    },
  });
  const app = buildHttpApp(
    controllers,
    logger,
    options.staticRoot ?? path.resolve(import.meta.dirname, "../..", "web/dist"),
    mahjongRoot,
    {
      auth: {
        verifySession: (value) => sessionSigner.verify(value, Date.now()),
        verifyServiceToken,
        controller: authController,
      },
      executionMachines: {
        // 设备全量状态收口 repo（统一注册制：含中枢本机 connector 与全部外部设备）
        deviceStatus: async () => connectorRepo.listDeviceOnlineStatus(),
        conversationExists: async (conversationId) => (await repos.conversation.getById(conversationId)) !== null,
        // 对话动作状态（统一注册制：全机器动作都在 central registry）
        listConversationRemoteActions: async (conversationId, limit) => {
          // 最近优先（DESC——ASC LIMIT 会截掉最新动作）；列裁剪到展示面
          const rows = await remoteActionRegistry.listByConversation(conversationId, limit ?? 50, "desc");
          return rows.map(r => ({
            actionId: r.actionId, deviceId: r.deviceId, actionType: r.actionType,
            status: r.status, error: r.error, createdAt: r.createdAt, settledAt: r.settledAt,
          }));
        },
      },
      connectorPair: new ConnectorPairController(connectorRepo, logger),
      connectorOnboarding: new ConnectorOnboardingController(
        new IssueConnectorPairingCode(connectorRepo),
        {
          filePath: path.join(connectorPackageRoot, "packages", "connector", "release", connectorCliFileName),
          fileName: connectorCliFileName,
          version: connectorCliVersion,
        },
        logger,
        connectorRepo,
        { hub: { filePath: path.join(connectorPackageRoot, "packages", "connector", "release", connectorAppFileName), fileName: connectorAppFileName, version: connectorCliVersion }, platforms: connectorAppArtifacts },
      ),
    },
  );

  // 飞书长连接启动（原 startServer 内的副作用，装配语义上属于"启动平台集成"）
  // 捕获 stopFeishu 句柄接入 dispose 链（防 WSClient 重连阻止退出）
  // 静态线退役——启动句柄仅由扫码线持有（feishu-scan.ts），dispose 链不再有 feishuStop

  /** 等待所有 ensure 完成后再启动 scheduler，确保新创建的 scheduled task 被遍历到。
   *  与旧 main() 的差异：buildApp 会 await 这两个 ensure 再返回（确定性更高，无 LLM 调用、耗时极小）。 */
  await Promise.allSettled([healingInit, recruitingInit]);
  if (options.startScheduler ?? true) {
    schedulerService.start().catch((err) => {
      logger.error(`Failed to start scheduler: ${err}`);
    });
  }

  // 重启自动恢复服务重建（8/28 同名机制被 误删后按 invoke 模型回归）。
  // 补扫已删除（9/17 重启风暴实证）——只恢复队列里的中断 invoke。
  // 装配在 agentInvoker 之后（invokeFn 闭包捕获）；fire-and-forget 不阻塞服务就绪。
  if (handoffWriteFence || (options.startResume ?? true)) {
    const bootEpoch = Date.now();
    const keyedHandoff = handoffWriteFence && new KeyedHandoffRegistration(db, handoffWriteFence,
      otterId => agentGateway.invalidateKeyedHandoffSession(otterId));
    const settleUnauthorized = keyedHandoff && (async (otterId: string, claim: { key: string; token: string }) => {
      if (!keyedHandoff.needsUnauthorizedSettlement(claim)) return false;
      const release = await agentGateway.acquireSessionLock(otterId);
      let settled = false;
      try {
        settled = await keyedHandoff.settleUnauthorized(claim, new Date().toISOString());
        return settled;
      } finally {
        release();
        if (settled) wakeAcceptedSignals();
      }
    });
    if (keyedHandoff) agentInvoker.attachWatermarkHandoffAdmission({
      settleUnauthorized,
      admit: input => admitNewWatermarks ? keyedHandoff.admitWatermark(input, bootEpoch) : Promise.resolve(null),
      restore: claim => keyedHandoff.restoreWatermark(claim),
    });
    const resumeService = new ResumeInterruptedService({
      bootEpoch: keyedHandoff ? bootEpoch : undefined,
      exactSignal: handoffSignals && {
        ready: key => handoffSignals.ready(key),
        dispatch: (item, token) => {
          if (!item.triggerEntryId) throw Error("Exact handoff signal has no trigger");
          let first = true;
          let firstError: { error: unknown } | undefined;
          return signalRouter.dispatchHandoffSignal(item.conversationId, item.otterId, item.triggerEntryId, params => {
            const claim = first ? { key: item.invokeId, token } : undefined;
            first = false;
            if (!claim) return agentInvoker.invokeConversation(params);
            return agentInvoker.invokeConversation({ ...params, exactSignalClaim: claim }).catch(error => {
              firstError = { error };
              throw error;
            });
          }).then(() => {
            // The chain engine logs/swallow hop failures. Return the first hop's exact cause.
            if (firstError) throw firstError.error;
          });
        },
      },
      exactWatermark: keyedHandoff && {
        ownsKey: key => keyedHandoff.hasWatermark(key),
        settleUnauthorized,
        invoke: (params, claim) => agentInvoker.invokeConversation({ ...params, exactHandoffClaim: claim }),
      },
      conversationRepo: repos.conversation,
      entryRepo: repos.entry,
      invokeRepo: repos.invoke,
      resumePendingRepo: repos.resumePending,
      dispatchChainEngine,
      invokeFn: (params) => agentInvoker.invokeConversation(params),
      sendSystemEntry: async (conversationId, body) => {
        await uc.sendEntry.createSystemEntry({ conversationId, body });
      },
      healingRepo: repos.healingEvent,
      logger,
      // 恢复路由与摘要共用 central registry；原机在线状态与工具 gate 同源。
      remoteActions: remoteActionRegistry,
      machinePool: () => machinePoolSnapshot(() => connectorRepo.listDeviceOnlineStatus()),
    });
    const wakeAcceptedSignals = () => {
      logger.debug("Waking accepted handoff signals");
      void resumeService.resume({ handoffReady: true });
    };
    if (handoffSignals) agentInvoker.attachHandoffSignalWake(wakeAcceptedSignals);
    connectorGateway.onDeviceOnline((deviceId) => {
      void resumeService.resume({ deviceOnline: deviceId }).catch((err) => {
        logger.error("Resume after connector online failed", err instanceof Error ? err : new Error(String(err)), { deviceId });
      });
    });
    // 先挂上线重查再拉起受管 connector，避免首次 hello 早于监听器而丢恢复触发。
    if (hubConnectorMode === "managed") {
      await hubConnectorSupervisor.start().catch((err) => {
        logger.error("hub connector supervisor start failed (machine pool without hub machine until restart)", err instanceof Error ? err : new Error(String(err)));
      });
    } else {
      logger.info("hub connector is externally managed; supervisor start skipped");
    }
    resumeService.resume().catch((err) => {
      logger.error("Resume interrupted service failed", err instanceof Error ? err : new Error(String(err)));
    });
  }

  const closeNativeConnector = nativeMcp ? await listenNativeConnector(nativeMcp.socket, connectorGateway) : () => undefined;
  const closeAgentRuntime = async () => {
    agentInvoker.beginHostShutdown();
    await agentGateway.close().catch(error => logger.warn('Agent gateway shutdown failed', {
      error: error instanceof Error ? error.message : String(error),
    }));
    await agentInvoker.drainAcceptedStops();
  };
  let disposed = false;
  return {
    app, db, config, logger, controllers,
    usecases: uc, repos, agentGateway, agentInvoker, schedulerService,
    queryEmbedding, liveEmbedding, backfillEmbedding,
    embeddingService: liveEmbedding, modelPool, retryWorkerRef, postListenInit,
    /** connector WSS 网关（main 传给 listen 挂 upgrade；
     *  dispose 链关通道——在途连接按 hub-restart 收尾） */
    connectorGateway,
    executionMachines,
    get retryWorker() { return retryWorkerRef.current; },
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      // 停延迟 reconcile 定时器（防进程退出后回调炸）
      if (delayedReconcileTimer) clearTimeout(delayedReconcileTimer);
      // 只停自己拉起的受管子进程；外部 unit 由 systemd 独立管理，Hub 退出不得连带停止。
      if (hubConnectorMode === "managed") {
        await hubConnectorSupervisor.stop().catch(() => { /* 子进程兜底走 ppid watch */ });
      }
      // 关 connector WSS 网关（在途连接 hub-restart 收尾 + 停扫描定时器）
      try { connectorGateway.dispose(); } catch { /* best-effort */ }
      closeNativeConnector();
      // 停飞书长连接 WSClient（重连机制会阻止退出，根因之四）
      feishuScan.disposeAll(); // 扫码线持有全部飞书 WS 句柄，dispose 时统一停（原 feishuStop 随静态线退役）
      // 停微信长轮询通道——否则 SIGINT/SIGTERM 时
      // fetch 挂到超时、notifyStop 不调用、服务端不知客户端已断
      weixinPollers?.forEach((p) => p.stop());
      // web 登录热启动的轮询同样要停（dispose 单独数组）
      extraWeixinPollers.forEach((p) => p.stop());
      // 扫码飞书运行时统一停（同款——WSClient 重连阻退出 + 出站成对注销）
      feishuScan.disposeAll();
      // 防御性清空通道状态注册表（防未来加事件监听/定时器泄漏）
      registry?.clear();
      schedulerService.stop();
      // 先等源投影与 embedding 在途写入结束，再关 DB。
      await stopEntryProjectionWorker(projectionWorkerRef.current);
      retryWorkerRef.current?.stopSync();
      // 巡检 worker 统一停（原 RHI/Signal Aging/运行时对账/Embedding Retry 的定时器）。
      // start 已移至 initAgentAndScheduler 之后；stop 幂等（timer/inflight 均空安全），
      // 未 start 时调 stop 仅多一条 info 日志，无需防御标志。
      await patrolWorker.stop();
      // await metric flush 到文件，确保进程退出前数据落盘
      try {
        await metricsRegistry.dispose();
      } catch (err) {
        logger.error("Metrics dispose failed", err instanceof Error ? err : undefined);
      }
      await closeAgentRuntime();
      disposeEmbedding();
      shutdownDatabase(db, logger);
      if ("flush" in logger && typeof logger.flush === "function") { (logger as PinoLogger).flush(); }
    },
  };
}
