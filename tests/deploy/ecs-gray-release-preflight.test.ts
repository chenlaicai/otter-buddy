import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createTestDb } from "../helpers/db";
import { SqliteConnectorRegistryRepository } from "@frameworks/db/execution/sqlite-connector-registry-repository";
import { SqliteActionLedger } from "@frameworks/execution/ledger/sqlite-action-ledger";
import { computeReleaseDigest, verifyReleasePreflight } from "../../deploy/ecs/gray/release-preflight.mjs";

const require = createRequire(import.meta.url);
const DEVICE_ID = "11111111-2222-4333-8444-555555555555";
const PAIR_TOKEN = "secret-pair-token-not-for-output";

interface Fixture {
  root: string;
  options: Parameters<typeof verifyReleasePreflight>[0];
  identityPath: string;
  hubDbPath: string;
  addOnlineSession(): Promise<void>;
}

async function makeFixture(): Promise<Fixture> {
  // macOS /var 是指向 /private/var 的系统链接；生产预检刻意拒绝规范路径漂移，夹具先取真实临时根。
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "gray-release-preflight-"));
  const releaseRoot = path.join(root, "release");
  const dataDir = path.join(root, "data");
  const homeDir = path.join(dataDir, "hub-connector-home");
  const identityPath = path.join(homeDir, ".otter", "connector", "device.json");
  for (const dir of [
    path.join(releaseRoot, "dist/src/connector"),
    path.join(releaseRoot, "node_modules"),
    path.dirname(identityPath),
  ]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(releaseRoot, "dist/src/main.js"), "export const hub = 1;\n");
  writeFileSync(path.join(releaseRoot, "dist/src/connector/main.js"), "export const connector = 1;\n");
  writeFileSync(path.join(releaseRoot, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
  writeFileSync(path.join(releaseRoot, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }));
  for (const dependency of ["js-yaml", "better-sqlite3"]) {
    // worktree 自身没有 node_modules，Node 会向主仓父目录解析；取实际包根而非假设本地路径。
    const packageRoot = path.dirname(path.dirname(require.resolve(dependency)));
    symlinkSync(packageRoot, path.join(releaseRoot, "node_modules", dependency), "dir");
  }

  const hubDbPath = path.join(root, "hub.sqlite");
  const configPath = path.join(root, "config.yaml");
  writeFileSync(configPath, `server:\n  port: 13100\ndatabase:\n  path: ${hubDbPath}\n`);
  writeFileSync(identityPath, JSON.stringify({ deviceId: DEVICE_ID, pairToken: PAIR_TOKEN, hubUrl: "http://127.0.0.1:13100" }));
  const hubDb = createTestDb(hubDbPath);
  const repo = new SqliteConnectorRegistryRepository(hubDb);
  await repo.createDevice({ id: DEVICE_ID, name: "hub-test", pairToken: PAIR_TOKEN, createdAt: new Date().toISOString(), lastSeenAt: null });
  hubDb.close();

  const ledgerPath = path.join(homeDir, ".otter", "connector", DEVICE_ID, "action-ledger.sqlite");
  const ledger = new SqliteActionLedger(ledgerPath, { deviceId: DEVICE_ID });
  await ledger.open();
  ledger.close();

  const options = {
    releaseRoot,
    expectedDigest: computeReleaseDigest(releaseRoot),
    expectedDeviceId: DEVICE_ID,
    expectedDeviceName: "hub-test",
    expectedUid: process.getuid!(),
    expectedGid: process.getgid!(),
    dataDir,
    configPath,
    hubUrl: "http://127.0.0.1:13100",
    requireOnline: false,
  };
  return {
    root,
    options,
    identityPath,
    hubDbPath,
    addOnlineSession: async () => {
      const db = createTestDb(hubDbPath);
      const onlineRepo = new SqliteConnectorRegistryRepository(db);
      await onlineRepo.openOnlineSession({
        id: "session-1",
        deviceId: DEVICE_ID,
        status: "online",
        connectedAt: new Date().toISOString(),
        disconnectedAt: null,
        disconnectReason: null,
        lastSeenAt: new Date().toISOString(),
        protocolVersion: 2,
      });
      db.close();
    },
  };
}

describe("灰度 release 与身份预检", () => {
  let fixture: Fixture | null = null;
  afterEach(() => {
    if (fixture) rmSync(fixture.root, { recursive: true, force: true });
    fixture = null;
  });

  it("同批产物、同一身份与工作区/台账可读时通过，在线状态单独判定", async () => {
    fixture = await makeFixture();
    const result = verifyReleasePreflight(fixture.options);
    expect(result).toMatchObject({
      deviceId: DEVICE_ID,
      deviceName: "hub-test",
      workspaceRoot: fixture.options.dataDir,
      homeDir: path.join(fixture.options.dataDir, "hub-connector-home"),
      online: false,
    });
    expect(JSON.stringify(result)).not.toContain(PAIR_TOKEN);
    expect(() => verifyReleasePreflight({ ...fixture!.options, requireOnline: true })).toThrow("尚未在线");
    await fixture.addOnlineSession();
    expect(verifyReleasePreflight({ ...fixture.options, requireOnline: true }).online).toBe(true);
  });

  it("完整 dist 树任一产物变化都使摘要不符，不能只核对入口薄壳", async () => {
    fixture = await makeFixture();
    writeFileSync(path.join(fixture.options.releaseRoot, "dist/src/connector/main.js"), "export const connector = 2;\n");
    expect(() => verifyReleasePreflight(fixture!.options)).toThrow("release 产物摘要不符");

    const originalDigest = computeReleaseDigest(fixture.options.releaseRoot);
    writeFileSync(path.join(fixture.options.releaseRoot, "dist/src/shared-runtime.js"), "export const shared = 1;\n");
    expect(computeReleaseDigest(fixture.options.releaseRoot)).not.toBe(originalDigest);
    expect(() => verifyReleasePreflight({ ...fixture!.options, expectedDigest: originalDigest })).toThrow("release 产物摘要不符");
  });

  it("设备 ID、设备名或凭据不属于同一既有身份时拒绝，不自动换身份", async () => {
    fixture = await makeFixture();
    expect(() => verifyReleasePreflight({ ...fixture!.options, expectedDeviceId: "another-device" })).toThrow("设备 ID");
    expect(() => verifyReleasePreflight({ ...fixture!.options, expectedDeviceName: "another-name" })).toThrow("设备名不符");
    writeFileSync(fixture!.identityPath, JSON.stringify({ deviceId: DEVICE_ID, pairToken: "revoked-token" }));
    expect(() => verifyReleasePreflight(fixture!.options)).toThrow("凭据已撤销");
  });

  it("身份与台账所有权不符时拒绝", async () => {
    fixture = await makeFixture();
    expect(() => verifyReleasePreflight({ ...fixture!.options, expectedUid: fixture!.options.expectedUid + 1 })).toThrow("属主不符");
  });

  it("CLI 成功只输出可公开校验值，不泄露 pairToken", async () => {
    fixture = await makeFixture();
    const o = fixture.options;
    const result = spawnSync(process.execPath, [
      "deploy/ecs/gray/release-preflight.mjs",
      "--release-root", o.releaseRoot,
      "--expected-digest", o.expectedDigest,
      "--expected-device-id", o.expectedDeviceId,
      "--expected-device-name", o.expectedDeviceName,
      "--expected-uid", String(o.expectedUid),
      "--expected-gid", String(o.expectedGid),
      "--data-dir", o.dataDir,
      "--config-path", o.configPath,
      "--hub-url", o.hubUrl,
    ], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(DEVICE_ID);
    expect(result.stdout + result.stderr).not.toContain(PAIR_TOKEN);
    const digest = spawnSync(process.execPath, [
      "deploy/ecs/gray/release-preflight.mjs", "--release-root", o.releaseRoot, "--print-digest",
    ], { encoding: "utf8" });
    expect(digest.status, digest.stderr).toBe(0);
    expect(digest.stdout.trim()).toBe(o.expectedDigest);
  });
});
