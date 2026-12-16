import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildApp, type BuiltApp } from "../../src/app";
import { loadConfig, resetConfigForTests } from "../../src/frameworks/config";
import { initFauxModels } from "../../src/frameworks/llm/models-factory";
import { createCapturingLogger } from "../helpers/logger";
import { withIdentity } from "../helpers/with-identity";

const STUB_WORKER = `process.send({ type: "error", error: "test stub worker", id: -1 });`;

describe("外部托管的同机 connector", () => {
  let tmpDir: string | null = null;
  let built: BuiltApp | null = null;

  afterEach(async () => {
    await built?.dispose();
    built = null;
    vi.unstubAllEnvs();
    resetConfigForTests();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  it("坏配置在创建数据目录等装配副作用前拒绝启动", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "otter-external-invalid-"));
    const dataDir = path.join(tmpDir, "not-created");
    vi.stubEnv("OTTER_HUB_CONNECTOR_MODE", "");

    await expect(buildApp({ dataDir, logger: createCapturingLogger() })).rejects.toThrow(
      "OTTER_HUB_CONNECTOR_MODE 必须是 managed 或 external",
    );
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it("网页与注册网关可用，但不创建受管 HOME 或注册本机执行机", { timeout: 180_000 }, async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "otter-external-app-"));
    const docsRoot = path.join(tmpDir, "docs-root");
    fs.mkdirSync(docsRoot, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "stub-worker.cjs"), STUB_WORKER);
    const configPath = path.join(tmpDir, "config.yaml");
    fs.writeFileSync(configPath, [
      "llm:",
      "  models:",
      "    - alias: faux",
      "      provider: openai",
      "      model: faux-model",
      "      handoffThresholdTokens: 40000",
      "database:",
      `  path: ${path.join(tmpDir, "test.db")}`,
      "server:",
      "  port: 0",
    ].join("\n"));
    const logger = createCapturingLogger();
    const config = loadConfig(logger, configPath);
    config.embedding.workerPath = path.join(tmpDir, "stub-worker.cjs");
    const { model } = await initFauxModels([]);
    const dataDir = path.join(tmpDir, "data");
    vi.stubEnv("OTTER_HUB_CONNECTOR_MODE", "external");

    built = await buildApp({
      config,
      logger,
      models: { model },
      dataDir,
      sessionDir: path.join(tmpDir, "sessions"),
      rootDir: docsRoot,
      staticRoot: false,
      syncAuth: false,
      startScheduler: false,
      startRhiWorker: false,
      startResume: true,
      enableDelayedReconcile: false,
    });
    withIdentity(built.app);
    await built.postListenInit();

    expect(fs.existsSync(path.join(dataDir, "hub-connector-home"))).toBe(false);
    const machines = await built.app.request("/api/execution-machines");
    expect(machines.status).toBe(200);
    expect(await machines.json()).toMatchObject({ machines: [] });
    const health = await built.app.request("/api/health/memory");
    expect(health.status).toBe(200);
    expect(logger.captured.infos).toContain("hub connector is externally managed; supervisor start skipped");
  });
});
