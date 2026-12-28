import type { Context } from "hono";
import type { AppConfig } from "@frameworks/config";
import type { Logger } from "@usecases/ports/logger";
import type { ModelPool } from "@frameworks/llm/model-pool";
import type { ModelPoolLike } from "@usecases/ports/model-pool-like";
import type { AgentInvoker } from "@interface-adapters/agent-runtime/agent-invoker";
import type { SettingsConfig } from "@interface-adapters/http/controllers/settings-controller";
import type { SchedulerService } from "@usecases/scheduler/scheduler-service";
import type { SimpleCronParser } from "@frameworks/scheduler/cron-parser";
import type { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import type { SignalRouter } from "@usecases/conversation/signal-router";
import type { MessageBroadcaster } from "@usecases/im/message-broadcaster";
import type { EmbeddingGateway, EmbeddingHealthSnapshot } from "@usecases/memory/embedding-gateway";
import type { OtterConfigProvider } from "@usecases/ports/otter-config-provider";
import type { QueryOtterProfile } from "@usecases/otter/query-otter-profile";
import type { ProcessInboundRecruit } from "@usecases/recruiting/process-inbound-recruit";
import type { GetBridgeStatus } from "@usecases/recruiting/get-bridge-status";
import type { UseCases, Repositories } from "./types";
import type { AttachmentRepository } from "@usecases/conversation/attachment-repository";
import type { SettingsRepository } from "@usecases/settings/settings-repository";
import { updateDefaultModelInYaml, resolveConfigPath } from "@frameworks/config-service";
import type { FeatureRepository } from "@usecases/document/feature-repository";
import type { ResearchRepository } from "@usecases/document/research-repository";
import * as path from "node:path";
import { NodeFileSystem } from "@frameworks/file-system/node-file-system";
import { BackgroundStore } from "@usecases/settings/background-store";
import { BackgroundController } from "@interface-adapters/http/controllers/background-controller";
/** 多模态（审视修复）：注入服务（usecases 层策略） */
import { AttachmentInjectionService } from "@usecases/conversation/attachment-injection-service";
import { ConversationController } from "@interface-adapters/http/controllers/conversation-controller";
import { OtterController } from "@interface-adapters/http/controllers/otter-controller";
import { MessageController } from "@interface-adapters/http/controllers/message-controller";
import { InvokeController } from "@interface-adapters/http/controllers/invoke-controller";
import { EntryController } from "@interface-adapters/http/controllers/entry-controller";
import { MemoryController } from "@interface-adapters/http/controllers/memory-controller";
import { SkillController, type SkillDirectory } from "@interface-adapters/http/controllers/skill-controller";
import { PromptController, type PromptDirectory } from "@interface-adapters/http/controllers/prompt-controller";
import { HealthController } from "@interface-adapters/http/controllers/health-controller";
import { InboundController } from "@interface-adapters/http/controllers/inbound-controller";
import { KeyInfoController } from "@interface-adapters/http/controllers/key-info-controller";
import type { ManageKeyInfo } from "@usecases/conversation/manage-key-info";
import { SettingsController } from "@interface-adapters/http/controllers/settings-controller";
import { ScheduledTaskController } from "@interface-adapters/http/controllers/scheduled-task-controller";
import { MatterController } from "@interface-adapters/http/controllers/matter-controller";
import { UnfurlController } from "@interface-adapters/http/controllers/unfurl-controller";
import { ConnectionController } from "@interface-adapters/http/controllers/connection-controller";
import { RhiController } from "@interface-adapters/http/controllers/rhi-controller";
import { RsiController } from "@interface-adapters/http/controllers/rsi-controller";
import type { RsiScanService } from "@usecases/rsi/scan-service";
import { WorkLedgerController } from "@interface-adapters/http/controllers/work-ledger-controller";
import { WorkLedgerReportBuilder } from "@usecases/health/work-ledger-report";
import { WorkDetailReportBuilder } from "@usecases/health/work-detail-report";
import { ModelEfficiencyReportBuilder } from "@usecases/health/model-efficiency-report";
import { AttachmentController } from "@interface-adapters/http/controllers/attachment-controller";
import { WorkspaceController } from "@interface-adapters/http/controllers/workspace-controller";
import { WeixinConnectionController } from "@interface-adapters/http/controllers/weixin-connection-controller";
import type { WeixinLoginSessionPort, WeixinAccountStorePort } from "@interface-adapters/http/controllers/weixin-connection-controller";
import { FeishuConnectionController } from "@interface-adapters/http/controllers/feishu-connection-controller";
import type { FeishuLoginSessionPort, FeishuAppStorePort } from "@interface-adapters/http/controllers/feishu-connection-controller";
import { ChannelController } from "@interface-adapters/http/controllers/channel-controller";
import { ActivityController } from "@interface-adapters/http/controllers/activity-controller";
import type { ChannelStatusRegistry } from "@usecases/channel/channel-status";
import type { RhiScanWorker } from "@usecases/health/rhi-scan-worker";
import type { SignalRepository } from "@usecases/health/signal-repository";
import type { SignalEventRepository } from "@usecases/signal/signal-event-repository";
import type { HealthSnapshotRepository } from "@usecases/health/health-snapshot-repository";
/** 三麻将局域装配（可选） */
import type Database from "better-sqlite3";
import type { SdkInvokePort } from "@usecases/ports/sdk-invoke-port";
import { SqliteFrameStore } from "@usecases/mahjong/room/frames";
import { MAHJONG_DEFAULT_OTTERS_KEY, parseMahjongDefaultOtters } from "@usecases/settings/settings-keys";
import type { OtterRepository } from "@usecases/otter/otter-repository";
import { RoomBus, RoomService } from "@usecases/mahjong/room/room-service";
import { sendGameoverReport } from "@usecases/mahjong/room/gameover-report";
import { SdkOtterGateway } from "@usecases/mahjong/room/otter-adapter";
import { MahjongController } from "@interface-adapters/http/controllers/mahjong-controller";


/** 未配置 inbound 时的空实现，避免 as unknown as 双重断言 */
class NoopInboundController {
  optionsEvents(c: Context) { return c.body(null, 204); }
  receiveEvents(c: Context) { return c.json({ ok: false, error: "inbound not configured" }, 503); }
  getStatus(c: Context) { return c.json({ ok: false, error: "inbound not configured" }, 503); }
}

export interface ControllerDeps {
  uc: UseCases;
  repos: Repositories;
  agentInvoker: AgentInvoker;
  appConfig: AppConfig;
  modelPool: ModelPool;
  settingsRepo: SettingsRepository;
  /** Otter 配置提供方（读 modelAlias 注入 OtterDTO） */
  otterConfigProvider: OtterConfigProvider;
  schedulerService: SchedulerService;
  cronParser: SimpleCronParser;
  dispatchChainEngine: DispatchChainEngine;
  messageBroadcaster?: MessageBroadcaster;
  featureRepo: FeatureRepository;
  researchRepo: ResearchRepository;
  embeddingGateway: EmbeddingGateway;
  getEmbeddingHealth?: () => Promise<EmbeddingHealthSnapshot>;
  processInboundRecruit?: ProcessInboundRecruit;
  inboundApiKey?: string;
  getBridgeStatus?: GetBridgeStatus;
  /** PR-2：面板 profile 聚合端点 */
  queryOtterProfile?: QueryOtterProfile;
  /** RHI 面板 API 依赖（worker + 两个 repo） */
  rhiScanWorker: RhiScanWorker;
  /** RSI v1 独立软指标扫描服务（app.ts 注入；测试未传则不挂 rsi 路由） */
  rsiScanService?: RsiScanService;
  signalRepo: SignalRepository;
  healthSnapshotRepo: HealthSnapshotRepository;
  /** 消息徽章数据源（signal_events 表，与 RHI 的 health 语义池区分） */
  signalEventRepo: SignalEventRepository;
  /** 多模态：附件 repo（message-controller vision 读图 + attachment-controller 文件流） */
  attachmentRepo?: AttachmentRepository;
  attachmentStorageRoot?: string;
  /** 运行时配置文件绝对路径（`--config` 解析后的结果；默认模型写回目标）。
   *  Why：缺省时写回会落到仓库内 config/config.yaml，
   *  与部署实际的 --config 外部路径脱节——此处注入解析结果，保证读写同源。 */
  configPath?: string;
  /** 微信连接管理：登录会话管理 + 账号 store */
  weixinLoginSessions?: WeixinLoginSessionPort;
  weixinAccountStore?: WeixinAccountStorePort;
  onWeixinAccountDeleted?: (accountId: string) => void | Promise<void>;
  /** 飞书扫码连接管理句柄组（bootstrap/feishu-scan.ts 产出） */
  feishuScan?: {
    feishuLoginSessions: FeishuLoginSessionPort;
    feishuAppStore: FeishuAppStorePort;
    provisionFeishuAssistantLine: (appId: string, name: string) => Promise<{ conversationId: string; title: string }>;
    onAppDeleted: (appId: string) => void | Promise<void>;
  };
  /** 微信扫码后按名开助理线（app.ts 注入——依赖 AssistantSessionManager，
   * controllers 层不直接引 usecases 装配产物，经 deps 闭包传递）。第三参 userName 可选——扫码人称呼存 connection.metadata */
  provisionWeixinAssistantLine?: (accountId: string, name: string) => Promise<{ conversationId: string; title: string }>;
  /** 通道状态注册表（统一 IM 页 + 真实健康状态） */
  registry?: ChannelStatusRegistry;
  /** 信号路由器（主入口调度收敛；未注入时 MC/ADS/RIS 降级直连链） */
  signalRouter?: SignalRouter;
  /** 能力库页面数据源（ResourceLoader 适配器）；缺省时路由返回 503 */
  skillDirectory?: SkillDirectory;
  /** 能力库全书——系统提示词分节 + 工具清单数据源 */
  promptDirectory?: PromptDirectory;
  /** 三麻将局域装配（db + SDK 直调口）——齐备才暴露 /api/mahjong 路由 */
  mahjongDeps?: { db: Database.Database; sdkPort: SdkInvokePort };
  /** 麻将默认陪打獭/獭可用性校验的依赖（settings repo + otter repo）——可选注入 */
  mahjongOtterDeps?: {
    settingsRepo: SettingsRepository;
    otterRepo: Pick<OtterRepository, "getByIds">;
  };
}

/** 三麻将局域装配（gateway 不带 conversationId = 纯 session 直调不落对话 entry——/口径） */
function buildMahjongController(deps: ControllerDeps, logger: Logger): MahjongController | undefined {
  if (!deps.mahjongDeps) return undefined;
  const store = new SqliteFrameStore(deps.mahjongDeps.db);
  const rooms = new RoomService({
    store,
    gateway: new SdkOtterGateway(deps.mahjongDeps.sdkPort),
    bus: new RoomBus(),
    logger,
    // 默认陪打獭（settings mahjong.defaultOtters）与獭可用性校验（active 且未 dissolved）
    ...(deps.mahjongOtterDeps
      ? {
          defaultOtters: async () =>
            parseMahjongDefaultOtters(await deps.mahjongOtterDeps!.settingsRepo.get(MAHJONG_DEFAULT_OTTERS_KEY)),
          checkOtterUsable: async (otterId: string): Promise<string | null> => {
            const found = await deps.mahjongOtterDeps!.otterRepo.getByIds([otterId]);
            const otter = found.get(otterId);
            if (!otter) return "otter not found";
            if (otter.status === "dissolved") return "otter dissolved";
            return null;
          },
        }
      : {}),
    // 模块五：局终战报卡——首个 otter 座位挂靠对话发 html-card + 登记 fact
    onGameover: (report) => sendGameoverReport({
      sendEntry: deps.uc.sendEntry,
      conversationRepo: deps.repos.conversation,
      linkResource: (input) => deps.uc.manageKeyInfo.linkResource(input),
      logger,
    }, report),
  });
  // 入座谓词挂接（装配内完成——同 agentDispatchService 先例）——
  // 对话侧对入座獭自动应答「打牌中」不进 LLM（防局中水位换世打穿牌局上下文）
  deps.agentInvoker.attachMahjongSeatQuery({ isSeated: (otterId: string) => rooms.isSeated(otterId) });
  return new MahjongController(rooms, store, logger);
}

function buildChannelController(deps: ControllerDeps) {
  if (!deps.registry) return undefined;
  return new ChannelController(deps.registry, deps.weixinAccountStore);
}

/** KeyInfoController 装配——注入 unfurl 缓存（join 投影）+
 *  登记侧预抓取回调（非阻断包一层异常捕获——抓取失败由 unfurl 控制器落 failed 记录）。 */
function buildKeyInfoController(
  manageKeyInfo: ManageKeyInfo,
  logger: Logger,
  repos: Repositories,
  unfurl: { fetchAndCache: (url: string) => Promise<unknown> },
) {
  const controller = new KeyInfoController(manageKeyInfo, logger, repos.unfurlCache);
  controller.onPrefetch = (url) => {
    void unfurl
      .fetchAndCache(url)
      .catch((err: unknown) => logger.warn(`[unfurl] prefetch failed: ${err instanceof Error ? err.message : String(err)}`));
  };
  return controller;
}

function buildAttachmentInjection(deps: ControllerDeps, appConfig: AppConfig, repos: Repositories, logger: Logger) {
  return new AttachmentInjectionService({
    attachmentRepo: deps.attachmentRepo ?? repos.attachment,
    storageRoot: deps.attachmentStorageRoot ?? appConfig.attachments?.storageRoot ?? "./data/attachments",
    logger,
  });
}

/** SettingsController 配置投影（自 initControllers 拆出控行数）：AppConfig → SettingsConfig。
 *  导出供测试：dbPathAbsolute 的解析语义（服务进程内 path.resolve）需可单测。 */
export function buildSettingsConfig(appConfig: AppConfig): SettingsConfig {
  return {
    port: appConfig.server.port,
    dbPath: appConfig.db.path,
    // 服务自报的绝对路径：在服务进程内 resolve，天然携带服务 cwd——
    // 与 bootstrap/database.ts 打开库时 better-sqlite3 的解析一致，即服务正在用的那份文件。
    dbPathAbsolute: path.resolve(appConfig.db.path),
    embeddingModelPath: appConfig.embedding.modelPath,
    embeddingLocalModelPath: appConfig.embedding.localModelPath,
    embeddingDim: appConfig.embedding.dimensions,
    // 浮动獭开关（im.assistant.web.enabled，DI 启动注入；默认 true）
    assistantWebEnabled: appConfig.im?.assistant?.web?.enabled !== false,
  };
}

/** 活动页控制器（三域台账只读；拆出降 initControllers 行数） */
function buildActivityController(repos: Repositories, logger: Logger) {
  return new ActivityController(
    repos.healingEvent,
    repos.signalEvent,
    repos.dispatchRecord,
    repos.conversation,
    logger,
  );
}

/** 微信连接控制器工厂（拆出降 initControllers 复杂度——函数行数限制） */
function buildWeixinControllerInstance(
  deps: ControllerDeps,
  repos: Repositories,
  logger: Logger,
): WeixinConnectionController | undefined {
  if (!deps.weixinLoginSessions || !deps.weixinAccountStore) return undefined;
  return new WeixinConnectionController({
    loginSessions: deps.weixinLoginSessions,
    accountStore: deps.weixinAccountStore,
    onAccountDeleted: deps.onWeixinAccountDeleted,
    ...(deps.provisionWeixinAssistantLine && { provisionAssistantLine: deps.provisionWeixinAssistantLine }),
    // 账号列表投影助理线（repos.connection 直供，只读）
    ...(repos.connection && { connectionRepo: repos.connection }),
    logger,
  });
}

/** 飞书扫码连接控制器装配（会话/store 任缺则 undefined——路由 404 兼容） */
function buildFeishuScanControllerInstance(deps: ControllerDeps, repos: Repositories, logger: Logger): FeishuConnectionController | undefined {
  const scan = deps.feishuScan;
  if (!scan?.feishuLoginSessions || !scan.feishuAppStore) return undefined;
  return new FeishuConnectionController({
    loginSessions: scan.feishuLoginSessions,
    appStore: scan.feishuAppStore,
    provisionAssistantLine: scan.provisionFeishuAssistantLine,
    onAppDeleted: scan.onAppDeleted,
    ...(repos.connection && { connectionRepo: repos.connection }),
    logger,
  });
}

/** 工作账本 + 模型效率控制器（只读报告）——构建器直接组装，从 initControllers
 *  拆出（max-lines-per-function 守卫） */
function buildWorkLedgerController(repos: Repositories, healthSnapshotRepo: HealthSnapshotRepository, logger: Logger): WorkLedgerController {
  return new WorkLedgerController(
    new WorkLedgerReportBuilder(repos.workLedger, logger),
    new WorkDetailReportBuilder(repos.workLedger),
    new ModelEfficiencyReportBuilder(healthSnapshotRepo),
    logger,
  );
}

/**
 * 默认模型写入口工厂：把运行时配置路径绑定到 updateDefaultModelInYaml。
 *
 * Why：SettingsController 只依赖「写函数」签名，直接注入裸函数会让写回
 * 永远落到仓库默认 config/config.yaml，与部署实际 `--config` 路径脱节（灰度 ECS 现场：
 * release 目录无 config/ → ENOENT → PUT /api/settings 整包 500，改名等字段根本没执行）。
 * 在此处显式绑定解析后的路径，读（loadConfig）写同源。
 */
export function createDefaultModelWriter(
  configPath?: string,
): (alias: string, modelPool: ModelPoolLike, logger: Logger) => void {
  const resolvedConfigPath = resolveConfigPath(configPath);
  return (alias, modelPool, logger) => updateDefaultModelInYaml(alias, modelPool, logger, resolvedConfigPath);
}

// eslint-disable-next-line max-lines-per-function -- 组合根集中装配控制器；每个依赖一行，拆分只会隐藏注入关系
export function initControllers(deps: ControllerDeps, logger: Logger) {
  const { uc, repos, agentInvoker, appConfig, modelPool, settingsRepo, otterConfigProvider, schedulerService, cronParser, dispatchChainEngine, messageBroadcaster, featureRepo, researchRepo, embeddingGateway, processInboundRecruit, inboundApiKey, getBridgeStatus, rhiScanWorker, signalRepo, healthSnapshotRepo, signalEventRepo, signalRouter } = deps;

  /** 微信连接控制器 */
  const weixinController = buildWeixinControllerInstance(deps, repos, logger);
  /** 飞书扫码连接控制器 */
  const feishuController = buildFeishuScanControllerInstance(deps, repos, logger);

  const settings = buildSettingsConfig(appConfig);
  const nodeFs = new NodeFileSystem();
  const rootDir = process.cwd();
  /** unfurl 预览卡控制器（先建实例——的 keyInfo 装配需引用其预抓取） */
  const unfurlController = new UnfurlController(logger, repos.unfurlCache);

  const mahjongController = buildMahjongController(deps, logger);

  /** 多模态（审视修复）：附件注入服务——校验+真图+document 文本组装均在此（usecases 层策略） */
  const attachmentInjection = buildAttachmentInjection(deps, appConfig, repos, logger);

  return {
    conversation: new ConversationController(uc.manageConversation, uc.manageParticipant, settingsRepo, logger, modelPool, uc.webAssistantProvisioner),
    otter: new OtterController(uc.createOtter, uc.dissolveOtter, uc.manageSession, uc.queryOtter, logger, otterConfigProvider, deps.queryOtterProfile, modelPool, agentInvoker),
    message: new MessageController(
      uc.queryMessage, uc.manageReadState, agentInvoker, logger, uc.queryOtter,
      dispatchChainEngine, messageBroadcaster,
      signalEventRepo,
      attachmentInjection,
      signalRouter,
      uc.sendEntry,
      repos.entry,
      repos.invoke,
      // web 助理对话 8h 静默 session 重启检查（HTTP 链补链）
      uc.assistantSession,
      repos.conversation,
    ),
    // 彻底切换：invoke 查询 + 中止 + 重试（自足调度链）
    invoke: new InvokeController(repos.invoke, logger, agentInvoker, dispatchChainEngine, messageBroadcaster),
    // 切换清扫：entries 时间线只读查询端点（前端历史数据源）
    entry: new EntryController(repos.entry, logger, repos.invoke),
    memory: new MemoryController(uc.searchMemory, uc.manageMemory, uc.scanDarkEntries, embeddingGateway, { repo: repos.memory, logger }),
    keyInfo: buildKeyInfoController(uc.manageKeyInfo, logger, repos, unfurlController),
    settings: new SettingsController(settings, settingsRepo, modelPool, logger, createDefaultModelWriter(deps.configPath)),
    background: new BackgroundController(
      new BackgroundStore(path.join(rootDir, "data", "backgrounds")), logger,
    ),
    scheduledTask: new ScheduledTaskController(uc.manageScheduledTask, schedulerService, cronParser, logger),
    // 待办板只读（matters 表 open 清单——右侧栏第五 tab 数据源）
    matter: new MatterController(repos.matter, logger),
    // 链类 unfurl 预览卡——缓存读库 + gh 结构化取数 + pending 三态
    unfurl: unfurlController,    connection: new ConnectionController(uc.manageConnection, logger),
    health: new HealthController(
      featureRepo, researchRepo, embeddingGateway, nodeFs, rootDir, logger, deps.getEmbeddingHealth,
    ),
    rhi: new RhiController(healthSnapshotRepo, signalRepo, rhiScanWorker, logger), workLedger: buildWorkLedgerController(repos, healthSnapshotRepo, logger),
    rsi: deps.rsiScanService ? new RsiController(deps.rsiScanService, logger) : undefined,
    inbound: processInboundRecruit && inboundApiKey
      ? new InboundController(
          inboundApiKey,
          processInboundRecruit,
          getBridgeStatus,
          logger,
        )
      : new NoopInboundController(),
    // 多模态：附件端点（上传 + 文件流）。storageRoot 缺省 ./data/attachments；
    // 审视修复 上传时校验会话存在（隔离语义）
    // 修复：fallback repos.attachment（与上方 MessageController 同模式）——
    // 此前硬性 `deps.attachmentRepo &&` 条件在装配根未显式传参时恒 false，附件路由生产 404
    attachment: new AttachmentController(
      uc.attachmentUpload,
      deps.attachmentRepo ?? repos.attachment,
      deps.attachmentStorageRoot ?? appConfig.attachments?.storageRoot ?? "./data/attachments",
      logger,
      repos.conversation,
    ),
    // 工作区文件浏览（只读）——manageWorkspace 可选注入
    workspace: uc.manageWorkspace ? new WorkspaceController(uc.manageWorkspace, logger) : undefined,
    // 微信连接管理——登录会话管理器注入时挂载
    weixin: weixinController,
    feishuScan: feishuController,
    // 通道状态聚合端点（统一 IM 页 + 真实健康状态）
    channel: buildChannelController(deps),
    // 能力库真数据源。测试环境（无 ResourceLoader）可省略，路由层优雅降级
    skills: deps.skillDirectory ? new SkillController(deps.skillDirectory, logger) : undefined,
    // 能力库全书三编数据源（卷首心法总纲 + 卷末兵器谱）
    prompts: deps.promptDirectory ? new PromptController(deps.promptDirectory, logger) : undefined,
    // 活动页三域台账只读（三 repo + conversation 表 join 在场态）
    activity: buildActivityController(repos, logger),
    // 三麻将局 API（可选装配）
    mahjong: mahjongController,
  };
}
