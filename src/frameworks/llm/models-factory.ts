/**
 * pi-ai Models 对象工厂（Provider 路由 + Model 获取）。
 * 本模块只提供 Models 工厂，LLM 交互由 AgentHarness 内部处理。
 *
 * 模型唯一真相源是 config.yaml 的 llm.models[]（单模型即一条 models[] 条目）。
 * 条目配置 apiBaseUrl 或 apiKey 时，使用 createProvider() 构造自定义 provider，
 * 替代默认的 openaiProvider() / anthropicProvider() / kimiCodingProvider()。
 */

import type { AppConfig, ModelConfig } from "@frameworks/config";
import { registerModelSource } from "@frameworks/agent/durable-model-runtime";
import type { Model, Api, Provider } from "@earendil-works/pi-ai";
import type { Logger } from "@usecases/ports/logger";
import type { ModelPool } from "./model-pool";
import { buildModelPool } from "./model-pool";
import { FileCredentialStore } from "./file-credential-store";
export type { ModelPool } from "./model-pool";

/** 自定义 provider 连接选项（apiBaseUrl 或 apiKey 任一配置即触发自定义构造） */
interface CustomProviderOptions {
  apiBaseUrl?: string;
  apiKey?: string;
  /** OpenAI 协议：缺省 Responses；chat 使用 /chat/completions。 */
  apiFormat?: "responses" | "chat";
  /** 模型上下文窗口（自定义模型注入时带入，SDK compaction/溢出检测依赖它，） */
  contextWindow?: number;
  /** 最大输出 tokens（缺省回退 provider 模板值；SDK Model 接口必填，缺了请求负载 max_tokens 为 null） */
  maxTokens?: number;
  /** 模型输入能力（多模态）：显式声明时覆盖 provider 模板 input，
   *  消除 anthropic 模板隐式继承 ["text","image"] 的静默风险（如 glm-5.3 无 vision 需声明 ["text"]） */
  input?: Array<"text" | "image">;
}

/** pi-ai 动态加载后的模块句柄（单例，避免重复 import） */
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
type PiAiModule = typeof import("@earendil-works/pi-ai");

let piAiCache: PiAiModule | null = null;

async function loadPiAi(): Promise<PiAiModule> {
  if (!piAiCache) {
    piAiCache = await import("@earendil-works/pi-ai");
  }
  return piAiCache;
}

/**
 * 判断是否需要自定义 provider。
 * apiBaseUrl 或 apiKey 任一配置即触发自定义 provider 构造。
 */
function needsCustomProvider(options: CustomProviderOptions): boolean {
  return !!(options.apiBaseUrl || options.apiKey);
}

/**
 * 构造自定义 API Key Auth。
 * 解析优先级：configApiKey → credential.key → 标准环境变量。
 */
function createCustomApiKeyAuth(configApiKey?: string, provider?: string) {
  // 根据 provider 类型选择环境变量
  let envVarName: string;
  switch (provider) {
    case "anthropic":
      envVarName = "ANTHROPIC_API_KEY";
      break;
    case "kimi-coding":
      envVarName = "KIMI_API_KEY";
      break;
    default:
      envVarName = "OPENAI_API_KEY";
      break;
  }
  return {
    name: `${provider} API key`,
    resolve: async ({ ctx, credential }: { ctx: { env: (name: string) => Promise<string | undefined> }; credential?: { key?: string } }) => {
      if (configApiKey) {
        return { auth: { apiKey: configApiKey }, source: "config.yaml" };
      }
      if (credential?.key) {
        return { auth: { apiKey: credential.key }, source: "stored credential" };
      }
      const envKey = await ctx.env(envVarName);
      if (envKey) {
        return { auth: { apiKey: envKey }, source: envVarName };
      }
      return undefined;
    },
  };
}

/** 加载 provider 模型目录和协议 handler；modelApi 用于同步覆盖 OpenAI 模板。 */
async function loadProviderApi(providerType: string, apiFormat?: "responses" | "chat"): Promise<{
  modelsDict: Record<string, unknown>;
  api: unknown;
  modelApi?: "openai-completions" | "openai-responses";
}> {
  if (providerType === "openai") {
    const modelsMod = await import("@earendil-works/pi-ai/providers/openai.models");
    if (apiFormat === "chat") {
      const apiMod = await import("@earendil-works/pi-ai/api/openai-completions.lazy");
      return { modelsDict: modelsMod.OPENAI_MODELS, api: apiMod.openAICompletionsApi(), modelApi: "openai-completions" };
    }
    const apiMod = await import("@earendil-works/pi-ai/api/openai-responses.lazy");
    return { modelsDict: modelsMod.OPENAI_MODELS, api: apiMod.openAIResponsesApi(), modelApi: "openai-responses" };
  }
  if (providerType === "anthropic") {
    const modelsMod = await import("@earendil-works/pi-ai/providers/anthropic.models");
    const apiMod = await import("@earendil-works/pi-ai/api/anthropic-messages.lazy");
    return { modelsDict: modelsMod.ANTHROPIC_MODELS, api: apiMod.anthropicMessagesApi() };
  }
  if (providerType === "kimi-coding") {
    const modelsMod = await import("@earendil-works/pi-ai/providers/kimi-coding.models");
    const apiMod = await import("@earendil-works/pi-ai/api/anthropic-messages.lazy");
    return { modelsDict: modelsMod.KIMI_CODING_MODELS, api: apiMod.anthropicMessagesApi() };
  }
  throw new Error(`Unsupported LLM provider type: ${providerType}`);
}

/**
 * api.kimi.com Responses 端点实测档位（curl 实测）：
 * low / medium / high / max 均 200，minimal 400，none 400（不支持关思考）。
 * off:null 让 pi-ai clamp 把 off 抬到 low，并在 reasoning 缺省时跳过 effort:"none" 兜底；
 * medium 映射为 "medium"（responses 实测支持），避免 medium 被 clamp 到 high 抬升计费档。
 */
const KIMI_RESPONSES_THINKING_LEVEL_MAP: Record<string, string | null> = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: "max",
};

/**
 * 目录未收录自定义模型的 thinkingLevelMap 兜底。
 * 空表 {} 会让 pi-ai openai-responses 在 reasoning 缺省 / off 时回落到 `map.off ?? "none"`，
 * 向 api.kimi.com 发出 reasoning.effort:"none" → 400。
 * 已知拒收 none 的 host（api.kimi.com）按协议给真实能力表；未知 host 仍保持空表不猜能力。
 */
async function resolveFallbackThinkingLevelMap(
  modelApi: "openai-completions" | "openai-responses" | undefined,
  apiBaseUrl: string | undefined,
  modelId: string,
): Promise<Record<string, string | null>> {
  if (!apiBaseUrl) return {};
  let host: string;
  try {
    host = new URL(apiBaseUrl).host;
  } catch {
    return {};
  }
  if (host !== "api.kimi.com") return {};
  if (modelApi === "openai-responses") {
    return { ...KIMI_RESPONSES_THINKING_LEVEL_MAP };
  }
  if (modelApi !== "openai-completions") {
    // anthropic-messages（modelApi undefined）等其他协议未经本表实测，保持空表原语义
    return {};
  }
  const modelsMod = await import("@earendil-works/pi-ai/providers/kimi-coding.models");
  const dict = modelsMod.KIMI_CODING_MODELS as unknown as Record<string, { id?: string; thinkingLevelMap?: Record<string, string | null> }>;
  const entries = Object.values(dict);
  const hit = entries.find(m => m.id === modelId) ?? entries.find(m => m.thinkingLevelMap);
  return hit?.thinkingLevelMap ? { ...hit.thinkingLevelMap } : {};
}

/** 构造自定义 provider（使用 createProvider）。 */
async function loadCustomProvider(
  piAi: PiAiModule,
  providerType: string,
  modelId: string,
  alias: string,
  options: CustomProviderOptions,
): Promise<Provider> {
  const { modelsDict, api, modelApi } = await loadProviderApi(providerType, options.apiFormat);

  // 转为数组并注入自定义模型（连接属性继承模板；contextWindow 从 config 带入，缺省不带）
  // OpenAI 每个 alias 是独立 provider：模型 api 必须与所选协议一致，否则 SDK 会按模板继续走 Responses。
  // provider 必须改写为 alias：provider 以 alias 为 id 注册，字典条目自带的 "openai"/"anthropic"
  // 会让 durable Harness 按 modelRef(model).provider 重取时查无此 provider → no_model
  //（XIAO-GPT/gpt-6.2-sol 首哑实证；注入分支本就写 provider: alias，字典命中分支此前漏改）
  const modelsArray: Record<string, unknown>[] = Object.values(modelsDict).map(m => {
    const model = m as Record<string, unknown>;
    if (!modelApi) return { ...model, provider: alias };
    // Chat 第三方网关普遍只接受 system；GLM-5.3-flash 已实测拒绝 developer（1214）。
    const compat = modelApi === "openai-completions"
      ? { ...(model.compat as Record<string, unknown> | undefined), supportsDeveloperRole: false }
      : model.compat;
    return { ...model, api: modelApi, compat, provider: alias };
  });
  const hasModel = modelsArray.some(m => m.id === modelId);
  if (!hasModel) {
    const template = modelsArray[0] as Record<string, unknown> | undefined;
    if (template) {
      const thinkingLevelMap = await resolveFallbackThinkingLevelMap(modelApi, options.apiBaseUrl, modelId);
      // eslint-disable-next-line no-console
      console.warn(`[models-factory] Model "${modelId}" not found in ${providerType} models dict, using template from "${template.id}" with empty compat and ${Object.keys(thinkingLevelMap).length > 0 ? "host-matched" : "empty"} thinkingLevelMap. Available models: ${modelsArray.map(m => (m as Record<string, unknown>).id).join(', ')}`);
      modelsArray.push({
        id: modelId,
        name: modelId,
        api: modelApi ?? template.api,
        provider: alias, // 用 alias 作为 provider 字段，确保 SDK auth 解析正确
        baseUrl: options.apiBaseUrl ?? template.baseUrl,
        reasoning: template.reasoning,
        // 不继承模板 thinkingLevelMap，避免 OpenAI 模板误配；已知拒收 none 的 host 用实测/目录能力表。Chat 使用 system，兼容拒绝 developer 角色的网关。
        compat: modelApi === "openai-completions" ? { supportsDeveloperRole: false } : {},
        thinkingLevelMap,
        // 多模态 config 显式 input 优先，缺省回退 provider 模板值
        input: options.input ?? template.input,
        cost: (template as Record<string, unknown>).cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        /** contextWindow 缺省时 SDK 视为 0，shouldCompact 恒真（每轮白跑摘要调用） */
        ...(options.contextWindow !== undefined && { contextWindow: options.contextWindow }),
        /** maxTokens 为 SDK Model 必填：缺省时请求负载 max_tokens=null（严格端点 400）。config 优先，回退模板值 */
        maxTokens: options.maxTokens ?? template.maxTokens,
      });
    }
  }

  return piAi.createProvider({
    id: alias, // 用 alias 作为 provider ID
    baseUrl: options.apiBaseUrl,
    auth: { apiKey: createCustomApiKeyAuth(options.apiKey, providerType) },
    models: modelsArray as unknown as Parameters<typeof piAi.createProvider>[0]["models"],
    api: api as Parameters<typeof piAi.createProvider>[0]["api"],
  }) as Provider;
}

/**
 * 根据提供商类型加载 pi-ai provider（默认或自定义）。
 * @param providerType provider 类型（openai/anthropic/kimi-coding），用于模块加载
 * @param modelId 模型 ID
 * @param alias provider ID，用于注册
 * @param options 可选的连接配置（apiKey/apiBaseUrl）
 */
async function loadProvider(providerType: string, modelId: string, alias: string, options?: CustomProviderOptions): Promise<Provider> {
  const piAi = await loadPiAi();

  if (options && needsCustomProvider(options)) {
    return loadCustomProvider(piAi, providerType, modelId, alias, options);
  }

  // 默认 provider 工厂（行为不变）
  switch (providerType) {
    case "openai": {
      const mod = await import("@earendil-works/pi-ai/providers/openai");
      return mod.openaiProvider();
    }
    case "anthropic": {
      const mod = await import("@earendil-works/pi-ai/providers/anthropic");
      return mod.anthropicProvider();
    }
    case "kimi-coding": {
      const mod = await import("@earendil-works/pi-ai/providers/kimi-coding");
      return mod.kimiCodingProvider();
    }
    case "openai-codex": {
      // ChatGPT 订阅 OAuth：凭证从注入的 CredentialStore 解析，
      // 登录走 scripts/codex-login.mjs（设备码/浏览器）
      const mod = await import("@earendil-works/pi-ai/providers/openai-codex");
      return mod.openaiCodexProvider();
    }
    default:
      throw new Error(`Unsupported LLM provider type: ${providerType}`);
  }
}

/** pi-ai Models 类型 */
export type Models = Awaited<ReturnType<PiAiModule["createModels"]>>;

/**
 * 初始化模型池：遍历 models[]，为每个模型创建独立的 provider 实例。
 */
async function initModelPool(
  piAi: PiAiModule,
  models: Models,
  modelConfig: AppConfig["llm"],
  logger?: Logger,
): Promise<{ model: Model<Api>; modelPool: ModelPool }> {
  const startTime = Date.now();
  const modelEntries: Array<{ config: ModelConfig; model: Model<Api> }> = [];

  for (const mc of modelConfig.models) {
    const providerModule = await loadProvider(mc.provider, mc.model, mc.alias, {
      apiKey: mc.apiKey,
      apiBaseUrl: mc.apiBaseUrl,
      apiFormat: mc.apiFormat,
      contextWindow: mc.contextWindow,
      maxTokens: mc.maxTokens,
      input: mc.input,
    });
    models.setProvider(providerModule);

    // provider.id 做 lookup 键：自定义 provider id=alias（行为不变），
    // 内置 provider（如 openai-codex）id 由 SDK 固定，与 alias 解耦
    const resolvedModel = models.getModel(providerModule.id, mc.model);
    if (!resolvedModel) {
      const error = new Error(`LLM model not found: alias=${mc.alias}, provider=${mc.provider}, model=${mc.model}`);
      if (logger) {
        logger.error('LLM model initialization failed', error, { alias: mc.alias, action: 'model_init_failed' });
      }
      throw error;
    }
    modelEntries.push({ config: mc, model: resolvedModel });

    // 自定义 provider 模型未显式声明 input 时警告模板继承的静默风险——
    // anthropic 模板隐式继承 ["text","image"]，非 vision 模型会把图注入给看不见图的端点
    // （2026-08-31 实测坐实：glm-5.3 返回 200 但 thinking 自述看不见、颜色幻觉；
    // 的 README「合入后运营项」因无提醒从未被执行，防御形同虚设）
    if (
      logger && mc.input === undefined &&
      needsCustomProvider({ apiKey: mc.apiKey, apiBaseUrl: mc.apiBaseUrl }) &&
      resolvedModel.input?.includes("image")
    ) {
      logger.warn(
        `自定义模型 "${mc.alias}" (${mc.model}) 未显式声明 input，已继承模板值 ${JSON.stringify(resolvedModel.input)}。若该模型不支持 vision，请在 config.yaml 声明 input: ["text"]——否则图片会被注入给看不见图的模型，产生静默幻觉`,
        { alias: mc.alias, model: mc.model, action: "model_input_undeclared" },
      );
    }
  }

  const modelPool = buildModelPool(modelConfig.default, modelEntries);
  const duration = Date.now() - startTime;
  if (logger) {
    logger.info('LLM models initialized', { modelCount: modelEntries.length, defaultAlias: modelConfig.default, duration, action: 'model_init_complete' });
  }

  return { model: modelPool.getDefaultModel(), modelPool };
}

/** initModels 可选参数 */
export interface InitModelsOptions {
  /** OAuth 凭证仓文件路径（生产必传，持久化登录态）。
   *  缺省 = SDK 内存仓，重启丢 token——仅测试场景省略。 */
  credentialsPath?: string;
}

/**
 * 初始化 Models 对象。
 * 异步工厂：pi-ai 是 ESM-only，需通过动态 import() 加载。
 */
export async function initModels(
  modelConfig: AppConfig["llm"],
  logger?: Logger,
  options?: InitModelsOptions,
): Promise<{ models: Models; model: Model<Api>; modelPool: ModelPool }> {
  if (logger) {
    logger.info('LLM model initialization started', { defaultAlias: modelConfig.default, modelCount: modelConfig.models.length, action: 'model_init_start' });
  }

  const piAi = await loadPiAi();
  const models = options?.credentialsPath
    ? piAi.createModels({ credentials: new FileCredentialStore(options.credentialsPath, logger) })
    : piAi.createModels();

  const result = await initModelPool(piAi, models, modelConfig, logger);
  registerModelSource(result.modelPool, models);

  return { models, ...result };
}

/** 测试用 Faux Provider 工厂 */
export async function initFauxModels(
  responses: unknown[],
): Promise<{ models: Models; model: Model<Api>; faux: unknown }> {
  const piAi = await loadPiAi();
  const faux = piAi.fauxProvider({});
  const models = piAi.createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();

  if (responses.length > 0) {
    faux.setResponses(responses as never);
  }

  return { models, model, faux };
}
