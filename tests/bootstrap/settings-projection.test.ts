/**
 * buildSettingsConfig 投影测试（F20261203qdbro）：
 * dbPathAbsolute 必须是服务进程内 path.resolve(dbPath) 的绝对路径——
 * 与服务打开库时 better-sqlite3 的 cwd 解析一致（同名两库场景的身份依据）。
 */
import { describe, it, expect } from "vitest";
import * as path from "node:path";
import { buildSettingsConfig } from "../../src/bootstrap/controllers";
import type { AppConfig } from "@frameworks/config";

function fakeConfig(dbPath: string): AppConfig {
  return {
    server: { port: 3000 },
    db: { path: dbPath },
    embedding: { modelPath: "bge-m3", dimensions: 1024 },
  } as unknown as AppConfig;
}

describe("buildSettingsConfig dbPathAbsolute 投影", () => {
  it("相对配置 → 按进程 cwd 解析为绝对路径（与服务开库解析同源）", () => {
    const cfg = buildSettingsConfig(fakeConfig("./data/otter-buddy.db"));
    expect(cfg.dbPath).toBe("./data/otter-buddy.db");
    expect(cfg.dbPathAbsolute).toBe(path.resolve("./data/otter-buddy.db"));
    expect(path.isAbsolute(cfg.dbPathAbsolute)).toBe(true);
  });

  it("绝对配置 → 原样保留", () => {
    const cfg = buildSettingsConfig(fakeConfig("/var/lib/otter/otter-buddy.db"));
    expect(cfg.dbPathAbsolute).toBe("/var/lib/otter/otter-buddy.db");
  });
});
