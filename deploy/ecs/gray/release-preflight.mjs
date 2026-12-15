#!/usr/bin/env node
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, URL } from "node:url";

const REQUIRED_ENTRY_FILES = ["dist/src/main.js", "dist/src/connector/main.js"];
const RELEASE_METADATA_FILES = ["package.json", "package-lock.json"];

function requireAbsoluteDirectory(value, label) {
  if (!value || !path.isAbsolute(value)) throw new Error(`${label} 必须是绝对路径`);
  const resolved = path.resolve(value);
  const stat = lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${label} 必须是非符号链接目录：${resolved}`);
  const real = realpathSync(resolved);
  if (real !== resolved) throw new Error(`${label} 的规范路径发生变化：${resolved} -> ${real}`);
  return real;
}

function requireRegularFile(value, label) {
  const stat = lstatSync(value);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} 必须是非符号链接普通文件：${value}`);
  return stat;
}

function listDistFiles(root) {
  const distRoot = requireAbsoluteDirectory(path.join(root, "dist"), "release dist");
  const files = [];
  const visit = (directory) => {
    const entries = readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`release dist 不得含符号链接：${absolute}`);
      if (stat.isDirectory()) {
        visit(absolute);
      } else if (stat.isFile()) {
        files.push(path.relative(distRoot, absolute).split(path.sep).join("/"));
      } else {
        throw new Error(`release dist 只接受普通文件和目录：${absolute}`);
      }
    }
  };
  visit(distRoot);
  return files.sort().map(relative => `dist/${relative}`);
}

/** 摘要绑定完整 dist 代码树与依赖清单的相对路径和内容，而非只绑两个入口薄壳。 */
export function computeReleaseDigest(releaseRoot) {
  const root = requireAbsoluteDirectory(releaseRoot, "release root");
  const artifactFiles = [...listDistFiles(root), ...RELEASE_METADATA_FILES];
  for (const required of REQUIRED_ENTRY_FILES) {
    if (!artifactFiles.includes(required)) throw new Error(`release 缺少入口产物：${required}`);
  }
  const hash = createHash("sha256");
  for (const relative of artifactFiles) {
    const file = path.join(root, relative);
    requireRegularFile(file, `release 产物 ${relative}`);
    const real = realpathSync(file);
    if (!real.startsWith(`${root}${path.sep}`)) throw new Error(`release 产物越出代码根：${relative}`);
    hash.update(relative);
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function parsePort(config) {
  const port = config?.server?.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Hub 配置缺少有效 server.port");
  return port;
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${label} 缺失或不可解析：${file}（${error instanceof Error ? error.message : String(error)}）`, { cause: error });
  }
}

function openReadonly(Database, file, label) {
  try {
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new Error(`${label} 不可只读打开：${file}（${error instanceof Error ? error.message : String(error)}）`, { cause: error });
  }
}

function checkOwnership(stat, expectedUid, expectedGid, label) {
  if (stat.uid !== expectedUid || stat.gid !== expectedGid) {
    throw new Error(`${label} 属主不符：实际 ${stat.uid}:${stat.gid}，期望 ${expectedUid}:${expectedGid}`);
  }
}

/**
 * 切换前/后的只读身份与产物校验。任何秘密只用于相等比较，不进入返回值或错误文本。
 */
export function verifyReleasePreflight(options) {
  const releaseRoot = requireAbsoluteDirectory(options.releaseRoot, "release root");
  const dataDir = requireAbsoluteDirectory(options.dataDir, "dataDir");
  const digest = computeReleaseDigest(releaseRoot);
  if (!/^[0-9a-f]{64}$/.test(options.expectedDigest)) throw new Error("期望摘要必须是 64 位小写 sha256");
  if (digest !== options.expectedDigest) throw new Error("release 产物摘要不符，停止切换");

  const configPath = path.resolve(options.configPath);
  requireRegularFile(configPath, "Hub 配置");
  const requireFromRelease = createRequire(path.join(releaseRoot, "package.json"));
  const yaml = requireFromRelease("js-yaml");
  const Database = requireFromRelease("better-sqlite3");
  const config = yaml.load(readFileSync(configPath, "utf8"));
  const expectedPort = new URL(options.hubUrl).port || (new URL(options.hubUrl).protocol === "https:" ? "443" : "80");
  if (String(parsePort(config)) !== expectedPort) throw new Error(`Hub 配置端口与 connector 回环地址不符：${options.hubUrl}`);

  const homeDir = path.join(dataDir, "hub-connector-home");
  const identityPath = path.join(homeDir, ".otter", "connector", "device.json");
  const identityStat = requireRegularFile(identityPath, "connector 身份文件");
  checkOwnership(identityStat, options.expectedUid, options.expectedGid, "connector 身份文件");
  const identity = readJson(identityPath, "connector 身份文件");
  if (!identity.deviceId || !identity.pairToken) throw new Error("connector 身份缺少 deviceId 或 pairToken，禁止自动创建陌生身份");
  if (identity.deviceId !== options.expectedDeviceId) throw new Error("设备 ID 与既有受管身份不符，停止切换");

  const configuredDb = config?.database?.path;
  if (typeof configuredDb !== "string" || configuredDb.length === 0) throw new Error("Hub 配置缺少 database.path");
  const databasePath = path.isAbsolute(configuredDb) ? configuredDb : path.resolve(releaseRoot, configuredDb);
  const db = openReadonly(Database, databasePath, "Hub 数据库");
  let device;
  let online;
  try {
    device = db.prepare("SELECT id, name, pair_token FROM devices WHERE id = ?").get(identity.deviceId);
    if (!device) throw new Error("Hub 设备表没有既有设备，禁止自动配对顶替");
    if (device.pair_token !== identity.pairToken) throw new Error("connector 凭据已撤销或与 Hub 设备表不符，停止切换");
    if (device.name !== options.expectedDeviceName) throw new Error(`设备名不符：期望 ${options.expectedDeviceName}`);
    online = Boolean(db.prepare("SELECT 1 FROM online_sessions WHERE device_id = ? AND status = 'online' LIMIT 1").get(identity.deviceId));
  } finally {
    db.close();
  }

  const ledgerPath = path.join(homeDir, ".otter", "connector", identity.deviceId, "action-ledger.sqlite");
  const ledgerStat = requireRegularFile(ledgerPath, "connector 动作台账");
  checkOwnership(ledgerStat, options.expectedUid, options.expectedGid, "connector 动作台账");
  const ledger = openReadonly(Database, ledgerPath, "connector 动作台账");
  try {
    ledger.prepare("SELECT COUNT(*) AS n FROM execution_actions").get();
  } catch (error) {
    throw new Error(`connector 动作台账缺少 execution_actions 或不可读（${error instanceof Error ? error.message : String(error)}）`, { cause: error });
  } finally {
    ledger.close();
  }

  if (options.requireOnline && !online) throw new Error(`期望设备 ${identity.deviceId} 尚未在线；HTTP 探活不代表执行身份就绪`);
  return {
    releaseRoot,
    digest,
    deviceId: identity.deviceId,
    deviceName: device.name,
    homeDir,
    workspaceRoot: dataDir,
    databasePath,
    ledgerPath,
    online,
  };
}

function parseCli(argv) {
  const flags = new Set(["require-online", "print-digest"]);
  const values = new Map();
  for (let i = 0; i < argv.length;) {
    const key = argv[i]?.replace(/^--/, "");
    if (flags.has(key)) {
      values.set(key, true);
      i += 1;
      continue;
    }
    const value = argv[i + 1];
    if (!key || value === undefined) throw new Error(`参数缺失或不成对：${argv[i] ?? ""}`);
    values.set(key, value);
    i += 2;
  }
  if (values.get("print-digest") === true) {
    if (!values.has("release-root")) throw new Error("缺少 --release-root");
    return { printDigest: true, releaseRoot: values.get("release-root") };
  }
  const required = ["release-root", "expected-digest", "expected-device-id", "expected-device-name", "expected-uid", "expected-gid", "data-dir", "config-path", "hub-url"];
  for (const key of required) {
    if (!values.has(key)) throw new Error(`缺少 --${key}`);
  }
  const numberArg = (key) => {
    const raw = values.get(key);
    if (!/^\d+$/.test(raw)) throw new Error(`--${key} 必须是非负整数`);
    return Number(raw);
  };
  return {
    releaseRoot: values.get("release-root"),
    expectedDigest: values.get("expected-digest"),
    expectedDeviceId: values.get("expected-device-id"),
    expectedDeviceName: values.get("expected-device-name"),
    expectedUid: numberArg("expected-uid"),
    expectedGid: numberArg("expected-gid"),
    dataDir: values.get("data-dir"),
    configPath: values.get("config-path"),
    hubUrl: values.get("hub-url"),
    requireOnline: values.get("require-online") === true,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const options = parseCli(process.argv.slice(2));
    if (options.printDigest) {
      process.stdout.write(`${computeReleaseDigest(options.releaseRoot)}\n`);
    } else {
      const result = verifyReleasePreflight(options);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  } catch (error) {
    process.stderr.write(`PREFLIGHT_FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
