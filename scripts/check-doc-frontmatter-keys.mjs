#!/usr/bin/env node
/**
 * check-doc-frontmatter-keys —— 交付产物字段面检查：按目标仓书面规则校验文档 frontmatter 的可见性契约。
 *
 * 判据一句话：提交到目标仓的文档，其 frontmatter 点路径必须逐条落在目标仓书面规则
 * 允许的字段集内（允许集由人从采用条款抽出，本脚本不做语义判断——半机械）。
 *
 * 契约要点：
 * - 允许集按路径 glob 分作用域：[{glob, allowed:[点路径]}]，最具体匹配优先；
 *   无匹配 → 该文件属于「规则未要求的产物」→ FAIL。
 * - 同路径语义作用域无法表达时 fail-closed：两个并列最具体 glob 命中同一文件
 *   （如想靠 doc_type 区分两套字段）→ 不取并集也不取交集，标「无法判定」FAIL。
 * - 点路径模型：YAML 展开为点路径（intent.problem）；允许父路径即授权全部子路径。
 * - YAML 边界：只认首块 frontmatter（^---$ 到下一 ^---$）；正文 --- 不作分隔；
 *   多 YAML 文档只解析首文档；无 frontmatter 的 md 跳过内容面；解析失败 → FAIL。
 * - 候选集 = 区间内每个提交 --name-status 触及的 .md + 工作区未提交改动；
 *   未触及的原生文档不扫；零候选 → vacuous pass。
 * - 口径：A 全量；M 查所有 + 行（同键改值也判，未出现在 + 行的既有字段不判）；
 *   operation 作用域只接受精确 Markdown 路径、空字段集与指定 Git D/M；
 *   D 只做路径面；R 按新路径选允许集（纯 rename 只做路径面，rename+内容改按 M，
 *   跨作用域 rename 按 A）。
 *
 * 用法：
 *   node scripts/check-doc-frontmatter-keys.mjs --allowed <json> --git-range <base>..HEAD [--cwd <repo>]
 * 退出码：0 通过（含 vacuous pass）；1 越界/无法判定；2 用法或配置错误。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadAll } from "js-yaml";

// ---------- 纯函数（单测直接 import） ----------

/** 提取首块 frontmatter 的 YAML 文本；无 frontmatter 返回 null。
 *  只认文件开头的 ^---$ 到下一 ^---$；正文中的 --- 不作分隔。 */
export function extractFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") return lines.slice(1, i).join("\n");
  }
  return null; // 起始 --- 无闭合：按无 frontmatter 处理由调用方决定（此处返回 null）
}

/** 解析 frontmatter YAML 为对象。多文档只取首文档。解析失败抛错（调用方转 FAIL）。 */
export function parseFrontmatter(text) {
  const raw = extractFrontmatter(text);
  if (raw === null) return null;
  const docs = [];
  loadAll(raw, (d) => docs.push(d));
  const first = docs[0];
  if (first === null || first === undefined) return {};
  if (typeof first !== "object" || Array.isArray(first)) {
    throw new Error("frontmatter 不是键值对象");
  }
  return first;
}

/** 对象递归展开为点路径 → 值（JSON 串）映射。数组与标量为叶子（不下降数组）。
 *  空对象也算该路径本身存在（叶子）——否则 `hacker: {}` 展开为零路径静默绕过检查。 */
export function expandDotPaths(obj, prefix = "", out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      if (Object.keys(v).length === 0) {
        out.set(p, "{}");
      } else {
        expandDotPaths(v, p, out);
      }
    } else {
      out.set(p, JSON.stringify(v));
    }
  }
  return out;
}

/** glob → RegExp。** 跨段，* 段内，? 单字符。全匹配。 */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/** 具体度评分：段数优先，其次非通配字符数（越大越具体）。 */
function specificity(glob) {
  const segments = glob.split("/").length;
  const literals = glob.replace(/[*?]/g, "").length;
  return segments * 10000 + literals;
}

/** 按路径选允许集。
 *  返回 { status:"ok", entry } / { status:"no-match" } / { status:"ambiguous", entries }。
 *  并列最具体且允许集不同 → ambiguous（fail-closed，不取并集也不取交集）。 */
export function selectAllowed(filePath, scopes) {
  const matched = scopes.filter((s) => s.regex.test(filePath));
  if (matched.length === 0) return { status: "no-match" };
  const best = Math.max(...matched.map((s) => s.score));
  const top = matched.filter((s) => s.score === best);
  const key = (s) => JSON.stringify([s.operation, [...s.allowed].sort()]);
  const distinct = new Set(top.map(key));
  if (top.length > 1 && distinct.size > 1) return { status: "ambiguous", entries: top };
  return { status: "ok", entry: top[0] };
}

/** 点路径是否被允许集授权（父路径授权全部子路径）。 */
export function isAllowed(dotPath, allowedSet) {
  let p = dotPath;
  for (;;) {
    if (allowedSet.has(p)) return true;
    const idx = p.lastIndexOf(".");
    if (idx < 0) return false;
    p = p.slice(0, idx);
  }
}

/** 越界路径列表。 */
export function offendingPaths(dotPaths, allowedSet) {
  return [...dotPaths].filter((p) => !isAllowed(p, allowedSet));
}

/** M 口径的「触及路径」：post 中新增或值变化的路径（= diff + 行的键路径）。
 *  未出现在 post 的既有字段不判。 */
export function touchedDotPaths(preMap, postMap) {
  const out = [];
  for (const [p, v] of postMap) {
    if (!preMap.has(p) || preMap.get(p) !== v) out.push(p);
  }
  return out;
}

// ---------- git 侧（注入 exec 便于测试） ----------

const defaultExec = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function tryGit(exec, cwd, args) {
  try {
    return exec(cwd, args);
  } catch {
    return null;
  }
}

/** 解析 --name-status 输出为 [{status, path, oldPath?, score?}]（只保留 .md）。 */
export function parseNameStatus(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const st = parts[0];
    if (st.startsWith("R")) {
      const [oldPath, newPath] = [parts[1], parts[2]];
      if (newPath?.endsWith(".md") || oldPath?.endsWith(".md")) {
        out.push({ status: "R", score: parseInt(st.slice(1), 10), oldPath, path: newPath });
      }
    } else if (["A", "M", "D", "T"].includes(st)) {
      if (parts[1]?.endsWith(".md")) out.push({ status: st, path: parts[1] });
    }
  }
  return out;
}

function frontmatterPathsOf(content) {
  // 返回 { map } / { skip: true }（无 frontmatter）；解析失败抛错（调用方转 FAIL）
  const raw = extractFrontmatter(content);
  if (raw === null) {
    if (content.split(/\r?\n/)[0] === "---") throw new Error("frontmatter 起始 --- 无闭合");
    return { skip: true };
  }
  const obj = parseFrontmatter(content); // 可能抛错
  return { map: expandDotPaths(obj) };
}

/**
 * 对单个候选文件做内容/路径判定。
 * @param entry {status,path,oldPath?,score?}
 * @param scopes 编译后的允许集
 * @param getContent(ref, filePath) → string | null（null=读不到）
 * @param preRef / postRef 取内容用的引用（commit sha 或 "WORKTREE"）
 * @returns 违规数组（空 = 通过），每项 { reason, detail }
 */
export function checkEntry(entry, scopes, getContent, preRef, postRef) {
  const violations = [];
  const scopeOf = (p) => selectAllowed(p, scopes);
  const pathSide = (p) => {
    const s = scopeOf(p);
    if (s.status === "no-match") {
      violations.push({ reason: "path-no-match", detail: `${p} 无匹配 glob——规则未要求的产物` });
      return null;
    }
    if (s.status === "ambiguous") {
      violations.push({
        reason: "scope-ambiguous",
        detail: `${p} 命中并列最具体 glob（${s.entries.map((e) => e.glob).join(" | ")}）——语义作用域无法表达，标「无法判定」转异体审`,
      });
      return null;
    }
    return s.entry;
  };

  const paths = entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];
  let constrained = false;
  for (const p of paths) {
    if (!scopes.some((scope) => scope.operation && scope.glob === p)) continue;
    constrained = true;
    const scope = pathSide(p);
    if (!scope) continue;
    if (scope.glob !== p || !scope.operation) {
      violations.push({ reason: "scope-ambiguous", detail: `${p} 的精确动作规则被其他作用域遮蔽` });
      continue;
    }
    if (entry.status !== scope.operation) {
      violations.push({ reason: "operation-not-allowed", detail: `${p} 只允许 Git ${scope.operation}，实际状态 ${entry.status}` });
    } else if (scope.operation === "M") {
      const { oldMode, newMode } = entry;
      if (oldMode !== newMode || (oldMode !== "100644" && oldMode !== "100755")) {
        violations.push({ reason: "mode-not-allowed", detail: `${p} 只允许普通文件且 Git 模式不变，实际 ${oldMode ?? "未知"} → ${newMode ?? "未知"}` });
        continue;
      }
      const content = getContent(postRef, p);
      if (content === null) {
        violations.push({ reason: "read-failed", detail: `${p} @${postRef} 读取失败` });
      } else if (content.split(/\r?\n/, 1)[0] === "---") {
        violations.push({ reason: "frontmatter-not-allowed", detail: `${p} 只允许正文，不接受 frontmatter` });
      }
    }
  }
  if (constrained) return violations;

  const fullCheck = (p, ref) => {
    const scope = pathSide(p);
    if (!scope) return;
    const content = getContent(ref, p);
    if (content === null) {
      violations.push({ reason: "read-failed", detail: `${p} @${ref} 读取失败` });
      return;
    }
    let fm;
    try {
      fm = frontmatterPathsOf(content);
    } catch (e) {
      violations.push({ reason: "parse-failed", detail: `${p} frontmatter 解析失败（fail-closed）：${e.message}` });
      return;
    }
    if (fm.skip) return; // 无 frontmatter 的 md 跳过内容面
    const bad = offendingPaths([...fm.map.keys()], scope.allowed);
    if (bad.length > 0) {
      violations.push({ reason: "keys-out-of-allowed", detail: `${p} 越界字段：${bad.join(", ")}` });
    }
  };

  const modifyCheck = (preP, postP, preR, postR) => {
    const scope = pathSide(postP);
    if (!scope) return;
    const post = getContent(postR, postP);
    if (post === null) {
      violations.push({ reason: "read-failed", detail: `${postP} @${postR} 读取失败` });
      return;
    }
    const pre = preP ? getContent(preR, preP) : null;
    let postFm;
    try {
      postFm = frontmatterPathsOf(post);
    } catch (e) {
      violations.push({ reason: "parse-failed", detail: `${postP} frontmatter 解析失败（fail-closed）：${e.message}` });
      return;
    }
    if (postFm.skip) return;
    let preMap = new Map();
    if (pre !== null) {
      try {
        const preFm = frontmatterPathsOf(pre);
        if (!preFm.skip) preMap = preFm.map;
      } catch {
        preMap = new Map(); // 旧版解析失败：全部 post 路径视为触及（更严方向）
      }
    }
    const touched = touchedDotPaths(preMap, postFm.map);
    const bad = offendingPaths(touched, scope.allowed);
    if (bad.length > 0) {
      violations.push({ reason: "keys-out-of-allowed", detail: `${postP} 本次新增/改值字段越界：${bad.join(", ")}` });
    }
  };

  if (entry.status === "A") {
    fullCheck(entry.path, postRef);
  } else if (entry.status === "M") {
    modifyCheck(entry.path, entry.path, preRef, postRef);
  } else if (entry.status === "D") {
    pathSide(entry.path); // D 只做路径面
  } else if (entry.status === "R") {
    const oldScope = scopeOf(entry.oldPath);
    const newScope = scopeOf(entry.path);
    const crossScope =
      oldScope.status !== newScope.status ||
      (oldScope.status === "ok" && newScope.status === "ok" && oldScope.entry !== newScope.entry);
    if (crossScope) {
      fullCheck(entry.path, postRef); // 跨作用域 rename 按 A：既有字段也须在允许集内
    } else if (entry.score === 100) {
      pathSide(entry.path); // 纯 rename 只做路径面
    } else {
      modifyCheck(entry.oldPath, entry.path, preRef, postRef); // rename+内容改按 M
    }
  }
  return violations;
}

/** 编译允许集配置。 */
export function compileScopes(json) {
  if (!Array.isArray(json) || json.length === 0) {
    throw new Error("allowed 配置必须是非空数组 [{glob, allowed:[...]}]");
  }
  return json.map((s) => {
    if (!s.glob || !Array.isArray(s.allowed)) throw new Error("每项需 {glob, allowed[]}");
    if (Object.keys(s).some((key) => !["glob", "allowed", "operation"].includes(key))) {
      throw new Error("未知的字段面作用域配置键");
    }
    if (s.operation !== undefined && (!["D", "M"].includes(s.operation) ||
        typeof s.glob !== "string" || !/^(?:[\w.-]+\/)*[\w.-]+\.md$/.test(s.glob) ||
        s.glob.split("/").some((part) => part === "." || part === "..") || s.allowed.length !== 0)) {
      throw new Error("operation 只接受 D/M、字面 Markdown 路径和空 allowed");
    }
    return {
      glob: s.glob,
      operation: s.operation,
      allowed: new Set(s.allowed),
      regex: globToRegExp(s.glob),
      score: specificity(s.glob),
    };
  });
}

/** Full-tree, NUL-separated input keeps both paths of Git-detected renames intact.
 * Only constrained paths use it; legacy Markdown scopes retain the pathspec view. */
function parseConstrainedRaw(text, paths) {
  const fields = text.split("\0");
  if (fields.pop() !== "") throw new Error("缺少 Git raw diff NUL 终止符");
  const entries = [];
  for (let i = 0; i < fields.length;) {
    const header = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])[0-9]*$/.exec(fields[i++]);
    if (!header) throw new Error("Git raw diff 记录格式无效");
    const [, oldMode, newMode, status] = header;
    const paired = status === "R" || status === "C";
    const first = fields[i++];
    const second = paired ? fields[i++] : undefined;
    if (!first || (paired && !second)) throw new Error("Git raw diff 路径缺失");
    if (paths.has(first) || (paired && paths.has(second))) {
      entries.push({ status, oldMode, newMode, path: paired ? second : first, ...(paired ? { oldPath: first } : {}) });
    }
  }
  return entries;
}

/** 主流程：range 内逐提交 + 工作区。返回 { ok, violations, candidates, vacuous }。
 *  fail-closed：cwd 非 git 仓库 / range 无效 / git 命令失败 → 记 git-failed 违规（ok=false），
 *  绝不折成空候选；vacuous 只剩「命令全部成功且确实无触及」一种。 */
export function run({ cwd, scopes, range, exec = defaultExec }) {
  const violations = [];
  let candidates = 0;

  if (tryGit(exec, cwd, ["rev-parse", "--git-dir"]) === null) {
    violations.push({ where: "-", reason: "git-failed", detail: `${cwd} 不是 git 仓库——检查未能执行` });
    return { ok: false, violations, candidates, vacuous: false };
  }

  let shas = [];
  if (range) {
    const revList = tryGit(exec, cwd, ["rev-list", "--reverse", range]);
    if (revList === null) {
      violations.push({ where: "-", reason: "git-failed", detail: `git rev-list ${range} 失败（range 无效或不可读）——检查未能执行` });
      return { ok: false, violations, candidates, vacuous: false };
    }
    shas = revList.split("\n").map((s) => s.trim()).filter(Boolean);
  }

  const constrained = new Set(scopes.filter((s) => s.operation).map((s) => s.glob));
  const usesConstrainedPath = (entry) => constrained.has(entry.path) || constrained.has(entry.oldPath);
  const scopedEntries = (legacy, args, where) => {
    const entries = parseNameStatus(legacy).filter((entry) => !usesConstrainedPath(entry));
    if (constrained.size === 0) return entries;
    const full = tryGit(exec, cwd, args);
    try {
      if (full === null) throw new Error("Git 完整差异读取失败");
      return entries.concat(parseConstrainedRaw(full, constrained));
    } catch (e) {
      violations.push({ where, reason: "git-failed", detail: e.message });
      return entries;
    }
  };

  for (const sha of shas) {
    // merge commit 的 git show --name-status 输出 combined-diff 双字母状态（RA/MM），
    // parseNameStatus 按标准格式解析会崩（path-no-match: undefined）且 MM 被静默丢弃——
    // merge commit 改用 vs 第一父的 diff-tree（标准单字母状态），候选=冲突解决+合入改动。
    const parentsLine = tryGit(exec, cwd, ["rev-list", "--parents", "-n", "1", sha]);
    const isMerge = parentsLine !== null && parentsLine.trim().split(/\s+/).length > 2;
    const ns = isMerge
      ? tryGit(exec, cwd, ["diff-tree", "-m", "--first-parent", "--no-commit-id", "--name-status", "-r", "-M", sha, "--", "*.md"])
      : tryGit(exec, cwd, ["show", sha, "--name-status", "--format=", "-M", "--", "*.md"]);
    if (ns === null) {
      violations.push({ where: sha, reason: "git-failed", detail: `git show/diff-tree ${sha} 失败` });
      continue;
    }
    const fullArgs = isMerge
      ? ["diff", "--raw", "-z", "-M", `${sha}^1`, sha, "--"]
      : ["show", sha, "--raw", "-z", "--format=", "-M", "--"];
    for (const entry of scopedEntries(ns, fullArgs, sha.slice(0, 9))) {
      candidates++;
      const getContent = (ref, p) => {
        const out = tryGit(exec, cwd, ["show", `${ref}:${p}`]);
        return out === null ? null : out;
      };
      for (const v of checkEntry(entry, scopes, getContent, `${sha}^`, sha)) {
        violations.push({ where: sha.slice(0, 9), ...v });
      }
    }
  }

  // 工作区未提交改动（tracked M/D/R）+ 未跟踪 .md（按 A）
  const headOk = tryGit(exec, cwd, ["rev-parse", "--verify", "HEAD"]) !== null;
  const wtEntries = [];
  if (headOk) {
    const ns = tryGit(exec, cwd, ["diff", "--name-status", "-M", "HEAD", "--", "*.md"]);
    if (ns === null) {
      violations.push({ where: "工作区", reason: "git-failed", detail: "git diff HEAD 失败——工作区检查未能执行" });
    } else {
      wtEntries.push(...scopedEntries(ns, ["diff", "--raw", "-z", "-M", "HEAD", "--"], "工作区"));
    }
  }
  const untrackedRaw = tryGit(exec, cwd, ["ls-files", "--others", "--exclude-standard", "--", "*.md"]);
  if (untrackedRaw === null) {
    violations.push({ where: "工作区", reason: "git-failed", detail: "git ls-files 失败——未跟踪文件检查未能执行" });
  }
  const untracked = (untrackedRaw ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of untracked) wtEntries.push({ status: "A", path: p });

  // Also check the index independently: an unstaged edit can mask a staged A/D/R, mode change or metadata addition.
  if (constrained.size > 0) {
    for (const entry of scopedEntries("", ["diff", "--cached", "--raw", "-z", "-M", "--"], "暂存区")) {
      const getContent = (_ref, p) => tryGit(exec, cwd, ["show", `:${p}`]);
      for (const v of checkEntry(entry, scopes, getContent, "HEAD", "INDEX")) {
        violations.push({ where: "暂存区", ...v });
      }
    }
  }

  for (const entry of wtEntries) {
    candidates++;
    const getContent = (ref, p) => {
      if (ref === "WORKTREE") {
        try {
          return fs.readFileSync(path.join(cwd, p), "utf8");
        } catch {
          return null;
        }
      }
      const out = tryGit(exec, cwd, ["show", `${ref}:${p}`]);
      return out === null ? null : out;
    };
    for (const v of checkEntry(entry, scopes, getContent, "HEAD", "WORKTREE")) {
      violations.push({ where: "工作区", ...v });
    }
  }

  return { ok: violations.length === 0, violations, candidates, vacuous: candidates === 0 && violations.length === 0 };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const args = { cwd: process.cwd() };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--allowed" || argv[i] === "--allowed-file") args.allowed = argv[++i];
    else if (argv[i] === "--git-range") args.range = argv[++i];
    else if (argv[i] === "--cwd" || argv[i] === "--repo-root") args.cwd = argv[++i];
  }
  return args;
}

const isMain = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`;
if (isMain) {
  const args = parseArgs(process.argv);
  if (!args.allowed) {
    console.error("用法：node scripts/check-doc-frontmatter-keys.mjs --allowed-file <json> --git-range <base>..HEAD [--repo-root <repo>]（--allowed/--cwd 为旧名同义）");
    process.exit(2);
  }
  let scopes;
  try {
    scopes = compileScopes(JSON.parse(fs.readFileSync(args.allowed, "utf8")));
  } catch (e) {
    console.error(`[配置错误] ${e.message}`);
    process.exit(2);
  }
  const result = run({ cwd: args.cwd, scopes, range: args.range ?? null });
  if (result.vacuous) {
    console.log("[PASS] vacuous pass：本次未新增/修改文档（零候选）");
    process.exit(0);
  }
  if (result.ok) {
    console.log(`[PASS] ${result.candidates} 个候选文档全部在允许集内`);
    process.exit(0);
  }
  console.error(`[FAIL] ${result.violations.length} 处越界：`);
  for (const v of result.violations) {
    console.error(`  [${v.where}] ${v.reason}: ${v.detail}`);
  }
  process.exit(1);
}
