#!/usr/bin/env node
/** the execution runtime is durable, not a patched coding-agent. 版本与根 package.json 联动，面校验不变。 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// git apply 的路径语义有两层都会伤到这个校验的真实性：
// ① 拒绝穿越 symlink（affected file ... is beyond a symbolic link）——worktree 惯例的
//    node_modules 正是指向主仓的 symlink，直接以工作目录为 cwd 校验必失败；
// ② 一旦在 git 仓库内运行，补丁路径按仓库根解释、找不到的条目被跳过却仍退出 0（假通过）。
//    仓库发现对 TMPDIR 位置敏感，只有「新建的干净沙盒目录 + 向上发现封在其父目录」才钉得死。
// 解法：realpath 解析 node_modules 真实绝对路径（symlink 与目录改名免疫），
// -p2 剥掉补丁内 node_modules/ 前缀后 --directory 直指真实路径；--unsafe-paths 放行绝对路径——
// 本调用是 --check 只读核对、零写入，逃逸风险不适用。剥离 GIT_* 环境防 pre-commit 钩子串仓。
export function nodeModulesRealPath(cwd) {
  try {
    return realpathSync(resolve(cwd, "node_modules"));
  } catch {
    return null; // 缺失等场景交给校验流程原样报错
  }
}

/** 新建干净沙盒目录（保证无 .git）；调用方负责 rmSync 清理。 */
export function makeApplySandbox() {
  return mkdtempSync(join(realpathSync(tmpdir()), "sdk-patch-"));
}

/** 组装一次补丁核对调用：沙盒 cwd + 向上发现封顶在父目录 + 绝对路径只读核对 + 剥离 GIT_*。 */
export function buildGitApplyCheck(patchPath, nmReal, sandboxDir) {
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(sandboxDir) };
  delete env.GIT_DIR;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_WORK_TREE;
  return {
    command: "git",
    args: ["apply", "--reverse", "--check", "--unsafe-paths", "-p2", `--directory=${nmReal}`, patchPath],
    options: { cwd: sandboxDir, encoding: "utf8", env },
  };
}

/**
 * 执行全部校验，返回结构化错误数组（空 = 通过）；进程零副作用。
 * kind: install=安装面读不出来 / version=版本或上游接口面不符 / patch=补丁未完整落上 / env=校验环境故障（git 不可用）。
 */
export function checkSdkPatch(cwd, sandboxDir) {
  const errors = [];
  let expectedVersion, pkg, declarations, tools, envDeclarations, nodeEnv;
  try {
    expectedVersion = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")).dependencies["@earendil-works/pi-durable"];
    const root = resolve(cwd, "node_modules/@earendil-works/pi-durable");
    pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
    declarations = readFileSync(resolve(root, "dist/index.d.ts"), "utf8");
    tools = readFileSync(resolve(root, "dist/tools/index.d.ts"), "utf8");
    envDeclarations = readFileSync(resolve(root, "dist/env/index.d.ts"), "utf8");
    nodeEnv = readFileSync(resolve(root, "dist/env/node.js"), "utf8");
  } catch (err) {
    return [{ kind: "install", message: `[sdk-patch] pi-durable installation unreadable: ${err.message}` }];
  }
  if (
    pkg.version !== expectedVersion
    || !declarations.includes('Harness }')
    || !tools.includes("createCodingTools")
  ) {
    errors.push({ kind: "version", message: `[sdk-patch] pi-durable ${expectedVersion} public Harness/tools installation is missing or inconsistent.` });
  }
  // onSpawn 两段是补丁内容（上游本无此接口），缺失 = 补丁未落上（可自愈），不是版本问题。
  if (
    !envDeclarations.includes("onSpawn?: (pid: number) => void")
    || !nodeEnv.includes("options?.onSpawn?.(child.pid)")
  ) {
    errors.push({ kind: "patch", message: "[sdk-patch] onSpawn 补丁面缺失（pi-durable dist/env 未打标）。" });
  }

  // Patches/*.patch 是补丁面唯一真相源：`git apply --reverse --check` 仅在补丁完整落上时退出 0，
  // 部分打标（如 pnpm 复用带旧补丁的 store、跳过后半段 hunk）也会失败，不再靠抽样字符串假绿。
  const nmReal = nodeModulesRealPath(cwd);
  if (!nmReal) {
    errors.push({ kind: "install", message: `[sdk-patch] node_modules 缺失或不可解析（${resolve(cwd, "node_modules")}）。` });
    return errors;
  }
  const ownSandbox = sandboxDir ?? makeApplySandbox();
  try {
    for (const name of readdirSync(resolve(cwd, "patches")).filter((n) => n.endsWith(".patch"))) {
      const check = buildGitApplyCheck(resolve(cwd, "patches", name), nmReal, ownSandbox);
      const applied = spawnSync(check.command, check.args, check.options);
      if (applied.error) {
        // git 无法运行是校验环境故障，补打修不了，不归为可自愈的补丁缺失
        errors.push({ kind: "env", message: `[sdk-patch] git apply 执行失败（${applied.error.message}），校验环境异常。` });
      } else if (applied.status !== 0) {
        errors.push({ kind: "patch", message: `[sdk-patch] patches/${name} 未完整应用到 node_modules（未打补丁，或旧版补丁残留导致新补丁无法落上）。` });
        if (applied.stderr) errors.push({ kind: "patch", message: applied.stderr.trim() });
      }
    }
  } finally {
    if (!sandboxDir) rmSync(ownSandbox, { recursive: true, force: true });
  }
  return errors;
}

/** 仅补丁缺失才可自愈——版本/安装面错误补打修不了，不许为它们写 node_modules。 */
export function shouldHeal(errors) {
  return errors.length > 0 && errors.every((e) => e.kind === "patch");
}

/** 本地 patch-package 入口（不经 npx，避免离线/缓存缺失时解析 npm 注册表）。 */
export function patchPackageEntry(cwd) {
  const entry = resolve(cwd, "node_modules/patch-package/index.js");
  return existsSync(entry) ? entry : null;
}

/**
 * 从 patch-package 文件名解析目标包在 node_modules 下的相对目录。
 * 命名形如 `@scope+pkg+1.0.0.patch` 或 `pkg+1.0.0.patch`（最后一段是版本号，前面是包路径段）。
 * 只做标准 npm 包名白名单校验，越界/含路径分隔符/非法字符一律返回 null——结果会用于 rmSync，fail-closed。
 */
export function packageNameFromPatch(patchFileName) {
  if (typeof patchFileName !== "string" || !patchFileName.endsWith(".patch")) return null;
  const stem = patchFileName.slice(0, -".patch".length);
  const parts = stem.split("+");
  if (parts.length < 2) return null;
  const segs = parts.slice(0, -1);
  // 标准 npm 包只有「name」或「@scope/name」两层；不合法段（空、. ..、越界字符）直接拒
  if (segs.length > 2) return null;
  if (segs.some((seg) => seg === "." || seg === ".." || !/^[A-Za-z0-9._-]+$/.test(seg.replace(/^@/, "")))) return null;
  const scoped = segs[0].startsWith("@");
  if (scoped) {
    if (segs.length !== 2 || segs[0].length < 2 || segs[1].startsWith("@")) return null;
  } else if (segs.length !== 1) {
    return null;
  }
  return segs.join("/");
}

/** 执行本地 patch-package --error-on-fail（cwd 决定 patches/ 与 node_modules 解析）。 */
function runPatchPackage(entry, cwd) {
  const r = spawnSync(process.execPath, [entry, "--error-on-fail"], { cwd, stdio: "inherit" });
  return !r.error && r.status === 0;
}

/**
 * 旧版补丁残留兜底：在干净原版包上重打补丁。
 * 1) 只删 patches/*.patch 涉及的包目录（绝不全量 rm -rf node_modules）；
 * 2) 在 node_modules 真实父目录（symlink worktree 场景即主仓）重跑 npm install --ignore-scripts 还原干净包，
 *    跳过 postinstall 防止按主仓旧 patches 打标；
 * 3) 回到原 cwd 跑 patch-package --error-on-fail，用当前分支的 patches/ 给真实包打新补丁。
 */
function reinstallPatchedPackages(cwd, nmReal) {
  const installRoot = dirname(nmReal);
  let patchNames;
  try {
    patchNames = readdirSync(resolve(cwd, "patches")).filter((n) => n.endsWith(".patch"));
  } catch (err) {
    console.error(`[sdk-patch] 读取 patches/ 失败：${err.message}`);
    return false;
  }
  const pkgNames = [...new Set(patchNames.map(packageNameFromPatch).filter(Boolean))];
  if (pkgNames.length === 0) {
    console.error("[sdk-patch] 未能从 patches/*.patch 解析出合法的包名，拒绝执行目录删除。");
    return false;
  }
  for (const pkgName of pkgNames) {
    const pkgDir = resolve(nmReal, pkgName);
    if (!pkgDir.startsWith(nmReal + sep)) {
      console.error(`[sdk-patch] 包路径越出 node_modules（${pkgDir}），拒绝删除。`);
      return false;
    }
    console.error(`[sdk-patch] 旧版补丁残留，删除 ${pkgDir} 并还原干净包…`);
    try {
      rmSync(pkgDir, { recursive: true, force: true });
    } catch (err) {
      console.error(`[sdk-patch] 删除旧包目录失败（${pkgDir}）：${err.message}`);
      return false;
    }
  }
  const installed = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"], {
    cwd: installRoot,
    stdio: "inherit",
  });
  if (installed.error || installed.status !== 0) {
    console.error(`[sdk-patch] 在 ${installRoot} 重跑 npm install 失败（退出码 ${installed.status}），请检查 npm 环境。`);
    return false;
  }
  const entry = patchPackageEntry(cwd);
  if (!entry) return false;
  console.error("[sdk-patch] 干净包已还原，按当前 patches/ 重新打补丁…");
  return runPatchPackage(entry, cwd);
}

/**
 * 启动/构建自愈：先尝试幂等补打（处理干净包未打补丁）；补打失败或复核未过（如旧补丁残留），
 * 再走只针对补丁涉及包的重装兜底，最后以 checkSdkPatch 实际结果判定。
 */
export function healWithPatchPackage(cwd) {
  const entry = patchPackageEntry(cwd);
  if (!entry) {
    console.error("[sdk-patch] 本地 patch-package 缺失，无法自愈；请重跑 npm install。");
    return false;
  }
  console.error("[sdk-patch] 校验未过，尝试 patch-package --error-on-fail 自动补打…");
  if (runPatchPackage(entry, cwd) && checkSdkPatch(cwd).length === 0) return true;

  const nmReal = nodeModulesRealPath(cwd);
  if (!nmReal) {
    console.error(`[sdk-patch] node_modules 缺失或不可解析（${resolve(cwd, "node_modules")}），无法重装兜底。`);
    return false;
  }
  if (!reinstallPatchedPackages(cwd, nmReal)) return false;
  return checkSdkPatch(cwd).length === 0;
}

function main() {
  const cwd = process.cwd();
  const fix = process.argv.includes("--fix");
  let errors = checkSdkPatch(cwd);
  if (shouldHeal(errors) && fix) {
    healWithPatchPackage(cwd);
    errors = checkSdkPatch(cwd); // 无论补打/重装成败都回读磁盘真实现状，仍不过才失败
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(e.message);
    console.error("[sdk-patch] 修复：node scripts/check-sdk-patch.mjs --fix（自动补打或只针对补丁涉及包重装）；仍失败请检查上方 npm/patch-package 报错。");
    process.exit(1);
  }
  const pkg = JSON.parse(readFileSync(resolve(cwd, "node_modules/@earendil-works/pi-durable/package.json"), "utf8"));
  console.log(`[sdk-patch] durable public runtime verified for ${pkg.name}@${pkg.version}`);
}

if (process.argv[1]?.endsWith("check-sdk-patch.mjs")) main();
