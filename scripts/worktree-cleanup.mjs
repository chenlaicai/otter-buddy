#!/usr/bin/env node
/**
 * worktree 批量清理执行器（post-merge-cleanup / worktree-converge 共用）
 *
 * 设计目标（针对实测根因）：
 * - 判脏不看 --ignored：node_modules / dist 等构建依赖永不判 dirty
 * - 严禁向上穿透：目标 .git 失效时必须直接归类残骸，不得借主仓 index 把上万文件判成修改
 * - unborn HEAD（分支 ref 已删）：用 git diff-files 比工作区与 index，不用 status 把整仓 index 判成新增
 * - 长预算删除：单棵 rm -rf 预算 15 分钟，超时允许重试 1 次，单棵失败不阻断全局，最后统一 prune
 * - 不丢未保存成果：untracked 小体量先打包备份；真实 tracked 修改默认进 humanReview 交调用方登记待办
 * - --dry-run 零副作用（不删、不备份、不 prune）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { listComposeGroups, findWorktreeGroups, downManagedGroup } from './lib/docker-stacks.mjs';

const REMOVE_TIMEOUT_MS = 15 * 60 * 1000;

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: opts.buffer ? 'buffer' : 'utf8',
    input: opts.input,
    timeout: opts.timeout || 60000,
    maxBuffer: 64 * 1024 * 1024,
    cwd: opts.cwd,
  });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: opts.buffer ? r.stdout : (r.stdout || ''),
    stderr: opts.buffer ? (r.stderr ? r.stderr.toString() : '') : (r.stderr || ''),
    error: r.error ? String(r.error.message || r.error) : (r.signal ? `signal:${r.signal}` : null),
  };
}

function git(repo, args, opts = {}) {
  return run('git', ['--no-optional-locks', '-C', repo, ...args], opts);
}

function usage(msg) {
  if (msg) console.error(`参数错误: ${msg}`);
  console.error('用法: node scripts/worktree-cleanup.mjs --repo <path> [--min-age-hours <n>] [--max-untracked <n>] [--clean-dirty] [--no-clean-orphans] [--protect <path>...] [--open-pr-file <json>] [--backup-dir <dir>] [--json-out <file>] [--dry-run]');
  process.exit(msg ? 1 : 0);
}

function parseArgs(argv) {
  const cfg = {
    repos: [], minAgeHours: 48, maxUntracked: 100, cleanDirty: false, cleanOrphans: true,
    protect: new Set(), openPrFile: null, backupDir: null, jsonOut: null, dryRun: false,
    maxRuntimeMinutes: 20, worktreeRoot: null, dockerClean: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) usage(`${a} 缺值`);
      return v;
    };
    if (a === '--repo') cfg.repos.push(path.resolve(val()));
    else if (a === '--min-age-hours') {
      const n = Number(val());
      if (!Number.isFinite(n) || n < 0) usage('--min-age-hours 需为非负数字');
      cfg.minAgeHours = n;
    } else if (a === '--max-untracked') {
      const n = Number(val());
      if (!Number.isInteger(n) || n < 0) usage('--max-untracked 需为非负整数');
      cfg.maxUntracked = n;
    } else if (a === '--max-runtime-minutes') {
      const n = Number(val());
      if (!Number.isFinite(n) || n <= 0) usage('--max-runtime-minutes 需为正数');
      cfg.maxRuntimeMinutes = n;
    } else if (a === '--worktree-root') cfg.worktreeRoot = path.resolve(val());
    else if (a === '--clean-dirty') cfg.cleanDirty = true;
    else if (a === '--no-clean-orphans') cfg.cleanOrphans = false;
    else if (a === '--protect') cfg.protect.add(fs.realpathSync(path.resolve(val())));
    else if (a === '--open-pr-file') cfg.openPrFile = path.resolve(val());
    else if (a === '--backup-dir') cfg.backupDir = path.resolve(val());
    else if (a === '--json-out') cfg.jsonOut = path.resolve(val());
    else if (a === '--dry-run') cfg.dryRun = true;
    else if (a === '--no-docker-clean') cfg.dockerClean = false;
    else if (a === '-h' || a === '--help') usage();
    else usage(`未知参数 ${a}`);
  }
  if (cfg.repos.length === 0) usage('至少指定一个 --repo');
  return cfg;
}

/** 解析 git worktree list --porcelain -z（兼容单/双 NUL 分隔） */
export function parseWorktreePorcelain(out) {
  const tokens = out.split('\0');
  const list = [];
  let cur = null;
  for (const t of tokens) {
    if (!t) continue;
    if (t.startsWith('worktree ')) {
      if (cur) list.push(cur);
      cur = { path: t.slice(9), head: null, branch: null };
    } else if (cur && t.startsWith('HEAD ')) cur.head = t.slice(5);
    else if (cur && t.startsWith('branch ')) cur.branch = t.slice(7).replace(/^refs\/heads\//, '');
  }
  if (cur) list.push(cur);
  return list;
}

function getRepoGitDir(repo) {
  const r = git(repo, ['rev-parse', '--absolute-git-dir']);
  return r.ok ? r.stdout.trim() : null;
}

/** 核实目标是真正的 linked-worktree 管理目录（防止无 .git 时向上穿透主仓） */
function classifyTree(p, repoGitDir) {
  if (!fs.existsSync(path.join(p, '.git'))) return { kind: 'orphan', reason: 'no_git_pointer' };
  const r = git(p, ['rev-parse', '--absolute-git-dir'], { timeout: 10000 });
  if (!r.ok) return { kind: 'orphan', reason: 'git_pointer_broken' };
  const adminDir = r.stdout.trim();
  if (!adminDir || !fs.existsSync(adminDir)) return { kind: 'orphan', reason: 'admin_dir_missing' };
  if (path.resolve(adminDir) === path.resolve(repoGitDir)) return { kind: 'orphan', reason: 'points_to_main_gitdir' };
  if (!path.resolve(adminDir).startsWith(path.resolve(repoGitDir) + path.sep + 'worktrees' + path.sep)) {
    return { kind: 'orphan', reason: 'admin_dir_outside_repo' };
  }
  return { kind: 'linked', adminDir };
}

function hasRecentFiles(p, minAgeHours) {
  if (minAgeHours <= 0) return false;
  try {
    if (Date.now() - fs.statSync(p).mtimeMs < minAgeHours * 3600_000) return true;
  } catch { return true; }
  const mins = Math.max(1, Math.round(minAgeHours * 60));
  const r = run('find', [p, '-maxdepth', '6', '-path', '*/node_modules', '-prune', '-o', '-path', '*/.git', '-prune', '-o', '-type', 'f', '-mmin', `-${mins}`, '-print', '-quit'], { timeout: 15000 });
  if (!r.ok && !r.stdout) return true; // find 异常时保守视为活跃
  return r.stdout.trim().length > 0;
}

function getBusyInfo() {
  const cwdPaths = new Set();
  const lsof = run('lsof', ['-d', 'cwd', '-Fn'], { timeout: 30000 });
  for (const line of (lsof.stdout || '').split('\n')) {
    if (line.startsWith('n/')) cwdPaths.add(normPath(line.slice(1)));
  }
  const psLines = [];
  const ps = run('ps', ['-axo', 'pid=,args='], { timeout: 10000 });
  for (const line of (ps.stdout || '').split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m || Number(m[1]) === process.pid) continue;
    psLines.push(m[2]);
  }
  return { lsofOk: lsof.ok, cwdPaths, psLines };
}

function normPath(p) {
  const r = path.resolve(p);
  try { return fs.realpathSync(r); } catch { return r; }
}

function isBusy(p, busyInfo) {
  const rp = normPath(p);
  for (const b of busyInfo.cwdPaths) {
    if (b === rp || b.startsWith(rp + path.sep)) return true;
  }
  for (const line of busyInfo.psLines) {
    if (line.includes(rp)) return true;
  }
  return false;
}

function listUntracked(p) {
  const r = git(p, ['ls-files', '--others', '--exclude-standard', '-z'], { timeout: 30000 });
  if (!r.ok) return null;
  return r.stdout.split('\0').filter(Boolean);
}

function backupUntracked(p, untracked, backupDir, label) {
  if (untracked.length === 0) return true;
  fs.mkdirSync(backupDir, { recursive: true });
  const file = path.join(backupDir, `${label}.untracked.tar.gz`);
  const r = run('tar', ['--null', '-czf', file, '-C', p, '--files-from=-'], { input: untracked.join('\0') + '\0', timeout: 120000 });
  return r.ok && fs.existsSync(file);
}

function backupTrackedDiffs(p, adminDir, backupDir, label) {
  fs.mkdirSync(backupDir, { recursive: true });
  const unstaged = run('git', ['--no-optional-locks', '--git-dir', adminDir, '--work-tree', p, 'diff'], { timeout: 60000, buffer: true });
  const staged = run('git', ['--no-optional-locks', '--git-dir', adminDir, '--work-tree', p, 'diff', '--cached'], { timeout: 60000, buffer: true });
  // unborn 时 diff --cached（相对空树）即完整 index 内容，写进 patch 保证任何 staged 内容可追溯
  fs.writeFileSync(path.join(backupDir, `${label}.patch`), Buffer.concat([unstaged.stdout || Buffer.alloc(0), Buffer.from('\n# staged\n', 'utf8'), staged.stdout || Buffer.alloc(0)]));
  return fs.existsSync(path.join(backupDir, `${label}.patch`));
}

/** 删除目录（长预算 + 重试 1 次），绝不调用可能先卡 status 的慢路径 */
export function removeDirRobust(p, timeoutMs = REMOVE_TIMEOUT_MS) {
  if (!fs.existsSync(p)) return { ok: true, attempts: 0 };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = run('rm', ['-rf', p], { timeout: timeoutMs });
    if (!fs.existsSync(p)) return { ok: true, attempts: attempt };
    if (attempt === 2) return { ok: false, attempts: attempt, error: r.error || r.stderr.slice(0, 200) || 'directory still exists' };
  }
  return { ok: false, attempts: 2 };
}

function pruneAdminOrphans(repo, repoGitDir) {
  const adminRoot = path.join(repoGitDir, 'worktrees');
  if (!fs.existsSync(adminRoot)) return 0;
  let count = 0;
  for (const d of fs.readdirSync(adminRoot)) {
    const full = path.join(adminRoot, d);
    const gf = path.join(full, 'gitdir');
    try {
      if (!fs.existsSync(gf)) { fs.rmSync(full, { recursive: true, force: true }); count++; continue; }
      const wtGit = fs.readFileSync(gf, 'utf8').trim();
      const wtDir = path.dirname(wtGit);
      if (!fs.existsSync(wtDir) || !fs.existsSync(wtGit)) {
        fs.rmSync(full, { recursive: true, force: true });
        count++;
      }
    } catch { /* 单个管理目录失败不阻断 */ }
  }
  return count;
}

/** 为 unborn HEAD 查找 index 对比基准 commit：优先远端同名分支，其次远端默认分支 */
function resolveUnbornBaseRef(repo, branch) {
  const candidates = [];
  if (branch) candidates.push(`refs/remotes/origin/${branch}`);
  const sym = git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD'], { timeout: 10000 });
  if (sym.ok) candidates.push(sym.stdout.trim());
  candidates.push('refs/remotes/origin/main', 'refs/remotes/origin/master');
  for (const ref of candidates) {
    if (git(repo, ['show-ref', '--verify', '--quiet', ref], { timeout: 10000 }).ok) return ref;
  }
  return null;
}

export function cleanRepo(repo, cfg, openPr) {
  const startMs = Date.now();
  const runtimeBudgetMs = (cfg.maxRuntimeMinutes || 20) * 60_000;
  const repoTopR = git(repo, ['rev-parse', '--show-toplevel']);
  if (!repoTopR.ok) throw new Error(`非 git 仓库: ${repo}`);
  const repoTop = normPath(repoTopR.stdout.trim());
  const repoGitDir = getRepoGitDir(repo);
  const wtRoot = normPath(cfg.worktreeRoot || path.join(repoTop, '.otter', 'worktrees'));
  const insideRoot = (p) => {
    const rp = normPath(p);
    return rp.startsWith(wtRoot + path.sep);
  };

  const listR = git(repo, ['worktree', 'list', '--porcelain', '-z']);
  if (!listR.ok) throw new Error(`git worktree list 失败: ${listR.stderr}`);
  const registered = parseWorktreePorcelain(listR.stdout);
  const mainWtPath = normPath(registered.length ? registered[0].path : repoTop);
  const regMap = new Map(registered.map((t) => [normPath(t.path), t]));

  const candidates = new Map();
  const outOfScope = [];
  for (const t of registered) {
    const rp = normPath(t.path);
    if (rp === repoTop || rp === mainWtPath) continue;
    // 候选严格限定在 worktree 根目录内；域外人工树只报告不处置
    if (!insideRoot(rp)) { outOfScope.push(rp); continue; }
    candidates.set(rp, { path: rp, registered: true, branch: t.branch });
  }
  if (fs.existsSync(wtRoot)) {
    for (const entry of fs.readdirSync(wtRoot)) {
      const full = path.join(wtRoot, entry);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (!st.isDirectory() && !st.isSymbolicLink()) continue;
      const rp = normPath(full);
      if (!candidates.has(rp)) {
        candidates.set(rp, { path: rp, registered: false, branch: null });
      }
    }
  }

  const busyInfo = getBusyInfo();
  const openPrKnown = openPr.known;
  const openBranches = openPr.branches;

  const out = {
    repo: repoTop, dryRun: cfg.dryRun, openPrKnown, lsofOk: busyInfo.lsofOk, aborted: null,
    outOfScope, cleaned: [], dirtyCleaned: [], orphansCleaned: [], backupDir: cfg.backupDir,
    protected: [], humanReview: [], failed: [], deferred: [], prunedAdminDirs: 0, remainingOnDisk: 0, remainingRegistered: 0,
    dockerProbeOk: cfg.dockerClean ? undefined : false, dockerCleaned: [], wouldCleanDocker: [], skippedUnmanagedDocker: [],
  };
  const dockerSnap = cfg.dockerClean ? listComposeGroups() : { ok: false, groups: [] };
  if (cfg.dockerClean) out.dockerProbeOk = dockerSnap.ok;

  function prepareDockerForRemove(p) {
    if (!cfg.dockerClean || !dockerSnap.ok) return true;
    const groups = findWorktreeGroups(dockerSnap.groups, p).filter((g) => !g.ambiguous);
    const managed = groups.filter((g) => g.managed && g.project.startsWith('ds-'));
    const unmanagedRunning = groups.filter((g) => !(g.managed && g.project.startsWith('ds-')) && g.runningIds.length > 0);
    for (const g of unmanagedRunning) {
      out.skippedUnmanagedDocker.push({ path: p, project: g.project, runningCount: g.runningIds.length });
    }
    if (managed.length === 0) return true;
    if (cfg.dryRun) {
      out.wouldCleanDocker.push({ path: p, projects: managed.map((g) => g.project) });
      return true;
    }
    const failed = [];
    for (const g of managed) {
      const r = downManagedGroup(g, { volumes: true });
      if (r.ok) out.dockerCleaned.push({ path: p, project: g.project });
      else failed.push({ project: g.project, error: r.error });
    }
    if (failed.length > 0) {
      out.humanReview.push({ path: p, reason: 'docker_down_failed', failedProjects: failed });
      return false;
    }
    return true;
  }

  // 占用探针失效时 fail-closed：正式执行不删任何目标（预演仍给参考清单并标 degraded）
  if (!busyInfo.lsofOk && !cfg.dryRun) {
    out.aborted = 'lsof_unavailable_probe_degraded';
    for (const p of candidates.keys()) out.deferred.push({ path: p, reason: 'aborted_probe_degraded' });
    return out;
  }

  for (const [p, info] of candidates) {
    if (Date.now() - startMs > runtimeBudgetMs) {
      out.deferred.push({ path: p, reason: 'runtime_budget_exhausted' });
      continue;
    }
    const realP = (() => { try { return fs.realpathSync(p); } catch { return p; } })();
    if (cfg.protect.has(realP) || cfg.protect.has(p)) { out.protected.push({ path: p, reason: 'explicit_protect' }); continue; }
    if (!fs.existsSync(p) && !fs.lstatSync(p, { throwIfNoEntry: false })) {
      out.cleaned.push({ path: p, alreadyGone: true }); continue;
    }
    const cls = classifyTree(p, repoGitDir);
    if (!info.registered && cls.kind === 'orphan' && !fs.existsSync(path.join(p, '.git'))) {
      const entries = fs.readdirSync(p);
      const isShell = entries.length > 0 && entries.every((e) => regMap.has(normPath(path.join(p, e))));
      if (isShell) {
        if (!cfg.dryRun) {
          try { fs.rmdirSync(p); } catch { /* 非空说明子项被保留，壳随之保留 */ }
        }
        out.protected.push({ path: p, reason: 'container_dir_of_registered_trees' });
        continue;
      }
    }

    if (isBusy(p, busyInfo)) { out.protected.push({ path: p, reason: 'process_busy' }); continue; }

    const branchExistsLocally = info.branch && git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${info.branch}`], { timeout: 10000 }).ok;
    if (info.branch && openPrKnown && openBranches.has(info.branch)) { out.protected.push({ path: p, reason: 'open_pr' }); continue; }
    if (branchExistsLocally && !openPrKnown) { out.protected.push({ path: p, reason: 'open_pr_unknown_conservative' }); continue; }
    if (hasRecentFiles(p, cfg.minAgeHours)) { out.protected.push({ path: p, reason: 'recent_activity' }); continue; }

    const label = path.basename(p).replace(/[^A-Za-z0-9_.-]/g, '_');
    const backupDir = cfg.backupDir || path.join(os.tmpdir(), 'otter-worktree-backups');

    if (cls.kind === 'orphan') {
      if (!cfg.cleanOrphans) { out.humanReview.push({ path: p, reason: `orphan(${cls.reason})` }); continue; }
      if (cfg.dryRun) {
        prepareDockerForRemove(p);
        out.orphansCleaned.push({ path: p, reason: cls.reason, dryRun: true });
        continue;
      }
      if (!prepareDockerForRemove(p)) continue;
      const r = removeDirRobust(p);
      if (r.ok) out.orphansCleaned.push({ path: p, reason: cls.reason, attempts: r.attempts });
      else out.failed.push({ path: p, error: r.error });
      continue;
    }

    const df = git(p, ['diff-files', '--name-only', '-z'], { timeout: 30000 });
    if (!df.ok) { out.humanReview.push({ path: p, reason: 'diff_files_failed' }); continue; }
    const trackedMod = df.stdout.split('\0').filter(Boolean);
    const headOk = git(p, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeout: 10000 }).ok;
    let stagedMod;
    if (headOk) {
      const dc = git(p, ['diff', '--cached', '--name-only', '-z'], { timeout: 30000 });
      stagedMod = dc.ok ? dc.stdout.split('\0').filter(Boolean) : null;
    } else {
      // unborn HEAD：以存在的远端 ref 作显式基准比 index，绝不跳过 staged 检查；无基准 fail-closed
      const baseRef = resolveUnbornBaseRef(repo, info.branch);
      if (!baseRef) {
        out.humanReview.push({ path: p, reason: 'unborn_no_base_ref_conservative' });
        continue;
      }
      const dc = git(p, ['diff', '--cached', '--name-only', '-z', baseRef], { timeout: 30000 });
      stagedMod = dc.ok ? dc.stdout.split('\0').filter(Boolean) : null;
    }
    const untracked = listUntracked(p);
    if (stagedMod === null || untracked === null) {
      out.humanReview.push({ path: p, reason: 'status_probe_failed_conservative' });
      continue;
    }

    const hasMod = trackedMod.length > 0 || stagedMod.length > 0;
    if (untracked.length > cfg.maxUntracked) {
      out.humanReview.push({ path: p, reason: `untracked_exceeds_limit:${untracked.length}`, untrackedCount: untracked.length });
      continue;
    }
    if (hasMod && !cfg.cleanDirty) {
      out.humanReview.push({ path: p, reason: `tracked_modifications:${trackedMod.length + stagedMod.length}` });
      continue;
    }

    if (cfg.dryRun) {
      prepareDockerForRemove(p);
      out.cleaned.push({ path: p, wouldBackup: hasMod || untracked.length > 0, dryRun: true });
      continue;
    }

    if (hasMod || untracked.length > 0) {
      const ok1 = hasMod ? backupTrackedDiffs(p, cls.adminDir, backupDir, label) : true;
      const ok2 = ok1 ? backupUntracked(p, untracked, backupDir, label) : false;
      if (!ok1 || !ok2) { out.failed.push({ path: p, error: 'backup_failed_abort_remove' }); continue; }
    }

    if (!prepareDockerForRemove(p)) continue;
    const r = removeDirRobust(p);
    if (r.ok) {
      if (hasMod) out.dirtyCleaned.push({ path: p, trackedCount: trackedMod.length + stagedMod.length, attempts: r.attempts });
      else out.cleaned.push({ path: p, untrackedCount: untracked.length, attempts: r.attempts });
    } else out.failed.push({ path: p, error: r.error });
  }

  if (!cfg.dryRun) {
    git(repo, ['worktree', 'prune'], { timeout: 120000 });
    out.prunedAdminDirs = pruneAdminOrphans(repo, repoGitDir);
  }
  const afterList = git(repo, ['worktree', 'list', '--porcelain', '-z']);
  out.remainingRegistered = afterList.ok ? Math.max(0, parseWorktreePorcelain(afterList.stdout).length - 1) : -1;
  out.remainingOnDisk = fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot).length : 0;
  return out;
}

function main() {
  const cfg = parseArgs(process.argv.slice(2));
  const results = [];
  for (const repo of cfg.repos) {
    let openPr = { known: false, branches: new Set() };
    if (cfg.openPrFile) {
      const arr = JSON.parse(fs.readFileSync(cfg.openPrFile, 'utf8'));
      openPr = { known: Array.isArray(arr), branches: new Set(Array.isArray(arr) ? arr : []) };
    } else if (!process.env.WORKTREE_CLEANUP_DISABLE_GH) {
      const gh = run('gh', ['pr', 'list', '--state', 'open', '--limit', '1000', '--json', 'headRefName'], { cwd: repo, timeout: 20000 });
      if (gh.ok) {
        try { const arr = JSON.parse(gh.stdout); openPr = { known: true, branches: new Set(arr.map((x) => x.headRefName)) }; } catch { /* 解析失败走保守 */ }
      }
    }
    results.push(cleanRepo(repo, cfg, openPr));
  }
  const json = JSON.stringify(results.length === 1 ? results[0] : results, null, 2);
  if (cfg.jsonOut) { fs.mkdirSync(path.dirname(cfg.jsonOut), { recursive: true }); fs.writeFileSync(cfg.jsonOut, json); }
  console.log(json);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try { main(); } catch (e) { console.error(`[error] ${e.message || e}`); process.exit(1); }
}
