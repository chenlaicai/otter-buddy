#!/usr/bin/env node
/** the execution runtime is durable, not a patched coding-agent. 版本与根 package.json 联动，面校验不变。 */
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// git apply 有两条路径语义必须同时绕开，否则会伤到校验的真实性：
// ① 拒绝穿越 symlink（affected file ... is beyond a symbolic link）——worktree 惯例的
//    node_modules 正是指向主仓的 symlink，直接以工作目录为 cwd 校验必失败；
// ② 在 git 仓库内运行时，不属于该仓库的补丁条目会被跳过却仍退出 0（假通过）——
//    因此 cwd 不能落在任何仓库内。
// 解法：cwd 放仓库外的 tmpdir（并封住仓库向上发现），git apply 按 cwd 相对解释路径；
// node_modules 解析为真实绝对路径，-p2 剥掉补丁里的 node_modules/ 前缀后以 --directory 指到真实位置；
// --unsafe-paths 放行绝对路径——本调用是 --check 只读校验，不写任何文件，逃逸风险不适用。
// 剥离 GIT_* 环境防 pre-commit 钩子残留串仓。
// git apply 退化为纯文件只读核对工具，核验的就是实际加载的那份 SDK 文件本身（与目录名无关）。
export function nodeModulesRealPath(cwd) {
  try {
    return realpathSync(resolve(cwd, "node_modules"));
  } catch {
    return null; // 缺失等场景交给校验流程原样报错
  }
}

/** 组装一次补丁核对调用：仓库外 cwd + 绝对路径只读核对，剥离 GIT_* 残留。 */
export function buildGitApplyCheck(patchPath, nmReal) {
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() };
  delete env.GIT_DIR;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_WORK_TREE;
  return {
    command: "git",
    args: ["apply", "--reverse", "--check", "--unsafe-paths", "-p2", `--directory=${nmReal}`, patchPath],
    options: { cwd: tmpdir(), encoding: "utf8", env },
  };
}

/** 执行全部校验，返回错误信息数组（空数组 = 通过）；进程零副作用，供 main 与测试复用。 */
export function checkSdkPatch(cwd) {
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
    return [`[sdk-patch] pi-durable installation unreadable: ${err.message}`];
  }
  if (
    pkg.version !== expectedVersion
    || !declarations.includes('Harness }')
    || !tools.includes("createCodingTools")
    || !envDeclarations.includes("onSpawn?: (pid: number) => void")
    || !nodeEnv.includes("options?.onSpawn?.(child.pid)")
  ) {
    errors.push(`[sdk-patch] pi-durable ${expectedVersion} public Harness/tools installation is missing or inconsistent.`);
  }

  // Patches/*.patch 是补丁面唯一真相源：`git apply --reverse --check` 仅在补丁完整落上时退出 0，
  // 部分打标（如 pnpm 复用带旧补丁的 store、跳过后半段 hunk）也会失败，不再靠抽样字符串假绿。
  const nmReal = nodeModulesRealPath(cwd);
  if (!nmReal) {
    errors.push(`[sdk-patch] node_modules 缺失或不可解析（${resolve(cwd, "node_modules")}）。`);
    return errors;
  }
  for (const name of readdirSync(resolve(cwd, "patches")).filter((n) => n.endsWith(".patch"))) {
    const check = buildGitApplyCheck(resolve(cwd, "patches", name), nmReal);
    const applied = spawnSync(check.command, check.args, check.options);
    if (applied.error || applied.status !== 0) {
      errors.push(`[sdk-patch] patches/${name} 未完整应用到 node_modules（pnpm 安装的依赖不会带 patch-package 补丁）。`);
      if (applied.stderr) errors.push(applied.stderr.trim());
    }
  }
  return errors;
}

/** 启动自愈：补丁缺失时用 patch-package 补打（幂等，已打标时不改写文件）。 */
export function healWithPatchPackage(cwd) {
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  console.error("[sdk-patch] 校验未过，尝试 patch-package --error-on-fail 自动补打…");
  const healed = spawnSync(npx, ["patch-package", "--error-on-fail"], { cwd, stdio: "inherit" });
  return !healed.error && healed.status === 0;
}

function main() {
  const cwd = process.cwd();
  const fix = process.argv.includes("--fix");
  let errors = checkSdkPatch(cwd);
  if (errors.length > 0 && fix && healWithPatchPackage(cwd)) {
    errors = checkSdkPatch(cwd); // 补打后复核，仍不过才失败
  }
  if (errors.length > 0) {
    for (const line of errors) console.error(line);
    console.error(`[sdk-patch] 修复：rm -rf node_modules pnpm-lock.yaml && npm install`);
    process.exit(1);
  }
  const pkg = JSON.parse(readFileSync(resolve(cwd, "node_modules/@earendil-works/pi-durable/package.json"), "utf8"));
  console.log(`[sdk-patch] durable public runtime verified for ${pkg.name}@${pkg.version}`);
}

if (process.argv[1]?.endsWith("check-sdk-patch.mjs")) main();
