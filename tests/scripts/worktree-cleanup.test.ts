import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

function runWithEnv(repo: string, extra: string[], envExtra: Record<string, string> = {}) {
  const openPrFile = path.join(repo, 'open-prs.json');
  if (!fs.existsSync(openPrFile)) fs.writeFileSync(openPrFile, '[]');
  return JSON.parse(execFileSync('node', [SCRIPT, '--repo', repo, '--min-age-hours', '0', '--open-pr-file', openPrFile, ...extra], {
    encoding: 'utf8', env: { ...process.env, ...envExtra },
  }));
}

const SCRIPT = path.resolve(__dirname, '../../scripts/worktree-cleanup.mjs');

function sh(cmd: string, args: string[], cwd?: string) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function runCleanup(repo: string, extra: string[] = []) {
  const args = [SCRIPT, '--repo', repo, '--min-age-hours', '0', '--open-pr-file', path.join(repo, 'open-prs.json'), ...extra];
  if (!fs.existsSync(path.join(repo, 'open-prs.json'))) fs.writeFileSync(path.join(repo, 'open-prs.json'), '[]');
  const out = sh('node', args);
  return JSON.parse(out);
}

describe('worktree-cleanup 批量清理执行器', () => {
  let tmp: string;
  let repo: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-test-')));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    sh('git', ['init', '-b', 'main'], repo);
    sh('git', ['config', 'user.email', 't@t.test'], repo);
    sh('git', ['config', 'user.name', 't'], repo);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\ndist/\n');
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    sh('git', ['add', '.gitignore', 'README.md'], repo);
    sh('git', ['commit', '-m', 'init'], repo);
    sh('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], repo);
  });

  afterEach(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录残留不挂测试 */ }
  });

  function addWt(name: string, branch?: string) {
    const p = path.join(repo, '.otter', 'worktrees', name);
    const args = ['worktree', 'add'];
    if (branch) args.push(p, '-b', branch);
    else args.push(p, '--detach');
    sh('git', args, repo);
    return p;
  }

  it('node_modules / dist 等 ignored 文件不判 dirty，自动清理并 prune 干净', () => {
    const p = addWt('wt-modules', 'feat/modules');
    fs.mkdirSync(path.join(p, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(p, 'node_modules', 'pkg', 'index.js'), 'x');
    fs.mkdirSync(path.join(p, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(p, 'dist', 'bundle.js'), 'x');

    const r = runCleanup(repo);
    expect(r.cleaned.map((x: { path: string }) => x.path)).toContain(p);
    expect(r.humanReview).toHaveLength(0);
    expect(fs.existsSync(p)).toBe(false);
    expect(sh('git', ['worktree', 'list', '--porcelain'], repo)).not.toContain(p);
  });

  it('unborn HEAD（分支 ref 被删）不把 index 全量误判为新增修改', () => {
    const p = addWt('wt-unborn', 'feat/unborn');
    sh('git', ['update-ref', '-d', 'refs/heads/feat/unborn'], repo);
    // 确认基线：git status 会报上万 A（本例至少整仓文件 A）
    const statusOut = sh('git', ['-C', p, 'status', '--porcelain'], repo);
    expect(statusOut).toContain('A  README.md');

    const r = runCleanup(repo);
    expect(r.cleaned.map((x: { path: string }) => x.path)).toContain(p);
    expect(r.humanReview).toHaveLength(0);
    expect(fs.existsSync(p)).toBe(false);
  });

  it('真实 tracked 修改默认保留进 humanReview，开启 --clean-dirty 后备份 patch 再删', () => {
    const p = addWt('wt-dirty', 'feat/dirty');
    fs.writeFileSync(path.join(p, 'README.md'), 'uncommitted change\n');

    const r1 = runCleanup(repo);
    expect(r1.humanReview.some((x: { path: string; reason: string }) => x.path === p && x.reason.startsWith('tracked_modifications'))).toBe(true);
    expect(fs.existsSync(p)).toBe(true);

    const backupDir = path.join(tmp, 'backups');
    const r2 = runCleanup(repo, ['--clean-dirty', '--backup-dir', backupDir]);
    expect(r2.dirtyCleaned.map((x: { path: string }) => x.path)).toContain(p);
    expect(fs.existsSync(p)).toBe(false);
    expect(fs.readFileSync(path.join(backupDir, 'wt-dirty.patch'), 'utf8')).toContain('uncommitted change');
  });

  it('untracked 少量先打包备份后删，超阈值则保留交人工', () => {
    const pSmall = addWt('wt-u-small', 'feat/us');
    fs.writeFileSync(path.join(pSmall, 'evidence.txt'), 'proof');
    const pBig = addWt('wt-u-big', 'feat/ub');
    fs.writeFileSync(path.join(pBig, 'a.txt'), 'a');
    fs.writeFileSync(path.join(pBig, 'b.txt'), 'b');

    const backupDir = path.join(tmp, 'backups-u');
    const r = runCleanup(repo, ['--max-untracked', '1', '--backup-dir', backupDir]);
    expect(fs.existsSync(pSmall)).toBe(false);
    expect(fs.existsSync(path.join(backupDir, 'wt-u-small.untracked.tar.gz'))).toBe(true);
    expect(r.humanReview.some((x: { path: string }) => x.path === pBig)).toBe(true);
    expect(fs.existsSync(pBig)).toBe(true);
  });

  it('无 .git 或悬空 .git 的孤儿残骸不被主仓 index 干扰，按孤儿清理', () => {
    const wtRoot = path.join(repo, '.otter', 'worktrees');
    const p1 = path.join(wtRoot, 'orphan-no-git');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, 'README.md'), 'orphan leftover');
    const p2 = path.join(wtRoot, 'orphan-broken-git');
    fs.mkdirSync(p2, { recursive: true });
    fs.writeFileSync(path.join(p2, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'nonexistent')}/.git\n`);

    const r = runCleanup(repo);
    expect(r.orphansCleaned.map((x: { path: string }) => x.path).sort()).toEqual([p1, p2].sort());
    expect(fs.existsSync(p1)).toBe(false);
    expect(fs.existsSync(p2)).toBe(false);
  });

  it('保护项：--protect、进程 cwd 占用、48h 内活跃文件、OPEN PR 分支', () => {
    const pProtect = addWt('wt-protect', 'feat/prot');
    const pOpen = addWt('wt-open', 'feat/open');
    const pRecent = addWt('wt-recent', 'feat/recent');
    fs.writeFileSync(path.join(pRecent, 'fresh.txt'), 'new');
    fs.writeFileSync(path.join(repo, 'open-prs.json'), JSON.stringify(['feat/open']));

    const r = runCleanup(repo, ['--min-age-hours', '48', '--protect', pProtect]);
    const protectedReasons = new Map(r.protected.map((x: { path: string; reason: string }) => [x.path, x.reason]));
    expect(protectedReasons.get(pProtect)).toBe('explicit_protect');
    expect(protectedReasons.get(pOpen)).toBe('open_pr');
    expect(protectedReasons.get(pRecent)).toBe('recent_activity');
    expect(fs.existsSync(pProtect) && fs.existsSync(pOpen) && fs.existsSync(pRecent)).toBe(true);
  });

  it('OPEN PR 查询不可用时保守保护有分支的 worktree（fail-closed）', () => {
    const pBranch = addWt('wt-branch-unknown', 'feat/unknown');
    const pDetach = addWt('wt-detach-unknown');
    const out = JSON.parse(execFileSync('node', [SCRIPT, '--repo', repo, '--min-age-hours', '0', '--dry-run'], {
      encoding: 'utf8', env: { ...process.env, WORKTREE_CLEANUP_DISABLE_GH: '1' },
    }));
    expect(out.protected.find((x: { path: string }) => x.path === pBranch).reason).toBe('open_pr_unknown_conservative');
    expect(out.cleaned.map((x: { path: string }) => x.path)).toContain(pDetach);
  });

  it('进程 cwd 正在占用目标 worktree 时保护不删', async () => {
    const p = addWt('wt-busy', 'feat/busy');
    const child = spawn('sh', ['-c', 'sleep 10'], { cwd: p, stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 500));
      const r = runCleanup(repo);
      expect(r.protected.some((x: { path: string; reason: string }) => x.path === p && x.reason === 'process_busy')).toBe(true);
      expect(fs.existsSync(p)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('--dry-run 零副作用：目录、内容与注册表原样保留', () => {
    const p = addWt('wt-dry', 'feat/dry');
    fs.writeFileSync(path.join(p, 'untracked.txt'), 'keep');
    const r = runCleanup(repo, ['--dry-run']);
    expect(fs.existsSync(path.join(p, 'untracked.txt'))).toBe(true);
    expect(sh('git', ['worktree', 'list', '--porcelain'], repo)).toContain(p);
    expect(r.cleaned.some((x: { path: string }) => x.path === p)).toBe(true);
  });

  it('unborn + staged 修改不被静默删除：无基准差异时保留进 humanReview，有 --clean-dirty 须备份完整 patch', () => {
    const p = addWt('wt-unborn-staged', 'feat/ubs');
    fs.writeFileSync(path.join(p, 'README.md'), 'staged only secret content\n');
    sh('git', ['add', 'README.md'], p);
    sh('git', ['update-ref', '-d', 'refs/heads/feat/ubs'], repo);

    const r1 = runCleanup(repo);
    expect(r1.humanReview.some((x: { path: string }) => x.path === p)).toBe(true);
    expect(r1.cleaned.map((x: { path: string }) => x.path)).not.toContain(p);
    expect(fs.readFileSync(path.join(p, 'README.md'), 'utf8')).toContain('staged only secret content');

    // 兜底备份路径验证：若获授权加 --clean-dirty，patch 必须含 staged 内容
    const backupDir = path.join(tmp, 'backups-staged');
    const r2 = runCleanup(repo, ['--clean-dirty', '--backup-dir', backupDir]);
    expect(r2.dirtyCleaned.map((x: { path: string }) => x.path)).toContain(p);
    expect(fs.readFileSync(path.join(backupDir, 'wt-unborn-staged.patch'), 'utf8')).toContain('staged only secret content');
  });

  it('unborn 有同名远端基准且 index 与之一致时可清；与远端有 staged 差异则保留', () => {
    const p1 = addWt('wt-u-match', 'feat/um');
    sh('git', ['update-ref', 'refs/remotes/origin/feat/um', 'HEAD'], repo);
    sh('git', ['update-ref', '-d', 'refs/heads/feat/um'], repo);

    const p2 = addWt('wt-u-diff', 'feat/ud');
    sh('git', ['update-ref', 'refs/remotes/origin/feat/ud', 'HEAD'], p2); // 远端基准指干净 commit
    fs.writeFileSync(path.join(p2, 'README.md'), 'staged differs from origin\n');
    sh('git', ['add', 'README.md'], p2); // staged 但不 commit
    sh('git', ['update-ref', '-d', 'refs/heads/feat/ud'], p2);

    const r = runCleanup(repo);
    expect(r.cleaned.map((x: { path: string }) => x.path)).toContain(p1);
    expect(fs.existsSync(p1)).toBe(false);
    expect(r.humanReview.some((x: { path: string }) => x.path === p2)).toBe(true);
    expect(fs.readFileSync(path.join(p2, 'README.md'), 'utf8')).toContain('staged differs from origin');
  });

  it('候选范围严格限定 .otter/worktrees：域外人工 worktree 只报告不删', () => {
    const outside = path.join(tmp, 'manual-experiment');
    sh('git', ['worktree', 'add', outside, '-b', 'feat/manual'], repo);
    const r = runCleanup(repo);
    expect(fs.existsSync(outside)).toBe(true);
    expect(r.outOfScope).toContain(outside);
    expect(r.cleaned.map((x: { path: string }) => x.path)).not.toContain(outside);
  });

  it('含换行文件名的未跟踪文件可正确打包备份并清理', () => {
    const p = addWt('wt-newline', 'feat/nl');
    fs.writeFileSync(path.join(p, 'evid\nence.txt'), 'newline content');
    const backupDir = path.join(tmp, 'backups-nl');
    const r = runCleanup(repo, ['--backup-dir', backupDir]);
    expect(r.failed).toHaveLength(0);
    expect(fs.existsSync(p)).toBe(false);
    const listing = execFileSync('tar', ['-tzf', path.join(backupDir, 'wt-newline.untracked.tar.gz')], { encoding: 'utf8' });
    expect(listing).toContain('evid');
  });

  it('lsof 占用探针失效时正式执行 fail-closed 整仓中止不删', () => {
    const p = addWt('wt-probe-down', 'feat/pd');
    const fakeBin = path.join(tmp, 'fakebin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const out = runWithEnv(repo, [], { PATH: `${fakeBin}:${process.env.PATH}` });
    expect(out.lsofOk).toBe(false);
    expect(out.aborted).toBe('lsof_unavailable_probe_degraded');
    expect(fs.existsSync(p)).toBe(true);
  });
});
