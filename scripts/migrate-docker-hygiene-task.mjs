#!/usr/bin/env node
/**
 * docker-hygiene 周频清扫任务注册——存量 DB 一次性幂等迁移脚本。
 *
 * 背景：F20261223dskhg M1 原以 launchd 落点交付，搭档裁定主机常驻注册属污染
 * 本机且换电脑需逐台重装（F20261223swtsk），改由海獭定时任务承载。本脚本把
 * 「docker-hygiene」任务行注册进三省吾身对话（与既有运维任务同址），幂等可重复运行。
 *
 * 新机器：海獭安装完成后运行一次本脚本即完成注册（与既有任务同一落地惯例）。
 *
 * 用法：
 *   node scripts/migrate-docker-hygiene-task.mjs [--db <path>] [--dry-run]
 * 默认 db 路径自动从 http://localhost:3000/api/settings 读取（纪律），
 * 服务不在线时退回 ./data/otter-buddy.db。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');

const SANXING_CONV_ID = '3241317b-99d6-4d78-9248-ff208a7461bc'; // 🦦 三省吾身
const TASK_NAME = 'docker-hygiene';
const CRON = '11 4 * * 0'; // 每周日 04:11（Asia/Shanghai）

function parseArgs() {
  const args = process.argv.slice(2);
  const parsed = { dryRun: false, dbPath: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run') parsed.dryRun = true;
    else if (args[i] === '--db') parsed.dbPath = args[++i];
    else { console.error(`[error] 未知参数：${args[i]}`); process.exit(2); }
  }
  return parsed;
}

async function resolveDbPath(explicit) {
  if (explicit) return explicit;
  try {
    // /api/settings 已接鉴权——脚本侧带身份头（与 migrate-sanxing-wushen 同一模式）
    const res = await fetch('http://localhost:3000/api/settings', {
      headers: { 'X-Otter-User-Id': 'script:migrate-docker-hygiene-task', 'X-Otter-User-Role': 'admin' },
    });
    const json = await res.json();
    // dbPathAbsolute 优先（本脚本可从 worktree 运行）；相对 dbPath 相对仓库根解析
    if (json.dbPathAbsolute && existsSync(json.dbPathAbsolute)) return json.dbPathAbsolute;
    if (json.dbPath) return json.dbPath.startsWith('/') ? json.dbPath : join(repoRoot, json.dbPath);
  } catch { /* 服务不在线，退回默认 */ }
  return join(repoRoot, 'data', 'otter-buddy.db');
}

const { dryRun, dbPath } = parseArgs();
const resolvedDb = await resolveDbPath(dbPath);
const db = new Database(resolvedDb);

const promptPath = join(repoRoot, 'prompts', 'scheduled', 'docker-hygiene.md');
if (!existsSync(promptPath)) {
  console.error(`[error] 模板不存在：${promptPath}——请确认本脚本在合入后的仓库根运行`);
  process.exit(1);
}
const body = readFileSync(promptPath, 'utf-8');

const existing = db.prepare(`SELECT id, body FROM scheduled_tasks WHERE name = ?`).get(TASK_NAME);
if (existing) {
  if (existing.body === body) {
    console.log(`[skip] ${TASK_NAME} 任务已存在且 body 与模板一致（${existing.id}）`);
    process.exit(0);
  }
  if (dryRun) {
    console.log(`[dry-run] ${TASK_NAME} 任务已存在但 body 与模板漂移，将同步 body（${existing.id}）`);
    process.exit(0);
  }
  db.prepare(`UPDATE scheduled_tasks SET body = ?, updated_at = ? WHERE id = ?`)
    .run(body, new Date().toISOString(), existing.id);
  console.log(`[sync] ${TASK_NAME} 任务 body 已同步为仓库模板（${existing.id}）`);
  process.exit(0);
}
if (dryRun) {
  console.log(`[dry-run] 将新建「${TASK_NAME}」任务（${CRON} Asia/Shanghai，三省吾身对话），库：${resolvedDb}`);
  process.exit(0);
}

// 取三省吾身对话的既有运维任务作为发言石/超时常量参照（与既有任务一致）
const refTask = db.prepare(`SELECT talking_stone_passed_to, sender_id, restart_before_invoke, timeout_minutes FROM scheduled_tasks WHERE conversation_id = ? AND name = '每日对话健康检查'`).get(SANXING_CONV_ID);
if (!refTask) {
  console.error('[error] 三省吾身对话缺「每日对话健康检查」参照任务——请确认本库为既有运行库');
  process.exit(1);
}
const now = new Date().toISOString();
db.prepare(`INSERT INTO scheduled_tasks (id, conversation_id, name, cron, timezone, body, talking_stone_passed_to, sender_id, status, consecutive_failures, created_at, updated_at, schedule_type, restart_before_invoke, timeout_minutes, description)
  VALUES (?, ?, ?, ?, 'Asia/Shanghai', ?, ?, ?, 'active', 0, ?, ?, 'cron', ?, ?, ?)`)
  .run(randomUUID(), SANXING_CONV_ID, TASK_NAME, CRON, body,
    refTask.talking_stone_passed_to, refTask.sender_id, now, now,
    refTask.restart_before_invoke, refTask.timeout_minutes,
    '每周日 04:11 主机 docker 卫生清扫（F20261223dskhg M1；F20261223swtsk 落点纠正为海獭任务）');
console.log(`[ok] 新建「${TASK_NAME}」任务（${CRON} Asia/Shanghai），库：${resolvedDb}`);
