import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AppConfig } from "../../../src/frameworks/config";
import type { Logger } from "../../../src/usecases/ports/logger";

// Sentinel objects to distinguish default vs custom provider paths
const DEFAULT_PROVIDER = { id: "openai-default" };
const CUSTOM_PROVIDER = { id: "openai-custom" };
const CUSTOM_ANTHROPIC_PROVIDER = { id: "anthropic-custom" };

const mockCreateProvider = vi.fn();
const mockSetProvider = vi.fn();
const mockGetModel = vi.fn();
const mockCreateModels = vi.fn((options?: { credentials?: unknown }) => {
  void options;
  return { setProvider: mockSetProvider, getModel: mockGetModel };
});

vi.mock("@earendil-works/pi-ai", () => ({
  createModels: (options?: unknown) => mockCreateModels(options as { credentials?: unknown } | undefined),
  createProvider: mockCreateProvider,
}));

vi.mock("@earendil-works/pi-ai/providers/openai.models", () => ({
  OPENAI_MODELS: [{ id: "gpt-4o", api: "openai-responses", provider: "openai" }],
}));
vi.mock("@earendil-works/pi-ai/api/openai-responses.lazy", () => ({
  openAIResponsesApi: () => ({ id: "openai-responses" }),
}));
vi.mock("@earendil-works/pi-ai/api/openai-completions.lazy", () => ({
  openAICompletionsApi: () => ({ id: "openai-completions" }),
}));
vi.mock("@earendil-works/pi-ai/providers/anthropic.models", () => ({
  ANTHROPIC_MODELS: [{ id: "claude-sonnet-4-20250514", api: "anthropic-messages", provider: "anthropic" }],
}));
vi.mock("@earendil-works/pi-ai/api/anthropic-messages.lazy", () => ({
  anthropicMessagesApi: () => ({ id: "anthropic-messages" }),
}));

vi.mock("@earendil-works/pi-ai/providers/openai", () => ({
  openaiProvider: () => DEFAULT_PROVIDER,
}));
vi.mock("@earendil-works/pi-ai/providers/anthropic", () => ({
  anthropicProvider: () => ({ id: "anthropic-default" }),
}));

const CODEX_PROVIDER = { id: "openai-codex" };
vi.mock("@earendil-works/pi-ai/providers/openai-codex", () => ({
  openaiCodexProvider: () => CODEX_PROVIDER,
}));

let initModels: typeof import("../../../src/frameworks/llm/models-factory").initModels;

/** 构造单条目 llm 配置（单模型 = 一条 models[] 条目） */
function makeLlm(entry: Partial<{ alias: string; provider: string; model: string; apiKey: string; apiBaseUrl: string; apiFormat: "responses" | "chat"; contextWindow: number; maxTokens: number }> = {}): AppConfig["llm"] {
  const alias = entry.alias ?? "main";
  return {
    default: alias,
    models: [{
      alias,
      provider: entry.provider ?? "openai",
      model: entry.model ?? "gpt-4o",
      apiKey: entry.apiKey,
      apiBaseUrl: entry.apiBaseUrl,
      apiFormat: entry.apiFormat,
      contextWindow: entry.contextWindow,
      maxTokens: entry.maxTokens,
      handoffThresholdTokens: 100_000,
    }],
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockGetModel.mockReturnValue({ id: "gpt-4o" });
  mockCreateProvider.mockReturnValue(CUSTOM_PROVIDER);

  const mod = await import("../../../src/frameworks/llm/models-factory");
  initModels = mod.initModels;
});

describe("initModels — custom provider routing", () => {
  it("uses default provider when no apiBaseUrl or apiKey is set", async () => {
    const result = await initModels(makeLlm());
    // Default provider sentinel is passed to setProvider
    expect(mockSetProvider.mock.calls[0][0]).toBe(DEFAULT_PROVIDER);
    expect(result.model).toEqual({ id: "gpt-4o" });
  });

  it("uses custom provider when apiKey is set", async () => {
    const result = await initModels(makeLlm({ apiKey: "sk-custom" }));

    // Custom provider sentinel is passed to setProvider (not default)
    expect(mockSetProvider.mock.calls[0][0]).toBe(CUSTOM_PROVIDER);
    expect(result.model).toEqual({ id: "gpt-4o" });
  });

  it("uses custom provider when apiBaseUrl is set", async () => {
    await initModels(makeLlm({ apiBaseUrl: "https://proxy.example.com" }));

    expect(mockSetProvider.mock.calls[0][0]).toBe(CUSTOM_PROVIDER);
  });

  it("uses custom provider when both apiBaseUrl and apiKey are set", async () => {
    await initModels(makeLlm({ apiKey: "sk-test", apiBaseUrl: "https://proxy.example.com" }));

    expect(mockSetProvider.mock.calls[0][0]).toBe(CUSTOM_PROVIDER);
  });

  it("defaults custom OpenAI providers to Responses", async () => {
    await initModels(makeLlm({ apiKey: "sk-test" }));

    expect(mockCreateProvider.mock.calls[0][0].api).toEqual({ id: "openai-responses" });
  });

  it("uses Chat Completions for both provider and injected model when apiFormat=chat", async () => {
    await initModels(makeLlm({ alias: "apig", model: "kimi-k3", apiKey: "sk-test", apiFormat: "chat" }));

    const providerInput = mockCreateProvider.mock.calls[0][0];
    expect(providerInput.api).toEqual({ id: "openai-completions" });
    const injected = providerInput.models.find((m: Record<string, unknown>) => m.id === "kimi-k3");
    expect(injected?.api).toBe("openai-completions");
    expect(injected?.compat).toEqual({ supportsDeveloperRole: false });
  });

  it("switches dictionary models to Chat Completions instead of retaining their Responses template api", async () => {
    await initModels(makeLlm({ model: "gpt-4o", apiKey: "sk-test", apiFormat: "chat" }));

    const providerInput = mockCreateProvider.mock.calls[0][0];
    const dictionaryModel = providerInput.models.find((m: Record<string, unknown>) => m.id === "gpt-4o");
    expect(dictionaryModel?.api).toBe("openai-completions");
  });

  // 回归：字典命中的模型 provider 必须改写为 alias，否则 durable Harness
  // 按 modelRef(model).provider 重取时查无 provider → no_model（XIAO-GPT/gpt-6.2-sol 首哑实证）
  it("rewrites dictionary model provider to alias so durable getModel(alias, id) resolves", async () => {
    await initModels(makeLlm({ alias: "XIAO-GPT", model: "gpt-4o", apiKey: "sk-test" }));

    const providerInput = mockCreateProvider.mock.calls[0][0];
    const dictionaryModel = providerInput.models.find((m: Record<string, unknown>) => m.id === "gpt-4o");
    expect(dictionaryModel?.provider).toBe("XIAO-GPT");
  });

  it("rewrites dictionary model provider to alias for anthropic custom provider too", async () => {
    mockCreateProvider.mockReturnValue(CUSTOM_ANTHROPIC_PROVIDER);
    mockGetModel.mockReturnValue({ id: "claude-sonnet-4-20250514" });

    await initModels(makeLlm({ alias: "ant", provider: "anthropic", model: "claude-sonnet-4-20250514", apiKey: "sk-ant" }));

    const providerInput = mockCreateProvider.mock.calls[0][0];
    const dictionaryModel = providerInput.models.find((m: Record<string, unknown>) => m.id === "claude-sonnet-4-20250514");
    expect(dictionaryModel?.provider).toBe("ant");
  });

  it("loads anthropic custom provider for anthropic config", async () => {
    mockCreateProvider.mockReturnValue(CUSTOM_ANTHROPIC_PROVIDER);
    mockGetModel.mockReturnValue({ id: "claude-sonnet-4-20250514" });

    await initModels(makeLlm({ alias: "ant", provider: "anthropic", model: "claude-sonnet-4-20250514", apiKey: "sk-ant" }));

    expect(mockSetProvider.mock.calls[0][0]).toBe(CUSTOM_ANTHROPIC_PROVIDER);
  });

  it("openai-codex 走 SDK 内置 OAuth provider，模型按 provider.id 查找", async () => {
    mockGetModel.mockReturnValue({ id: "gpt-5.6-sol" });

    const result = await initModels(makeLlm({ alias: "codex", provider: "openai-codex", model: "gpt-5.6-sol" }));

    // 内置 provider 直挂（不经 createProvider 自定义构造）
    expect(mockSetProvider.mock.calls[0][0]).toBe(CODEX_PROVIDER);
    expect(mockCreateProvider.mock.calls.length).toBe(0);
    // lookup 键是 provider.id（"openai-codex"）而非 alias（"codex"）
    expect(mockGetModel.mock.calls[0]).toEqual(["openai-codex", "gpt-5.6-sol"]);
    expect(result.model).toEqual({ id: "gpt-5.6-sol" });
  });

  it("credentialsPath 注入时 createModels 收到文件凭证仓", async () => {
    await initModels(makeLlm(), undefined, { credentialsPath: "/tmp/test-llm-credentials.json" });

    const opts = mockCreateModels.mock.calls[0][0] as { credentials?: unknown } | undefined;
    expect(opts?.credentials).toBeDefined();
    expect(typeof (opts?.credentials as { modify?: unknown }).modify).toBe("function");
  });

  it("缺省 credentialsPath 时 createModels 无参（SDK 内存仓，测试路径）", async () => {
    await initModels(makeLlm());

    expect(mockCreateModels.mock.calls[0][0]).toBeUndefined();
  });

  it("throws for unsupported provider in custom path", async () => {
    await expect(initModels(makeLlm({ provider: "unknown", apiKey: "sk-test" }))).rejects.toThrow("Unsupported LLM provider type: unknown");
  });

  /** 自定义模型（不在 provider 字典）注入时携带 config 的 contextWindow，否则 SDK 视为 0 → shouldCompact 恒真 */
  it("injects config contextWindow into SDK model when model not in provider dict", async () => {
    await initModels(makeLlm({ alias: "mimo", provider: "anthropic", model: "mimo-v2.5-pro", apiKey: "sk-x", contextWindow: 1048576 }));

    const models = mockCreateProvider.mock.calls[0][0].models as Array<Record<string, unknown>>;
    const injected = models.find((m) => m.id === "mimo-v2.5-pro");
    expect(injected?.contextWindow).toBe(1048576);
  });

  it("omits contextWindow key when not configured", async () => {
    await initModels(makeLlm({ alias: "mimo", provider: "anthropic", model: "mimo-v2.5-pro", apiKey: "sk-x" }));

    const models = mockCreateProvider.mock.calls[0][0].models as Array<Record<string, unknown>>;
    const injected = models.find((m) => m.id === "mimo-v2.5-pro");
    expect(injected).toBeDefined();
    expect(injected).not.toHaveProperty("contextWindow");
  });

  /** maxTokens 为 SDK Model 必填，config 优先、缺省回退模板值（否则请求负载 max_tokens=null） */
  it("injects config maxTokens when provided", async () => {
    await initModels(makeLlm({ alias: "mimo", provider: "anthropic", model: "mimo-v2.5-pro", apiKey: "sk-x", maxTokens: 131072 }));

    const models = mockCreateProvider.mock.calls[0][0].models as Array<Record<string, unknown>>;
    const injected = models.find((m) => m.id === "mimo-v2.5-pro");
    expect(injected?.maxTokens).toBe(131072);
  });
});

describe("initModels — createCustomApiKeyAuth", () => {
  /** Helper: extract the auth resolver from the createProvider call */
  function getAuthResolver() {
    return mockCreateProvider.mock.calls[0][0].auth.apiKey;
  }

  it("resolves apiKey from config when provided", async () => {
    await initModels(makeLlm({ apiKey: "sk-from-config" }));
    const resolver = getAuthResolver();
    const result = await resolver.resolve({
      ctx: { env: async () => undefined },
      credential: undefined,
    });

    expect(result).toEqual({ auth: { apiKey: "sk-from-config" }, source: "config.yaml" });
  });

  it("resolves apiKey from env when config key is absent", async () => {
    await initModels(makeLlm({ apiBaseUrl: "https://proxy.example.com" })); // apiBaseUrl triggers custom provider
    const resolver = getAuthResolver();
    const result = await resolver.resolve({
      ctx: { env: async (name: string) => (name === "OPENAI_API_KEY" ? "sk-from-env" : undefined) },
      credential: undefined,
    });

    expect(result).toEqual({ auth: { apiKey: "sk-from-env" }, source: "OPENAI_API_KEY" });
  });

  it("resolves apiKey from credential when config and env are absent", async () => {
    await initModels(makeLlm({ apiBaseUrl: "https://proxy.example.com" }));
    const resolver = getAuthResolver();
    const result = await resolver.resolve({
      ctx: { env: async () => undefined },
      credential: { key: "sk-from-cred" },
    });

    expect(result).toEqual({ auth: { apiKey: "sk-from-cred" }, source: "stored credential" });
  });

  it("returns undefined when all sources are missing", async () => {
    await initModels(makeLlm({ apiBaseUrl: "https://proxy.example.com" }));
    const resolver = getAuthResolver();
    const result = await resolver.resolve({
      ctx: { env: async () => undefined },
      credential: undefined,
    });

    expect(result).toBeUndefined();
  });

  it("uses ANTHROPIC_API_KEY env var for anthropic provider", async () => {
    mockCreateProvider.mockReturnValue(CUSTOM_ANTHROPIC_PROVIDER);
    mockGetModel.mockReturnValue({ id: "claude-sonnet-4-20250514" });

    await initModels(makeLlm({ alias: "ant", provider: "anthropic", model: "claude-sonnet-4-20250514", apiBaseUrl: "https://proxy.example.com" }));
    const resolver = getAuthResolver();
    const result = await resolver.resolve({
      ctx: { env: async (name: string) => (name === "ANTHROPIC_API_KEY" ? "sk-ant-env" : undefined) },
      credential: undefined,
    });

    expect(result).toEqual({ auth: { apiKey: "sk-ant-env" }, source: "ANTHROPIC_API_KEY" });
  });

  it("config apiKey takes priority over env and credential", async () => {
    await initModels(makeLlm({ apiKey: "sk-config-wins" }));
    const resolver = getAuthResolver();
    const result = await resolver.resolve({
      ctx: { env: async () => "sk-from-env" },
      credential: { key: "sk-from-cred" },
    });

    expect(result).toEqual({ auth: { apiKey: "sk-config-wins" }, source: "config.yaml" });
  });
});

describe("initModels — model input capability warning (F20260831vmcf)", () => {
  /** 副作用收集器：捕获 warn 调用，避免断言调用参数绑定 mock 实现 */
  const makeLogger = (): Logger & { warns: unknown[][] } => {
    const warns: unknown[][] = [];
    return {
      info: vi.fn(), error: vi.fn(), debug: vi.fn(),
      warn: (...args: unknown[]) => { warns.push(args); },
      child: vi.fn().mockReturnThis(),
      warns,
    };
  };
  const inputWarnTexts = (logger: ReturnType<typeof makeLogger>): string[] =>
    logger.warns.map(args => String(args[0])).filter(t => t.includes("未显式声明 input"));

  it("warns when custom model inherits image input without explicit declaration", async () => {
    const logger = makeLogger();
    // mock 模板继承 anthropic 默认 ["text","image"]，config 未声明 input
    mockGetModel.mockReturnValue({ id: "glm-5.3", input: ["text", "image"] });
    await initModels(makeLlm({ provider: "anthropic", model: "glm-5.3", apiKey: "sk" }), logger);
    const texts = inputWarnTexts(logger);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("glm-5.3");
    expect(texts[0]).toContain("[\"text\",\"image\"]");
  });

  it("no warning when input explicitly declared", async () => {
    const logger = makeLogger();
    mockGetModel.mockReturnValue({ id: "glm-5.3", input: ["text"] });
    const llm = makeLlm({ provider: "anthropic", model: "glm-5.3", apiKey: "sk" });
    llm.models[0].input = ["text"];
    await initModels(llm, logger);
    expect(inputWarnTexts(logger)).toHaveLength(0);
  });

  it("no warning when inherited input is text-only", async () => {
    const logger = makeLogger();
    mockGetModel.mockReturnValue({ id: "some-text-model", input: ["text"] });
    await initModels(makeLlm({ provider: "anthropic", model: "some-text-model", apiKey: "sk" }), logger);
    expect(inputWarnTexts(logger)).toHaveLength(0);
  });

  it("no warning for default provider models (dict-present, non-custom path)", async () => {
    const logger = makeLogger();
    mockGetModel.mockReturnValue({ id: "gpt-4o" });
    await initModels(makeLlm(), logger);
    expect(inputWarnTexts(logger)).toHaveLength(0);
  });
});

describe("initModels — model pool", () => {
  it("returns ModelPool covering all models[] entries", async () => {
    const llm: AppConfig["llm"] = {
      default: "fast",
      models: [
        { alias: "fast", provider: "openai", model: "gpt-4o-mini", apiKey: "sk-fast", handoffThresholdTokens: 100_000 },
        { alias: "powerful", provider: "openai", model: "gpt-4o", apiKey: "sk-powerful", handoffThresholdTokens: 100_000 },
      ],
    };

    // Mock getModel to return different models based on call
    let getModelCallCount = 0;
    mockGetModel.mockImplementation(() => {
      getModelCallCount++;
      return getModelCallCount === 1
        ? { id: "gpt-4o-mini" }
        : { id: "gpt-4o" };
    });

    const result = await initModels(llm);

    expect(result.modelPool).toBeDefined();
    expect(result.modelPool.getDefaultAlias()).toBe("fast");
    expect(result.modelPool.hasModel("fast")).toBe(true);
    expect(result.modelPool.hasModel("powerful")).toBe(true);
  });

  it("single-entry models[] returns ModelPool with one entry", async () => {
    const result = await initModels(makeLlm());

    expect(result.modelPool).toBeDefined();
    expect(result.modelPool.getDefaultAlias()).toBe("main");
    expect(result.modelPool.hasModel("main")).toBe(true);
  });

  it("registers each model with alias as provider ID", async () => {
    const llm: AppConfig["llm"] = {
      default: "fast",
      models: [
        { alias: "fast", provider: "openai", model: "gpt-4o-mini", apiKey: "sk-fast", handoffThresholdTokens: 100_000 },
        { alias: "powerful", provider: "openai", model: "gpt-4o", apiKey: "sk-powerful", handoffThresholdTokens: 100_000 },
      ],
    };

    mockGetModel.mockReturnValue({ id: "model" });
    mockCreateProvider.mockReturnValue({ id: "custom" });

    await initModels(llm);

    // Each model should call createProvider with alias as ID
    const createProviderCalls = mockCreateProvider.mock.calls;
    expect(createProviderCalls.length).toBe(2);
    expect(createProviderCalls[0][0].id).toBe("fast");
    expect(createProviderCalls[1][0].id).toBe("powerful");
  });
});

describe("initModels — kimi custom model thinkingLevelMap (#2346)", () => {
  it("api.kimi.com 未收录模型（k3.2-flash）responses 路径声明非空能力表：off:null 且档位值均为 kimi 实测支持值", async () => {
    await initModels(makeLlm({ alias: "k3.2-flash", model: "k3.2-flash", apiKey: "sk-kimi", apiBaseUrl: "https://api.kimi.com/coding/v1" }));

    const providerInput = mockCreateProvider.mock.calls[0][0] as { models: Array<Record<string, unknown>> };
    const injected = providerInput.models.find(m => m.id === "k3.2-flash");
    expect(injected).toBeDefined();
    expect(injected?.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: "max",
    });
  });

  it("api.kimi.com 未收录模型 chat（completions）路径继承 kimi-coding completions 能力表（off:null）", async () => {
    await initModels(makeLlm({ alias: "k3.2-flash", model: "k3.2-flash", apiKey: "sk-kimi", apiBaseUrl: "https://api.kimi.com/coding/v1", apiFormat: "chat" }));

    const providerInput = mockCreateProvider.mock.calls[0][0] as { models: Array<Record<string, unknown>> };
    const injected = providerInput.models.find(m => m.id === "k3.2-flash");
    const map = injected?.thinkingLevelMap as Record<string, string | null> | undefined;
    expect(map).toBeDefined();
    expect(Object.keys(map ?? {}).length).toBeGreaterThan(0);
    expect(map?.off).toBeNull();
  });

  it("api.kimi.com 非 OpenAI 协议（providerType=kimi-coding，modelApi=undefined）未收录模型保持空表，不改 off 语义", async () => {
    await initModels(makeLlm({ provider: "kimi-coding", alias: "k32c", model: "k3.2-flash", apiKey: "sk-kimi", apiBaseUrl: "https://api.kimi.com/coding" }));

    const providerInput = mockCreateProvider.mock.calls[0][0] as { models: Array<Record<string, unknown>> };
    const injected = providerInput.models.find(m => m.id === "k3.2-flash");
    expect(injected).toBeDefined();
    expect(injected?.thinkingLevelMap).toEqual({});
  });

  it("未知第三方网关未收录模型仍保持空 thinkingLevelMap（不猜端点能力）", async () => {
    await initModels(makeLlm({ alias: "other", model: "unknown-model-x", apiKey: "sk-x", apiBaseUrl: "https://proxy.example.com/v1" }));

    const providerInput = mockCreateProvider.mock.calls[0][0] as { models: Array<Record<string, unknown>> };
    const injected = providerInput.models.find(m => m.id === "unknown-model-x");
    expect(injected?.thinkingLevelMap).toEqual({});
  });
});
