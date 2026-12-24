#!/usr/bin/env node
/** the execution runtime is durable, not a patched coding-agent. 版本与根 package.json 联动，面校验不变。 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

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
    let patchNames;
    try {
      patchNames = readdirSync(resolve(cwd, "patches")).filter((n) => n.endsWith(".patch"));
    } catch (err) {
      errors.push({ kind: "env", message: `[sdk-patch] patches/ 目录读取失败（${resolve(cwd, "patches")}）：${err.message}` });
      return errors;
    }
    for (const name of patchNames) {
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

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PACK_TIMEOUT_MS = 120_000;
const TAR_TIMEOUT_MS = 60_000;
const PATCH_TIMEOUT_MS = 120_000;

/**
 * 从 patch-package 文件名解析目标包名与精确版本。
 * 支持 `@scope+pkg+ver.patch`、`pkg+ver.patch` 及带序列号后缀的多补丁命名；
 * 包名段走严格白名单、版本段走严格 semver，任何越界/非法字符返回 null。
 */
export function packageSpecFromPatch(patchFileName) {
  if (typeof patchFileName !== "string" || !patchFileName.endsWith(".patch")) return null;
  const stem = patchFileName.slice(0, -".patch".length);
  const parts = stem.split("+");
  const versionIndex = parts.findIndex((part) => SEMVER_RE.test(part));
  if (versionIndex < 1 || versionIndex > 2) return null;
  const version = parts[versionIndex];
  const segs = parts.slice(0, versionIndex);
  if (segs.length > 2) return null;
  if (segs.some((seg) => seg === "." || seg === ".." || !/^[A-Za-z0-9._-]+$/.test(seg.replace(/^@/, "")))) return null;
  const scoped = segs[0].startsWith("@");
  if (scoped) {
    if (segs.length !== 2 || segs[0].length < 2 || segs[1].startsWith("@")) return null;
  } else if (segs.length !== 1) {
    return null;
  }
  return { name: segs.join("/"), version };
}

/** 包相对路径（兼容既有调用方）：仅返回包名，无法解析时返回 null。 */
export function packageNameFromPatch(patchFileName) {
  return packageSpecFromPatch(patchFileName)?.name ?? null;
}

function formatSpawnFailure(label, r) {
  if (r.error) return `${label} 启动/运行异常（${r.error.code ?? "error"}）：${r.error.message}`;
  if (r.signal) return `${label} 被信号 ${r.signal} 终止`;
  return `${label} 失败，退出码 ${r.status}`;
}

function tailText(text, max = 1500) {
  if (!text) return "";
  const t = String(text).trim();
  return t ? `\n${t.length > max ? "…" : ""}${t.slice(-max)}` : "";
}

/** 执行本地 patch-package --error-on-fail（cwd 决定 patches/ 与 node_modules 解析），限时防挂死。 */
function runPatchPackage(entry, cwd) {
  const r = spawnSync(process.execPath, [entry, "--error-on-fail"], { cwd, stdio: "inherit", timeout: PATCH_TIMEOUT_MS });
  if (r.error || r.signal) console.error(`[sdk-patch] ${formatSpawnFailure("patch-package", r)}`);
  return !r.error && !r.signal && r.status === 0;
}

/**
 * 破坏性替换前的真实文件系统边界与身份预检：
 * 不只看字符串前缀，还核验父目录与包目录的 realpath 都在真实 node_modules 内、包目录本身非 symlink、
 * 且已安装包 name/version 与补丁目标完全一致。任一不满足即抛错，调用方在零写入前拒绝继续。
 */
function assertSafeTargetDir(nmRealReal, spec) {
  const pkgDir = resolve(nmRealReal, ...spec.name.split("/"));
  if (!pkgDir.startsWith(nmRealReal + sep)) {
    throw new Error(`包路径越出 node_modules（${pkgDir}）`);
  }
  const lst = lstatSync(pkgDir);
  if (!lst.isDirectory() || lst.isSymbolicLink()) {
    throw new Error(`包路径不是普通目录或为符号链接（${pkgDir}）`);
  }
  const parentReal = realpathSync(dirname(pkgDir));
  if (parentReal !== nmRealReal && !parentReal.startsWith(nmRealReal + sep)) {
    throw new Error(`包父目录经符号链接重定向到 node_modules 之外（${parentReal}）`);
  }
  const pkgReal = realpathSync(pkgDir);
  if (!pkgReal.startsWith(nmRealReal + sep) || pkgReal !== join(parentReal, basename(pkgDir))) {
    throw new Error(`包真实路径异常（${pkgReal}）`);
  }
  const installed = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  if (installed.name !== spec.name || installed.version !== spec.version) {
    throw new Error(`已安装身份 ${installed.name}@${installed.version} 与补丁目标 ${spec.name}@${spec.version} 不一致`);
  }
  return pkgDir;
}

/** 解析 patches/ 下全部补丁文件的目标包与版本（同包多版本或不可解析时抛错，调用方捕获后零写入退出）。 */
function collectPatchSpecs(cwd) {
  const patchNames = readdirSync(resolve(cwd, "patches")).filter((n) => n.endsWith(".patch"));
  const specsByName = new Map();
  for (const name of patchNames) {
    const spec = packageSpecFromPatch(name);
    if (!spec) throw new Error(`补丁文件名无法安全解析包名与版本（${name}）`);
    const prev = specsByName.get(spec.name);
    if (prev && prev.version !== spec.version) throw new Error(`同一包出现多个补丁版本（${spec.name}）`);
    specsByName.set(spec.name, spec);
  }
  if (specsByName.size === 0) throw new Error("patches/ 下没有可恢复的补丁包");
  return { patchNames, specs: [...specsByName.values()] };
}

/** 读取分支或安装根 lockfile 中与补丁版本一致的 SRI integrity（版本分叉或缺条目时返回 null，不套用其他版本的哈希）。 */
function readLockfileIntegrity(cwd, nmReal, spec) {
  const lockPaths = [...new Set([join(cwd, "package-lock.json"), join(dirname(nmReal), "package-lock.json")])];
  for (const lockPath of lockPaths) {
    let lock;
    try {
      lock = JSON.parse(readFileSync(lockPath, "utf8"));
    } catch {
      continue;
    }
    const entry = lock?.packages?.[`node_modules/${spec.name}`] ?? lock?.dependencies?.[spec.name];
    if (!entry || typeof entry !== "object") continue;
    if (entry.version !== spec.version) return null;
    return typeof entry.integrity === "string" && entry.integrity.trim() ? entry.integrity.trim() : null;
  }
  return null;
}

/** 按 SRI 格式校验 tarball 实际字节哈希（优先 sha512，兼容 sha1），不支持或缺失算法视为不匹配。 */
function tarballMatchesIntegrity(tarballPath, integrity) {
  const tokens = integrity.split(/\s+/).filter(Boolean);
  const sha512 = tokens.filter((t) => t.startsWith("sha512-"));
  const sha1 = tokens.filter((t) => t.startsWith("sha1-"));
  const algo = sha512.length ? "sha512" : sha1.length ? "sha1" : null;
  if (!algo) return false;
  const digest = createHash(algo).update(readFileSync(tarballPath)).digest("base64");
  return (algo === "sha512" ? sha512 : sha1).some((t) => t.slice(algo.length + 1) === digest);
}

/**
 * 旧版补丁残留兜底（事务式暂存恢复，不跑项目级 npm install）：
 * 1) 解析并预检全部补丁目标目录的真实路径边界与包身份，预检不过则零写入退出；
 * 2) 在真实 node_modules 内的独立暂存目录（同文件系统，保证 rename 原子性）按补丁版本 `npm pack` 拉取干净包并解包；
 * 3) 在暂存目录内用当前分支 patches/ 副本跑 `patch-package --error-on-fail` 预打补丁——失败时原安装面完全未动；
 * 4) 预打成功后把旧包目录 rename 到同盘备份、新包目录 rename 就位，并做全量 checkSdkPatch 复核；
 *    任何一步失败都把原目录恢复回去，绝不留下「已删未装」的缺包状态。绝不触碰安装根 package.json / lockfile 或其他包。
 */
function restorePatchedPackagesStaged(cwd, nmReal, entry) {
  const patchesDir = resolve(cwd, "patches");
  let patchNames, specs;
  try {
    ({ patchNames, specs } = collectPatchSpecs(cwd));
  } catch (err) {
    console.error(`[sdk-patch] 解析补丁目标失败：${err.message}`);
    return false;
  }

  let nmRealReal;
  try {
    nmRealReal = realpathSync(nmReal);
  } catch (err) {
    console.error(`[sdk-patch] node_modules 真实路径解析失败：${err.message}`);
    return false;
  }

  const targets = [];
  for (const spec of specs) {
    try {
      targets.push({ spec, pkgDir: assertSafeTargetDir(nmRealReal, spec) });
    } catch (err) {
      console.error(`[sdk-patch] 安全边界预检未通过，拒绝替换（${spec.name}）：${err.message}`);
      return false;
    }
  }

  const stagingRoot = mkdtempSync(join(nmRealReal, ".sdk-patch-heal-"));
  const moved = [];
  let committed = false;
  let safeToCleanStaging = true;
  try {
    const stagingName = "sdk-patch-heal-staging";
    writeFileSync(join(stagingRoot, "package.json"), JSON.stringify({ name: stagingName, version: "1.0.0", private: true }));
    writeFileSync(join(stagingRoot, "package-lock.json"), JSON.stringify({
      name: stagingName,
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: stagingName, version: "1.0.0" } },
    }));
    const stagingPatches = join(stagingRoot, "patches");
    mkdirSync(stagingPatches, { recursive: true });
    for (const name of patchNames) copyFileSync(join(patchesDir, name), join(stagingPatches, name));

    const tarDir = join(stagingRoot, "tarballs");
    mkdirSync(tarDir, { recursive: true });
    for (const spec of specs) {
      const tgzBefore = new Set(readdirSync(tarDir).filter((f) => f.endsWith(".tgz")));
      const pack = spawnSync("npm", [
        "pack", `${spec.name}@${spec.version}`, "--json", "--ignore-scripts", "--no-audit", "--no-fund",
        "--prefer-offline", "--pack-destination", tarDir,
      ], { cwd: stagingRoot, encoding: "utf8", timeout: PACK_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
      if (pack.error || pack.signal || pack.status !== 0) {
        console.error(`[sdk-patch] ${formatSpawnFailure(`npm pack ${spec.name}@${spec.version}`, pack)}；未改动已安装目录。${tailText(pack.stderr)}`);
        return false;
      }
      let tarballFile = null;
      try {
        const parsed = JSON.parse(pack.stdout.trim());
        const item = Array.isArray(parsed) ? parsed[0] : parsed;
        if (item && typeof item.filename === "string") tarballFile = item.filename;
      } catch {
        tarballFile = null;
      }
      if (!tarballFile) {
        const added = readdirSync(tarDir).filter((f) => f.endsWith(".tgz") && !tgzBefore.has(f));
        if (added.length === 1) tarballFile = added[0];
      }
      const tarballPath = tarballFile ? resolve(tarDir, tarballFile) : "";
      if (!tarballPath || !tarballPath.startsWith(tarDir + sep) || !existsSync(tarballPath)) {
        console.error(`[sdk-patch] 未能确认 ${spec.name}@${spec.version} tarball 落盘路径，未改动已安装目录。`);
        return false;
      }

      const lockIntegrity = readLockfileIntegrity(cwd, nmReal, spec);
      if (lockIntegrity) {
        if (!tarballMatchesIntegrity(tarballPath, lockIntegrity)) {
          console.error(`[sdk-patch] ${spec.name}@${spec.version} tarball 与 lockfile integrity 不一致（疑似 registry 换料），未改动已安装目录。`);
          return false;
        }
      } else {
        console.error(`[sdk-patch] lockfile 无 ${spec.name}@${spec.version} 对应 integrity（缺条目或版本分叉），按补丁版本精确拉取。`);
      }

      const stagedPkgDir = join(stagingRoot, "node_modules", ...spec.name.split("/"));
      mkdirSync(stagedPkgDir, { recursive: true });
      const untar = spawnSync("tar", ["-xzf", tarballPath, "-C", stagedPkgDir, "--strip-components=1"], {
        encoding: "utf8", timeout: TAR_TIMEOUT_MS,
      });
      if (untar.error || untar.signal || untar.status !== 0) {
        console.error(`[sdk-patch] ${formatSpawnFailure("tar 解包干净包", untar)}；未改动已安装目录。${tailText(untar.stderr)}`);
        return false;
      }
      try {
        const unpacked = JSON.parse(readFileSync(join(stagedPkgDir, "package.json"), "utf8"));
        if (unpacked.name !== spec.name || unpacked.version !== spec.version) {
          console.error(`[sdk-patch] tarball 包身份不符（${unpacked.name}@${unpacked.version} ≠ ${spec.name}@${spec.version}），未改动已安装目录。`);
          return false;
        }
      } catch (err) {
        console.error(`[sdk-patch] 解包后的 package.json 不可读（${err.message}），未改动已安装目录。`);
        return false;
      }
    }

    console.error("[sdk-patch] 已在隔离暂存区还原干净包，正在用当前分支 patches/ 预打补丁…");
    const stagedPatch = spawnSync(process.execPath, [entry, "--error-on-fail"], {
      cwd: stagingRoot, stdio: "inherit", timeout: PATCH_TIMEOUT_MS,
    });
    if (stagedPatch.error || stagedPatch.signal || stagedPatch.status !== 0) {
      console.error(`[sdk-patch] ${formatSpawnFailure("patch-package（暂存区预打）", stagedPatch)}；原已安装目录保持不动。`);
      return false;
    }

    console.error("[sdk-patch] 暂存预打成功，替换目标包目录（原目录先备份，校验不过自动回滚）…");
    for (const { spec, pkgDir } of targets) {
      const stagedPkgDir = join(stagingRoot, "node_modules", ...spec.name.split("/"));
      const backupDir = join(stagingRoot, "backup", ...spec.name.split("/"));
      mkdirSync(dirname(backupDir), { recursive: true });
      renameSync(pkgDir, backupDir);
      moved.push({ pkgDir, backupDir });
      renameSync(stagedPkgDir, pkgDir);
    }
    if (checkSdkPatch(cwd).length !== 0) {
      console.error("[sdk-patch] 替换后完整校验仍未通过，回滚到替换前目录。");
      return false;
    }
    committed = true;
    return true;
  } catch (err) {
    console.error(`[sdk-patch] 暂存替换过程异常：${err.message}；回滚已替换目录。`);
    return false;
  } finally {
    if (!committed) {
      for (const { pkgDir, backupDir } of [...moved].reverse()) {
        try {
          if (existsSync(pkgDir)) rmSync(pkgDir, { recursive: true, force: true });
          renameSync(backupDir, pkgDir);
        } catch (err) {
          safeToCleanStaging = false;
          console.error(`[sdk-patch] 回滚恢复 ${pkgDir} 失败：${err.message}。原目录备份保留在 ${backupDir}，请手动恢复。`);
        }
      }
    }
    if (safeToCleanStaging) {
      try {
        rmSync(stagingRoot, { recursive: true, force: true });
      } catch (err) {
        console.error(`[sdk-patch] 清理暂存目录失败（${stagingRoot}）：${err.message}`);
      }
    }
  }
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
  const nmReal = nodeModulesRealPath(cwd);
  if (!nmReal) {
    console.error(`[sdk-patch] node_modules 缺失或不可解析（${resolve(cwd, "node_modules")}），拒绝自愈写入。`);
    return false;
  }

  // 第一级原地补打也先做与暂存替换一致的真实路径边界与身份预检，防经包目录 symlink 改写外部目录。
  try {
    const nmRealReal = realpathSync(nmReal);
    for (const spec of collectPatchSpecs(cwd).specs) assertSafeTargetDir(nmRealReal, spec);
  } catch (err) {
    console.error(`[sdk-patch] 原地补打前安全边界预检未通过，拒绝写入：${err.message}`);
    return false;
  }

  console.error("[sdk-patch] 校验未过，尝试 patch-package --error-on-fail 自动补打…");
  if (runPatchPackage(entry, cwd) && checkSdkPatch(cwd).length === 0) return true;

  return restorePatchedPackagesStaged(cwd, nmReal, entry);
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
    console.error("[sdk-patch] 修复：node scripts/check-sdk-patch.mjs --fix（自动补打或按分支补丁版本暂存恢复补丁包）；仍失败请检查上方 npm/patch-package 报错。");
    process.exit(1);
  }
  const pkg = JSON.parse(readFileSync(resolve(cwd, "node_modules/@earendil-works/pi-durable/package.json"), "utf8"));
  console.log(`[sdk-patch] durable public runtime verified for ${pkg.name}@${pkg.version}`);
}

if (process.argv[1]?.endsWith("check-sdk-patch.mjs")) main();
