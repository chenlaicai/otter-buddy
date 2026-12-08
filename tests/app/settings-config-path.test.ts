/**
 * 回归测试（F20261208cfgpw）：`--config <外部路径>` 启动时，PUT /api/settings 的
 * 默认模型写回必须落在该路径指向的配置文件上。
 *
 * 失败现场（灰度 ECS，2026-12-08）：服务以 `--config /etc/otter-buddy-gray/config.yaml`
 * 启动，SettingsController 注入的是未绑定运行时配置路径的 `updateDefaultModelInYaml`，
 * 写回固定指向 `<repoRoot>/config/config.yaml` —— release 目录下没有 `config/`，
 * 于是每次保存设置（UI 总会带 defaultModelAlias）都 ENOENT 500，改名等字段根本没执行到。
 *
 * 本测试用「外部临时配置 + buildApp(configPath)」复现：修复前写回落到 repo 默认路径
 * （worktree 无 config/config.yaml → ENOENT 500），修复后写回落到传入路径。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildApp, type BuiltApp } from "../../src/app";
import { loadConfig, resetConfigForTests } from "../../src/frameworks/config";
import { initFauxModels } from "../../src/frameworks/llm/models-factory";
import { createCapturingLogger } from "../helpers/logger";
import { withIdentity } from "../helpers/with-identity";

/** 立即上报 load error 的 stub embedding worker（CJS：tmp 目录无 package.json type:module） */
const STUB_WORKER = `
process.send({ type: "error", error: "test stub worker", id: -1 });
`;

describe("buildApp --config：设置写回落点", () => {
  let tmpDir: string;
  let configPath: string;
  let built: BuiltApp;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "otter-cfgpath-"));
    const docsRoot = path.join(tmpDir, "docs-root");
    fs.mkdirSync(docsRoot, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "stub-worker.cjs"), STUB_WORKER);

    configPath = path.join(tmpDir, "config.yaml");
    fs.writeFileSync(configPath, [
      "llm:",
      "  default: faux-a",
      "  models:",
      "    - alias: faux-a",
      "      provider: openai",
      "      model: faux-model-a",
      "      handoffThresholdTokens: 40000",
      "    - alias: faux-b",
      "      provider: openai",
      "      model: faux-model-b",
      "      handoffThresholdTokens: 40000",
      "database:",
      `  path: ${path.join(tmpDir, "test.db")}`,
      "server:",
      "  port: 0",
    ].join("\n"));

    const logger = createCapturingLogger();
    // 生产形态：配置来自 configPath；写回流路径必须由运行时配置路径决定
    const config = loadConfig(logger, configPath);
    config.embedding.workerPath = path.join(tmpDir, "stub-worker.cjs");

    const { model } = await initFauxModels([]);

    built = await buildApp({
      // 预构建 config 仅用于注入测试用 embedding stub；configPath 才决定写回落点
      config,
      configPath,
      logger,
      models: { model },
      dataDir: path.join(tmpDir, "data"),
      sessionDir: path.join(tmpDir, "sessions"),
      rootDir: docsRoot,
      staticRoot: false,
      syncAuth: false,
      startScheduler: false,
    });
    withIdentity(built.app);
  }, 180_000);

  afterAll(() => {
    built?.dispose();
    resetConfigForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("切换默认模型写到 --config 指定的文件（而非 repo 默认路径）", { timeout: 30_000 }, async () => {
    const res = await built.app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultModelAlias: "faux-b" }),
    });
    expect(res.status).toBe(200);

    // 写落点断言：传入的配置文件被改写
    const written = fs.readFileSync(configPath, "utf8");
    expect(written).toContain("default: faux-b");
    // 写回路径唯一：repo 默认位置不得凭空生成配置文件
    const repoDefault = path.resolve(import.meta.dirname, "../../config/config.yaml");
    expect(fs.existsSync(repoDefault)).toBe(false);
  });

  it("同日保存用户名与默认模型：两者都生效（不因写回失败整包 500）", { timeout: 30_000 }, async () => {
    const res = await built.app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userName: "回归测试名", defaultModelAlias: "faux-a" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { userName?: string; defaultModelAlias?: string };
    expect(body.userName).toBe("回归测试名");
    expect(body.defaultModelAlias).toBe("faux-a");
    expect(fs.readFileSync(configPath, "utf8")).toContain("default: faux-a");
  });
});
