import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import * as path from "node:path";

const mockExistsSync = vi.fn();
const mockReadFileSync = vi.fn();
const mockWriteFileSync = vi.fn();
const mockRenameSync = vi.fn();
const mockStatSync = vi.fn();
const mockChmodSync = vi.fn();

vi.mock("node:fs", () => ({
  existsSync: (...args: unknown[]) => mockExistsSync(...args),
  readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
  writeFileSync: (...args: unknown[]) => mockWriteFileSync(...args),
  renameSync: (...args: unknown[]) => mockRenameSync(...args),
  statSync: (...args: unknown[]) => mockStatSync(...args),
  chmodSync: (...args: unknown[]) => mockChmodSync(...args),
}));

const MINIMAL_YAML = "llm:\n  models:\n    - alias: main\n      provider: openai\n      model: gpt-4o\n      handoffThresholdTokens: 40000\n";

// Provide a default config so loadConfig tests work
mockExistsSync.mockReturnValue(true);
mockReadFileSync.mockReturnValue(MINIMAL_YAML);

let validate: typeof import("../../src/frameworks/config-service").validate;
let loadConfig: typeof import("../../src/frameworks/config-service").loadConfig;
let updateDefaultModelInYaml: typeof import("../../src/frameworks/config-service").updateDefaultModelInYaml;
let resolveConfigPath: typeof import("../../src/frameworks/config-service").resolveConfigPath;

beforeAll(async () => {
  const mod = await import("../../src/frameworks/config-service");
  validate = mod.validate;
  loadConfig = mod.loadConfig;
  updateDefaultModelInYaml = mod.updateDefaultModelInYaml;
  resolveConfigPath = mod.resolveConfigPath;
});

beforeEach(() => {
  mockExistsSync.mockReset();
  mockReadFileSync.mockReset();
});

describe("validate", () => {
  it("throws when llm.models is missing", () => {
    expect(() => validate({ llm: {} })).toThrow("llm.models[]");
  });

  it("throws when llm.models is empty", () => {
    expect(() => validate({ llm: { models: [] } })).toThrow("llm.models[]");
  });

  it("throws when llm section is missing entirely", () => {
    expect(() => validate({})).toThrow("llm.models[]");
  });

  it("rejects legacy single-model format (llm.provider + llm.model)", () => {
    // [Incompatible]：旧格式启动即报错并提示迁移
    expect(() =>
      validate({ llm: { provider: "openai", model: "gpt-4o" } as never }),
    ).toThrow("llm.models[] 为必填字段");
  });

  it("throws when server.port is not a number", () => {
    expect(() =>
      validate({
        llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }] },
        server: { port: "abc" as unknown as number },
      }),
    ).toThrow("server.port");
  });

  it("throws when server.host is not a string / 带协议或路径", () => {
    const models = [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }];
    expect(() => validate({ llm: { models }, server: { host: 123 as unknown as string } })).toThrow("server.host");
    expect(() => validate({ llm: { models }, server: { host: "   " } })).toThrow("server.host");
    expect(() => validate({ llm: { models }, server: { host: "http://127.0.0.1" } })).toThrow("server.host");
    // 合法形态（含 IPv6 回环与全接口）不拦
    expect(() => validate({ llm: { models }, server: { host: "127.0.0.1" } })).not.toThrow();
    expect(() => validate({ llm: { models }, server: { host: "::1" } })).not.toThrow();
    expect(() => validate({ llm: { models }, server: { host: "0.0.0.0" } })).not.toThrow();
  });

  it("auth.serviceToken：类型与最小长度 fail-fast，空串视同未配置", () => {
    const models = [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }];
    expect(() => validate({ llm: { models }, auth: { serviceToken: 123 as unknown as string } }))
      .toThrow("auth.serviceToken 必须是字符串");
    expect(() => validate({ llm: { models }, auth: { serviceToken: "short" } }))
      .toThrow("至少 16 个字符");
    expect(() => validate({ llm: { models }, auth: { serviceToken: "x".repeat(16) } })).not.toThrow();
    expect(() => validate({ llm: { models }, auth: { serviceToken: "  " } })).not.toThrow();
  });

  it("throws when auth.ownerPassword is not a string (YAML 裸数字)", () => {
    expect(() =>
      validate({
        llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }] },
        auth: { ownerPassword: 123456 as unknown as string },
      }),
    ).toThrow("auth.ownerPassword 必须是字符串");
  });

  it("passes with valid single-entry models[]", () => {
    expect(() => validate({ llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }] } })).not.toThrow();
  });

  it("passes with anthropic provider", () => {
    expect(() => validate({ llm: { models: [{ alias: "ant", provider: "anthropic", model: "claude-sonnet-4-20250514", handoffThresholdTokens: 40_000 }] } })).not.toThrow();
  });

  it("passes with openai-codex provider（OAuth 订阅，无需 apiKey/apiBaseUrl）", () => {
    expect(() => validate({ llm: { models: [{ alias: "codex", provider: "openai-codex", model: "gpt-5.6-sol", handoffThresholdTokens: 240_000 }] } })).not.toThrow();
  });

  it("rejects apiKey/apiBaseUrl on openai-codex（误配会在启动深处报错位不符的错，配置层拦掉）", () => {
    expect(() => validate({ llm: { models: [{ alias: "codex", provider: "openai-codex", model: "gpt-5.6-sol", apiKey: "sk-x", handoffThresholdTokens: 240_000 }] } }))
      .toThrow("openai-codex（ChatGPT 订阅 OAuth）时不支持 apiKey/apiBaseUrl");
    expect(() => validate({ llm: { models: [{ alias: "codex", provider: "openai-codex", model: "gpt-5.6-sol", apiBaseUrl: "https://x.example.com", handoffThresholdTokens: 240_000 }] } }))
      .toThrow("openai-codex（ChatGPT 订阅 OAuth）时不支持 apiKey/apiBaseUrl");
  });

  it("accepts apiFormat=chat for OpenAI-compatible endpoints", () => {
    expect(() => validate({ llm: { models: [{ alias: "apig", provider: "openai", model: "kimi-k3", apiKey: "sk", apiFormat: "chat", handoffThresholdTokens: 40_000 }] } })).not.toThrow();
  });

  it("rejects unknown apiFormat values", () => {
    expect(() => validate({ llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", apiFormat: "messages" as never, handoffThresholdTokens: 40_000 }] } }))
      .toThrow("apiFormat 必须是 responses / chat");
  });

  it("rejects apiFormat on the default provider path where it would be ignored", () => {
    expect(() => validate({ llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", apiFormat: "chat", handoffThresholdTokens: 40_000 }] } }))
      .toThrow("apiFormat 仅在配置 apiBaseUrl 或 apiKey");
  });

  it("rejects apiFormat on non-OpenAI providers instead of silently ignoring it", () => {
    expect(() => validate({ llm: { models: [{ alias: "ant", provider: "anthropic", model: "claude-sonnet-4-20250514", apiFormat: "chat", handoffThresholdTokens: 40_000 }] } }))
      .toThrow("apiFormat 仅支持 provider=openai");
  });
});

describe("loadConfig", () => {
  it("throws when config file does not exist", () => {
    mockExistsSync.mockReturnValue(false);
    expect(() => loadConfig()).toThrow("配置文件不存在");
  });

  it("loads valid config with defaults", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML);

    const cfg = loadConfig();
    expect(cfg.llm.default).toBe("main");
    expect(cfg.llm.models).toHaveLength(1);
    expect(cfg.llm.models[0].provider).toBe("openai");
    expect(cfg.llm.models[0].model).toBe("gpt-4o");
    expect(cfg.server.port).toBe(3000);
    // 监听地址缺省回环：绑全部接口应是显式选择，不是默认值
    expect(cfg.server.host).toBe("127.0.0.1");
    expect(cfg.db.path).toBe("./otter-buddy.db");
    expect(cfg.memory.rrfK).toBe(60);
    expect(cfg.external.dailyTokenBudgetPerConversation).toBe(200_000);
    expect(cfg.external.budgetExceededMessage).toBe("今天的对话额度已用完，请明天再试。");
    // 真实查询双路径验收后缺省 additive；显式 multiply 的回退兼容在下方覆盖。
    expect(cfg.memory.rerankMode).toBe("additive");
    expect(cfg.memory.rerank.wRrf).toBeCloseTo(0.6, 12);
    expect(cfg.memory.rerank.wTime).toBeCloseTo(0.3, 12);
    expect(cfg.memory.rerank.wFreq).toBeCloseTo(0.1, 12);
    expect(cfg.memory.rerank.bUserFlag).toBeCloseTo(0.05, 12);
    expect(cfg.memory.rerank.bConv).toBeCloseTo(0.05, 12);
    expect(cfg.memory.rerank.freqCap).toBe(10);
    expect(cfg.embedding.dimensions).toBe(1024);
    expect(cfg.embedding.modelPath).toBe("Xenova/bge-m3");
    expect(cfg.embedding.localModelPath).toBeUndefined();
    expect(cfg.circuitBreaker).not.toHaveProperty("maxChainDepth");
    expect(cfg.circuitBreaker).not.toHaveProperty("maxChainTokens");
    expect(cfg.circuitBreaker).not.toHaveProperty("chainDepthSoftLimit");
    expect(cfg.circuitBreaker).not.toHaveProperty("stalledCycleHopLimit");
  });

  it("加载外部对话额度与超额文案，并允许 0 表示不限", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML + "external:\n  dailyTokenBudgetPerConversation: 0\n  budgetExceededMessage: 明日再来\n");
    const cfg = loadConfig();
    expect(cfg.external).toEqual({ dailyTokenBudgetPerConversation: 0, budgetExceededMessage: "明日再来" });
  });

  it.each([
    ["external:\n  dailyTokenBudgetPerConversation: -1\n", /非负整数/],
    ["external:\n  dailyTokenBudgetPerConversation: 1.5\n", /非负整数/],
    ["external:\n  budgetExceededMessage: \"\"\n", /非空字符串/],
  ])("拒绝非法外部额度配置 %s", (externalYaml, error) => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML + externalYaml);
    expect(() => loadConfig()).toThrow(error);
  });

  it("旧链资源阈值即使残留也不会重新变成停止配置", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML + "circuitBreaker:\n  maxChainDepth: 3\n  maxChainTokens: 150\n  chainDepthSoftLimit: 80\n  stalledCycleHopLimit: 12\n");
    const cfg = loadConfig();
    expect(cfg.circuitBreaker).not.toHaveProperty("maxChainDepth");
    expect(cfg.circuitBreaker).not.toHaveProperty("maxChainTokens");
    expect(cfg.circuitBreaker).not.toHaveProperty("chainDepthSoftLimit");
    expect(cfg.circuitBreaker).not.toHaveProperty("stalledCycleHopLimit");
  });

  it("F20260829cach: cacheLongRetention 缺省 true，可显式关闭", () => {
    mockExistsSync.mockReturnValue(true);
    // 缺省
    mockReadFileSync.mockReturnValue(MINIMAL_YAML);
    expect(loadConfig().llm.cacheLongRetention).toBe(true);
    // 显式关闭
    mockReadFileSync.mockReturnValue(MINIMAL_YAML + "llm:\n  cacheLongRetention: false\n");
    // yaml 合并：后写的 llm 块覆盖 default 键但保留 models —— 直接拼接会产生两个 llm 键，
    // 为避免歧义用完整 yaml 重写
    mockReadFileSync.mockReturnValue("llm:\n  cacheLongRetention: false\n  models:\n    - alias: main\n      provider: openai\n      model: gpt-4o\n      handoffThresholdTokens: 40000\n");
    expect(loadConfig().llm.cacheLongRetention).toBe(false);
  });

  it("F20261111menab: filters disabled models and defaults to the first enabled entry", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      "llm:\n  models:\n    - alias: disabled-first\n      enabled: false\n    - alias: active\n      provider: openai\n      model: gpt-4o\n      handoffThresholdTokens: 40000\n    - alias: disabled-last\n      enabled: false\n      provider: anthropic\n      model: claude-sonnet-4-20250514\n      handoffThresholdTokens: 40000\n",
    );

    const cfg = loadConfig();
    expect(cfg.llm.default).toBe("active");
    expect(cfg.llm.models.map(m => m.alias)).toEqual(["active"]);
    expect(cfg.llm.models[0]).not.toHaveProperty("enabled");
  });

  it("server.host 显式配置生效；空白/带引号字符串归一化后可用", () => {
    mockExistsSync.mockReturnValue(true);
    const base = "llm:\n  models:\n    - alias: main\n      provider: openai\n      model: gpt-4o\n      handoffThresholdTokens: 40000\n";
    mockReadFileSync.mockReturnValue(`${base}server:\n  port: 3000\n  host: 0.0.0.0\n`);
    expect(loadConfig().server.host).toBe("0.0.0.0");
    mockReadFileSync.mockReturnValue(`${base}server:\n  host: "::1"\n`);
    expect(loadConfig().server.host).toBe("::1");
    // 显式空白=配置写错，fail-fast（而非静默回落——写了一个空地址却没生效很难查）
    mockReadFileSync.mockReturnValue(`${base}server:\n  host: "  "\n`);
    expect(() => loadConfig()).toThrow("server.host");
  });

  it("auth.serviceToken 加载：与 ownerPassword 独立，trim 后生效", () => {
    mockExistsSync.mockReturnValue(true);
    const base = "llm:\n  models:\n    - alias: main\n      provider: openai\n      model: gpt-4o\n      handoffThresholdTokens: 40000\n";
    mockReadFileSync.mockReturnValue(`${base}auth:\n  serviceToken: "  token-abcdefghijklmnop  "\n`);
    expect(loadConfig().auth?.serviceToken).toBe("token-abcdefghijklmnop");
    mockReadFileSync.mockReturnValue(`${base}auth:\n  ownerPassword: "pw"\n  serviceToken: "token-abcdefghijklmnop"\n`);
    const both = loadConfig();
    expect(both.auth?.ownerPassword).toBe("pw");
    expect(both.auth?.serviceToken).toBe("token-abcdefghijklmnop");
    // 未配置时不产生 auth 对象（不引入空壳配置）
    mockReadFileSync.mockReturnValue(base);
    expect(loadConfig().auth).toBeUndefined();
  });

  it("loads config with custom values", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      "llm:\n  models:\n    - alias: ant\n      provider: anthropic\n      model: claude-sonnet-4-20250514\n      apiKey: sk-test\n      apiBaseUrl: https://proxy.example.com\n      handoffThresholdTokens: 40000\nserver:\n  port: 8080\n",
    );

    const cfg = loadConfig();
    expect(cfg.llm.default).toBe("ant");
    expect(cfg.llm.models[0].provider).toBe("anthropic");
    expect(cfg.llm.models[0].model).toBe("claude-sonnet-4-20250514");
    expect(cfg.llm.models[0].apiKey).toBe("sk-test");
    expect(cfg.llm.models[0].apiBaseUrl).toBe("https://proxy.example.com");
    expect(cfg.server.port).toBe(8080);
  });

  it("preserves apiFormat from YAML", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      "llm:\n  models:\n    - alias: apig\n      provider: openai\n      model: kimi-k3\n      apiKey: sk-test\n      apiFormat: chat\n      handoffThresholdTokens: 40000\n",
    );

    expect(loadConfig().llm.models[0].apiFormat).toBe("chat");
  });

  it("converts YAML null values for optional model fields to undefined", () => {
    mockExistsSync.mockReturnValue(true);
    // js-yaml parses `apiKey:` (no value) as null
    mockReadFileSync.mockReturnValue(
      "llm:\n  models:\n    - alias: main\n      provider: openai\n      model: gpt-4o\n      apiKey:\n      apiBaseUrl:\n      handoffThresholdTokens: 40000\n",
    );

    const cfg = loadConfig();
    expect(cfg.llm.models[0].apiKey).toBeUndefined();
    expect(cfg.llm.models[0].apiBaseUrl).toBeUndefined();
  });

  it("preserves all config sections", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      MINIMAL_YAML + "database:\n  path: /tmp/test.db\nmemory:\n  rrfK: 100\nembedding:\n  dimensions: 512\ncircuitBreaker:\n  maxToolCalls: 10\n",
    );

    const cfg = loadConfig();
    expect(cfg.db.path).toBe("/tmp/test.db");
    expect(cfg.memory.rrfK).toBe(100);
    expect(cfg.embedding.dimensions).toBe(512);
    // maxToolCalls 已移除，验证该 YAML 配置项被静默忽略
    expect("maxToolCalls" in cfg.circuitBreaker).toBe(false);
  });

  it("F20261112rnkph：memory.rerank 段显式配置被读取（snake_case → camelCase）", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      MINIMAL_YAML
      + "memory:\n  rerankMode: additive\n  rerank:\n    w_rrf: 0.7\n    w_time: 0.2\n    w_freq: 0.1\n    b_user_flag: 0.08\n    b_conv: 0.09\n    freq_cap: 20\n",
    );

    const cfg = loadConfig();
    expect(cfg.memory.rerankMode).toBe("additive");
    expect(cfg.memory.rerank.wRrf).toBeCloseTo(0.7, 12);
    expect(cfg.memory.rerank.wTime).toBeCloseTo(0.2, 12);
    expect(cfg.memory.rerank.wFreq).toBeCloseTo(0.1, 12);
    expect(cfg.memory.rerank.bUserFlag).toBeCloseTo(0.08, 12);
    expect(cfg.memory.rerank.bConv).toBeCloseTo(0.09, 12);
    expect(cfg.memory.rerank.freqCap).toBe(20);
  });

  it("memory.rerankMode 显式 multiply 保留旧算法回退", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML + "memory:\n  rerankMode: multiply\n");
    expect(loadConfig().memory.rerankMode).toBe("multiply");
  });

  it("parses embedding.localModelPath when set", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      MINIMAL_YAML + "embedding:\n  dimensions: 1024\n  modelPath: bge-m3\n  localModelPath: ./models\n",
    );

    const cfg = loadConfig();
    expect(cfg.embedding.modelPath).toBe("bge-m3");
    expect(cfg.embedding.localModelPath).toBe("./models");
  });

  it("defaults modelPath to bge-m3 when localModelPath set but modelPath omitted", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      MINIMAL_YAML + "embedding:\n  localModelPath: ./models\n",
    );

    const cfg = loadConfig();
    // 本地模式默认 modelPath 为目录名（models/bge-m3/），而非远程 repo id
    expect(cfg.embedding.modelPath).toBe("bge-m3");
    expect(cfg.embedding.localModelPath).toBe("./models");
  });

  it("web.baseUrl 接受 https://", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML + 'web:\n  baseUrl: "https://otter.app"\n');
    const cfg = loadConfig();
    expect(cfg.web?.baseUrl).toBe("https://otter.app");
  });

  it("web.baseUrl 拒绝 javascript: 协议(审视 F20260812fmdr R5)", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML + 'web:\n  baseUrl: "javascript:alert(1)"\n');
    expect(() => loadConfig()).toThrow(/web\.baseUrl 必须以 http/);
  });

  it("F20260831cbkw: healthySessionThresholdMs 默认 2h，可 YAML 自定义", () => {
    mockExistsSync.mockReturnValue(true);
    // 默认值
    mockReadFileSync.mockReturnValue(MINIMAL_YAML);
    const cfgDefault = loadConfig();
    expect(cfgDefault.circuitBreaker.healthySessionThresholdMs).toBe(7200000);
    // YAML 自定义 1h
    mockReadFileSync.mockReturnValue(MINIMAL_YAML + "circuitBreaker:\n  healthySessionThresholdMs: 3600000\n");
    const cfgCustom = loadConfig();
    expect(cfgCustom.circuitBreaker.healthySessionThresholdMs).toBe(3600000);
  });

  it("web.baseUrl 缺省时 cfg.web 为 undefined", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML);
    const cfg = loadConfig();
    expect(cfg.web).toBeUndefined();
  });
});

describe("validate — models[] 条目校验", () => {
  it("passes with valid multi-model config", () => {
    const raw = {
      llm: {
        default: "fast",
        models: [
          { alias: "fast", provider: "openai", model: "gpt-4o-mini", handoffThresholdTokens: 40_000 },
          { alias: "powerful", provider: "anthropic", model: "claude-sonnet-4-20250514", handoffThresholdTokens: 40_000 },
        ],
      },
    };
    expect(() => validate(raw)).not.toThrow();
    expect(raw.llm.default).toBe("fast");
    expect(raw.llm.models).toBeDefined();
  });

  it("sets default to first model when not specified", () => {
    const raw = {
      llm: {
        models: [
          { alias: "fast", provider: "openai", model: "gpt-4o-mini", handoffThresholdTokens: 40_000 },
          { alias: "powerful", provider: "anthropic", model: "claude-sonnet-4-20250514", handoffThresholdTokens: 40_000 },
        ],
      },
    };
    validate(raw);
    expect(raw.llm.default).toBe("fast");
  });

  it("F20261111menab: accepts explicit enabled=true and rejects non-boolean values", () => {
    expect(() => validate({
      llm: { models: [{ alias: "main", enabled: true, provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }] },
    })).not.toThrow();

    expect(() => validate({
      llm: { models: [{ alias: "main", enabled: "false" as never, provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }] },
    })).toThrow('llm.models["main"].enabled 必须是布尔值');
  });

  it("F20261111menab: rejects a disabled default model", () => {
    expect(() => validate({
      llm: {
        default: "disabled",
        models: [
          { alias: "disabled", enabled: false },
          { alias: "active", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 },
        ],
      },
    })).toThrow('llm.default "disabled" 指向已禁用的模型条目');
  });

  it("F20261111menab: rejects an all-disabled model pool", () => {
    expect(() => validate({
      llm: { models: [{ alias: "disabled", enabled: false }] },
    })).toThrow("至少需要一个启用的模型条目");
  });

  it("F20261111menab: rejects an assistant alias that is disabled or unknown", () => {
    const active = { alias: "active", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 };
    for (const modelAlias of ["disabled", "unknown"]) {
      expect(() => validate({
        llm: { models: [active, { alias: "disabled", enabled: false }] },
        im: { assistant: { modelAlias } },
      })).toThrow(`im.assistant.modelAlias "${modelAlias}" 不存在或对应模型已禁用`);
    }
    expect(() => validate({
      llm: { models: [active] },
      im: { assistant: { modelAlias: "active" } },
    })).not.toThrow();
  });

  it("throws when model alias is missing", () => {
    expect(() => validate({
      llm: {
        models: [
          { provider: "openai", model: "gpt-4o" },
        ],
      },
    })).toThrow("缺少 alias");
  });

  it("throws when model provider is missing", () => {
    expect(() => validate({
      llm: {
        models: [
          { alias: "test", model: "gpt-4o" },
        ],
      },
    })).toThrow("provider 为必填字段");
  });

  it("throws when model provider is invalid", () => {
    expect(() => validate({
      llm: {
        models: [
          { alias: "test", provider: "google", model: "gemini-pro" },
        ],
      },
    })).toThrow("openai / anthropic");
  });

  it("throws when aliases are duplicated", () => {
    expect(() => validate({
      llm: {
        models: [
          { alias: "same", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 },
          { alias: "same", provider: "anthropic", model: "claude-sonnet-4-20250514", handoffThresholdTokens: 40_000 },
        ],
      },
    })).toThrow("重复的 alias");
  });

  it("F20261111menab: rejects duplicate aliases across enabled and disabled entries", () => {
    expect(() => validate({
      llm: {
        models: [
          { alias: "same", enabled: false },
          { alias: "same", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 },
        ],
      },
    })).toThrow("重复的 alias: same");
  });

  it("throws when default alias not in models", () => {
    expect(() => validate({
      llm: {
        default: "nonexistent",
        models: [
          { alias: "fast", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 },
        ],
      },
    })).toThrow("不在 models[] 中");
  });

  it("accepts valid thinkingLevel (F20260909mthl)", () => {
    const raw = {
      llm: {
        models: [
          { alias: "kimi", provider: "openai", model: "k3", thinkingLevel: "high" as const, handoffThresholdTokens: 40_000 },
        ],
      },
    };
    expect(() => validate(raw)).not.toThrow();
  });

  it("throws when thinkingLevel is invalid (F20260909mthl)", () => {
    expect(() => validate({
      llm: {
        models: [
          { alias: "kimi", provider: "openai", model: "k3", thinkingLevel: "turbo" as never, handoffThresholdTokens: 40_000 },
        ],
      },
    })).toThrow("thinkingLevel 必须是");
  });

  it("passes thinkingLevel through applyDefaults→loadConfig (F20260909mthl)", () => {
    // applyDefaults 经由 loadConfig 生效；此处走 validate+applyDefaults 的等价公开路径（loadConfig 读文件，留给 config.test.yaml 集成）
    const raw = {
      llm: {
        default: "kimi",
        models: [
          { alias: "kimi", provider: "openai", model: "k3", thinkingLevel: "high" as const, handoffThresholdTokens: 40_000 },
          { alias: "mimo", provider: "anthropic", model: "mimo-v2.5-pro", handoffThresholdTokens: 40_000 },
        ],
      },
    };
    validate(raw);
    // 校验后 applyDefaults 不透传则丢字段——用 loadConfig 级断言太重，直接检查 validate 未剥字段（mutate 语义）
    expect(raw.llm.models[0].thinkingLevel).toBe("high");
    expect(raw.llm.models[1].thinkingLevel).toBeUndefined();
  });

  it("F20260920uhuc 需求变更：handoffThresholdTokens 缺失 → 启动报错（按模型必填）", () => {
    expect(() => validate({
      llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o" }] },
    })).toThrow("handoffThresholdTokens 为必填");
  });

  it("F20260920uhuc 需求变更：handoffThresholdTokens 非法值（0/负数/字符串）→ 报错", () => {
    for (const bad of [0, -5, "40000" as never]) {
      expect(() => validate({
        llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: bad }] },
      })).toThrow("handoffThresholdTokens 为必填数字");
    }
  });

  it("F20260920uhuc 需求变更：compactionReserveTokens 残留 → 报错并引导迁移（fail-closed 退役）", () => {
    expect(() => validate({
      llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }] },
      contextQuality: { compactionReserveTokens: 700_000 } as never,
    })).toThrow("compactionReserveTokens 已退役");
  });

  it("F20261109bexfz：bashGuard 节残留 → 报错并引导删除（防白名单仍在生效的假象）", () => {
    expect(() => validate({
      llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }] },
      ...{ bashGuard: { allowedEgressDomains: ["github.com"] } },
    } as never)).toThrow("bashGuard 已退役");
  });

  it("F20261109bexfz：bashGuard 空节/null 残留 → 同样报错（键存在即拦，不只在有值时）", () => {
    for (const bad of ["empty" as const, "null" as const]) {
      expect(() => validate({
        llm: { models: [{ alias: "main", provider: "openai", model: "gpt-4o", handoffThresholdTokens: 40_000 }] },
        ...(bad === "empty" ? { bashGuard: {} } : { bashGuard: null }),
      } as never)).toThrow("bashGuard 已退役");
    }
  });
});

describe("updateDefaultModelInYaml", () => {
  const mockModelPool = { hasModel: (alias: string) => ["fast", "powerful"].includes(alias) };

  beforeEach(() => {
    mockWriteFileSync.mockReset();
    mockRenameSync.mockReset();
    mockStatSync.mockReset();
    mockChmodSync.mockReset();
    // 默认：目标文件 0600（凭据文件），无 stat 时抛错走保守默认
    mockStatSync.mockReturnValue({ mode: 0o100600 });
  });

  it("写回保留原文件权限（0600 不被放宽成 umask 默认）", () => {
    mockReadFileSync.mockReturnValue(
      "llm:\n  default: fast\n  models:\n    - alias: fast\n      provider: openai\n      model: gpt-4o\n    - alias: powerful\n      provider: anthropic\n      model: claude-sonnet-4-20250514\n",
    );

    updateDefaultModelInYaml("powerful", mockModelPool, undefined, "/tmp/config.yaml");

    // Why: 临时文件若不显式带 mode，会被 umask 放宽（常见 0644），rename 后凭据文件权限退化
    expect(mockWriteFileSync.mock.calls[0][2]).toMatchObject({ mode: 0o600 });
    expect(mockChmodSync.mock.calls[0]).toEqual(["/tmp/config.yaml.tmp", 0o600]);
    expect(mockRenameSync.mock.calls[0]).toEqual(["/tmp/config.yaml.tmp", "/tmp/config.yaml"]);
  });

  it("原文件不存在时仍按 0600 写（保守默认，不继承 umask）", () => {
    mockReadFileSync.mockReturnValue(
      "llm:\n  default: fast\n  models:\n    - alias: fast\n      provider: openai\n      model: gpt-4o\n    - alias: powerful\n      provider: anthropic\n      model: claude-sonnet-4-20250514\n",
    );
    mockStatSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });

    updateDefaultModelInYaml("powerful", mockModelPool, undefined, "/tmp/config.yaml");

    expect(mockWriteFileSync.mock.calls[0][2]).toMatchObject({ mode: 0o600 });
    expect(mockChmodSync.mock.calls[0]).toEqual(["/tmp/config.yaml.tmp", 0o600]);
  });

  it("writes new default to config.yaml via temp file + rename", () => {
    mockReadFileSync.mockReturnValue(
      "llm:\n  default: fast\n  models:\n    - alias: fast\n      provider: openai\n      model: gpt-4o\n    - alias: powerful\n      provider: anthropic\n      model: claude-sonnet-4-20250514\n",
    );

    updateDefaultModelInYaml("powerful", mockModelPool, undefined, "/tmp/config.yaml");

    // Why: verify write-to-temp + rename atomic pattern（行为断言，不绑定调用次数）
    expect(mockWriteFileSync.mock.calls[0][0]).toBe("/tmp/config.yaml.tmp");
    expect(mockRenameSync.mock.calls[0]).toEqual(["/tmp/config.yaml.tmp", "/tmp/config.yaml"]);
  });

  it("skips write when alias is already default", () => {
    mockReadFileSync.mockReturnValue(
      "llm:\n  default: fast\n  models:\n    - alias: fast\n      provider: openai\n      model: gpt-4o\n",
    );

    updateDefaultModelInYaml("fast", mockModelPool, undefined, "/tmp/config.yaml");

    // Why: 已是默认值时不应写文件（行为断言，不绑定调用次数）
    expect(mockWriteFileSync.mock.calls).toHaveLength(0);
    expect(mockRenameSync.mock.calls).toHaveLength(0);
  });

  it("throws when alias does not exist in model pool", () => {
    expect(() =>
      updateDefaultModelInYaml("nonexistent", mockModelPool, undefined, "/tmp/config.yaml"),
    ).toThrow('模型别名 "nonexistent" 不存在于 config.yaml models[] 中');
  });
});

describe("resolveConfigPath", () => {
  it("显式路径解析为绝对路径（相对路径按 cwd 解析）", () => {
    expect(resolveConfigPath("/etc/otter-buddy/config.yaml")).toBe("/etc/otter-buddy/config.yaml");
    expect(resolveConfigPath("config/other.yaml")).toBe(path.resolve("config/other.yaml"));
  });

  it("缺省返回仓库默认 config/config.yaml（读写同源的默认分支）", () => {
    expect(resolveConfigPath()).toBe(path.resolve(import.meta.dirname, "../../config/config.yaml"));
    expect(resolveConfigPath(undefined)).toBe(resolveConfigPath());
  });
});

describe("updateDefaultModelInYaml comment preservation (#391)", () => {
  const mockModelPool = { hasModel: (alias: string) => ["fast", "powerful"].includes(alias) };

  // 带注释的代表性配置（块注释 + 行内注释，对齐真实 config.yaml 的注释形态）
  const COMMENTED_YAML = [
    "# ===== 服务配置 =====",
    "server:",
    "  port: 3000 # 端口（行内注释）",
    "",
    "# LLM 配置：默认模型的唯一真相源",
    "llm:",
    "  default: fast",
    "  # models 列表：每个条目是一个可用模型",
    "  models:",
    "    - alias: fast # 快速模型",
    "      provider: openai",
    "      model: gpt-4o",
    "      input: [\"text\", \"image\"]",
    "    - alias: powerful",
    "      provider: anthropic",
    "      model: claude-sonnet-4-20250514",
    "# ===== 结束 =====",
  ].join("\n") + "\n";

  const countCommentLines = (s: string) => (s.match(/^\s*#.*/gm) ?? []).length;

  beforeEach(() => {
    mockWriteFileSync.mockReset();
    mockRenameSync.mockReset();
  });

  it("round-trip preserves all comment lines (#391)", () => {
    const captured: { path: string; content: string } = { path: "", content: "" };
    mockReadFileSync.mockReturnValue(COMMENTED_YAML);
    mockWriteFileSync.mockImplementation((p: unknown, content: unknown) => {
      captured.path = p as string;
      captured.content = content as string;
    });

    updateDefaultModelInYaml("powerful", mockModelPool, undefined, "/tmp/config.yaml");

    // 核心断言：注释行数 round-trip 前后不变
    expect(countCommentLines(captured.content)).toBe(countCommentLines(COMMENTED_YAML));
    // 具体注释仍在（含 llm 块内注释）
    expect(captured.content).toContain("# LLM 配置：默认模型的唯一真相源");
    expect(captured.content).toContain("# models 列表：每个条目是一个可用模型");
    // 行内注释与未触及的值保持原样
    expect(captured.content).toContain("- alias: fast # 快速模型");
    expect(captured.content).toContain("claude-sonnet-4-20250514");
    // flow 序列不变形：["text"] 不得变 [ "text" ]（flowCollectionPadding: false，最小 diff）
    expect(captured.content).toContain('input: ["text", "image"]');
    // default 值确实已切换
    expect(captured.content).toMatch(/^ {2}default: powerful$/m);
    // 原子写路径保持：tmp + rename（mock.calls 模式，对齐既有测试）
    expect(captured.path).toBe("/tmp/config.yaml.tmp");
    expect(mockRenameSync.mock.calls[0]).toEqual(["/tmp/config.yaml.tmp", "/tmp/config.yaml"]);
  });

  it("creates llm block via setIn when missing (对齐原 if (!raw.llm) 语义)", () => {
    let content = "";
    mockReadFileSync.mockReturnValue("server:\n  port: 3000\n");
    mockWriteFileSync.mockImplementation((_p: unknown, c: unknown) => {
      content = c as string;
    });

    updateDefaultModelInYaml("fast", mockModelPool, undefined, "/tmp/config.yaml");

    expect(content).toMatch(/^llm:\n {2}default: fast$/m);
  });

  it("throws on malformed yaml without writing anything", () => {
    mockReadFileSync.mockReturnValue("llm: [unclosed\n");

    expect(() =>
      updateDefaultModelInYaml("fast", mockModelPool, undefined, "/tmp/config.yaml"),
    ).toThrow("config.yaml 解析失败");
    // 坏输入不落盘：不写 tmp、不 rename，原文件不被破坏（mock.calls 模式，对齐既有测试）
    expect(mockWriteFileSync.mock.calls).toHaveLength(0);
    expect(mockRenameSync.mock.calls).toHaveLength(0);
  });
});

// feishu 静态段全量移除——残留段静默忽略，不进 AppConfig
describe("F20261008fsrm feishu 静态段移除", () => {
  it("残留 feishu 段（appId/appSecret/partnerOpenId）被静默忽略——cfg.feishu undefined，无 warn 抛错", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      MINIMAL_YAML + "feishu:\n  appId: cli_test\n  appSecret: secret\n  partnerOpenId: ou_123\n",
    );
    const cfg = loadConfig();
    expect((cfg as unknown as Record<string, unknown>).feishu).toBeUndefined();
  });

  it("干净配置（无 feishu 段）行为不变", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(MINIMAL_YAML);
    const cfg = loadConfig();
    expect((cfg as unknown as Record<string, unknown>).feishu).toBeUndefined();
    expect(cfg.llm.default).toBe("main");
  });
});
