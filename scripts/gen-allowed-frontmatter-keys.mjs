#!/usr/bin/env node
/**
 * gen-allowed-frontmatter-keys —— 从单一真相源派生本仓字段面允许集（手抄两份必然漂移）。
 *
 * 真相源：src/entities/document/frontmatter-keys.json（validator 同源消费 retired 键）。
 * 产物：scripts/allowed-frontmatter-keys.json（check-doc-frontmatter-keys 与 CI 闸的输入）。
 * 手抄分布曾被证明双向错（放行退役 status、漏书面支持的 supersedes）——禁止手改产物，
 * 改键集合请改真相源 JSON 后重跑本脚本。
 *
 * 用法：
 *   node scripts/gen-allowed-frontmatter-keys.mjs          # 重写产物
 *   node scripts/gen-allowed-frontmatter-keys.mjs --check  # 只校验漂移（CI 一致性闸），漂移 exit 1
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TRUTH = path.join(ROOT, "src/entities/document/frontmatter-keys.json");
const TARGET = path.join(ROOT, "scripts/allowed-frontmatter-keys.json");

/** 派生允许集（纯函数，测试直接 import）。skills 和身份提示不在文档 validator 射程，手工维护段集中在此。 */
export function deriveAllowedConfig(truth) {
  return [
    { glob: "docs/features/**", allowed: truth.feature },
    { glob: "docs/research/**", allowed: truth.research },
    { glob: ".pi/skills/**", allowed: ["name", "description", "co_loads", "category"] },
    { glob: "prompts/identity/BIG_OTTER.md", allowed: ["name", "description"] },
    // prompt 树补齐（非文档 validator 射程，随文件实际 frontmatter 逐文件登记，
    // 未登记路径保持 fail-closed——与 BIG_OTTER.md 单文件登记同型）：
    // SYSTEM.md 无 frontmatter——空 allowed = 路径面放行、任何新增键 fail-closed。
    { glob: ".pi/SYSTEM.md", allowed: [] },
    // Existing repository prose: allow these paths, not any metadata.
    { glob: ".github/pull_request_template.md", allowed: [] },
    { glob: "docs/README.md", allowed: [] },
    { glob: "docs/designs/bash-guard-constitution.md", allowed: [] },
    { glob: "deploy/ecs/README.md", allowed: [], operation: "M" },
    // Retired CoLink prose: authorize removal, never (re)introduction.
    { glob: "extensions/colink-agent-app/README.md", allowed: [], operation: "D" },
    { glob: "extensions/colink-agent-app/vendor/app-sdk/README.md", allowed: [], operation: "D" },
    { glob: "prompts/identity/SMALL_OTTER.md", allowed: ["name", "description"] },
    { glob: "prompts/scheduled/daily-ai-radar.md", allowed: ["task_name"] },
    { glob: "prompts/scheduled/daily-health-check.md", allowed: ["task_name", "budget_bytes"] },
    { glob: "prompts/scheduled/docker-hygiene.md", allowed: ["task_name"] },
    { glob: "prompts/scheduled/monthly-prune-review.md", allowed: ["task_name"] },
    { glob: "prompts/scheduled/regression-verify.md", allowed: ["task_name", "dynamic"] },
    { glob: "prompts/scheduled/self-healing-analysis.md", allowed: ["task_name", "dynamic"] },
    { glob: "prompts/scheduled/worktree-converge.md", allowed: ["task_name"] },
    { glob: "prompts/scheduled/每日-issue-处理.md", allowed: ["task_name"] },
    { glob: "prompts/scheduled/未闭环扫描.md", allowed: ["task_name", "intent"] },
    { glob: "prompts/scheduled/依赖升级自动化.md", allowed: ["task_name"] },
  ];
}

const isMain = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`;
if (isMain) {
  const truth = JSON.parse(fs.readFileSync(TRUTH, "utf8"));
  const next = JSON.stringify(deriveAllowedConfig(truth), null, 2) + "\n";
  if (process.argv.includes("--check")) {
    const current = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, "utf8") : "";
    if (current !== next) {
      console.error(`[FAIL] ${path.relative(ROOT, TARGET)} 与真相源 ${path.relative(ROOT, TRUTH)} 漂移——运行 node scripts/gen-allowed-frontmatter-keys.mjs 重新派生`);
      process.exit(1);
    }
    console.log("[PASS] allowed-frontmatter-keys.json 与真相源一致");
    process.exit(0);
  }
  fs.writeFileSync(TARGET, next);
  console.log(`[OK] 已派生 ${path.relative(ROOT, TARGET)}（${TRUTH.includes("frontmatter-keys.json") ? "truth: src/entities/document/frontmatter-keys.json" : ""}）`);
}
