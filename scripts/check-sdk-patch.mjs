#!/usr/bin/env node
/** the execution runtime is durable, not a patched coding-agent. 版本与根 package.json 联动，面校验不变。 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
console.log(`[sdk-patch] durable public runtime verified for ${pkg.name}@${pkg.version}`);
