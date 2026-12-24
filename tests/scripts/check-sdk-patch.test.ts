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
import { existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fork, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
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
const registryChildren: ChildProcess[] = [];
const envRestores: Array<() => void> = [];
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "sdkhf-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (registryChildren.length) registryChildren.pop()!.kill("SIGKILL");
  while (envRestores.length) envRestores.pop()!();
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
    const regEnv = await startPiDurableRegistry(["1.0.0"]);
    const hostRoot = sandbox();
    const nmDir = join(hostRoot, "node_modules");
    const realPkgDir = join(nmDir, "@earendil-works/pi-durable");
    writePiDurableTree(realPkgDir, "1.0.0");
    writeKeepPkg(nmDir);
    linkRealPatchPackage(nmDir);
    const hostPkgText = JSON.stringify({ name: "host", version: "1.0.0", dependencies: { "@earendil-works/pi-durable": "1.0.0" } });
    const hostLockText = JSON.stringify({ name: "host", version: "1.0.0", lockfileVersion: 3 });
    writeFileSync(join(hostRoot, "package.json"), hostPkgText);
    writeFileSync(join(hostRoot, "package-lock.json"), hostLockText);

    // 模拟主仓 node_modules 已带「旧版补丁」+ 无关哨兵文件
    writeFileSync(join(realPkgDir, "dist/env/data.js"), "line1\nline2-OLD-patch\nline3\n");
    writeFileSync(join(nmDir, "keep-pkg/custom-marker.txt"), "untouched\n");

    const cwd = makeStaleBranchCwd(nmDir);
    const before = checkSdkPatch(cwd);
    expect(before.length).toBeGreaterThan(0);
    expect(shouldHeal(before)).toBe(true);

    useRegistryEnv(regEnv.url, regEnv.cacheDir);
    expect(healWithPatchPackage(cwd)).toBe(true);
    expect(checkSdkPatch(cwd)).toEqual([]);
    expect(readFileSync(join(realPkgDir, "dist/env/data.js"), "utf8")).toBe("line1\nline2-NEW-patch\nline3\n");
    expect(readFileSync(join(nmDir, "keep-pkg/custom-marker.txt"), "utf8")).toBe("untouched\n");
    expect(readFileSync(join(nmDir, "keep-pkg/index.js"), "utf8")).toBe("keep-original\n");
    // 不触碰安装根 manifest / lockfile，暂存目录全部清理
    expect(readFileSync(join(hostRoot, "package.json"), "utf8")).toBe(hostPkgText);
    expect(readFileSync(join(hostRoot, "package-lock.json"), "utf8")).toBe(hostLockText);
    expect(readdirSync(nmDir).some((n) => n.startsWith(".sdk-patch-heal-"))).toBe(false);
  });

  it("scoped 中间目录为符号链接指向真实 node_modules 外部 → 兜底拒绝替换，外部目录原样保留", { timeout: 60000 }, async () => {
    const regEnv = await startPiDurableRegistry(["1.0.0"]);
    const base = sandbox();
    const outsideScope = join(base, "outside-scope");
    const outsidePkg = join(outsideScope, "pi-durable");
    writePiDurableTree(outsidePkg, "1.0.0");
    writeFileSync(join(outsidePkg, "dist/env/data.js"), "line1\nline2-OLD-patch\nline3\n");
    writeFileSync(join(outsidePkg, "outside-marker.txt"), "external-payload\n");

    const installRoot = sandbox();
    const nmDir = join(installRoot, "node_modules");
    mkdirSync(nmDir, { recursive: true });
    // scoped 父目录是 symlink，字符串前缀仍在 nmDir 下，但真实目标在 nmDir 之外
    symlinkSync(outsideScope, join(nmDir, "@earendil-works"));
    writeKeepPkg(nmDir);
    linkRealPatchPackage(nmDir);
    writeFileSync(join(installRoot, "package.json"), JSON.stringify({ name: "host", version: "1.0.0" }));

    const cwd = makeStaleBranchCwd(nmDir);
    expect(shouldHeal(checkSdkPatch(cwd))).toBe(true);

    useRegistryEnv(regEnv.url, regEnv.cacheDir);
    expect(healWithPatchPackage(cwd)).toBe(false);
    expect(readFileSync(join(outsidePkg, "outside-marker.txt"), "utf8")).toBe("external-payload\n");
    expect(readFileSync(join(outsidePkg, "dist/env/data.js"), "utf8")).toBe("line1\nline2-OLD-patch\nline3\n");
  });

  it("真实安装目录非标准命名且宿主清单版本分叉 → 按当前分支补丁版本恢复，宿主 manifest/lockfile 不变", { timeout: 90000 }, async () => {
    const regEnv = await startPiDurableRegistry(["1.0.0", "9.9.9"]);
    const hostRoot = sandbox();
    const nmDir = join(hostRoot, "vendor-nm");
    const realPkgDir = join(nmDir, "@earendil-works/pi-durable");
    writePiDurableTree(realPkgDir, "1.0.0");
    writeFileSync(join(realPkgDir, "dist/env/data.js"), "line1\nline2-OLD-patch\nline3\n");
    writeKeepPkg(nmDir);
    linkRealPatchPackage(nmDir);
    // 宿主根目录声明的是 9.9.9，而发起分支与补丁文件名要求 1.0.0
    const hostPkgText = JSON.stringify({ name: "host", version: "1.0.0", dependencies: { "@earendil-works/pi-durable": "9.9.9" } });
    const hostLockText = '{"name":"host","lockfileVersion":3,"sentinel":"must-not-change"}';
    writeFileSync(join(hostRoot, "package.json"), hostPkgText);
    writeFileSync(join(hostRoot, "package-lock.json"), hostLockText);

    const cwd = makeStaleBranchCwd(nmDir);
    useRegistryEnv(regEnv.url, regEnv.cacheDir);

    expect(healWithPatchPackage(cwd)).toBe(true);
    expect(checkSdkPatch(cwd)).toEqual([]);
    expect(readFileSync(join(realPkgDir, "dist/env/data.js"), "utf8")).toBe("line1\nline2-NEW-patch\nline3\n");
    expect(JSON.parse(readFileSync(join(realPkgDir, "package.json"), "utf8")).version).toBe("1.0.0");
    expect(readFileSync(join(hostRoot, "package.json"), "utf8")).toBe(hostPkgText);
    expect(readFileSync(join(hostRoot, "package-lock.json"), "utf8")).toBe(hostLockText);
    expect(readFileSync(join(nmDir, "keep-pkg/index.js"), "utf8")).toBe("keep-original\n");
    expect(readdirSync(nmDir).some((n) => n.startsWith(".sdk-patch-heal-"))).toBe(false);
  });

  it("registry 拉取干净包失败 → 原旧补丁目录完整保留不变成缺包，registry 恢复后再次 --fix 自愈成功", { timeout: 90000 }, async () => {
    const regEnv = await startPiDurableRegistry(["1.0.0"]);
    const hostRoot = sandbox();
    const nmDir = join(hostRoot, "node_modules");
    const realPkgDir = join(nmDir, "@earendil-works/pi-durable");
    writePiDurableTree(realPkgDir, "1.0.0");
    writeFileSync(join(realPkgDir, "dist/env/data.js"), "line1\nline2-OLD-patch\nline3\n");
    writeFileSync(join(realPkgDir, "old-install-marker.txt"), "pre-existing-install\n");
    writeKeepPkg(nmDir);
    linkRealPatchPackage(nmDir);
    writeFileSync(join(hostRoot, "package.json"), JSON.stringify({ name: "host", version: "1.0.0", dependencies: { "@earendil-works/pi-durable": "1.0.0" } }));

    const cwd = makeStaleBranchCwd(nmDir);
    useRegistryEnv(regEnv.url, regEnv.cacheDir);

    // registry 故障期间：原包目录不能被删丢，也不能从 patch 类退化成 install 缺包类
    regEnv.setMode("down");
    expect(healWithPatchPackage(cwd)).toBe(false);
    expect(existsSync(join(realPkgDir, "package.json"))).toBe(true);
    expect(readFileSync(join(realPkgDir, "old-install-marker.txt"), "utf8")).toBe("pre-existing-install\n");
    expect(readFileSync(join(realPkgDir, "dist/env/data.js"), "utf8")).toBe("line1\nline2-OLD-patch\nline3\n");
    const afterFail = checkSdkPatch(cwd);
    expect(afterFail.length).toBeGreaterThan(0);
    expect(afterFail.every((e) => e.kind === "patch")).toBe(true);
    expect(shouldHeal(afterFail)).toBe(true);

    // registry 恢复后无需人工干预即可再次自愈
    regEnv.setMode("ok");
    expect(healWithPatchPackage(cwd)).toBe(true);
    expect(checkSdkPatch(cwd)).toEqual([]);
    expect(readFileSync(join(realPkgDir, "dist/env/data.js"), "utf8")).toBe("line1\nline2-NEW-patch\nline3\n");
  });

  it("patches/ 目录缺失 → checkSdkPatch 返回结构化 env 错误而不抛异常，禁止触发自愈", () => {
    const cwd = sandbox();
    makeFixture(cwd);
    rmSync(join(cwd, "patches"), { recursive: true, force: true });
    expect(() => checkSdkPatch(cwd)).not.toThrow();
    const errors = checkSdkPatch(cwd);
    expect(errors.some((e) => e.kind === "env" && e.message.includes("patches/"))).toBe(true);
    expect(shouldHeal(errors)).toBe(false);
  });

  it("直接补打主路径：包目录是指向外部干净包的 symlink 时先预检拒绝，不穿透 symlink 改写外部文件", { timeout: 60000 }, () => {
    const base = sandbox();
    const outsidePkg = join(base, "outside-clean-pkg");
    writePiDurableTree(outsidePkg, "1.0.0");

    const installRoot = sandbox();
    const nmDir = join(installRoot, "node_modules");
    mkdirSync(join(nmDir, "@earendil-works"), { recursive: true });
    symlinkSync(outsidePkg, join(nmDir, "@earendil-works/pi-durable"));
    writeKeepPkg(nmDir);
    linkRealPatchPackage(nmDir);

    const cwd = makeStaleBranchCwd(nmDir);
    expect(shouldHeal(checkSdkPatch(cwd))).toBe(true);
    expect(healWithPatchPackage(cwd)).toBe(false);
    expect(readFileSync(join(outsidePkg, "dist/env/data.js"), "utf8")).toBe("line1\nline2\nline3\n");
  });

  it("暂存取包 integrity 校验：lockfile 锁定版本一致但哈希不符时拒绝替换；哈希匹配时正常恢复", { timeout: 90000 }, async () => {
    const regEnv = await startPiDurableRegistry(["1.0.0"]);
    const hostRoot = sandbox();
    const nmDir = join(hostRoot, "node_modules");
    const realPkgDir = join(nmDir, "@earendil-works/pi-durable");
    writePiDurableTree(realPkgDir, "1.0.0");
    writeFileSync(join(realPkgDir, "dist/env/data.js"), "line1\nline2-OLD-patch\nline3\n");
    writeKeepPkg(nmDir);
    linkRealPatchPackage(nmDir);
    writeFileSync(join(hostRoot, "package.json"), JSON.stringify({ name: "host", version: "1.0.0", dependencies: { "@earendil-works/pi-durable": "1.0.0" } }));

    const lockPath = join(hostRoot, "package-lock.json");
    const writeLock = (integrity: string) => writeFileSync(lockPath, JSON.stringify({
      name: "host", version: "1.0.0", lockfileVersion: 3,
      packages: {
        "node_modules/@earendil-works/pi-durable": {
          version: "1.0.0", resolved: `${regEnv.url}/pi-durable-1.0.0.tgz`, integrity,
        },
      },
    }));
    const wrongIntegrity = "sha512-" + createHash("sha512").update("tampered-or-other-tarball").digest("base64");
    writeLock(wrongIntegrity);

    const cwd = makeStaleBranchCwd(nmDir);
    useRegistryEnv(regEnv.url, regEnv.cacheDir);

    expect(healWithPatchPackage(cwd)).toBe(false);
    expect(readFileSync(join(realPkgDir, "dist/env/data.js"), "utf8")).toBe("line1\nline2-OLD-patch\nline3\n");
    expect(readdirSync(nmDir).some((n) => n.startsWith(".sdk-patch-heal-"))).toBe(false);

    writeLock(regEnv.integrityFor("1.0.0"));
    expect(healWithPatchPackage(cwd)).toBe(true);
    expect(checkSdkPatch(cwd)).toEqual([]);
    expect(readFileSync(join(realPkgDir, "dist/env/data.js"), "utf8")).toBe("line1\nline2-NEW-patch\nline3\n");
    expect(readdirSync(nmDir).some((n) => n.startsWith(".sdk-patch-heal-"))).toBe(false);
  });

  it("packageSpecFromPatch 同时解析包名与严格语义化版本，拒绝非版本号与畸形段", () => {
    const parse = sdkPatch.packageSpecFromPatch as ((name: string) => { name: string; version: string } | null) | undefined;
    expect(typeof parse).toBe("function");
    expect(parse!("@earendil-works+pi-durable+1.10.0.patch")).toEqual({ name: "@earendil-works/pi-durable", version: "1.10.0" });
    expect(parse!("patch-package+8.0.1.patch")).toEqual({ name: "patch-package", version: "8.0.1" });
    expect(parse!("foo+not-a-version.patch")).toBeNull();
    expect(parse!("foo+1.0.patch")).toBeNull();
    expect(parse!("foo++1.0.0.patch")).toBeNull();
    expect(parse!("foo+..+1.0.0.patch")).toBeNull();
  });
});

const NEW_PATCH = `diff --git a/node_modules/@earendil-works/pi-durable/dist/env/data.js b/node_modules/@earendil-works/pi-durable/dist/env/data.js
--- a/node_modules/@earendil-works/pi-durable/dist/env/data.js
+++ b/node_modules/@earendil-works/pi-durable/dist/env/data.js
@@ -1,3 +1,3 @@
 line1
-line2
+line2-NEW-patch
 line3
`;

const REGISTRY_SERVER_MJS = `
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const packages = JSON.parse(process.env.REG_PACKAGES);
const stateFile = process.env.REG_STATE_FILE;
const cache = new Map();
function getTgz(p) {
  if (!cache.has(p.tarballPath)) {
    const buf = readFileSync(p.tarballPath);
    cache.set(p.tarballPath, {
      buf,
      shasum: createHash("sha1").update(buf).digest("hex"),
      integrity: "sha512-" + createHash("sha512").update(buf).digest("base64"),
    });
  }
  return cache.get(p.tarballPath);
}
const server = createServer((req, res) => {
  const mode = readFileSync(stateFile, "utf8").trim();
  const u = decodeURIComponent(req.url.split("?")[0]).replace(/^\\//, "");
  if (mode !== "ok") {
    // 返回 404 让 npm 立即失败重试少，快速验证「拉包失败时现场不被破坏」
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "simulated registry package unavailable" }));
    return;
  }
  const versionsFor = {};
  for (const p of packages) {
    if (p.name !== u) continue;
    const t = getTgz(p);
    versionsFor[p.version] = {
      name: p.name,
      version: p.version,
      dist: { tarball: "http://127.0.0.1:" + server.address().port + "/" + p.tarballName, shasum: t.shasum, integrity: t.integrity },
    };
  }
  if (Object.keys(versionsFor).length > 0) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: u, "dist-tags": { latest: Object.keys(versionsFor)[0] }, versions: versionsFor }));
    return;
  }
  const hit = packages.find((p) => p.tarballName === u);
  if (hit) {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(getTgz(hit).buf);
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});
server.listen(0, "127.0.0.1", () => process.send(server.address().port));
`;

function writePiDurableTree(dir: string, version: string) {
  mkdirSync(join(dir, "dist/tools"), { recursive: true });
  mkdirSync(join(dir, "dist/env"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-durable", version }));
  writeFileSync(join(dir, "dist/index.d.ts"), "export { Harness };\n");
  writeFileSync(join(dir, "dist/tools/index.d.ts"), "export declare function createCodingTools(): void;\n");
  writeFileSync(join(dir, "dist/env/index.d.ts"), "onSpawn?: (pid: number) => void\n");
  writeFileSync(join(dir, "dist/env/node.js"), "options?.onSpawn?.(child.pid)\n");
  writeFileSync(join(dir, "dist/env/data.js"), "line1\nline2\nline3\n");
}

function packPiDurableTarball(baseDir: string, version: string) {
  const srcDir = join(baseDir, `src-${version}`);
  writePiDurableTree(srcDir, version);
  const pack = spawnSync("npm", ["pack", "--pack-destination", baseDir], { cwd: srcDir, encoding: "utf8", timeout: 60000 });
  if (pack.status !== 0) throw new Error(`fixture npm pack failed: ${pack.stderr}`);
  const tarballName = pack.stdout.trim().split("\n").pop()!;
  return { name: "@earendil-works/pi-durable", version, tarballPath: join(baseDir, tarballName), tarballName };
}

/** 起独立子进程 mock npm registry（spawnSync 会阻塞测试进程事件循环，不能同进程起 http server）。 */
async function startPiDurableRegistry(versions: string[]) {
  const dir = sandbox();
  const packages = versions.map((v) => packPiDurableTarball(dir, v));
  const serverPath = join(dir, "registry-server.mjs");
  const stateFile = join(dir, "mode.txt");
  writeFileSync(serverPath, REGISTRY_SERVER_MJS);
  writeFileSync(stateFile, "ok");
  const child = fork(serverPath, {
    execArgv: [],
    env: { ...process.env, REG_PACKAGES: JSON.stringify(packages), REG_STATE_FILE: stateFile },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  registryChildren.push(child);
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mock registry startup timeout")), 10000);
    child.once("message", (m) => { clearTimeout(timer); resolve(m as number); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`mock registry exited early: ${code}`)); });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    cacheDir: join(dir, "npm-cache"),
    setMode: (mode: string) => writeFileSync(stateFile, mode),
    integrityFor: (version: string) => {
      const pkg = packages.find((p) => p.version === version)!;
      return "sha512-" + createHash("sha512").update(readFileSync(pkg.tarballPath)).digest("base64");
    },
  };
}

function useRegistryEnv(registryUrl: string, cacheDir: string) {
  for (const key of ["npm_config_registry", "npm_config_cache", "NO_PROXY", "no_proxy"]) {
    const prev = process.env[key];
    envRestores.push(() => {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    });
  }
  process.env.npm_config_registry = registryUrl;
  process.env.npm_config_cache = cacheDir;
  process.env.NO_PROXY = "127.0.0.1,localhost";
  process.env.no_proxy = "127.0.0.1,localhost";
}

function writeKeepPkg(nmDir: string) {
  const keepDir = join(nmDir, "keep-pkg");
  mkdirSync(keepDir, { recursive: true });
  writeFileSync(join(keepDir, "package.json"), JSON.stringify({ name: "keep-pkg", version: "1.0.0", main: "index.js" }));
  writeFileSync(join(keepDir, "index.js"), "keep-original\n");
}

function linkRealPatchPackage(nmDir: string) {
  symlinkSync(join(__dirname, "../../node_modules/patch-package"), join(nmDir, "patch-package"));
}

/** worktree：package.json 与 patches/ 为本分支版本（新补丁），node_modules 软链到目标真实安装目录。 */
function makeStaleBranchCwd(nmTarget: string) {
  const cwd = sandbox();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ dependencies: { "@earendil-works/pi-durable": "1.0.0" } }));
  symlinkSync(nmTarget, join(cwd, "node_modules"));
  mkdirSync(join(cwd, "patches"));
  writeFileSync(join(cwd, "patches/@earendil-works+pi-durable+1.0.0.patch"), NEW_PATCH);
  return cwd;
}
