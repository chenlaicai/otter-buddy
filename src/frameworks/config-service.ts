/* eslint-disable max-lines -- 加 currentConversationBoost 后 453>450；配置字段聚合本文件是设计使然 */
/**
 * 统一配置读取模块。
 * 从 config/config.yaml 读取配置，进行校验，导出不可变配置对象。
 * 替代原 config.ts（process.env 方式）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getRepoRoot } from "@frameworks/repo-root";
import { parseDocument } from "yaml";
// 双 YAML 库并存说明（审视采纳）：js-yaml 仅用于读路径（loadConfig/validate），
// 写路径 updateDefaultModelInYaml 用 yaml 包 parseDocument 保留注释——js-yaml 无此 API。
// 两库对 config.yaml 解析结果逐字段一致（检视獭独立验证）；收敛到单库需另开 issue 评估，暂不动读路径。
import * as yaml from "js-yaml";
import type { Logger } from "@usecases/ports/logger";
import { buildFeaturesConfig, buildRawAttachmentsConfig } from "@frameworks/features-config";

/** 单个模型配置 */
export interface ModelConfig {
  alias: string;
  provider: string;
  model: string;
  apiKey?: string;
  apiBaseUrl?: string;
  /** OpenAI 自定义端点协议：缺省 responses；chat 用于仅兼容 /chat/completions 的网关。 */
  apiFormat?: "responses" | "chat";
  description?: string;
  strengths?: string[];
  weaknesses?: string[];
  contextWindow?: number;
  /** 最大输出 tokens（自定义模型注入 SDK 时携带，缺省回退 provider 模板值，） */
  maxTokens?: number;
  /** 模型输入能力（多模态）：["text"] 或 ["text","image"]。
   *  显式声明后经 models-factory 覆盖 provider 模板默认值（消除隐式继承的静默变更风险）。
   *  SDK downgradeUnsupportedImages 按 Model.input 自动降级非 vision 模型的图片。 */
  input?: Array<"text" | "image">;
  /** 每模型思考深度：session 创建后经 setThinkingLevel 生效。
   *  "off"（默认）= 关闭 thinking；档位映射按模型目录 thinkingLevelMap 决定（如 kimi k3 支持 low/high/max），
   *  配置了映射为 null 的档位时 SDK 自动向上/向下 clamp 到最近可用档。 */
  thinkingLevel?: ThinkingLevel;
  /** 每模型交接阈值（需求变更，2026-09-20）：已用 token 绝对值。
   *  agent-invoker 轮边界检查上轮 ctxTokens 超过此值即触发统一交接（换世+档案）。
   *  按模型必填（不同模型窗口差异大，不共享全局水位线）；旧全局
   *  contextQuality.compactionReserveTokens（预留制）已退役——用户心智从
   *  「窗口−reserve」改为直给「用到 X token 就换世」。例：1M 窗口配 340000。 */
  handoffThresholdTokens: number;
}

/** SDK ThinkingLevel 枚举（pi-ai types.d.ts）——配置校验用 */
const VALID_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = typeof VALID_THINKING_LEVELS[number];

/** 应用配置结构（与原 config.ts 同构） */
export interface AppConfig {
  db: {
    path: string;
    walMode: boolean;
    foreignKeys: boolean;
  };
  server: {
    port: number;
    /** 监听地址。缺省 127.0.0.1（只接受本机/本机反代连接）——
     *  设为 0.0.0.0 等于把中枢直接暴露给网卡上的任何人，声明式身份通道虽已按来源收口，
     *  但仍应只在前置反代/容器编排确实需要时显式放开，并用防火墙限制入站。 */
    host: string;
  };
  /** 外部接入对话的滥用防护；额度按单个海獭对话、Asia/Shanghai 自然日计算。 */
  external: {
    /** 每日 input+output token 上限；0=不限。cache_read/cache_write 不计入。 */
    dailyTokenBudgetPerConversation: number;
    /** 超额时由外部适配器原样回复给用户的文案。 */
    budgetExceededMessage: string;
  };
  memory: {
    rrfK: number;
    /** Vec 权重（0-1），0=纯 FTS，1=纯 Vec，默认 0.4（偏信任 FTS） */
    alpha: number;
    /** Vec 相似度阈值，低于此值的结果被过滤，默认 0.1 */
    vecSimilarityThreshold: number;
    /** Vec 候选池深度（vec0 KNN k），默认 20——独立于 query.limit（原池深=limit 隐式耦合，两路与 FTS 池 50 不对称） */
    vecCandidateLimit: number;
    /** 两路命中（source=both）的加成系数，默认 1.2 */
    bothBoost: number;
    /** 本对话来源条目排序加成系数，默认 1.5 */
    currentConversationBoost: number;
    weightHalfLifeDays: number;
    /** document 层（feature/research）专用半衰期，默认 90 天 */
    weightHalfLifeDaysDocument: number;
    userFlagMultiplier: number;
    frequencyBoostFactor: number;
    /** rerank 融合模式（multiply=现状连乘，additive=归一化加法）。 */
    rerankMode: "multiply" | "additive";
    /** 加法融合系数与偏置。 */
    rerank: {
      wRrf: number;
      wTime: number;
      wFreq: number;
      bUserFlag: number;
      bConv: number;
      freqCap: number;
    };
  };
  embedding: {
    dimensions: number;
    modelPath: string;
    /** 本地模型根目录。设置后走本地加载（不联网下载），modelPath 作为其下子目录名 */
    localModelPath?: string;
    /** worker 脚本路径覆盖（测试用：vitest 下 dist 编译产物不存在于 src 树），默认取本模块同目录的 bge-m3-worker.js */
    workerPath?: string;
    /** worker 线程 execArgv 覆盖（测试用：vitest 注入的 --conditions 会让 worker 内模型库解析错乱），默认继承 process.execArgv */
    workerExecArgv?: string[];
  };
  /** 上下文质量：SDK 兜底层 reserve 配置域。
   * 需求变更（2026-09-20）：应用层交接阈值改为按模型直给制
   *  （ModelConfig.handoffThresholdTokens，已用 token 绝对值），旧全局
   *  compactionReserveTokens（预留制）退役 */
  contextQuality: {
    /** SDK 兜底 reserve（U1 验证后定稿）——SDK threshold 触发线 = 窗口 − 此值。
     * 缺省 50000：1M 窗口下 995K 才触发 SDK 原地压缩（贴溢出点，平时永不触发），
     * 真溢出（overflow，判定独立于 reserve）时 Pi 默认算法救急。
     * 注意方向：reserve 越小触发线越高——「永不触发」靠小 reserve 而非大 reserve */
    sdkOverflowReserveTokens: number;
  };
  llm: {
    /** 默认模型 alias（必须在 models[] 中） */
    default: string;
    /** 模型列表（唯一真相源，至少一条） */
    models: ModelConfig[];
    /** LLM prompt 缓存长留存：true 时 SDK 请求携带
     *  cache_control.ttl="1h"，缓存命中窗口从默认 5 分钟扩到 1 小时。
     *  机制：bootstrap 启动时注入环境变量 PI_CACHE_RETENTION=long，
     *  pi-ai anthropic-messages 适配器读该 env 发 ttl 标记。 */
    cacheLongRetention?: boolean;
    /** Session 热池容量（per-otter 单对象 LRU 池） */
    sessionPoolSize?: number;
    /** Session 热池空闲 TTL（分钟），超过此时间未活跃的条目被驱逐 */
    sessionPoolIdleTtlMinutes?: number;
  };
  circuitBreaker: {
    maxConsecutiveIdentical: number;
    maxPerEventTimeMs: number;
    slidingWindowSize: number;
    slidingWindowRepeat: number;
    maxRepeatAfterWarning: number;
    outputGuard: {
      enabled: boolean;
      /** 退化检测器参数（双机制） */
      detector: {
        windowLength: number;
        maxWindowRepeats: number;
        minBlockLength: number;
        distinctRatioThreshold: number;
      };
    };
    streamingTimeoutMs: number;
    /** 首字节超时：prompt 后无 delta 的挂死保护 */
    firstByteTimeoutMs: number;
    /** 熔断创建的 session 年龄窗口阈值（ms）——超过此时间视为「已证明健康」，允许再次熔断 */
    healthySessionThresholdMs: number;
  };
  /** 微信通道——协议直连 ilink，无需 appId/Secret（扫码授权） */
  weixin?: {
    /** ilink 网关 base URL（默认 https://ilinkai.weixin.qq.com） */
    baseUrl?: string;
    /** 账号/游标持久化目录（默认 ./data/weixin） */
    stateDir?: string;
    /** 搭档的微信 ilink_user_id（命令门禁锚定） */
    partnerUserId?: string;
    /** 静默多久（分钟）后发 context_token 预警（默认 60；显式 0 关闭。同一静默期只提醒一次，cooldown 键退役） */
    contextTokenWarnMinutes?: number;
  };
  /**  IM 助理模式（免绑定自动开户；对话永续 + 8h 静默换 session） */
  im?: {
    assistant?: {
      /** 助理态总开关（默认 true；关闭时微信私聊/飞书 p2p 回退拒聊提示） */
      enabled?: boolean;
      /** session 静默重启阈值小时数（last-entry 距今，默认 8；旧名 rotationHours 已废弃） */
      sessionIdleHours?: number;
      /** 助理线模型（自动开户的对话大獭用此模型；缺省 = 全局 default）。
       * web 助理共用此配置值（对话实例各自独立——改配置后 web 助理下个 session 生效） */
      modelAlias?: string;
      /** web 助理（浮动獭）总开关（默认 true；关闭时前端浮动獭不挂载，
       *  降级入口 = 侧栏 web 助理对话页。DI 启动注入，改配置需重启进程生效） */
      web?: {
        enabled?: boolean;
      };
    };
  };
  inbound?: {
    recruiting?: {
      apiKey: string;
    };
  };
  /** Web 端 base URL,用于 IM 信道 html-card 占位符拼接跳转链接 */
  web?: {
    baseUrl?: string;
  };
  /** 统一接入登录：登录口令配置。
   *  ownerPassword 显式指定时优先于 data/owner-password 文件（口令值源只有这两级，env 已不参与）。
   *  缺省 undefined = 未配置，回退 data/owner-password 文件 / 首启自动生成。 */
  auth?: {
    ownerPassword?: string;
    /** 服务令牌：持有者可用 `Authorization: Bearer <token>` 以服务身份访问 HTTP 面。
     *  外部来源（跳反代／跨主机）唯一可编程凭据——声明式身份头只对本机直连生效，不能跨反代用。
     *  缺省不开启（未配置 = 该通道不存在）。 */
    serviceToken?: string;
  };
  /** 附件配置（多模态）。缺省全部用内置默认值 */
  attachments?: {
    /** 存储根目录（相对仓库根或绝对路径，默认 ./data/attachments） */
    storageRoot?: string;
    /** 图片大小上限（字节，默认 10MB）——Content-Length 预检 + 流式计数双重限制 */
    maxImageBytes?: number;
    /** 文档大小上限（字节，默认 20MB） */
    maxDocumentBytes?: number;
  };
  /** 功能开关：三态——true/false 显式生效；undefined=未配置，
   *  由装配层（feature-gates.ts）按 DB 存量任务推断后再走缺省值 */
  features: {
    /** self-healing 自愈分析（海獭系统优化，缺省 false——除作者外无人关心） */
    selfHealing: boolean | undefined;
    /** 招聘桥接（个人场景，缺省 false；关闭时 webhook 一并下线） */
    recruiting: boolean | undefined;
  };
}

/**
 * 更新 config.yaml 中的 llm.default 字段。
 * config.yaml 是默认模型的唯一真相源（替代原 settings DB 覆盖机制）。
 * 调用方须传运行时解析出的 configPath（resolveConfigPath 返回值 / buildApp 的 configPath），
 * 否则写回会落到仓库默认位置，与 `--config` 部署形态脱节。
 * Why: 用 write-to-temp + rename 而非 writeFileSync 同路径——
 * 同路径 writeFileSync 是 truncate+write，进程崩溃时会丢失原文件；
 * rename 在同文件系统下是原子操作，保证不会写到一半损坏配置。
 */
export function updateDefaultModelInYaml(
  alias: string,
  modelPool: { hasModel(alias: string): boolean },
  logger?: Logger,
  configPath: string = CONFIG_PATH,
): void {
  if (!modelPool.hasModel(alias)) {
    throw new Error(`模型别名 "${alias}" 不存在于 config.yaml models[] 中`);
  }

  // Why: parseDocument 而非 yaml.load+dump——config.yaml 有 52 行注释（约占 40%），
  // dump 序列化会全部丢失，parseDocument 的 Document 模型保留源注释。
  // lineWidth: 0 禁止长行折行、flowCollectionPadding: false 保持 flow 序列原格式（["a"] 不变 [ "a" ]），
  // 对齐原 dump lineWidth: -1 的最小 diff 语义：round-trip 后与变更无关的行逐字节不变。
  // 此处用 yaml 包（eemeli/yaml）的 parseDocument；js-yaml 仅 loadConfig 读路径继续使用，
  // 避免扩大解析行为变化面。
  const doc = parseDocument(fs.readFileSync(configPath, "utf8"));
  if (doc.errors.length > 0) {
    throw new Error(`config.yaml 解析失败: ${doc.errors[0]?.message ?? "unknown error"}`);
  }

  if (doc.getIn(["llm", "default"]) === alias) return; // 无需更新

  // setIn 在 llm 块缺失时自动创建中间节点，对齐原 `if (!raw.llm) raw.llm = {}` 语义
  doc.setIn(["llm", "default"], alias);
  const content = doc.toString({ lineWidth: 0, flowCollectionPadding: false });

  // Why: write-to-temp + rename —— rename 在同文件系统下是原子的，
  // 避免 truncate+write 模式下进程崩溃导致配置文件损坏
  const tmpPath = configPath + ".tmp";
  // Why：配置文件可能含凭据（API key / ownerPassword）。writeFileSync 新建临时文件走默认 mode
  // （受 umask 影响，常见 0644），rename 后原 0600 就被放宽了。沿用原文件 mode，取不到时保守 0600。
  let fileMode = 0o600;
  try {
    fileMode = fs.statSync(configPath).mode & 0o777;
  } catch {
    // 目标文件尚不存在：保留保守默认
  }
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: fileMode });
  fs.chmodSync(tmpPath, fileMode);
  fs.renameSync(tmpPath, configPath);

  if (logger) {
    logger.info(`config.yaml llm.default 已更新为: ${alias}`);
  }
}

/** config.yaml 的原始 YAML 结构 */
interface RawConfig {
  server?: { port?: number; host?: string };
  external?: {
    dailyTokenBudgetPerConversation?: number;
    budgetExceededMessage?: string;
  };
  database?: {
    path?: string;
    walMode?: boolean;
    foreignKeys?: boolean;
  };
  llm?: {
    default?: string;
    /** LLM prompt 缓存长留存开关（缺省 true） */
    cacheLongRetention?: boolean;
    /** Session 热池容量 */
    sessionPoolSize?: number;
    /** Session 热池空闲 TTL（分钟） */
    sessionPoolIdleTtlMinutes?: number;
    models?: Array<{
      alias?: string;
      /** 是否启用（缺省 true）；false 时保留 YAML 条目但不进入运行时模型池。 */
      enabled?: boolean;
      provider?: string;
      model?: string;
      apiKey?: string;
      apiBaseUrl?: string;
      apiFormat?: "responses" | "chat";
      description?: string;
      strengths?: string[];
      weaknesses?: string[];
      contextWindow?: number;
      maxTokens?: number;
      input?: Array<"text" | "image">;
      thinkingLevel?: ThinkingLevel;
      handoffThresholdTokens?: number;
    }>;
  };
  memory?: {
    rrfK?: number;
    alpha?: number;
    vecSimilarityThreshold?: number;
    vecCandidateLimit?: number;
    bothBoost?: number;
    /** 本对话来源条目排序加成系数（默认 1.5） */
    currentConversationBoost?: number;
    weightHalfLifeDays?: number;
    /** document 层专用半衰期（天），默认 90 */
    weightHalfLifeDaysDocument?: number;
    userFlagMultiplier?: number;
    frequencyBoostFactor?: number;
    /** rerank 融合模式（multiply | additive）。 */
    rerankMode?: "multiply" | "additive";
    /** 加法融合系数（snake_case，对应 AppConfig.memory.rerank）。 */
    rerank?: {
      w_rrf?: number;
      w_time?: number;
      w_freq?: number;
      b_user_flag?: number;
      b_conv?: number;
      freq_cap?: number;
    };
  };
  embedding?: {
    dimensions?: number;
    modelPath?: string;
    localModelPath?: string;
  };
  contextQuality?: {
    /** 需求变更（2026-09-20）：compactionReserveTokens 退役（按模型
     *  handoffThresholdTokens 直给制取代，见 ModelConfig）；此键残留时 validate 报错引导迁移 */
    sdkOverflowReserveTokens?: number;
  };
  circuitBreaker?: {
    maxToolCalls?: number;
    maxConsecutiveIdentical?: number;
    maxPerEventTimeMs?: number;
    warningThreshold?: number;
    slidingWindowSize?: number;
    slidingWindowRepeat?: number;
    maxRepeatAfterWarning?: number;
    outputGuard?: {
      enabled?: boolean;
      detector?: {
        windowLength?: number;
        maxWindowRepeats?: number;
        minBlockLength?: number;
        distinctRatioThreshold?: number;
      };
    };
    streamingTimeoutMs?: number;
    firstByteTimeoutMs?: number;
    healthySessionThresholdMs?: number;
  };
  // （搭档拍板）：feishu 静态段全量移除——扫码为唯一接入方式，config.yaml 的 feishu 段
  // 不再读入（残留段被静默忽略，启动无 warn）。历史迁移期已结束。
  weixin?: {
    /** ilink 网关（默认 https://ilinkai.weixin.qq.com） */
    baseUrl?: string;
    /** 账号/游标持久化目录（默认 ./data/weixin） */
    stateDir?: string;
    /** 搭档的微信 ilink_user_id（命令门禁） */
    partnerUserId?: string;
    /** 静默多久（分钟）后发 context_token 预警（同一静默期只提醒一次，cooldown 键退役） */
    contextTokenWarnMinutes?: number;
  };
  im?: {
    assistant?: {
      enabled?: boolean;
      sessionIdleHours?: number;
      modelAlias?: string;
      web?: {
        enabled?: boolean;
      };
    };
  };
  inbound?: {
    recruiting?: {
      apiKey?: string;
    };
  };
  web?: {
    baseUrl?: string;
  };
  auth?: {
    serviceToken?: string;
    ownerPassword?: string;
  };
  attachments?: {
    storageRoot?: string;
    maxImageBytes?: number;
    maxDocumentBytes?: number;
  };
  features?: {
    selfHealing?: boolean;
    recruiting?: boolean;
  };
}

// eslint env 说明：mjs 无 TS 环境，btoa 在 node 22+ 全局可用
// Why: 配置路径基于代码位置解析，cwd 非项目根（systemd/容器 ENTRYPOINT）也能读到
const CONFIG_PATH = path.resolve(getRepoRoot(), "config/config.yaml");

/**
 * 解析运行时应读写的配置文件绝对路径。
 *
 * Why：读路径早已支持 `--config <外部路径>`（loadConfig 的 configPath 参数），
 * 但写路径（updateDefaultModelInYaml 的默认参数）固定指向仓库内 config/config.yaml——
 * 部署形态把配置放到仓库之外时（如 ECS 灰度 `--config /etc/otter-buddy-gray/config.yaml`），
 * 写回落到不存在的 <release>/config/config.yaml（ENOENT），PUT /api/settings 整包 500。
 * 读写必须同源，统一从本函数取路径。
 */
export function resolveConfigPath(configPath?: string): string {
  return configPath ? path.resolve(configPath) : CONFIG_PATH;
}

const VALID_PROVIDERS = ["openai", "anthropic", "kimi-coding", "openai-codex"];

/** 取值或默认值 */
function d<T>(value: T | undefined, fallback: T): T {
  return value !== undefined ? value : fallback;
}

type RawModelConfig = NonNullable<NonNullable<RawConfig["llm"]>["models"]>[number];

/** 校验启用条目的连接与运行参数；禁用条目不进入此路径。 */
// eslint-disable-next-line complexity -- 模型连接字段校验内聚一函数，拆分反而碎
function validateEnabledModel(m: RawModelConfig): void {
  if (!m.provider) throw new Error(`配置校验失败: llm.models["${m.alias}"].provider 为必填字段`);
  if (!m.model) throw new Error(`配置校验失败: llm.models["${m.alias}"].model 为必填字段`);
  if (!VALID_PROVIDERS.includes(m.provider)) {
    throw new Error(`配置校验失败: llm.models["${m.alias}"].provider 必须是 ${VALID_PROVIDERS.join(" / ")}，当前值: ${m.provider}`);
  }
  if (m.apiFormat !== undefined && m.apiFormat !== "responses" && m.apiFormat !== "chat") {
    throw new Error(`配置校验失败: llm.models["${m.alias}"].apiFormat 必须是 responses / chat，当前值: ${m.apiFormat}`);
  }
  if (m.apiFormat !== undefined && m.provider !== "openai") {
    throw new Error(`配置校验失败: llm.models["${m.alias}"].apiFormat 仅支持 provider=openai，当前 provider: ${m.provider}`);
  }
  // openai-codex 是 OAuth 订阅 provider：端点与鉴权由 SDK 内置固定，配了 apiKey/apiBaseUrl 会
  // 触发自定义 provider 构造路径，在启动深处报 "Unsupported LLM provider type"（报错位与根因不符）
  if (m.provider === "openai-codex" && (m.apiKey || m.apiBaseUrl)) {
    throw new Error(`配置校验失败: llm.models["${m.alias}"] 为 openai-codex（ChatGPT 订阅 OAuth）时不支持 apiKey/apiBaseUrl——鉴权由 npm run codex:login 写入的凭证仓提供`);
  }
  if (m.apiFormat !== undefined && !m.apiBaseUrl && !m.apiKey) {
    throw new Error(`配置校验失败: llm.models["${m.alias}"].apiFormat 仅在配置 apiBaseUrl 或 apiKey 的自定义 OpenAI provider 中生效`);
  }
  // thinkingLevel 枚举校验（档位→模型的实际映射交给 SDK thinkingLevelMap clamp，配置层只挡非法词）
  if (m.thinkingLevel !== undefined && !VALID_THINKING_LEVELS.includes(m.thinkingLevel)) {
    throw new Error(`配置校验失败: llm.models["${m.alias}"].thinkingLevel 必须是 ${VALID_THINKING_LEVELS.join(" / ")}，当前值: ${m.thinkingLevel}`);
  }
  // 需求变更（2026-09-20）：交接阈值按模型必填（已用 token 绝对值）。
  // 每模型单独水位线——不同模型窗口差异大（128K 与 1M 不共享一条线），不设全局缺省
  if (typeof m.handoffThresholdTokens !== "number" || !Number.isFinite(m.handoffThresholdTokens) || m.handoffThresholdTokens <= 0) {
    throw new Error(
      `配置校验失败: llm.models["${m.alias}"].handoffThresholdTokens 为必填数字（已用 token 绝对值，超过即触发统一交接）。` +
      `例：1M 窗口配 340000、128K 窗口配 40000`,
    );
  }
}

/**
 * 校验模型配置（llm.models[]）。
 * 填充 default 值（缺省时取第一个启用模型）。
 */
function validateModels(raw: RawConfig): void {
  const models = raw.llm!.models!;

  // 先校验所有条目的身份与开关；禁用条目保留在 YAML，但无需具备可初始化的连接参数。
  for (const m of models) {
    if (!m.alias) throw new Error("配置校验失败: llm.models[] 中存在缺少 alias 的条目");
    if (m.enabled !== undefined && typeof m.enabled !== "boolean") {
      throw new Error(`配置校验失败: llm.models["${m.alias}"].enabled 必须是布尔值`);
    }
    if (m.enabled !== false) validateEnabledModel(m);
  }

  // 校验 alias 唯一性
  const aliases = models.map(m => m.alias!);
  const duplicates = aliases.filter((a, i) => aliases.indexOf(a) !== i);
  if (duplicates.length > 0) {
    throw new Error(`配置校验失败: llm.models[] 中存在重复的 alias: ${duplicates.join(", ")}`);
  }

  resolveDefaultModel(raw, models);
}

/** 校验默认模型属于启用集合；缺省时取第一个启用条目。 */
function resolveDefaultModel(raw: RawConfig, models: RawModelConfig[]): void {
  const aliases = models.map(m => m.alias!);
  const enabledModels = models.filter(m => m.enabled !== false);
  const enabledAliases = enabledModels.map(m => m.alias!);
  if (enabledModels.length === 0) {
    throw new Error("配置校验失败: llm.models[] 至少需要一个启用的模型条目（enabled 缺省为 true）");
  }

  // 禁用条目保留在 YAML，但不属于运行时可选模型。
  if (raw.llm!.default && !aliases.includes(raw.llm!.default)) {
    throw new Error(`配置校验失败: llm.default "${raw.llm!.default}" 不在 models[] 中。可用 alias: ${aliases.join(", ")}`);
  }
  if (raw.llm!.default && !enabledAliases.includes(raw.llm!.default)) {
    throw new Error(`配置校验失败: llm.default "${raw.llm!.default}" 指向已禁用的模型条目（enabled: false）。已启用 alias: ${enabledAliases.join(", ")}`);
  }

  if (!raw.llm!.default) {
    raw.llm!.default = enabledModels[0].alias;
  }
}

/** 校验必填字段和类型，失败直接抛异常（导出供测试） */
export function validate(raw: RawConfig): asserts raw is RawConfig & { llm: { default: string; models: NonNullable<NonNullable<RawConfig["llm"]>["models"]> } } {
  if (!raw.llm?.models || raw.llm.models.length === 0) {
    throw new Error("配置校验失败: llm.models[] 为必填字段（至少一个模型条目，单模型配置也请写为一条 models[] 条目）");
  }
  // 需求变更（2026-09-20）：compactionReserveTokens 退役 fail-closed——
  // 残留旧键直接报错引导迁移（静默忽略会让用户以为全局水位线还在生效）
  if ((raw.contextQuality as Record<string, unknown> | undefined)?.compactionReserveTokens !== undefined) {
    throw new Error(
      "配置校验失败: contextQuality.compactionReserveTokens 已退役（F20260920uhuc 需求变更）。" +
      "交接阈值改为按模型配置：llm.models[].handoffThresholdTokens（已用 token 绝对值）。" +
      "迁移公式：handoffThresholdTokens = 模型 contextWindow − 旧 compactionReserveTokens",
    );
  }
  // bashGuard.allowedEgressDomains 已随 B 类外发判定退役——残留键报错引导删除
  // （静默忽略会让搭档以为白名单还在生效，与 compactionReserveTokens 同一理）
  if ((raw as Record<string, unknown>).bashGuard !== undefined) {
    throw new Error(
      "配置校验失败: bashGuard 已退役（F20261109bexfz，B 类外发域名表判定删除）。" +
      "curl/wget 的 POST/PUT 不再看目的地，无需白名单；请从 config.yaml 删除 bashGuard 节。",
    );
  }
  validateModels(raw);
  validateAssistantModelAlias(raw);

  if (raw.server?.port !== undefined && typeof raw.server.port !== "number") {
    throw new Error("配置校验失败: server.port 必须是数字");
  }
  validateServerHostConfig(raw);
  validateAuthConfig(raw);
  validateExternalConfig(raw);

  // contextTokenWarn* 非数字时下游 Math.max 返回 NaN → 预警条件双旁路 → 每 35s 轰炸全部用户
  if (raw.weixin) validateWeixinWarnConfig(raw.weixin);
}

/** 监听地址校验：非字符串/空白/带协议或路径一律 fail-fast——
 *  写成 `http://127.0.0.1` 这类值传给 node 会变成「查 DNS 失败」的运行时错误，启动期拦下更省事。 */
function validateServerHostConfig(raw: RawConfig): void {
  const host = raw.server?.host;
  if (host === undefined) return;
  if (typeof host !== "string" || host.trim() === "") {
    throw new Error("配置校验失败: server.host 必须是非空字符串（如 127.0.0.1 / 0.0.0.0 / ::1）");
  }
  if (host.includes("/")) {
    throw new Error("配置校验失败: server.host 只填监听地址，不含协议与路径（如 127.0.0.1，而非 http://127.0.0.1）");
  }
}

/** 监听地址归一化：空白/未配置一律回落 127.0.0.1——
 *  缺省值不能是「node 默认绑全部接口」，那正是本项要收的口。 */
function buildServerHost(raw: RawConfig): string {
  const host = typeof raw.server?.host === "string" ? raw.server.host.trim() : "";
  return host === "" ? "127.0.0.1" : host;
}

function validateExternalConfig(raw: RawConfig): void {
  const budget = raw.external?.dailyTokenBudgetPerConversation;
  if (budget !== undefined && (typeof budget !== "number" || !Number.isInteger(budget) || budget < 0)) {
    throw new Error("配置校验失败: external.dailyTokenBudgetPerConversation 必须是非负整数（0=不限）");
  }
  const message = raw.external?.budgetExceededMessage;
  if (message !== undefined && (typeof message !== "string" || message.trim().length === 0)) {
    throw new Error("配置校验失败: external.budgetExceededMessage 必须是非空字符串");
  }
}

/** （delta 检视）：auth.ownerPassword 非字符串（如 YAML 裸数字 123456）
 *  会在 buildAuthConfig 裸 TypeError——此处 fail-fast 给引导性报错（与 server.port 同语义）。 */
function validateAuthConfig(raw: RawConfig): void {
  if (raw.auth?.ownerPassword !== undefined && typeof raw.auth.ownerPassword !== "string") {
    throw new Error(
      "配置校验失败: auth.ownerPassword 必须是字符串（YAML 中请加引号，如 ownerPassword: \"my-password\"）",
    );
  }
  validateServiceToken(raw);
}

/** 服务令牌校验：它是外部来源唯一可编程凭据——类型错会让下游恒拒或恒放行，
 *  太短则可被猜中，两者都必须在启动期拦住。 */
function validateServiceToken(raw: RawConfig): void {
  const token = raw.auth?.serviceToken;
  if (token === undefined) return;
  if (typeof token !== "string") {
    throw new Error(
      "配置校验失败: auth.serviceToken 必须是字符串（YAML 中请加引号，如 serviceToken: \"<随机串>\"）",
    );
  }
  const trimmed = token.trim();
  if (trimmed !== "" && trimmed.length < 16) {
    throw new Error("配置校验失败: auth.serviceToken 至少 16 个字符（唯一凭据，太短可被猜中）");
  }
}

/** 静态助理配置指向禁用条目时启动即报错，避免运行时静默回退到默认模型。 */
function validateAssistantModelAlias(raw: RawConfig): void {
  const assistantModelAlias = raw.im?.assistant?.modelAlias;
  if (assistantModelAlias && !raw.llm!.models!.some(m => m.alias === assistantModelAlias && m.enabled !== false)) {
    throw new Error(`配置校验失败: im.assistant.modelAlias "${assistantModelAlias}" 不存在或对应模型已禁用`);
  }
}

/** 传入值→有限数，非法回退默认值（发现1：YAML "60min" → NaN → 全轰炸） */
function safeFinite(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 预警窗口构造：显式 0 即关闭；未配置默认 60min；clamp 下限 1 分钟（防 35s 误报）。
 * 非有限数（NaN/Infinity，如 YAML "60min"）由 safeFinite 回退默认——与 validate() 启动报错构成双层防线（构造层兑底）。
 * cooldownMs 退役——同一静默期只提醒一次，入站换新 token 才重置资格。
 * 归属 weixin 配置域，供 platforms.ts 装配层直接消费。
 */
export function buildContextTokenWarnConfig(
  weixin: AppConfig["weixin"],
): { afterMs: number } | undefined {
  if (weixin?.contextTokenWarnMinutes === 0) return undefined;
  return {
    afterMs: Math.max(safeFinite(weixin?.contextTokenWarnMinutes, 60), 1) * 60_000,
  };
}

/** 校验 weixin contextTokenWarnMinutes 合法性（正整数或 undefined，发现1；cooldown 键退役不再校验） */
function validateWeixinWarnConfig(weixin: NonNullable<RawConfig["weixin"]>): void {
  const val = weixin.contextTokenWarnMinutes;
  if (val !== undefined && (typeof val !== "number" || !Number.isInteger(val))) {
    throw new Error(`配置校验失败: weixin.contextTokenWarnMinutes 必须是整数，当前值: ${String(val)}`);
  }
}

function buildDbConfig(raw: RawConfig): AppConfig["db"] {
  return {
    path: d(raw.database?.path, "./otter-buddy.db"),
    walMode: d(raw.database?.walMode, true),
    foreignKeys: d(raw.database?.foreignKeys, true),
  };
}

function buildMemoryRerankConfig(raw: RawConfig): Pick<AppConfig["memory"], "rerankMode" | "rerank"> {
  // 真实查询双路径验收后默认 additive；multiply 保留为显式回退配置。
  const memory = raw.memory;
  const rawRerank = memory?.rerank;
  return {
    rerankMode: d(memory?.rerankMode, "additive"),
    rerank: {
      wRrf: d(rawRerank?.w_rrf, 0.6),
      wTime: d(rawRerank?.w_time, 0.3),
      wFreq: d(rawRerank?.w_freq, 0.1),
      bUserFlag: d(rawRerank?.b_user_flag, 0.05),
      bConv: d(rawRerank?.b_conv, 0.05),
      freqCap: d(rawRerank?.freq_cap, 10),
    },
  };
}

function buildMemoryConfig(raw: RawConfig): AppConfig["memory"] {
  return {
    rrfK: d(raw.memory?.rrfK, 60),
    alpha: d(raw.memory?.alpha, 0.4),
    vecSimilarityThreshold: d(raw.memory?.vecSimilarityThreshold, 0.1),
    vecCandidateLimit: d(raw.memory?.vecCandidateLimit, 20),
    bothBoost: d(raw.memory?.bothBoost, 1.2),
    currentConversationBoost: d(raw.memory?.currentConversationBoost, 1.5),
    weightHalfLifeDays: d(raw.memory?.weightHalfLifeDays, 14),
    weightHalfLifeDaysDocument: d(raw.memory?.weightHalfLifeDaysDocument, 90),
    userFlagMultiplier: d(raw.memory?.userFlagMultiplier, 2.0),
    frequencyBoostFactor: d(raw.memory?.frequencyBoostFactor, 0.1),
    ...buildMemoryRerankConfig(raw),
  };
}

function buildOutputGuardConfig(raw: RawConfig): AppConfig["circuitBreaker"]["outputGuard"] {
  const rawDetector = raw.circuitBreaker?.outputGuard?.detector;
  return {
    enabled: d(raw.circuitBreaker?.outputGuard?.enabled, true),
    detector: {
      windowLength: d(rawDetector?.windowLength, 100),
      maxWindowRepeats: d(rawDetector?.maxWindowRepeats, 50),
      minBlockLength: d(rawDetector?.minBlockLength, 5000),
      distinctRatioThreshold: d(rawDetector?.distinctRatioThreshold, 0.3),
    },
  };
}

function buildCircuitBreakerConfig(raw: RawConfig): AppConfig["circuitBreaker"] {
  return {
    maxConsecutiveIdentical: d(raw.circuitBreaker?.maxConsecutiveIdentical, 5),
    maxPerEventTimeMs: d(raw.circuitBreaker?.maxPerEventTimeMs, 600000),
    slidingWindowSize: d(raw.circuitBreaker?.slidingWindowSize, 6),
    slidingWindowRepeat: d(raw.circuitBreaker?.slidingWindowRepeat, 3),
    maxRepeatAfterWarning: d(raw.circuitBreaker?.maxRepeatAfterWarning, 5),
    outputGuard: buildOutputGuardConfig(raw),
    streamingTimeoutMs: d(raw.circuitBreaker?.streamingTimeoutMs, 120000),
    firstByteTimeoutMs: d(raw.circuitBreaker?.firstByteTimeoutMs, 300000),
    healthySessionThresholdMs: d(raw.circuitBreaker?.healthySessionThresholdMs, 2 * 60 * 60 * 1000),
  };
}

/** 微信通道配置：有账号状态目录即启用（token 由 CLI 扫码落盘） */
function buildWeixinConfig(raw: RawConfig): AppConfig["weixin"] {
  const seg = raw.weixin ?? {};
  // 三字段全空 → 未启用；任一有值 → 给出完整默认（baseUrl/stateDir 有内置缺省）
  // Why: contextTokenWarn* 不参与启用判定——它们是已有 weixin 段的可选配置，
  // 单独配 warn 参数但不配 baseUrl/stateDir/partnerUserId 不应触发微信通道启动
  const anyConfigured = Boolean(seg.baseUrl || seg.stateDir || seg.partnerUserId);
  if (!anyConfigured) return undefined;
  return {
    baseUrl: seg.baseUrl?.trim() || "https://ilinkai.weixin.qq.com",
    stateDir: seg.stateDir?.trim() || "./data/weixin",
    partnerUserId: seg.partnerUserId?.trim() || undefined,
    contextTokenWarnMinutes: seg.contextTokenWarnMinutes,
  };
}

/**  IM 助理模式配置（默认开启；对话永续 + 8h 静默 session 重启；模型可配）。
 * web 助理开关归入同段（assistant.web.enabled，默认开启） */
function buildImConfig(raw: RawConfig): AppConfig["im"] {
  const seg = raw.im?.assistant;
  return {
    assistant: {
      enabled: seg?.enabled !== false,
      sessionIdleHours: Math.max(seg?.sessionIdleHours ?? 8, 1),
      ...(seg?.modelAlias && { modelAlias: seg.modelAlias }),
      web: {
        enabled: seg?.web?.enabled !== false,
      },
    },
  };
}

function buildInboundConfig(raw: RawConfig): AppConfig["inbound"] {
  if (!raw.inbound?.recruiting?.apiKey) {
    return undefined;
  }
  return {
    recruiting: {
      apiKey: raw.inbound.recruiting.apiKey,
    },
  };
}

function buildWebConfig(raw: RawConfig): AppConfig["web"] {
  if (!raw.web?.baseUrl) return undefined;
  // 协议白名单(审视):防止 javascript:/data: 等危险协议被注入到
  // 飞书侧 html-card 占位符的跳转链接里。配置异常时抛错阻止启动(快失败)
  if (!/^https?:\/\//i.test(raw.web.baseUrl)) {
    throw new Error(
      `配置校验失败: web.baseUrl 必须以 http:// 或 https:// 开头,当前值: ${raw.web.baseUrl}`,
    );
  }
  return { baseUrl: raw.web.baseUrl };
}

/** 登录口令配置归一化：空白/未配置一律 undefined，回退到 env / 文件 / 首启生成。
 *  非字符串类型已在 validate() fail-fast；此处防御性兼容（直接调 applyDefaults 的测试路径）。 */
function buildAuthConfig(raw: RawConfig): AppConfig["auth"] {
  const ownerPassword = typeof raw.auth?.ownerPassword === "string" ? raw.auth.ownerPassword.trim() : "";
  const serviceToken = typeof raw.auth?.serviceToken === "string" ? raw.auth.serviceToken.trim() : "";
  if (!ownerPassword && !serviceToken) return undefined;
  return {
    ...(ownerPassword ? { ownerPassword } : {}),
    ...(serviceToken ? { serviceToken } : {}),
  };
}

function buildExternalConfig(raw: RawConfig): AppConfig["external"] {
  return {
    dailyTokenBudgetPerConversation: d(raw.external?.dailyTokenBudgetPerConversation, 200_000),
    budgetExceededMessage: d(raw.external?.budgetExceededMessage, "今天的对话额度已用完，请明天再试。"),
  };
}

/** 将 RawConfig 补全默认值，构建 AppConfig。features/attachments 归一化拆至 features-config.ts */
function applyDefaults(raw: RawConfig & { llm: { default: string; models: NonNullable<NonNullable<RawConfig["llm"]>["models"]> } }, logger?: Logger): AppConfig {
  return {
    db: buildDbConfig(raw),
    server: { port: d(raw.server?.port, 3000), host: buildServerHost(raw) },
    external: buildExternalConfig(raw),
    memory: buildMemoryConfig(raw),
    embedding: {
      dimensions: d(raw.embedding?.dimensions, 1024),
      // 本地模式默认 modelPath 为目录名（models/bge-m3/）；远程模式默认为 HF repo id。
      // 用户设了 localModelPath 但没设 modelPath 时，本地目录名 "bge-m3" 才是正确默认。
      modelPath: d(raw.embedding?.modelPath, raw.embedding?.localModelPath ? "bge-m3" : "Xenova/bge-m3"),
      localModelPath: raw.embedding?.localModelPath ?? undefined,
    },
    contextQuality: {
      // 需求变更：compactionReserveTokens 退役（按模型 handoffThresholdTokens 直给制，
      // validateModels 强制必填）；本节只留 SDK 兜底 reserve（与模型无关的全局量）
      sdkOverflowReserveTokens: d(raw.contextQuality?.sdkOverflowReserveTokens, 50_000),
    },
    llm: {
      default: raw.llm.default,
      // alias/provider/model 已由 validateModels 校验非空
      models: raw.llm.models.filter(m => m.enabled !== false).map(m => ({
        alias: m.alias!,
        provider: m.provider!,
        model: m.model!,
        apiKey: m.apiKey ?? undefined,
        apiBaseUrl: m.apiBaseUrl ?? undefined,
        apiFormat: m.apiFormat ?? undefined,
        description: m.description ?? undefined,
        strengths: m.strengths ?? undefined,
        weaknesses: m.weaknesses ?? undefined,
        contextWindow: m.contextWindow ?? undefined,
        maxTokens: m.maxTokens ?? undefined,
        input: m.input ?? undefined,
        thinkingLevel: m.thinkingLevel ?? undefined,
        handoffThresholdTokens: m.handoffThresholdTokens!,
      })),
      // 缺省 true（实测 GLM anthropic 兼容端点接受 ttl 字段）
      cacheLongRetention: raw.llm.cacheLongRetention ?? true,
      // session 热池配置（容量默认 50，空闲 TTL 默认 30min）
      sessionPoolSize: raw.llm.sessionPoolSize ?? 50,
      sessionPoolIdleTtlMinutes: raw.llm.sessionPoolIdleTtlMinutes ?? 30,
    },
    circuitBreaker: buildCircuitBreakerConfig(raw),
    weixin: buildWeixinConfig(raw),
    im: buildImConfig(raw),
    inbound: buildInboundConfig(raw),
    web: buildWebConfig(raw),
    auth: buildAuthConfig(raw),
    attachments: buildRawAttachmentsConfig(raw),
    features: buildFeaturesConfig(raw, logger),
  };
}

/**
 * 读取并解析 config.yaml，校验必填字段和类型。
 * 启动时调用一次，校验失败直接抛出异常终止进程。
 * 导出供测试使用。
 */
export function loadConfig(logger?: Logger, configPath: string = CONFIG_PATH): AppConfig {
  if (!fs.existsSync(configPath)) {
    const error = new Error(
      `配置文件不存在: ${configPath}\n` +
      "请复制 config/config.yaml.example 为 config/config.yaml 并填入实际配置。",
    );

    // 记录配置加载失败日志
    if (logger) {
      logger.error('Configuration loading failed', error, {
        configPath,
        reason: 'file_not_found',
      });
    }

    throw error;
  }

  const raw = yaml.load(fs.readFileSync(configPath, "utf8")) as RawConfig;
  validate(raw);
  const config = applyDefaults(raw, logger);

  // 记录配置加载成功日志
  if (logger) {
    logger.info('Configuration loaded', {
      configPath,
      defaultModel: config.llm.default,
      modelCount: config.llm.models.length,
      port: config.server.port,
      host: config.server.host,
    });
  }

  return config;
}
