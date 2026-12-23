#!/usr/bin/env node
/** the execution runtime is durable, not a patched coding-agent. 版本与根 package.json 联动，面校验不变。 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
        errors.push({ kind: "patch", message: `[sdk-patch] patches/${name} 未完整应用到 node_modules（pnpm 安装的依赖不会带 patch-package 补丁）。` });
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

/** 启动自愈：补丁缺失时用本地 patch-package 补打（幂等，已打标时不改写文件）。 */
export function healWithPatchPackage(cwd) {
  const entry = patchPackageEntry(cwd);
  if (!entry) {
    console.error("[sdk-patch] 本地 patch-package 缺失，无法自愈；请重跑 npm install。");
    return false;
  }
  console.error("[sdk-patch] 校验未过，尝试 patch-package --error-on-fail 自动补打…");
  const healed = spawnSync(process.execPath, [entry, "--error-on-fail"], { cwd, stdio: "inherit" });
  return !healed.error && healed.status === 0;
}

function main() {
  const cwd = process.cwd();
  const fix = process.argv.includes("--fix");
  let errors = checkSdkPatch(cwd);
  if (shouldHeal(errors) && fix && healWithPatchPackage(cwd)) {
    errors = checkSdkPatch(cwd); // 补打后复核，仍不过才失败
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(e.message);
    console.error(`[sdk-patch] 修复：rm -rf node_modules pnpm-lock.yaml && npm install`);
    process.exit(1);
  }
  const pkg = JSON.parse(readFileSync(resolve(cwd, "node_modules/@earendil-works/pi-durable/package.json"), "utf8"));
  console.log(`[sdk-patch] durable public runtime verified for ${pkg.name}@${pkg.version}`);
}

if (process.argv[1]?.endsWith("check-sdk-patch.mjs")) main();
