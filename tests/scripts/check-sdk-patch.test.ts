/**
 * check-sdk-patch 的 git apply 路径语义回归（symlink worktree 假失败 / 链接布局假通过 /
 * TMPDIR 落入仓库子目录假通过）与自愈接线约束。
 *
 * 覆盖：真实目录前后行为不变；整目录 symlink 修复假失败；链接目标改名目录 +
 * 同名诱饵目录时仍核验真实加载副本；链接目标或沙盒位于 git 仓库内时不被
 * 「跳过条目却退出 0」骗过；版本不符与接口抽样缺失仍 fail-closed；
 * 自愈只针对补丁缺失（版本/安装面错误不写 node_modules）；patch-package
 * 走本地入口不经 npx；start 入口保持「先校验、失败再补打、补打后复核」接线。
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import * as sdkPatch from "../../scripts/check-sdk-patch.mjs";
import {
  checkSdkPatch,
  buildGitApplyCheck,
  shouldHeal,
  patchPackageEntry,
} from "../../scripts/check-sdk-patch.mjs";
const { healWithPatchPackage } = sdkPatch;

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

/** 以 blueprint 为模板建工作目录，node_modules 是指向 targetNmParent/node_modules 的 symlink。 */
function linkNodeModules(blueprint: string, targetNmParent: string) {
  const cwd = sandbox();
  for (const name of ["package.json", "patches"]) {
    symlinkSync(join(blueprint, name), join(cwd, name));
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

  it("版本不符 → version 类失败", () => {
    const cwd = sandbox();
    makeFixture(cwd, { version: "9.9.9" });
    const errors = checkSdkPatch(cwd);
    expect(errors.some((e) => e.kind === "version")).toBe(true);
  });

  it("接口抽样缺失（onSpawn 丢失，同版本）→ patch 类失败（可自愈，不是版本问题）", () => {
    const cwd = sandbox();
    makeFixture(cwd, { dropOnSpawn: true });
    const errors = checkSdkPatch(cwd);
    expect(errors.some((e) => e.kind === "patch")).toBe(true);
    expect(errors.some((e) => e.kind === "version")).toBe(false);
  });
});

describe("链接布局假通过防护", () => {
  it("链接目标不叫 node_modules、旁边放着已打标的诱饵目录 → 仍核验真实副本并报缺", () => {
    // 真实加载的 SDK 在 vendor-nm/（未打标）；同级的 node_modules/ 是已打标的诱饵。
    // 若实现以 dirname(realpath) 为 cwd 再拼 node_modules/ 前缀，会错验诱饵而假通过。
    const base = sandbox();
    const blueprint = sandbox();
    makeFixture(blueprint, { patched: false });
    spawnSync("cp", ["-R", join(blueprint, "node_modules"), join(base, "vendor-nm")]);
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

  it("沙盒 cwd 落在 git 仓库子目录（TMPDIR 被指向仓库内）→ 未打标仍报缺", () => {
    // 生产路径的沙盒建在 tmpdir 下；把沙盒显式放进仓库子目录，模拟 TMPDIR 被指向仓库的极端布局。
    const repoRoot = sandbox();
    spawnSync("git", ["init", "-q"], { cwd: repoRoot });
    const sandboxDir = join(repoRoot, "sub", "apply-sandbox");
    mkdirSync(sandboxDir, { recursive: true });
    const cwd = sandbox();
    makeFixture(cwd, { patched: false });
    expect(checkSdkPatch(cwd, sandboxDir).length).toBeGreaterThan(0);
    const patched = sandbox();
    makeFixture(patched, { patched: true });
    expect(checkSdkPatch(patched, sandboxDir)).toEqual([]);
  });
});

describe("buildGitApplyCheck 执行环境", () => {
  it("剥离 GIT_* 环境、向上发现封顶在沙盒父目录", () => {
    const { options } = buildGitApplyCheck("/tmp/x.patch", "/tmp/nm", "/tmp/sandbox-dir");
    expect(options.cwd).toBe("/tmp/sandbox-dir");
    expect(options.env.GIT_DIR).toBeUndefined();
    expect(options.env.GIT_INDEX_FILE).toBeUndefined();
    expect(options.env.GIT_WORK_TREE).toBeUndefined();
    expect(options.env.GIT_CEILING_DIRECTORIES).toBe(dirname("/tmp/sandbox-dir"));
  });
});

describe("自愈触发的成对回归（同版本缺补丁 vs 错误版本）", () => {
  it("同版本 + 整份补丁缺失（onSpawn 与 hunk 全缺）→ 全部 patch 类，允许补打", () => {
    const cwd = sandbox();
    makeFixture(cwd, { patched: false, dropOnSpawn: true });
    const errors = checkSdkPatch(cwd);
    expect(errors.length).toBeGreaterThan(0);
    expect(shouldHeal(errors)).toBe(true);
  });

  it("错误版本（含补丁缺失）→ 含 version 类，禁止补打", () => {
    const cwd = sandbox();
    makeFixture(cwd, { patched: false, dropOnSpawn: true, version: "9.9.9" });
    const errors = checkSdkPatch(cwd);
    expect(errors.some((e) => e.kind === "version")).toBe(true);
    expect(shouldHeal(errors)).toBe(false);
  });
});

describe("自愈约束", () => {
  it("shouldHeal：仅补丁缺失可自愈，版本/安装面错误不写 node_modules", () => {
    expect(shouldHeal([])).toBe(false);
    expect(shouldHeal([{ kind: "patch", message: "x" }])).toBe(true);
    expect(shouldHeal([{ kind: "version", message: "x" }])).toBe(false);
    expect(shouldHeal([{ kind: "install", message: "x" }])).toBe(false);
    expect(shouldHeal([{ kind: "env", message: "x" }])).toBe(false);
    expect(shouldHeal([
      { kind: "patch", message: "x" },
      { kind: "version", message: "y" },
    ])).toBe(false);
  });

  it("patchPackageEntry 走本地 node_modules 入口（不经 npx/注册表），缺失返回 null", () => {
    const cwd = sandbox();
    expect(patchPackageEntry(cwd)).toBeNull();
    mkdirSync(join(cwd, "node_modules/patch-package"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/patch-package/index.js"), "// stub\n");
    expect(patchPackageEntry(cwd)).toBe(join(cwd, "node_modules/patch-package/index.js"));
  });
});

describe("start 入口接线（防自愈被移除/挪序）", () => {
  it("start 以 check-sdk-patch --fix 开头（先校验、失败补打、补打后复核）", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8"));
    expect(pkg.scripts.start.startsWith("node scripts/check-sdk-patch.mjs --fix &&")).toBe(true);
  });
});

describe("patch 文件演进（旧版补丁残留）自愈——#2306", () => {
  it("packageNameFromPatch 解析 scoped/非 scoped 包名并拒绝越界与畸形文件名", () => {
    const parse = sdkPatch.packageNameFromPatch as ((name: string) => string | null) | undefined;
    expect(typeof parse).toBe("function");
    expect(parse!("@earendil-works+pi-durable+1.10.0.patch")).toBe("@earendil-works/pi-durable");
    expect(parse!("patch-package+8.0.1.patch")).toBe("patch-package");
    expect(parse!("../evil+1.0.0.patch")).toBeNull();
    expect(parse!("..+evil+1.0.0.patch")).toBeNull();
    expect(parse!("@scope+1.0.0.patch")).toBeNull();
    expect(parse!("bad name+1.0.0.patch")).toBeNull();
    expect(parse!("foo.patch")).toBeNull();
  });

  it("补丁失败文案不误诊 pnpm（区分未打补丁与旧版补丁残留）", () => {
    const cwd = sandbox();
    makeFixture(cwd, { patched: false });
    const errors = checkSdkPatch(cwd);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.kind === "patch")).toBe(true);
    expect(errors.some((e) => e.message.includes("pnpm"))).toBe(false);
  });

  it("build 脚本接 check-sdk-patch --fix（restart 走 npm run build 可自愈）", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8"));
    expect(pkg.scripts.build).toContain("check-sdk-patch.mjs --fix");
  });

  it("真实 npm + patch-package：symlink node_modules 下旧补丁残留经 --fix 自愈为新补丁，且不碰无关文件", { timeout: 90000 }, async () => {
    // 造本地 tgz 依赖（离线、非 file: 软链目录，保证 npm install 还原真实目录副本）。
    // 用 pi-durable 包名因 checkSdkPatch 的版本/接口面核对绑定该包。
    const installRoot = sandbox();
    const srcDir = join(installRoot, "vendor-src");
    mkdirSync(join(srcDir, "dist/tools"), { recursive: true });
    mkdirSync(join(srcDir, "dist/env"), { recursive: true });
    writeFileSync(join(srcDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-durable", version: "1.0.0" }));
    writeFileSync(join(srcDir, "dist/index.d.ts"), "export { Harness };\n");
    writeFileSync(join(srcDir, "dist/tools/index.d.ts"), "export declare function createCodingTools(): void;\n");
    writeFileSync(join(srcDir, "dist/env/index.d.ts"), "onSpawn?: (pid: number) => void\n");
    writeFileSync(join(srcDir, "dist/env/node.js"), "options?.onSpawn?.(child.pid)\n");
    writeFileSync(join(srcDir, "dist/env/data.js"), "line1\nline2\nline3\n");
    // 第二个无关依赖 keep-pkg：用于验证「只删补丁涉及的包，不碰其他包目录内容」
    const keepSrc = join(installRoot, "keep-src");
    mkdirSync(keepSrc, { recursive: true });
    writeFileSync(join(keepSrc, "package.json"), JSON.stringify({ name: "keep-pkg", version: "1.0.0", main: "index.js" }));
    writeFileSync(join(keepSrc, "index.js"), "keep-original\n");
    const keepPack = spawnSync("npm", ["pack", "--pack-destination", join(installRoot)], { cwd: keepSrc, encoding: "utf8" });
    expect(keepPack.status).toBe(0);
    const keepTarball = keepPack.stdout.trim().split("\n").pop()!;

    const pack = spawnSync("npm", ["pack", "--pack-destination", join(installRoot)], { cwd: srcDir, encoding: "utf8" });
    expect(pack.status).toBe(0);
    const tarball = pack.stdout.trim().split("\n").pop()!;
    // patch-package 也写进依赖（与生产 package.json 一致，防 npm install 清掉 extraneous 包）；
    // file: 目录形态为 symlink，保留其真实路径解析主仓现有依赖、不走网络拉传递依赖。
    const realPatchPkg = join(__dirname, "../../node_modules/patch-package");
    writeFileSync(join(installRoot, "package.json"), JSON.stringify({
      name: "install-root",
      version: "1.0.0",
      dependencies: {
        "@earendil-works/pi-durable": `file:./${tarball}`,
        "keep-pkg": `file:./${keepTarball}`,
        "patch-package": `file:${realPatchPkg}`,
      },
    }));
    const pre = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: installRoot, encoding: "utf8" });
    expect(pre.status).toBe(0);

    // 模拟主仓 node_modules 已带「旧版补丁」+ 无关哨兵文件
    const realPkgDir = join(installRoot, "node_modules/@earendil-works/pi-durable");
    writeFileSync(join(realPkgDir, "dist/env/data.js"), "line1\nline2-OLD-patch\nline3\n");
    writeFileSync(join(installRoot, "node_modules/keep-pkg/custom-marker.txt"), "untouched\n");

    // worktree：package.json 与 patches/ 为本分支版本（新补丁上下文 line2），node_modules 软链到 installRoot
    const cwd = sandbox();
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ dependencies: { "@earendil-works/pi-durable": "1.0.0" } }));
    symlinkSync(join(installRoot, "node_modules"), join(cwd, "node_modules"));
    mkdirSync(join(cwd, "patches"));
    writeFileSync(join(cwd, "patches/@earendil-works+pi-durable+1.0.0.patch"), `diff --git a/node_modules/@earendil-works/pi-durable/dist/env/data.js b/node_modules/@earendil-works/pi-durable/dist/env/data.js
--- a/node_modules/@earendil-works/pi-durable/dist/env/data.js
+++ b/node_modules/@earendil-works/pi-durable/dist/env/data.js
@@ -1,3 +1,3 @@
 line1
-line2
+line2-NEW-patch
 line3
`);

    const before = checkSdkPatch(cwd);
    expect(before.length).toBeGreaterThan(0);
    expect(shouldHeal(before)).toBe(true);

    expect(healWithPatchPackage(cwd)).toBe(true);
    expect(checkSdkPatch(cwd)).toEqual([]);
    expect(readFileSync(join(realPkgDir, "dist/env/data.js"), "utf8")).toBe("line1\nline2-NEW-patch\nline3\n");
    expect(readFileSync(join(installRoot, "node_modules/keep-pkg/custom-marker.txt"), "utf8")).toBe("untouched\n");
    expect(readFileSync(join(installRoot, "node_modules/keep-pkg/index.js"), "utf8")).toBe("keep-original\n");
  });
});
