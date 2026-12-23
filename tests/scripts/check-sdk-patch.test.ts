/**
 * check-sdk-patch 的 git apply 路径语义回归（symlink worktree 假失败 / 两类链接布局假通过）。
 *
 * 覆盖：真实目录前后行为不变；整目录 symlink 修复假失败；链接目标改名目录 +
 * 同名诱饵目录时仍核验真实加载副本（不错验诱饵）；链接目标位于某 git 仓库
 * 子目录时不被「跳过条目却退出 0」骗过；版本不符与接口抽样缺失仍 fail-closed；
 * start 入口保持「先校验、失败再补打、补打后复核」接线。
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { checkSdkPatch, buildGitApplyCheck } from "../../scripts/check-sdk-patch.mjs";

const PATCH = `diff --git a/node_modules/@earendil-works/pi-durable/dist/env/data.js b/node_modules/@earendil-works/pi-durable/dist/env/data.js
--- a/node_modules/@earendil-works/pi-durable/dist/env/data.js
+++ b/node_modules/@earendil-works/pi-durable/dist/env/data.js
@@ -1,3 +1,3 @@
 line1
-line2
+line2-patched
 line3
`;

const dirs: string[] = [];
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "sdkhf-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 造一个最小 SDK 安装面：package.json + node_modules 内 pi-durable 的接口文件 + patches/。 */
function makeFixture(root: string, opts: { patched?: boolean; version?: string; dropOnSpawn?: boolean } = {}) {
  const { patched = true, version = "1.0.0", dropOnSpawn = false } = opts;
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { "@earendil-works/pi-durable": "1.0.0" } }));
  const pkgDir = join(root, "node_modules/@earendil-works/pi-durable");
  mkdirSync(join(pkgDir, "dist/tools"), { recursive: true });
  mkdirSync(join(pkgDir, "dist/env"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-durable", version }));
  writeFileSync(join(pkgDir, "dist/index.d.ts"), "export { Harness };\n");
  writeFileSync(join(pkgDir, "dist/tools/index.d.ts"), "export declare function createCodingTools(): void;\n");
  writeFileSync(join(pkgDir, "dist/env/index.d.ts"), "onSpawn?: (pid: number) => void\n");
  writeFileSync(join(pkgDir, "dist/env/node.js"), dropOnSpawn ? "spawn(cmd)\n" : "options?.onSpawn?.(child.pid)\n");
  writeFileSync(join(pkgDir, "dist/env/data.js"), patched ? "line1\nline2-patched\nline3\n" : "line1\nline2\nline3\n");
  mkdirSync(join(root, "patches"));
  writeFileSync(join(root, "patches/x.patch"), PATCH);
}

/** 以 from 为蓝本建工作目录，node_modules 是指向 target 的 symlink（target 是含 node_modules 的目录）。 */
function linkNodeModules(from: string, targetNmParent: string) {
  const cwd = sandbox();
  for (const name of ["package.json", "patches"]) {
    symlinkSync(join(from, name), join(cwd, name));
  }
  symlinkSync(join(targetNmParent, "node_modules"), join(cwd, "node_modules"));
  return cwd;
}

describe("checkSdkPatch 主路径", () => {
  it("真实目录 + 补丁已落上 → 通过（行为不变）", () => {
    const cwd = sandbox();
    makeFixture(cwd);
    expect(checkSdkPatch(cwd)).toEqual([]);
  });

  it("真实目录 + 补丁未落上 → 失败（真阴性不回退）", () => {
    const cwd = sandbox();
    makeFixture(cwd, { patched: false });
    expect(checkSdkPatch(cwd).length).toBeGreaterThan(0);
  });

  it("symlink node_modules + 补丁已落上 → 通过（原假失败已修）", () => {
    const target = sandbox();
    makeFixture(target);
    const cwd = linkNodeModules(target, target);
    expect(checkSdkPatch(cwd)).toEqual([]);
  });

  it("版本不符 → 失败", () => {
    const cwd = sandbox();
    makeFixture(cwd, { version: "9.9.9" });
    expect(checkSdkPatch(cwd).join("\n")).toContain("missing or inconsistent");
  });

  it("接口抽样缺失（onSpawn 丢失）→ 失败", () => {
    const cwd = sandbox();
    makeFixture(cwd, { dropOnSpawn: true });
    expect(checkSdkPatch(cwd).join("\n")).toContain("missing or inconsistent");
  });
});

describe("链接布局假通过防护", () => {
  it("链接目标不叫 node_modules、旁边放着已打标的诱饵目录 → 仍核验真实副本并报缺", () => {
    // 真实加载的 SDK 在 vendor-nm/（未打标）；同级的 node_modules/ 是已打标的诱饵。
    // 若实现以 dirname(realpath) 为 cwd 再拼 node_modules/ 前缀，会错验诱饵而假通过。
    const base = sandbox();
    const blueprint = sandbox();
    makeFixture(blueprint, { patched: false });
    // vendor-nm = 未打标的真实副本（改名目录）
    spawnSync("cp", ["-R", join(blueprint, "node_modules"), join(base, "vendor-nm")]);
    // 诱饵：已打标的同名 node_modules
    const decoySrc = sandbox();
    makeFixture(decoySrc, { patched: true });
    spawnSync("cp", ["-R", join(decoySrc, "node_modules"), join(base, "node_modules")]);
    const cwd = sandbox();
    for (const name of ["package.json", "patches"]) {
      symlinkSync(join(blueprint, name), join(cwd, name));
    }
    symlinkSync(join(base, "vendor-nm"), join(cwd, "node_modules"));
    expect(checkSdkPatch(cwd).length).toBeGreaterThan(0);
  });

  it("链接目标位于 git 仓库子目录 → 不被跳过条目退出 0 骗过（未打标仍报缺）", () => {
    // 真实副本在某仓库的子目录里（未打标）：旧实现在该父目录跑 git apply，
    // 条目被仓库边界跳过却退出 0 → 假通过。新实现 cwd 在仓库外、路径绝对，必须报缺。
    const repoRoot = sandbox();
    spawnSync("git", ["init", "-q"], { cwd: repoRoot });
    const sub = join(repoRoot, "sub");
    mkdirSync(sub, { recursive: true });
    const blueprint = sandbox();
    makeFixture(blueprint, { patched: false });
    spawnSync("cp", ["-R", join(blueprint, "node_modules"), join(sub, "node_modules")]);
    const cwd = linkNodeModules(blueprint, sub);
    expect(checkSdkPatch(cwd).length).toBeGreaterThan(0);
  });

  it("对照：同样布局但真实副本已打标 → 通过", () => {
    const repoRoot = sandbox();
    spawnSync("git", ["init", "-q"], { cwd: repoRoot });
    const sub = join(repoRoot, "sub");
    mkdirSync(sub, { recursive: true });
    const blueprint = sandbox();
    makeFixture(blueprint, { patched: true });
    spawnSync("cp", ["-R", join(blueprint, "node_modules"), join(sub, "node_modules")]);
    const cwd = linkNodeModules(blueprint, sub);
    expect(checkSdkPatch(cwd)).toEqual([]);
  });
});

describe("buildGitApplyCheck 执行环境", () => {
  it("剥离 GIT_* 环境、cwd 在仓库外并封住仓库向上发现", () => {
    const { options } = buildGitApplyCheck("/tmp/x.patch", "/tmp/nm");
    expect(options.env.GIT_DIR).toBeUndefined();
    expect(options.env.GIT_INDEX_FILE).toBeUndefined();
    expect(options.env.GIT_WORK_TREE).toBeUndefined();
    expect(options.env.GIT_CEILING_DIRECTORIES).toBe(options.cwd);
  });
});

describe("start 入口接线（防自愈被移除/挪序）", () => {
  it("start 以 check-sdk-patch --fix 开头（先校验、失败补打、补打后复核）", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8"));
    expect(pkg.scripts.start.startsWith("node scripts/check-sdk-patch.mjs --fix &&")).toBe(true);
  });
});
