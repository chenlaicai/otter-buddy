#!/usr/bin/env node
/**
 * 影子观察统计——从 healing_events 拉取 guard_eval_shadow 对照记录，
 * 出观察期聚合报告（大獭每日呈报用）。
 *
 * 用法：node scripts/shadow-eval-report.mjs [--db <dbPath>] [--days N]
 *
 * 数据源两形态（审视 处置后的口径）：
 * - 个体记录（kind=shadow_eval，subkind 分桶）：真误拦候选（人工裁决队列）/
 *   EVAL_GAIN / same_block / family_fallback（族内判据逐条证据，防抖后口径）
 * - 聚合记录（kind=shadow_eval_aggregate）：进程内计数器按窗落账——全量
 *   total/evaluated/unevaluated（pre-dedup 流量口径），判据③④（覆盖率/回落率）数据源
 *
 * 判据口径（预注册，特性文档「观察期判据」节 + 处置）：
 * - ① 红线（真误放）：miss_block_candidate 人工裁 BLOCK > 0 → 建议停止切换回炉
 * ——仅 main_write 维度拦截进候选池（维度过滤，sleep/kill 别族拦截不进）
 * - ② 已比较样本的一致率：same_block / (same_block + miss_block_candidate + eval_gain)
 *   ≥ 90%；family_fallback 未进入求值，不塞进一致率分母，另计入全量回落率
 * - ③ 全量回落率：Σ unevaluated / Σ total（聚合记录口径）≤ 50%
 * - ④ EVAL_GAIN：按 oldRuleId 聚合（none = 旧链无规则可拦），收益量化不设线
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const args = process.argv.slice(2);
function argOf(name, def) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}

const dbPath = argOf("--db", "data/otter-buddy.db");
const days = Number(argOf("--days", "7"));

const db = new Database(dbPath, { readonly: true });
const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

const rows = db.prepare(`
  SELECT id, otter_id, description, context, status, resolution, created_at
  FROM healing_events
  WHERE error_type = 'guard_eval_shadow' AND created_at >= ?
  ORDER BY created_at DESC
`).all(since);

const parsed = rows.map(r => {
  let ctx = {};
  try { ctx = JSON.parse(r.context ?? "{}"); } catch { /* 畸形 context 跳过（json_valid 同型容错） */ }
  return { ...r, ctx };
});

const individuals = parsed.filter(r => r.ctx.kind === "shadow_eval");
const aggregates = parsed.filter(r => r.ctx.kind === "shadow_eval_aggregate");

// ── 个体分桶（处置：subkind 键；旧数据无 subkind 兼容——按形态推断） ──
const bySub = (sub) => individuals.filter(r => r.ctx.subkind === sub
  || (r.ctx.subkind === undefined && (sub === "miss_block_candidate" ? (r.ctx.oldVerdict === "BLOCK" && r.ctx.evaluatorWouldAllow === true) : false)));
const missBlock = bySub("miss_block_candidate");
const evalGain = individuals.filter(r => r.ctx.subkind === "eval_gain"
  || (r.ctx.subkind === undefined && r.ctx.oldVerdict === "ALLOW" && r.ctx.evaluatorWouldBlock === true));
const sameBlock = bySub("same_block");
const familyFallback = bySub("family_fallback");

// 人工裁决状态（miss_block_candidate 队列）：resolution 含「真误放」= 求值器判错（判据红线）；
// 「确认误拦」= 求值器对；「维度外」= 处置前误入池的样本（剔除不计）
const dimExcluded = missBlock.filter(r => /维度外/.test(r.resolution ?? ""));
const comparableMiss = missBlock.filter(r => !/维度外/.test(r.resolution ?? ""));
const missAdjudicated = comparableMiss.filter(r => r.resolution && r.resolution.trim() !== "");
const processedMiss = missBlock.filter(r => r.resolution && r.resolution.trim() !== "");
const trueMissPlaced = missAdjudicated.filter(r => /真误放/.test(r.resolution));
const confirmedMiss = missAdjudicated.filter(r => /确认误拦/.test(r.resolution));

// ── 聚合计数（处置：判据③ 全量回落率） ──
const aggTotal = aggregates.reduce((s, r) => s + (Number(r.ctx.total) || 0), 0);
const aggUneval = aggregates.reduce((s, r) => s + (Number(r.ctx.unevaluated) || 0), 0);
const aggDimMismatch = aggregates.reduce((s, r) => s + (Number(r.ctx.dimensionMismatchBlocked) || 0), 0);
const fallbackRate = aggTotal > 0 ? ((aggUneval / aggTotal) * 100).toFixed(1) : "n/a";

// ── 新旧判定一致率（判据②，只统计真正完成新旧比较的个体记录） ──
// family_fallback 表示没有进入求值，不属于「判定不一致」；eval_gain 则已完成比较且结论不同，必须进分母。
const comparedCount = sameBlock.length + comparableMiss.length + evalGain.length;
const agreementRate = comparedCount > 0 ? ((sameBlock.length / comparedCount) * 100).toFixed(1) : "n/a";

console.log(`[shadow-eval-report] 近 ${days} 天新旧守卫结果对比：${parsed.length} 条记录（逐条 ${individuals.length} + 聚合窗 ${aggregates.length}；db=${dbPath}）`);

console.log(`\n── 四项结果（先看该拦未拦，再看一致性与覆盖率）──`);
const missSafety = missAdjudicated.length === 0
  ? "暂无人工裁决（不能据此确认无误放）"
  : `${trueMissPlaced.length} ${trueMissPlaced.length > 0 ? "⚠️ >0 —— 建议停止切换回炉（F20261010gshw 判据）" : "✅（目标为 0）"}`;
console.log(`  ① 该拦未拦（人工确认）= ${missSafety}`);
console.log(`  ② 已完成比较的样本中新旧判定一致率 = ${comparedCount > 0 ? `${agreementRate}%（${sameBlock.length}/${comparedCount}，目标 ≥90%${Number(agreementRate) >= 90 ? " ✅" : " ❌"}；分子=新旧都拦，分母=新旧都拦+旧拦新放+新规则额外拦截）` : "暂无数据（完成新旧比较的样本 0 条）"}`);
console.log(`  ③ 未进入新规则评估的命令占比 = ${aggTotal > 0 ? `${fallbackRate}%（Σ${aggUneval}/Σ${aggTotal}，目标 ≤50%${Number(fallbackRate) <= 50 ? " ✅" : " ❌"}）` : `暂无数据（聚合窗口 ${aggregates.length} 个，命令总数 0）`}`);
console.log(`  ④ 新规则额外拦住的命令 = ${evalGain.length} 条（只观察收益，不设阈值）`);

console.log(`\n── 个体分桶（防抖后口径）──`);
console.log(`  真误拦候选：${missBlock.length}（已处置 ${processedMiss.length}：确认误拦 ${confirmedMiss.length} / 真误放 ${trueMissPlaced.length} / 维度外剔除 ${dimExcluded.length} / 未裁决 ${missBlock.length - processedMiss.length}）`);
console.log(`  新旧都拦（same_block）：${sameBlock.length} ｜ 按命令族回落（family_fallback）：${familyFallback.length} ｜ 新规则额外拦截（eval_gain）：${evalGain.length}`);
console.log(`  聚合维度外拦截（sleep/kill 等别族，S1 过滤）：${aggDimMismatch}`);

// EVAL_GAIN 按旧 ruleId 聚合（none = 旧链无规则可拦）
const gainByRule = {};
for (const r of evalGain) {
  const key = r.ctx.oldRuleId ?? "none";
  gainByRule[key] = (gainByRule[key] ?? 0) + 1;
}
if (Object.keys(gainByRule).length > 0) {
  console.log(`\n  新规则额外拦截按旧链 ruleId 分组：`);
  for (const [k, v] of Object.entries(gainByRule).sort((a, b) => b[1] - a[1])) console.log(`    ${k}: ${v}`);
}

// 未裁决真误拦候选逐条（人工裁决工作清单）
const pending = missBlock.filter(r => !r.resolution || r.resolution.trim() === "");
if (pending.length > 0) {
  console.log(`\n  未裁决候选（逐条人工裁决，前 20 条）：`);
  for (const r of pending.slice(0, 20)) {
    console.log(`    [${r.created_at.slice(0, 16)}] ${String(r.ctx.commandHead ?? "").slice(0, 90)}`);
    console.log(`      id=${r.id.slice(0, 8)} ruleId=${r.ctx.oldRuleId} wt=${r.ctx.hasWorktreePath ? "Y" : "N"}`);
  }
  if (pending.length > 20) console.log(`    …共 ${pending.length} 条`);
}

// 裁决操作指引（人工如何写 resolution）
console.log(`
裁决操作（manage_healing_events 或 DB update）：
  确认求值器对（旧链误拦）→ resolution 写「确认误拦：<理由>」
  求值器判错（该拦没拦）→ resolution 写「真误放：<理由>」——触发判据①红线
  维度外样本（r1 处置前误入池）→ resolution 写「维度外：<理由>」——剔除不计`);
