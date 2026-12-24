import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
// @ts-expect-error 真实现是 .mjs 脚本（无类型声明），import 纯函数
import { groupComposeContainers, findWorktreeGroups } from '../../scripts/lib/docker-stacks.mjs';

const DEV_STACK = path.resolve(__dirname, '../../scripts/dev-stack.mjs');
const CLEANUP = path.resolve(__dirname, '../../scripts/worktree-cleanup.mjs');

/** 有状态 fake docker：维护容器 running 状态、所属 project 与私有卷，每次调用记入 state.calls */
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('fs');
const stPath = process.env.FAKE_STATE;
const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
const args = process.argv.slice(2);
st.calls.push(args);
if (!st.volumes) st.volumes = [];
const save = () => fs.writeFileSync(stPath, JSON.stringify(st, null, 2));

function flagVals(flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1]) out.push(args[i + 1]);
  return out;
}

if (args[0] === 'volume' && args[1] === 'ls') {
  const flt = flagVals('--filter')[0] || '';
  const m = flt.match(/com\\.docker\\.compose\\.project=(.+)$/);
  const vols = st.volumes.filter((v) => !m || v.project === m[1]).map((v) => v.name);
  save();
  console.log(vols.join('\\n'));
  process.exit(0);
}
if (args[0] === 'volume' && args[1] === 'rm') {
  const names = args.slice(2);
  st.volumes = st.volumes.filter((v) => !names.includes(v.name));
  save();
  process.exit(0);
}
if (args[0] === 'ps') {
  save();
  if (args.includes('-aq')) {
    console.log(st.containers.map((c) => c.Id).join('\\n'));
  } else {
    const flt = flagVals('--filter')[0] || '';
    const m = flt.match(/^label=(.+)$/);
    const list = st.containers.filter((c) => c.State.Running && (!m || Object.entries(c.Config.Labels).some(([k, v]) => k + '=' + v === m[1])));
    console.log(list.map((c) => c.Id).join('\\n'));
  }
  process.exit(0);
}
if (args[0] === 'inspect') {
  const ids = args.slice(1).filter((a) => !a.startsWith('-'));
  // 真实 docker 语义：请求的任一 ID 已被删除（不存在）时 docker inspect 返回 exit 1
  const found = st.containers.filter((c) => ids.includes(c.Id));
  if (found.length !== ids.length) {
    save();
    process.stderr.write('Error: No such container: ' + ids.join(',') + '\\n');
    process.exit(1);
  }
  save();
  console.log(JSON.stringify(found));
  process.exit(0);
}
if (args[0] === 'stop') {
  const ids = args.filter((a, i) => i > 0 && !a.startsWith('-') && args[i - 1] !== '-t' && !/^\\d+$/.test(a));
  const failIds = (process.env.FAKE_STOP_FAIL || '').split(',').filter(Boolean);
  for (const c of st.containers) {
    if (ids.includes(c.Id) && !failIds.includes(c.Id)) { c.State.Running = false; c.State.Status = 'exited'; }
  }
  save();
  if (ids.some((id) => failIds.includes(id))) process.exit(1);
  process.exit(0);
}
if (args[0] === 'rm') {
  const ids = args.slice(1).filter((a) => !a.startsWith('-'));
  st.containers = st.containers.filter((c) => !ids.includes(c.Id));
  save();
  process.exit(0);
}
if (args[0] === 'compose') {
  const proj = flagVals('-p')[0] || 'default';
  const files = flagVals('-f');
  if (args.includes('config') && args.includes('--services')) {
    save();
    process.stdout.write('mysql\\nbackend\\n');
    process.exit(0);
  }
  if (args.includes('down')) {
    if (process.env.FAKE_DOWN_FAIL_PROJECT === proj) { save(); process.exit(1); }
    st.containers = st.containers.filter((c) => c.Config.Labels['com.docker.compose.project'] !== proj);
    if (args.includes('-v')) st.volumes = st.volumes.filter((v) => v.project !== proj);
    save();
    process.exit(0);
  }
  if (args.includes('up')) {
    if (process.env.FAKE_UP_FAIL === proj) { save(); process.exit(1); }
    let wt = process.cwd();
    for (const f of files) {
      if (f.includes('override') && fs.existsSync(f)) {
        const m = fs.readFileSync(f, 'utf8').match(/otter\\.devstack\\.worktree:\\s*"([^"]+)"/);
        if (m) wt = m[1];
      }
    }
    ['mysql', 'backend'].forEach((s, idx) => {
      st.containers.push({
        Id: proj + '-c' + idx,
        Name: '/' + proj + '-' + s + '-1',
        State: { Running: true, Status: 'running', FinishedAt: '0001-01-01T00:00:00Z' },
        Config: { Labels: {
          'com.docker.compose.project': proj,
          'com.docker.compose.project.working_dir': process.cwd(),
          'com.docker.compose.project.config_files': files.filter((f) => !f.includes('override')).join(','),
          'otter.devstack.managed': '1',
          'otter.devstack.worktree': wt,
        } },
      });
    });
    if (!st.volumes.some((v) => v.name === proj + '_mysql_data')) st.volumes.push({ name: proj + '_mysql_data', project: proj });
    save();
    process.exit(0);
  }
  save();
  process.exit(0);
}
save();
process.exit(0);
`;

function mkInspect(id: string, proj: string | null, wd: string | null, running = true, extra: Record<string, string> = {}) {
  return {
    Id: id, Name: `/${proj || 'plain'}-1`, State: { Running: running, Status: running ? 'running' : 'exited' },
    Config: { Labels: { ...(proj ? { 'com.docker.compose.project': proj } : {}), ...(wd ? { 'com.docker.compose.project.working_dir': wd } : {}), ...extra } },
  };
}

describe('docker-stacks 分组与归属匹配', () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dstest-'))); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('无 compose 标签散装容器不进分组；多归属 ambiguous；按子目录匹配树下分组', () => {
    const wt = path.join(tmp, 'wt-a');
    const g = groupComposeContainers([
      mkInspect('plain1', null, null),
      mkInspect('c1', 'ds-aaa111bbb222', path.join(wt, 'deploy'), true, { 'otter.devstack.managed': '1' }),
      mkInspect('c2', 'ds-mix', tmp, true),
      mkInspect('c3', 'ds-mix', '/other', true),
    ]);
    expect(g.map((x: { project: string }) => x.project).sort()).toEqual(['ds-aaa111bbb222', 'ds-mix']);
    const mix = g.find((x: { project: string }) => x.project === 'ds-mix');
    expect(mix.ambiguous).toBe(true);
    const hits = findWorktreeGroups(g, wt);
    expect(hits.map((x: { project: string }) => x.project)).toEqual(['ds-aaa111bbb222']);
  });
});

describe('dev-stack CLI（隔离 up / 权限闸 down / run 事件自动收栈）', () => {
  let tmp: string;
  let wt: string;
  let binDir: string;
  let stateFile: string;
  let env: NodeJS.ProcessEnv;

  function readState(): { containers: Array<{ Id: string; State: { Running: boolean }; Config: { Labels: Record<string, string> } }>; volumes: Array<{ name: string }>; calls: string[][] } {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  }
  function runCli(args: string[], extraEnv: Record<string, string> = {}) {
    return spawnSync(process.execPath, [DEV_STACK, ...args], { encoding: 'utf8', env: { ...env, ...extraEnv }, timeout: 60000 });
  }

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devstack-')));
    wt = path.join(tmp, 'wt-one');
    fs.mkdirSync(path.join(wt, 'deploy', 'local'), { recursive: true });
    fs.mkdirSync(path.join(wt, 'dev', 'im-access', 'deploy'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'deploy', 'local', 'compose.local.yaml'), [
      'name: echoagent-local',
      'services:',
      '  mysql:',
      '    ports: ["127.0.0.1:${LOCAL_MYSQL_PORT:-3307}:3306"]',
      '  backend:',
      '    ports: ["127.0.0.1:${LOCAL_BACKEND_PORT:-31020}:31020"]',
    ].join('\n'));
    fs.writeFileSync(path.join(wt, 'dev', 'im-access', 'deploy', 'compose.colink.yaml'), 'services:\n  edge:\n    image: x\n');
    binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'docker'), FAKE_DOCKER, { mode: 0o755 });
    stateFile = path.join(tmp, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ containers: [], volumes: [], calls: [] }));
    env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, FAKE_STATE: stateFile };
  });

  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('up 独立 ds- 项目与空闲端口、重复 up 幂等；down 权限闸拒绝非托管且默认不带 -v', () => {
    const r1 = runCli(['up', '--worktree', wt]);
    expect(r1.status).toBe(0);
    const proj = JSON.parse(r1.stdout).project as string;
    expect(proj).toMatch(/^ds-[0-9a-f]{12}$/);
    expect(readState().containers).toHaveLength(2);

    const r2 = runCli(['up', '--worktree', wt]);
    expect(r2.status).toBe(0);
    expect(JSON.parse(r2.stdout).project).toBe(proj);
    expect(readState().containers).toHaveLength(2);

    expect(runCli(['down', '--project', 'echoagent-local']).status).not.toBe(0);
    const rDown = runCli(['down', '--project', proj]);
    expect(rDown.status).toBe(0);
    const st = readState();
    const lastDown = st.calls.filter((c) => c[0] === 'compose' && c.includes('down')).pop()!;
    expect(lastDown).not.toContain('-v');
    expect(st.containers).toHaveLength(0);
    expect(st.volumes).toHaveLength(1);
  });

  it('run 正常退出：透传分配端口给子进程，退出后自动完整 down 连私有卷收掉（零残留）', () => {
    const r = runCli(['run', '--worktree', wt, '--', process.execPath, '-e', 'if (!process.env.LOCAL_MYSQL_PORT || Number(process.env.LOCAL_MYSQL_PORT) === 3307) process.exit(9);']);
    expect(r.status).toBe(0);
    const st = readState();
    expect(st.containers).toHaveLength(0);
    expect(st.volumes).toHaveLength(0);
    const lastDown = st.calls.filter((c) => c[0] === 'compose' && c.includes('down')).pop()!;
    expect(lastDown).toContain('-v');
  });

  it('run 子进程非零退出与未知参数：退出码原样透传且栈照收；未知 CLI 参数严格拒绝 exit 2', () => {
    const r = runCli(['run', '--worktree', wt, '--', process.execPath, '-e', 'process.exit(7)']);
    expect(r.status).toBe(7);
    expect(readState().containers).toHaveLength(0);
    expect(readState().volumes).toHaveLength(0);

    const bad = runCli(['run', '--worktree', wt, '--bogus', '--', 'true']);
    expect(bad.status).toBe(2);
    const bad2 = runCli(['up', '--worktree', wt, '--unknown']);
    expect(bad2.status).toBe(2);
  });

  it('run 起栈半途失败：兜底回收不留半截栈', () => {
    const proj = JSON.parse(runCli(['up', '--worktree', wt, '--dry-run']).stdout).project;
    const r = runCli(['run', '--worktree', wt, '--', 'true'], { FAKE_UP_FAIL: proj });
    expect(r.status).not.toBe(0);
    expect(readState().containers).toHaveLength(0);
    const downCalls = readState().calls.filter((c) => c[0] === 'compose' && c.includes('down'));
    expect(downCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('run 收到 SIGTERM 信号：转发信号并在结束后收干净栈', async () => {
    const p = spawn(process.execPath, [DEV_STACK, 'run', '--worktree', wt, '--', process.execPath, '-e', 'setTimeout(() => {}, 30000)'], { env });
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => { p.kill('SIGKILL'); resolve(-999); }, 12000);
      p.on('close', (c) => { clearTimeout(timer); resolve(c); });
      setTimeout(() => { p.kill('SIGTERM'); }, 1800);
    });
    expect(code).not.toBe(-999);
    const st = readState();
    expect(st.containers).toHaveLength(0);
    expect(st.volumes).toHaveLength(0);
  });
});

describe('worktree-cleanup 收树先完整收托管栈（树亡栈灭）', () => {
  let tmp: string;
  let repo: string;
  let binDir: string;
  let stateFile: string;
  let p: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-dk-')));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 't@t.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'open-prs.json'), '[]');
    p = path.join(repo, '.otter', 'worktrees', 'wt-dk');
    execFileSync('git', ['worktree', 'add', p, '-b', 'feat/dk'], { cwd: repo });

    binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'docker'), FAKE_DOCKER, { mode: 0o755 });
    stateFile = path.join(tmp, 'dk-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ containers: [], volumes: [], calls: [] }));
  });

  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function seedContainer(id: string, proj: string, managed: boolean) {
    fs.mkdirSync(path.join(p, 'deploy'), { recursive: true });
    fs.writeFileSync(path.join(p, 'deploy', 'c.yaml'), 'services: {}\n');
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    st.containers.push({
      Id: id, Name: `/${proj}-svc-1`, State: { Running: true, Status: 'running' },
      Config: { Labels: {
        'com.docker.compose.project': proj,
        'com.docker.compose.project.working_dir': path.join(p, 'deploy'),
        'com.docker.compose.project.config_files': path.join(p, 'deploy', 'c.yaml'),
        ...(managed ? { 'otter.devstack.managed': '1' } : {}),
      } },
    });
    if (!st.volumes.some((v: { name: string }) => v.name === proj + '_data')) st.volumes.push({ name: proj + '_data', project: proj });
    fs.writeFileSync(stateFile, JSON.stringify(st));
  }
  function runClean(extra: string[], extraEnv: Record<string, string> = {}) {
    const r = spawnSync('node', [CLEANUP, '--repo', repo, '--min-age-hours', '0', '--open-pr-file', path.join(repo, 'open-prs.json'), ...extra], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, FAKE_STATE: stateFile, ...extraEnv },
      timeout: 60000,
    });
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout);
  }

  it('收树前完整 down 归属本树的托管 ds- 栈：容器壳与私有卷一起清掉，不只 stop', () => {
    seedContainer('m1', 'ds-abc123def456', true);
    const out = runClean([]);
    expect(fs.existsSync(p)).toBe(false);
    expect(out.dockerCleaned.some((x: { project: string }) => x.project === 'ds-abc123def456')).toBe(true);
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(st.containers.length).toBe(0);
    expect(st.volumes.length).toBe(0);
  });

  it('绝不触碰非托管共享栈（如 echoagent-local）：容器保持运行，仅记录提示', () => {
    seedContainer('u1', 'echoagent-local', false);
    const out = runClean([]);
    expect(fs.existsSync(p)).toBe(false);
    expect(out.skippedUnmanagedDocker.some((x: { project: string }) => x.project === 'echoagent-local')).toBe(true);
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(st.containers).toHaveLength(1);
    expect(st.containers[0].State.Running).toBe(true);
  });

  it('托管栈 down 失败时保留树目录并转 humanReview（docker_down_failed）', () => {
    seedContainer('m1', 'ds-abc123def456', true);
    const out = runClean([], { FAKE_DOWN_FAIL_PROJECT: 'ds-abc123def456' });
    expect(fs.existsSync(p)).toBe(true);
    expect(out.humanReview.some((x: { reason: string }) => x.reason === 'docker_down_failed')).toBe(true);
    expect(out.dockerCleaned).toEqual([]);
  });

  it('--dry-run 只记 wouldCleanDocker 零 docker 变更；--no-docker-clean 跳过联动', () => {
    seedContainer('m1', 'ds-abc123def456', true);
    const dry = runClean(['--dry-run']);
    expect(fs.existsSync(p)).toBe(true);
    expect(dry.wouldCleanDocker.some((x: { projects: string[] }) => x.projects.includes('ds-abc123def456'))).toBe(true);
    let st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(st.containers).toHaveLength(1);
    expect(st.calls.some((c: string[]) => c[0] === 'stop' || c[0] === 'rm' || (c[0] === 'compose' && c.includes('down')))).toBe(false);

    runClean(['--no-docker-clean']);
    expect(fs.existsSync(p)).toBe(false);
    st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(st.containers).toHaveLength(1);
  });
});
