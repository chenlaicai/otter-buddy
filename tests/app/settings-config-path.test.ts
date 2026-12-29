/**
 * 回归测试：`--config <外部路径>` 启动时，PUT /api/settings 的默认模型写回
 * 必须落在该路径指向的配置文件上（而不是仓库默认 config/config.yaml）。
 *
 * 失败现场（灰度 ECS，2026-12-08）：服务以 `--config /etc/otter-buddy-gray/config.yaml`
 * 启动，SettingsController 注入的是未绑定运行时配置路径的 `updateDefaultModelInYaml`，
 * 写回固定指向 `<repoRoot>/config/config.yaml` —— release 目录下没有 `config/`，
 * 于是每次保存设置（UI 总会带 defaultModelAlias）都 ENOENT 500，改名等字段根本没执行到。
 *
 * 证据边界（避免过度声称）：
 * - 判别点是「传入的外部配置文件出现新 default」，与 repo 默认配置文件存不存在无关；
 *   后者只做「未被创建/未被改写」断言（开发机通常已有该文件，存不存在不是产品行为）。
 * - `config` 是 `loadConfig(configPath)` 的同一份派生结果，仅 `embedding.workerPath`
 *   是测试专用覆盖（该字段是程序内注入项，YAML 不承载）；写回落点仍只由 `configPath` 决定。
 *   故本测试证的是「写回落点绑定」这一环，不把 buildApp 的文件读取分支当已覆盖。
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
  /** repo 默认配置文件快照（存在性 + 内容），用于「未被创建/未被改写」断言 */
  let repoDefaultPath: string;
  let repoDefaultSnapshot: { exists: boolean; content: string | null };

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

    // 配置含凭据：起始 0600，写回后不得被放宽（回归：曾按 umask 变成 0644）
    fs.chmodSync(configPath, 0o600);

    repoDefaultPath = path.resolve(import.meta.dirname, "../../config/config.yaml");
    repoDefaultSnapshot = fs.existsSync(repoDefaultPath)
      ? { exists: true, content: fs.readFileSync(repoDefaultPath, "utf8") }
      : { exists: false, content: null };

    const logger = createCapturingLogger();
    // 生产形态：配置来自 configPath；写回流路径必须由运行时配置路径决定
    const config = loadConfig(logger, configPath);
    config.embedding.workerPath = path.join(tmpDir, "stub-worker.cjs");

    const { model } = await initFauxModels([]);

    built = await buildApp({
      // 预构建 config 仅用于注入测试用 embedding stub；configPath 决定写回落点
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
      startRhiWorker: false, // 关闭后台巡检（含 RSI 全量扫描 duty），避免拆卸等待子进程扫描
    });
    withIdentity(built.app);
  }, 180_000);

  afterAll(async () => {
    // await：先停 embedding worker，再删夹具目录（否则子进程会去找已删除的 stub 脚本）。
    // dispose/清理失败不得把「已通过的用例」翻成套件级红（资源压力下偶发）——进度快照里已含断言结果。
    try {
      await built?.dispose();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // 只容忍**已知夹具错误**：本夹具 stub worker 的路径（otter-cfgpath-*/stub-worker.cjs）在清理阶段
      // 已被回收，或 worker 已按预期退出/终止。其它异常必须冒出来，否则会掩盖真实的关闭失败。
      const benign =
        /otter-cfgpath-[^/\s]*\/stub-worker\.cjs/.test(message) ||
        /(stub-worker\.cjs.*ENOENT|ENOENT.*stub-worker\.cjs)/.test(message) ||
        /Worker.*(terminated|exited|stopped)/i.test(message);
      if (!benign) throw err;
      console.error("dispose 已知退场竞态（忽略）：", message);
    }
    resetConfigForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("切换默认模型写到 --config 指定的文件（而非 repo 默认路径）", { timeout: 30_000 }, async () => {
    const res = await built.app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultModelAlias: "faux-b" }),
    });
    expect(res.status, `PUT /api/settings 响应体：${await res.clone().text()}`).toBe(200);

    // 写落点断言：传入的配置文件被改写
    const written = fs.readFileSync(configPath, "utf8");
    expect(written).toContain("default: faux-b");

    // 权限断言：写回不得放宽原文件 mode（凭据文件，0600 起 0600 落）
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);

    // 写回路径唯一：repo 默认配置文件不得被创建或改写
    const nowExists = fs.existsSync(repoDefaultPath);
    expect(nowExists, `repo 默认配置存在性被改变：${repoDefaultPath}`).toBe(repoDefaultSnapshot.exists);
    if (repoDefaultSnapshot.exists) {
      expect(fs.readFileSync(repoDefaultPath, "utf8")).toBe(repoDefaultSnapshot.content);
    }
  });

  it("同日保存用户名与默认模型：两者都生效（不因写回失败整包 500）", { timeout: 30_000 }, async () => {
    const res = await built.app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userName: "回归测试名", defaultModelAlias: "faux-a" }),
    });
    expect(res.status, `PUT /api/settings 响应体：${await res.clone().text()}`).toBe(200);
    const body = (await res.json()) as { userName?: string; defaultModelAlias?: string };
    expect(body.userName).toBe("回归测试名");
    expect(body.defaultModelAlias).toBe("faux-a");
    expect(fs.readFileSync(configPath, "utf8")).toContain("default: faux-a");
  });
});
