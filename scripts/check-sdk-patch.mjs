#!/usr/bin/env node
/** the execution runtime is durable, not a patched coding-agent. 版本与根 package.json 联动，面校验不变。 */
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// worktree 惯例下 node_modules 可能是指向主仓的 symlink，而 git apply 拒绝穿越 symlink
//（"affected file ... is beyond a symbolic link"，issue #2307）。校验前把 node_modules 解析到
// 真实位置、以其父目录为 cwd——补丁路径均为 node_modules/**，与真实位置天然对齐；
// node_modules 是真实目录时 realpath 返回自身，行为不变。包级 symlink（pnpm 布局）不在此穿透，
// 仍按预期失败（pnpm 不经 patch-package，补丁不会落上）。
export function resolveGitApplyCwd(cwd) {
  const nm = resolve(cwd, "node_modules");
  try {
    if (!lstatSync(nm).isSymbolicLink()) return cwd;
    return dirname(realpathSync(nm));
  } catch {
    return cwd; // node_modules 缺失等场景交给后续校验原样报错
  }
}

function main() {
  const cwd = process.cwd();
  const expectedVersion = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")).dependencies["@earendil-works/pi-durable"];
  const root = resolve(cwd, "node_modules/@earendil-works/pi-durable");
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  const declarations = readFileSync(resolve(root, "dist/index.d.ts"), "utf8");
  const tools = readFileSync(resolve(root, "dist/tools/index.d.ts"), "utf8");
  const envDeclarations = readFileSync(resolve(root, "dist/env/index.d.ts"), "utf8");
  const nodeEnv = readFileSync(resolve(root, "dist/env/node.js"), "utf8");
  if (
    pkg.version !== expectedVersion
    || !declarations.includes('Harness }')
    || !tools.includes("createCodingTools")
    || !envDeclarations.includes("onSpawn?: (pid: number) => void")
    || !nodeEnv.includes("options?.onSpawn?.(child.pid)")
  ) {
    console.error(`[sdk-patch] pi-durable ${expectedVersion} public Harness/tools installation is missing or inconsistent.`);
    process.exit(1);
  }

  // Patches/*.patch 是补丁面唯一真相源：`git apply --reverse --check` 仅在补丁完整落上时退出 0，
  // 部分打标（如 pnpm 复用带旧补丁的 store、跳过后半段 hunk）也会失败，不再靠抽样字符串假绿。
  const applyCwd = resolveGitApplyCwd(cwd);
  const patches = readdirSync(resolve(cwd, "patches")).filter((name) => name.endsWith(".patch"));
  for (const name of patches) {
    const applied = spawnSync("git", ["apply", "--reverse", "--check", resolve(cwd, "patches", name)], {
      cwd: applyCwd,
      encoding: "utf8",
    });
    if (applied.error || applied.status !== 0) {
      console.error(`[sdk-patch] patches/${name} 未完整应用到 node_modules（pnpm 安装的依赖不会带 patch-package 补丁）。`);
      console.error(`[sdk-patch] 修复：rm -rf node_modules pnpm-lock.yaml && npm install`);
      if (applied.stderr) console.error(applied.stderr.trim());
      process.exit(1);
    }
  }
  console.log(`[sdk-patch] durable public runtime verified for ${pkg.name}@${pkg.version}`);
}

if (process.argv[1]?.endsWith("check-sdk-patch.mjs")) main();
