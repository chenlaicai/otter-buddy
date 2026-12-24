#!/usr/bin/env node
/**
 * dev-stack.mjs — 本地验证 Docker 栈隔离包装器（一 worktree 一套独立栈，事件驱动终结）
 *
 * 设计原则：不靠定时清扫擦屁股，把「起栈」与「收栈」绑在同一归属与结束事件上：
 * - up  ：按 worktree 生成独立 project（ds-<hash>）与空闲端口，注入托管归属标签
 * - run ：起栈后执行验证命令，命令退出（含信号退出）自动完整 down 收掉壳/网络/私有卷
 * - down：显式收栈（默认保留命名卷，--volumes 才连该栈私有卷一起删）
 * - stop：只暂停运行不删壳（供临时调试场景使用）
 * - list：列出本脚本托管栈
 *
 * 用法：
 *   node scripts/dev-stack.mjs up [--worktree <dir>] [--name <suffix>] [--profile colink-local] [--compose <f> ...] [--dry-run]
 *   node scripts/dev-stack.mjs run [--worktree <dir>] [--name <suffix>] [--compose <f> ...] -- <cmd> [args...]
 *   node scripts/dev-stack.mjs down (--project <p> | --worktree <dir>) [--volumes]
 *   node scripts/dev-stack.mjs stop (--project <p> | --worktree <dir>)
 *   node scripts/dev-stack.mjs list
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout, clearTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import {
  listComposeGroups,
  downManagedGroup,
  runDocker,
  DS_MANAGED_LABEL,
} from './lib/docker-stacks.mjs';

const PROFILES = {
  'colink-local': [
    'deploy/local/compose.local.yaml',
    'dev/im-access/deploy/compose.colink.yaml',
  ],
};
const PORT_ENV_RE = /\$\{([A-Z0-9_]+PORT):-(\d+)\}/g;

class CliError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}
function die(msg, code = 1) { throw new CliError(msg, code); }

function parseArgs(argv) {
  if (!argv.length || argv[0].startsWith('-')) die('缺少子命令（up/run/down/stop/list）', 2);
  const sub = argv[0];
  if (!new Set(['up', 'run', 'down', 'stop', 'list']).has(sub)) die(`未知子命令: ${sub}`, 2);
  const cfg = { sub, repo: null, worktree: null, name: '', profile: 'colink-local', compose: [], volumes: false, project: null, dryRun: false, command: [] };
  const val = (i) => {
    if (i + 1 >= argv.length) die(`${argv[i]} 缺少参数值`, 2);
    return argv[i + 1];
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      if (sub !== 'run') die(`-- 分隔仅用于 run 子命令`, 2);
      cfg.command = argv.slice(i + 1);
      break;
    }
    if (a === '--repo') { cfg.repo = path.resolve(val(i)); i++; }
    else if (a === '--worktree') { cfg.worktree = path.resolve(val(i)); i++; }
    else if (a === '--name') { cfg.name = val(i); i++; }
    else if (a === '--profile') { cfg.profile = val(i); i++; }
    else if (a === '--compose') { cfg.compose.push(path.resolve(val(i))); i++; }
    else if (a === '--project') { cfg.project = val(i); i++; }
    else if (a === '--volumes') cfg.volumes = true;
    else if (a === '--dry-run') cfg.dryRun = true;
    else die(`未知参数: ${a}`, 2);
  }
  if (sub === 'run' && cfg.command.length === 0) die('run 需要在 -- 后指定验证命令', 2);
  return cfg;
}

function normPath(p) {
  const r = path.resolve(p);
  try { return fs.realpathSync(r); } catch { return r; }
}

function computeProject(worktreePath, suffix) {
  const h = createHash('sha256').update(`${worktreePath}\0${suffix || ''}`).digest('hex').slice(0, 12);
  return `ds-${h}`;
}

function stateDirFor(project) {
  return path.join(os.tmpdir(), 'otter-dev-stack', project);
}

function composeRun(cmdArgs, opts = {}) {
  return spawnSync('docker', ['compose', ...cmdArgs], {
    encoding: 'utf8',
    cwd: opts.cwd,
    timeout: opts.timeout || 180000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function extractPortVars(composeFiles) {
  const found = new Map();
  for (const f of composeFiles) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(PORT_ENV_RE)) {
      if (!found.has(m[1])) found.set(m[1], Number(m[2]));
    }
  }
  return found;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => { srv.close(() => resolve(true)); });
    srv.listen(port, '127.0.0.1');
  });
}

async function allocatePorts(portVars, seedPort) {
  const result = {};
  const used = new Set();
  for (const [varName] of portVars) {
    let p = seedPort;
    let guard = 0;
    while (guard < 20000) {
      guard++;
      if (!used.has(p) && await isPortFree(p)) break;
      p = p >= 59000 ? 20000 + ((p - 19999) % 40000) : p + 1;
    }
    if (guard >= 20000) throw new Error(`端口分配失败: ${varName} 附近无可用端口`);
    result[varName] = p;
    used.add(p);
    seedPort = p + 1;
  }
  return result;
}

function writeOverride(project, services, worktreePath, stateDir) {
  const lines = ['services:'];
  for (const svc of services) {
    lines.push(`  ${svc}:`);
    lines.push('    labels:');
    lines.push(`      ${DS_MANAGED_LABEL}: "1"`);
    lines.push(`      otter.devstack.worktree: ${JSON.stringify(worktreePath)}`);
    lines.push(`      otter.devstack.project: ${JSON.stringify(project)}`);
  }
  const p = path.join(stateDir, 'override.yaml');
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

function resolveComposeFiles(cfg, worktreePath) {
  if (cfg.compose.length) return cfg.compose.map((f) => path.resolve(worktreePath, f));
  const rels = PROFILES[cfg.profile];
  if (!rels) throw new Error(`未知 profile: ${cfg.profile}（可改用 --compose 显式指定）`);
  return rels.map((r) => path.join(worktreePath, r)).filter((f) => fs.existsSync(f));
}

function assertManagedProject(project, snap) {
  if (!project.startsWith('ds-')) throw new Error(`拒绝操作非托管前缀（ds-）project: ${project}`);
  const g = snap.ok ? snap.groups.find((x) => x.project === project) : null;
  if (g) {
    if (!g.managed) throw new Error(`拒绝操作非本脚本托管标签的 project: ${project}`);
    return g;
  }
  const marker = path.join(stateDirFor(project), 'managed.json');
  if (!fs.existsSync(marker)) throw new Error(`无法确认 project 为托管栈（无容器且无托管标记）: ${project}`);
  return { project, containerIds: [], runningIds: [], composeFiles: [], managed: true };
}

async function cmdUp(cfg) {
  const wt = normPath(cfg.worktree || cfg.repo || process.cwd());
  if (!fs.existsSync(wt)) die(`worktree 目录不存在: ${wt}`);
  const composeFiles = resolveComposeFiles(cfg, wt);
  if (composeFiles.length === 0) die('未找到可用的 compose 文件');
  for (const f of composeFiles) if (!fs.existsSync(f)) die(`compose 文件不存在: ${f}`);

  const project = computeProject(wt, cfg.name);
  const portVars = extractPortVars(composeFiles);
  const hashNum = parseInt(project.slice(3, 7), 16);
  const ports = await allocatePorts(portVars, 20000 + (hashNum % 20000));
  const stateDir = stateDirFor(project);
  const portsEnvPath = path.join(stateDir, 'ports.env');
  const overridePath = path.join(stateDir, 'override.yaml');

  if (cfg.dryRun) return { ok: true, dryRun: true, project, worktree: wt, ports, composeFiles };

  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(portsEnvPath, Object.entries(ports).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');

  const configArgs = ['-p', project];
  for (const f of composeFiles) configArgs.push('-f', f);
  configArgs.push('--env-file', portsEnvPath, 'config', '--services');
  const cfgRes = composeRun(configArgs, { cwd: wt });
  if (cfgRes.status !== 0) die(`docker compose config --services 失败: ${(cfgRes.stderr || '').trim()}`);
  const services = cfgRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  writeOverride(project, services, wt, stateDir);
  fs.writeFileSync(path.join(stateDir, 'managed.json'), JSON.stringify({ project, worktree: wt, composeFiles, createdAt: new Date().toISOString() }));

  // 幂等收同 project 旧栈（已带托管属性，不存在跨归属误伤）
  const downArgs = ['-p', project];
  for (const f of composeFiles) downArgs.push('-f', f);
  downArgs.push('-f', overridePath, '--env-file', portsEnvPath, 'down');
  const downRes = composeRun(downArgs, { cwd: wt });
  if (downRes.status !== 0) die(`同 worktree 旧栈回收失败: ${(downRes.stderr || '').trim()}`);

  const upArgs = ['-p', project];
  for (const f of composeFiles) upArgs.push('-f', f);
  upArgs.push('-f', overridePath, '--env-file', portsEnvPath, 'up', '-d');
  const upRes = composeRun(upArgs, { cwd: wt });
  if (upRes.status !== 0) die(`起栈失败: ${(upRes.stderr || '').trim()}`);

  return { ok: true, project, worktree: wt, ports, composeFiles };
}

function cmdDownOrStop(cfg) {
  const snap = listComposeGroups();
  if (!snap.ok) die('docker 不可用，无法核验托管归属');
  const project = cfg.project || computeProject(normPath(cfg.worktree || process.cwd()), cfg.name || '');
  const g = assertManagedProject(project, snap);
  if (cfg.sub === 'stop') {
    if (g.runningIds.length) runDocker(['stop', '-t', '10', ...g.runningIds], { timeout: 60000 });
    return { ok: true, project, stopped: g.runningIds.length };
  }
  const r = downManagedGroup(g, { volumes: cfg.volumes });
  if (!r.ok) die(`收栈失败: ${r.error}`);
  return { ok: true, project: r.project, volumesRemoved: r.volumesRemoved, mode: r.mode };
}

function cmdList() {
  const snap = listComposeGroups();
  if (!snap.ok) die(`查询 docker 失败: ${snap.error}`);
  return snap.groups.filter((g) => g.managed || g.project.startsWith('ds-')).map((g) => ({
    project: g.project,
    worktree: g.worktreePath,
    worktreeExists: g.worktreePath ? fs.existsSync(g.worktreePath) : false,
    ambiguous: g.ambiguous,
    running: g.runningIds.length,
    total: g.containerIds.length,
  }));
}

async function cmdRun(cfg) {
  let info;
  try {
    info = await cmdUp(cfg);
  } catch (e) {
    // 起栈半途失败同样不留半截栈：对本 project 兜底收一次
    try {
      const wt = normPath(cfg.worktree || cfg.repo || process.cwd());
      const project = computeProject(wt, cfg.name);
      downManagedGroup({ project, managed: true, runningIds: [], containerIds: [], composeFiles: resolveComposeFiles(cfg, wt) }, { volumes: true });
    } catch { /* 尽力清理，不掩盖原始起栈报错 */ }
    throw e;
  }
  if (info.dryRun) return { ...info, command: cfg.command };
  // 非 dry-run 时以最新容器 label 构造托管组供统一 downManagedGroup 使用
  const snap = listComposeGroups();
  const group = snap.ok ? (snap.groups.find((g) => g.project === info.project) || null) : null;
  const targetGroup = group || { project: info.project, managed: true, runningIds: [], containerIds: [], composeFiles: info.composeFiles };

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return { ok: true };
    cleaned = true;
    return downManagedGroup(targetGroup, { volumes: true });
  };

  return new Promise((resolve, reject) => {
    const child = spawn(cfg.command[0], cfg.command.slice(1), {
      cwd: info.worktree,
      env: { ...process.env, ...Object.fromEntries(Object.entries(info.ports).map(([k, v]) => [k, String(v)])) },
      stdio: 'inherit',
    });
    const timerRef = { t: null };
    const onSig = (sig) => {
      try { child.kill(sig); } catch { /* 子进程可能已退出 */ }
      timerRef.t = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      }, 15000);
      timerRef.t.unref?.();
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    const clearHandlers = () => {
      process.removeListener('SIGINT', onSig);
      process.removeListener('SIGTERM', onSig);
      if (timerRef.t) clearTimeout(timerRef.t);
    };

    child.once('error', (err) => {
      clearHandlers();
      cleanup().then(() => reject(new Error(`验证命令启动失败: ${err.message}`)));
    });
    child.once('close', (code, signal) => {
      clearHandlers();
      cleanup().then((r) => {
        if (!r.ok) {
          console.error(`[dev-stack] run 结束后自动收栈失败: ${r.error}（请手动执行 down --project ${info.project} --volumes）`);
          resolve({ ok: false, exitCode: 1 });
          return;
        }
        if (signal && code === null) {
          resolve({ ok: true, exitCode: signal === 'SIGINT' ? 130 : 143 });
        } else {
          resolve({ ok: code === 0, exitCode: code ?? 1 });
        }
      });
    });
  });
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  if (cfg.sub === 'up') {
    const r = await cmdUp(cfg);
    console.log(JSON.stringify(r, null, 2));
  } else if (cfg.sub === 'run') {
    const r = await cmdRun(cfg);
    if (r.dryRun) { console.log(JSON.stringify(r, null, 2)); return; }
    process.exit(typeof r.exitCode === 'number' ? r.exitCode : (r.ok ? 0 : 1));
  } else if (cfg.sub === 'down' || cfg.sub === 'stop') {
    const r = cmdDownOrStop(cfg);
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log(JSON.stringify(cmdList(), null, 2));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(`[dev-stack] 错误: ${e.message || e}`);
    process.exit(typeof e.code === 'number' ? e.code : 1);
  });
}
