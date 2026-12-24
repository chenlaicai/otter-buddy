/**
 * docker-stacks.mjs — 本地托管 compose 栈分组、归属匹配与完整收栈共享库
 *
 * 边界口径：
 * - 只把带 com.docker.compose.project 标签的容器分组；无标签的散装容器永不进分组
 * - 归属根路径优先取包装器注入的 otter.devstack.worktree，其次 compose working_dir
 * - 收栈（downManagedGroup）只对「ds- 前缀 + 带 otter.devstack.managed=1 标签」的托管组开放：
 *   连容器壳、网络与该 project 标签私有卷一起回收（按参数决定是否带 -v），不碰外部/共享项目
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const PROJECT_LABEL = 'com.docker.compose.project';
export const WD_LABEL = 'com.docker.compose.project.working_dir';
export const CFG_LABEL = 'com.docker.compose.project.config_files';
export const DS_MANAGED_LABEL = 'otter.devstack.managed';
export const DS_WT_LABEL = 'otter.devstack.worktree';

function normPath(p) {
  const r = path.resolve(String(p));
  try { return fs.realpathSync(r); } catch { return r; }
}

export function runDocker(args, opts = {}) {
  const r = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: opts.timeout || 60000,
    maxBuffer: 32 * 1024 * 1024,
    cwd: opts.cwd,
  });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    error: r.error ? String(r.error.message || r.error) : null,
  };
}

/** 把 inspect 原始对象数组整理成按 project 分组的结构 */
export function groupComposeContainers(inspected) {
  const byProject = new Map();
  for (const item of Array.isArray(inspected) ? inspected : []) {
    const labels = (item && item.Config && item.Config.Labels) || {};
    const project = labels[PROJECT_LABEL];
    if (!project || typeof project !== 'string') continue;
    if (!byProject.has(project)) byProject.set(project, []);
    byProject.get(project).push(item);
  }
  const groups = [];
  for (const [project, items] of byProject) {
    const wtPaths = new Set();
    const composeDirs = new Set();
    const composeFiles = new Set();
    const names = [];
    const containerIds = [];
    const runningIds = [];
    let managed = false;
    for (const it of items) {
      const labels = it.Config.Labels || {};
      const id = it.Id;
      const name = it.Name || it.Names || '';
      names.push(name);
      containerIds.push(id);
      const st = it.State || {};
      if (st.Running === true || st.Status === 'running') runningIds.push(id);
      if (labels[DS_MANAGED_LABEL] === '1') managed = true;
      if (labels[DS_WT_LABEL]) wtPaths.add(normPath(labels[DS_WT_LABEL]));
      else if (labels[WD_LABEL]) wtPaths.add(normPath(labels[WD_LABEL]));
      if (labels[WD_LABEL]) composeDirs.add(normPath(labels[WD_LABEL]));
      if (labels[CFG_LABEL]) {
        for (const f of String(labels[CFG_LABEL]).split(',')) {
          if (f.trim()) composeFiles.add(path.resolve(f.trim()));
        }
      }
    }
    const pathsArr = [...wtPaths];
    const ambiguous = pathsArr.length > 1;
    groups.push({
      project,
      containerIds,
      runningIds,
      names,
      worktreePath: ambiguous ? null : (pathsArr[0] || null),
      worktreePaths: pathsArr,
      composeDirs: [...composeDirs],
      composeFiles: [...composeFiles],
      ambiguous,
      managed,
    });
  }
  return groups;
}

/** 拉取所有带 compose project label 的容器并分组；docker 不可达时 ok=false */
export function listComposeGroups() {
  const ps = runDocker(['ps', '-aq', '--filter', `label=${PROJECT_LABEL}`], { timeout: 20000 });
  if (!ps.ok) return { ok: false, groups: [], error: ps.stderr.trim() || ps.error || 'docker ps failed' };
  const ids = ps.stdout.split(/\s+/).filter(Boolean);
  if (ids.length === 0) return { ok: true, groups: [] };
  const all = [];
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const ins = runDocker(['inspect', ...batch], { timeout: 30000 });
    if (!ins.ok) return { ok: false, groups: [], error: ins.stderr.trim() || 'docker inspect failed' };
    try {
      const arr = JSON.parse(ins.stdout);
      if (Array.isArray(arr)) all.push(...arr);
    } catch {
      return { ok: false, groups: [], error: 'docker inspect JSON 解析失败' };
    }
  }
  return { ok: true, groups: groupComposeContainers(all) };
}

/** 查询给定容器中仍处于 running 状态的 ID */
export function filterStillRunning(ids) {
  if (!ids || ids.length === 0) return { ok: true, runningIds: [] };
  const still = [];
  for (let i = 0; i < ids.length; i += 50) {
    const ins = runDocker(['inspect', ...ids.slice(i, i + 50)], { timeout: 30000 });
    if (!ins.ok) return { ok: false, runningIds: [...ids], error: ins.stderr.trim() };
    try {
      const arr = JSON.parse(ins.stdout);
      for (const it of (Array.isArray(arr) ? arr : [])) {
        const st = (it && it.State) || {};
        if (st.Running === true || st.Status === 'running') still.push(it.Id);
      }
    } catch {
      return { ok: false, runningIds: [...ids], error: 'inspect parse failed' };
    }
  }
  return { ok: true, runningIds: still };
}

/** 找出 compose working_dir / 归属路径落在某 worktree 目录下的分组 */
export function findWorktreeGroups(groups, wtPath) {
  const root = normPath(wtPath);
  return groups.filter((g) => {
    if (g.worktreePath === root || g.worktreePaths.some((w) => w === root || w.startsWith(root + path.sep))) return true;
    return g.composeDirs.some((d) => d === root || d.startsWith(root + path.sep));
  });
}

function listProjectVolumes(project) {
  const r = runDocker(['volume', 'ls', '--filter', `label=${PROJECT_LABEL}=${project}`, '-q'], { timeout: 30000 });
  if (!r.ok) return { ok: false, volumes: [] };
  return { ok: true, volumes: r.stdout.split(/\s+/).filter(Boolean) };
}

/**
 * 完整收掉一个托管 ds- 栈（停 + 删容器壳 + 删网络；opts.volumes 时连该 project 私有卷一起收）
 * 非 ds- 或非托管标签的 group 一律拒绝执行任何 docker 命令。
 */
export function downManagedGroup(group, opts = {}) {
  const removeVolumes = opts.volumes === true;
  if (!group || !group.project || !group.project.startsWith('ds-') || !group.managed) {
    return { ok: false, project: group?.project || null, error: '非托管 ds- 项目，拒绝收栈', mode: 'refused' };
  }
  const project = group.project;
  const stateDir = path.join(os.tmpdir(), 'otter-dev-stack', project);
  const overridePath = path.join(stateDir, 'override.yaml');
  const portsEnvPath = path.join(stateDir, 'ports.env');
  const composeFiles = [...new Set((group.composeFiles || []).filter((f) => fs.existsSync(f)))];
  if (fs.existsSync(overridePath) && !composeFiles.includes(overridePath)) composeFiles.push(overridePath);

  if (composeFiles.length > 0) {
    const args = ['compose', '-p', project];
    for (const f of composeFiles) args.push('-f', f);
    if (fs.existsSync(portsEnvPath)) args.push('--env-file', portsEnvPath);
    args.push('down');
    if (removeVolumes) args.push('-v');
    const r = runDocker(args, { timeout: 120000 });
    if (!r.ok) return { ok: false, project, mode: 'compose', error: (r.stderr || '').trim() || 'compose down failed' };
  } else {
    // compose 文件已不存在时的降级路径：仅针对本托管组容器与带本 project 标签的卷
    if (group.runningIds && group.runningIds.length) {
      runDocker(['stop', '-t', '10', ...group.runningIds], { timeout: 60000 });
    }
    if (group.containerIds && group.containerIds.length) {
      const rm = runDocker(['rm', ...group.containerIds], { timeout: 60000 });
      if (!rm.ok) return { ok: false, project, mode: 'fallback', error: `docker rm 失败: ${rm.stderr.trim()}` };
    }
    if (removeVolumes) {
      const vols = listProjectVolumes(project);
      if (vols.ok && vols.volumes.length) {
        const vrm = runDocker(['volume', 'rm', ...vols.volumes], { timeout: 60000 });
        if (!vrm.ok) return { ok: false, project, mode: 'fallback', error: `卷清理失败: ${vrm.stderr.trim()}` };
      }
    }
  }

  const still = filterStillRunning(group.runningIds || []);
  if (still.runningIds.length > 0) {
    return { ok: false, project, error: '收栈后仍有容器处于 running', stillRunning: still.runningIds };
  }
  if (removeVolumes) {
    const vAfter = listProjectVolumes(project);
    if (vAfter.ok && vAfter.volumes.length > 0) {
      return { ok: false, project, error: '收栈后仍有该 project 标签卷残留', remainingVolumes: vAfter.volumes };
    }
  }
  return { ok: true, project, volumesRemoved: removeVolumes, mode: composeFiles.length ? 'compose' : 'label-fallback' };
}
