#!/usr/bin/env node
/** the execution runtime is durable, not a patched coding-agent. 版本与根 package.json 联动，面校验不变。 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const expectedVersion = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")).dependencies["@earendil-works/pi-durable"];
const root = resolve(process.cwd(), "node_modules/@earendil-works/pi-durable");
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
const patches = readdirSync(resolve(process.cwd(), "patches")).filter((name) => name.endsWith(".patch"));
for (const name of patches) {
  const applied = spawnSync("git", ["apply", "--reverse", "--check", resolve(process.cwd(), "patches", name)], {
    cwd: process.cwd(),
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
