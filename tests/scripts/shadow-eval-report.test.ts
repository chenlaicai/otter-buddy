import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import Database from "better-sqlite3";
import { createTestDb } from "../helpers/db";

const script = path.resolve(__dirname, "../../scripts/shadow-eval-report.mjs");
let tmpDir = "";
let dbPath = "";

function runReport() {
  return spawnSync(process.execPath, [script, "--db", dbPath, "--days", "7"], { encoding: "utf8" });
}

function insertRow(id: string, context: unknown, resolution: string | null = null) {
  const db = new Database(dbPath);
  db.prepare(`INSERT INTO healing_events
    (id, message_id, conversation_id, otter_id, severity, description, context, status, resolution, created_at, error_type)
    VALUES (?, ?, 'conv-test', 'otter-1', 'low', ?, ?, ?, ?, ?, 'guard_eval_shadow')`)
    .run(id, `msg-${id}`, "fixture", JSON.stringify(context), "open", resolution, new Date().toISOString());
  db.close();
}

describe("shadow-eval-report 人话指标与空数据", () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-report-"));
    dbPath = path.join(tmpDir, "test.db");
    const db = createTestDb(dbPath);
    db.close();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("无记录时显示暂无数据，不输出 n/a%", () => {
    const r = runReport();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("新旧守卫结果对比");
    expect(r.stdout).toContain("已完成比较的样本中新旧判定一致率 = 暂无数据");
    expect(r.stdout).toContain("未进入新规则评估的命令占比 = 暂无数据");
    expect(r.stdout).toContain("该拦未拦（人工确认）= 暂无人工裁决");
    expect(r.stdout).not.toContain("0 ✅");
    expect(r.stdout).not.toContain("n/a%");
  });

  it("有记录时显示行为化指标并保留分子分母", () => {
    insertRow("same-1", { kind: "shadow_eval", subkind: "same_block", oldRuleId: "main_write" });
    insertRow("agg-1", { kind: "shadow_eval_aggregate", total: 10, unevaluated: 2, dimensionMismatchBlocked: 0 });
    const r = runReport();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("100.0%（1/1");
    expect(r.stdout).toContain("20.0%（Σ2/Σ10");
    expect(r.stdout).toContain("新旧都拦（same_block）：1");
    expect(r.stdout).toContain("新规则额外拦住的命令 = 0 条");
  });

  it("一致率只统计完成比较的样本，额外拦截进分母而家族回落不进", () => {
    insertRow("same-1", { kind: "shadow_eval", subkind: "same_block" });
    insertRow("miss-1", { kind: "shadow_eval", subkind: "miss_block_candidate" });
    insertRow("gain-1", { kind: "shadow_eval", subkind: "eval_gain" });
    insertRow("fallback-1", { kind: "shadow_eval", subkind: "family_fallback" });
    const r = runReport();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("33.3%（1/3");
    expect(r.stdout).toContain("分母=新旧都拦+旧拦新放+新规则额外拦截");
    expect(r.stdout).toContain("按命令族回落（family_fallback）：1");
  });

  it("只有维度外剔除样本时不产生一致率或安全绿勾", () => {
    insertRow("out-of-scope", { kind: "shadow_eval", subkind: "miss_block_candidate" }, "维度外：剔除不计");
    const r = runReport();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("该拦未拦（人工确认）= 暂无人工裁决");
    expect(r.stdout).toContain("已完成比较的样本中新旧判定一致率 = 暂无数据");
    expect(r.stdout).toContain("维度外剔除 1 / 未裁决 0");
    expect(r.stdout).not.toContain("0.0%（0/1）");
    expect(r.stdout).not.toContain("0 ✅");
  });

  it("聚合窗口命令总数为 0 时显示暂无数据，不谎称存在有效窗口", () => {
    insertRow("agg-zero", { kind: "shadow_eval_aggregate", total: 0, unevaluated: 0 });
    const r = runReport();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("暂无数据（聚合窗口 1 个，命令总数 0）");
    expect(r.stdout).not.toContain("n/a%");
  });
});
