/**
 * check-doc-frontmatter-keys 单测：按目标仓书面规则校验字段面契约。
 *
 * 覆盖：点路径展开 / 父路径授权子路径 / 分作用域最具体匹配 / 多文档·无 frontmatter·
 * 解析失败三种边界 / A·M·D·R·跨作用域 rename 各口径 / 同键改值 / 零候选 vacuous pass /
 * 区间逐提交扫描（先加后删不豁免）/ 未触及原生文档不扫 / 同路径语义作用域 fail-closed。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  extractFrontmatter,
  parseFrontmatter,
  expandDotPaths,
  selectAllowed,
  isAllowed,
  touchedDotPaths,
  parseNameStatus,
  compileScopes,
  checkEntry,
  run,
} from "../../scripts/check-doc-frontmatter-keys.mjs";

import { deriveAllowedConfig } from "../../scripts/gen-allowed-frontmatter-keys.mjs";
import truth from "../../src/entities/document/frontmatter-keys.json";

// ---------- 纯函数 ----------

const SCOPES = compileScopes([
  { glob: "docs/**", allowed: ["title"] },
  { glob: "docs/features/**", allowed: ["id", "title", "intent"] },
  { glob: "docs/research/**", allowed: ["title", "summary"] },
]);

describe("frontmatter 提取与解析边界", () => {
  it("首块提取：正文中的 --- 不作分隔", () => {
    const text = "---\ntitle: a\n---\n正文\n---\nnot: frontmatter\n---\n";
    expect(extractFrontmatter(text)).toBe("title: a");
    expect(parseFrontmatter(text)).toEqual({ title: "a" });
  });

  it("无 frontmatter 的 md → null（跳过内容面）", () => {
    expect(extractFrontmatter("# 标题\n正文\n")).toBeNull();
    expect(parseFrontmatter("# 标题\n正文\n")).toBeNull();
  });

  it("多个 YAML 文档只解析首文档", () => {
    const text = "---\na: 1\n...\n---\n";
    expect(parseFrontmatter(text)).toEqual({ a: 1 });
  });

  it("解析失败抛错（调用方转 FAIL）", () => {
    expect(() => parseFrontmatter("---\na: [unclosed\n---\n")).toThrow();
  });

  it("frontmatter 非键值对象抛错", () => {
    expect(() => parseFrontmatter("---\n- 1\n- 2\n---\n")).toThrow();
  });
});

describe("点路径模型", () => {
  it("嵌套对象展开为点路径；数组为叶子", () => {
    const m = expandDotPaths({ id: "F1", intent: { problem: "p", verify_by: { type: "x" } }, tags: ["a"] });
    expect([...m.keys()].sort()).toEqual(["id", "intent.problem", "intent.verify_by.type", "tags"]);
  });

  it("父路径授权全部子路径", () => {
    const s = new Set(["intent"]);
    expect(isAllowed("intent.problem", s)).toBe(true);
    expect(isAllowed("intent.verify_by.type", s)).toBe(true);
    expect(isAllowed("id", s)).toBe(false);
  });

  it("部分嵌套授权：允许 intent.problem 不授权 intent.verify_by（样本 15）", () => {
    const s = new Set(["intent.problem"]);
    expect(isAllowed("intent.problem", s)).toBe(true);
    expect(isAllowed("intent.verify_by", s)).toBe(false);
  });
});

describe("作用域选择", () => {
  it("最具体 glob 优先", () => {
    const r = selectAllowed("docs/features/x.md", SCOPES);
    expect(r.status).toBe("ok");
    if (r.status === "ok") expect(r.entry.glob).toBe("docs/features/**");
  });

  it("无匹配 → no-match", () => {
    expect(selectAllowed("README.md", SCOPES).status).toBe("no-match");
  });

  it("同 glob 两套允许集 → ambiguous（fail-closed，样本 25）", () => {
    const dup = compileScopes([
      { glob: "docs/features/**", allowed: ["id"] },
      { glob: "docs/features/**", allowed: ["title"] },
    ]);
    expect(selectAllowed("docs/features/x.md", dup).status).toBe("ambiguous");
  });
});

describe("空容器与 fail-closed", () => {
  it("空对象算路径本身存在：hacker: {} 展开为 ['hacker']（D4）", () => {
    const m = expandDotPaths({ title: "ok", hacker: {}, intent: { verify_by: {} } });
    expect([...m.keys()].sort()).toEqual(["hacker", "intent.verify_by", "title"]);
  });

  it("A 文档含 hacker: {} → 被抓（D4，不再静默绕过）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/features/f.md", "---\nid: F1\nhacker: {}\n---\n");
    commitAll(dir, "add doc");
    const r = runRepo(dir, `${baseSha(dir)}..HEAD`);
    expect(r.ok).toBe(false);
    expect(r.violations[0].detail).toContain("hacker");
  });

  it("部分嵌套授权下 intent.verify_by: {} → 被抓（D4）", () => {
    const dir = initRepo();
    const scopes = compileScopes([{ glob: "docs/features/**", allowed: ["id", "intent.problem"] }]);
    writeDoc(dir, "docs/features/f.md", "---\nid: F1\nintent:\n  problem: p\n  verify_by: {}\n---\n");
    commitAll(dir, "add doc");
    const r = run({ cwd: dir, scopes, range: `${baseSha(dir)}..HEAD`, exec: git });
    expect(r.ok).toBe(false);
    expect(r.violations[0].detail).toContain("intent.verify_by");
  });

  it("无效 git range → git-failed，非零退出语义（D3，不折成 vacuous pass）", () => {
    const dir = initRepo();
    const r = runRepo(dir, "definitely-not-a-ref..HEAD");
    expect(r.ok).toBe(false);
    expect(r.vacuous).toBe(false);
    expect(r.violations[0].reason).toBe("git-failed");
    expect(r.violations[0].detail).toContain("检查未能执行");
  });

  it("cwd 非 git 仓库 → git-failed（D3）", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmkeys-norepo-"));
    const r = runRepo(dir, null);
    expect(r.ok).toBe(false);
    expect(r.violations[0].reason).toBe("git-failed");
    expect(r.violations[0].detail).toContain("不是 git 仓库");
  });
});

describe("M 口径：触及路径", () => {
  it("同键改值留下 + 行 → 视为触及（样本 22）", () => {
    const pre = new Map([["id", '"F1"'], ["title", '"a"']]);
    const post = new Map([["id", '"F2"'], ["title", '"a"']]);
    expect(touchedDotPaths(pre, post)).toEqual(["id"]);
  });

  it("未动的既有字段不判", () => {
    const pre = new Map([["legacy", '"x"']]);
    const post = new Map([["legacy", '"x"'], ["title", '"a"']]);
    expect(touchedDotPaths(pre, post)).toEqual(["title"]);
  });
});

describe("name-status 解析", () => {
  it("A/M/D/R 各形态；非 .md 过滤", () => {
    const out = parseNameStatus("A\tdocs/a.md\nM\tsrc/x.ts\nR100\told.md\tdocs/b.md\nD\tdocs/c.md\n");
    expect(out).toEqual([
      { status: "A", path: "docs/a.md" },
      { status: "R", score: 100, oldPath: "old.md", path: "docs/b.md" },
      { status: "D", path: "docs/c.md" },
    ]);
  });
});

// ---------- 外仓入口定位（目标仓无 node_modules / 无脚本本体） ----------

describe("CLI 绝对路径调 mock 目标仓（D9）", () => {
  const SCRIPT = path.resolve(__dirname, "../../scripts/check-doc-frontmatter-keys.mjs");
  const ALLOWED = path.resolve(__dirname, "../../scripts/allowed-frontmatter-keys.json");

  function spawn(dir: string, range: string): { rc: number; out: string } {
    try {
      const out = execFileSync(
        "node",
        [SCRIPT, "--allowed-file", ALLOWED, "--repo-root", dir, "--git-range", range],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], cwd: os.tmpdir() },
      );
      return { rc: 0, out };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return { rc: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
    }
  }

  it("mock 目标仓（无 node_modules、无脚本）：合规交付 rc=0", () => {
    const dir = initRepo(); // 裸 git 仓：无 node_modules、无脚本副本
    writeDoc(dir, "docs/features/2026/12/09/F20261209abcde-t.md", "---\nid: F20261209abcde\ntitle: t\nsummary: s\n---\n");
    commitAll(dir, "add doc");
    const r = spawn(dir, `${baseSha(dir)}..HEAD`);
    expect(r.rc).toBe(0);
    expect(r.out).toContain("PASS");
  });

  it("mock 目标仓：越界字段（退役 status）rc=1 且指认字段", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/features/2026/12/09/F20261209abcde-t.md", "---\nid: F20261209abcde\ntitle: t\nsummary: s\nstatus: draft\n---\n");
    commitAll(dir, "add doc with retired key");
    const r = spawn(dir, `${baseSha(dir)}..HEAD`);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("status");
  });

  it("mock 目标仓：无效 range rc=1；有效零候选 vacuous rc=0", () => {
    const dir = initRepo();
    expect(spawn(dir, "HEAD~0..HEAD").rc).toBe(0);
    expect(spawn(dir, "HEAD~0..HEAD").out).toContain("vacuous pass");
    expect(spawn(dir, "no-such..HEAD").rc).toBe(1);
  });

  it("mock 目标仓：merge commit 冲突解决不崩（无 undefined）且 MM 文件被检查", () => {
    const dir = initRepo();
    const file = "prompts/identity/SMALL_OTTER.md";
    writeDoc(dir, file, "---\nname: s\ndescription: base\n---\n");
    commitAll(dir, "add identity file");
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    const mainBranch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    // 分支与主线同改一个文件造冲突；merge 解决时引入退役键（验证 MM 不被静默丢弃）
    git(dir, ["checkout", "-qb", "feature"]);
    writeDoc(dir, file, "---\nname: s\ndescription: feature\n---\n");
    commitAll(dir, "feature edit");
    git(dir, ["checkout", "-q", mainBranch]);
    writeDoc(dir, file, "---\nname: s\ndescription: mainline\n---\n");
    commitAll(dir, "mainline edit");
    try { git(dir, ["merge", "--no-ff", "feature"]); } catch { /* 冲突预期内 */ }
    writeDoc(dir, file, "---\nname: s\ndescription: resolved\nstatus: draft\n---\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "merge feature (conflict resolved)"]);
    const r = spawn(dir, `${base}..HEAD`);
    expect(r.out).not.toContain("undefined");
    expect(r.rc).toBe(1);
    expect(r.out).toContain("status");
  });
});

// ---------- 允许集与真相源一致 ----------

describe("允许集派生一致性（D10）", () => {
  it("scripts/allowed-frontmatter-keys.json == 真相源派生结果", async () => {
    const { deriveAllowedConfig } = await import("../../scripts/gen-allowed-frontmatter-keys.mjs");
    const truth = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../src/entities/document/frontmatter-keys.json"), "utf8"),
    );
    const committed = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../scripts/allowed-frontmatter-keys.json"), "utf8"),
    );
    expect(committed).toEqual(deriveAllowedConfig(truth));
  });

  it("只允许登记的大獭身份文件使用 name 和 description，其他提示路径仍拒绝", () => {
    const scopes = compileScopes(JSON.parse(fs.readFileSync(
      path.resolve(__dirname, "../../scripts/allowed-frontmatter-keys.json"), "utf8",
    )));
    const identity = "prompts/identity/BIG_OTTER.md";
    const before = "---\nname: big-otter-identity\ndescription: 大獭\n---\n旧正文\n";
    const after = before.replace("旧正文", "新正文");
    const check = (file: string, text: string) => checkEntry(
      { status: "M", path: file }, scopes, (ref) => ref === "old" ? before : text, "old", "new",
    ).map(({ reason }) => reason);
    expect(check(identity, after)).toEqual([]);
    expect(check(identity, after.replace("description: 大獭", "description: 大獭\nstatus: active")))
      .toEqual(["keys-out-of-allowed"]);
    expect(check("prompts/identity/other.md", after)).toEqual(["path-no-match"]);
  });

  it("回归守卫：退役 status 不在允许集，书面支持的 supersedes 在", () => {
    const committed = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../scripts/allowed-frontmatter-keys.json"), "utf8"),
    ) as Array<{ glob: string; allowed: string[] }>;
    const features = committed.find((s) => s.glob === "docs/features/**")!;
    const research = committed.find((s) => s.glob === "docs/research/**")!;
    expect(features.allowed).not.toContain("status");
    expect(research.allowed).not.toContain("status");
    expect(features.allowed).toContain("supersedes");
    expect(research.allowed).toContain("supersedes");
  });
});

// ---------- git 集成（临时仓真跑 run()） ----------

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmkeys-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@t"]);
  git(dir, ["config", "user.name", "t"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
  commitAll(dir, "base");
  return dir;
}

function commitAll(dir: string, msg: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", msg]);
}

function writeDoc(dir: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

const baseSha = (dir: string) => git(dir, ["rev-list", "--max-parents=0", "HEAD"]).trim();
const runRepo = (dir: string, range: string | null) =>
  run({ cwd: dir, scopes: SCOPES, range, exec: git });

describe("run() 候选集与口径", () => {
  it("零候选（纯代码交付）→ vacuous pass（样本 21）", () => {
    const dir = initRepo();
    const r = runRepo(dir, `${baseSha(dir)}..HEAD`);
    expect(r.vacuous).toBe(true);
    expect(r.ok).toBe(true);
  });

  it("A：字段全量在允许集 → PASS（样本 18 父路径授权）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/features/f.md", "---\nid: F1\nintent:\n  problem: p\n  verify_by: v\n---\n正文\n");
    commitAll(dir, "add doc");
    const r = runRepo(dir, `${baseSha(dir)}..HEAD`);
    expect(r.ok).toBe(true);
  });

  it("A：部分嵌套授权下带未授权子键 → FAIL（样本 15）", () => {
    const dir = initRepo();
    const scopes = compileScopes([{ glob: "docs/features/**", allowed: ["id", "intent.problem"] }]);
    writeDoc(dir, "docs/features/f.md", "---\nid: F1\nintent:\n  problem: p\n  verify_by: v\n---\n");
    commitAll(dir, "add doc");
    const r = run({ cwd: dir, scopes, range: `${baseSha(dir)}..HEAD`, exec: git });
    expect(r.ok).toBe(false);
    expect(r.violations[0].detail).toContain("intent.verify_by");
  });

  it("A：无匹配 glob → FAIL（规则未要求的产物）", () => {
    const dir = initRepo();
    writeDoc(dir, "random/x.md", "---\ntitle: a\n---\n");
    commitAll(dir, "add doc");
    const r = runRepo(dir, `${baseSha(dir)}..HEAD`);
    expect(r.ok).toBe(false);
    expect(r.violations[0].reason).toBe("path-no-match");
  });

  it("未触及的原生文档含越界字段 → 不扫不 FAIL（样本 19）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/research/old.md", "---\ntitle: t\nlegacy_field: x\n---\n");
    commitAll(dir, "native doc");
    const base = baseSha(dir);
    // 另起一个只改代码的提交，区间不含原生文档
    fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 2;\n");
    commitAll(dir, "code only");
    const r = run({ cwd: dir, scopes: SCOPES, range: `${git(dir, ["rev-parse", "HEAD~1"]).trim()}..HEAD`, exec: git });
    expect(r.ok).toBe(true);
    expect(base).toBeTruthy();
  });

  it("M：既有越界字段不动 + 新增合规行 → PASS（样本 20）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/research/old.md", "---\ntitle: t\nlegacy_field: x\n---\n");
    commitAll(dir, "native doc");
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    writeDoc(dir, "docs/research/old.md", "---\ntitle: t\nsummary: s\nlegacy_field: x\n---\n新增一行\n");
    commitAll(dir, "add summary");
    const r = run({ cwd: dir, scopes: SCOPES, range: `${base}..HEAD`, exec: git });
    expect(r.ok).toBe(true);
  });

  it("M：本次新增行带越界字段 → FAIL（样本 20 负向）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/research/old.md", "---\ntitle: t\n---\n");
    commitAll(dir, "native doc");
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    writeDoc(dir, "docs/research/old.md", "---\ntitle: t\ncapability_test: n/a\n---\n");
    commitAll(dir, "add bad key");
    const r = run({ cwd: dir, scopes: SCOPES, range: `${base}..HEAD`, exec: git });
    expect(r.ok).toBe(false);
    expect(r.violations[0].detail).toContain("capability_test");
  });

  it("M：同键改值越界字段 → FAIL（样本 22）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/research/old.md", "---\ntitle: t\nlegacy_field: x\n---\n");
    commitAll(dir, "native doc");
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    writeDoc(dir, "docs/research/old.md", "---\ntitle: t\nlegacy_field: y\n---\n");
    commitAll(dir, "change value");
    const r = run({ cwd: dir, scopes: SCOPES, range: `${base}..HEAD`, exec: git });
    expect(r.ok).toBe(false);
    expect(r.violations[0].detail).toContain("legacy_field");
  });

  it("D：删除允许集内路径的文档 → PASS（路径面）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/features/f.md", "---\nid: F1\n---\n");
    commitAll(dir, "add doc");
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    fs.unlinkSync(path.join(dir, "docs/features/f.md"));
    commitAll(dir, "delete doc");
    const r = run({ cwd: dir, scopes: SCOPES, range: `${base}..HEAD`, exec: git });
    expect(r.ok).toBe(true);
  });

  it("R：同作用域纯重命名 → PASS（样本 23）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/features/f.md", "---\nid: F1\ncustom_key: x\n---\n");
    commitAll(dir, "add doc");
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    git(dir, ["mv", "docs/features/f.md", "docs/features/g.md"]);
    commitAll(dir, "rename");
    // 纯 rename 只做路径面：内容里的 custom_key 不判
    const r = run({ cwd: dir, scopes: SCOPES, range: `${base}..HEAD`, exec: git });
    expect(r.ok).toBe(true);
  });

  it("R：跨作用域重命名按 A → 既有字段越界 FAIL（样本 24）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/research/f.md", "---\ntitle: t\nsummary: s\n---\n");
    commitAll(dir, "add doc");
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    fs.mkdirSync(path.join(dir, "docs/features"), { recursive: true });
    git(dir, ["mv", "docs/research/f.md", "docs/features/f.md"]);
    commitAll(dir, "cross-scope rename");
    // features 作用域允许 id/title/intent——summary 越界
    const r = run({ cwd: dir, scopes: SCOPES, range: `${base}..HEAD`, exec: git });
    expect(r.ok).toBe(false);
    expect(r.violations[0].detail).toContain("summary");
  });

  it("历史：中间提交加过又删 → FAIL（样本 17，净 diff 干净不豁免）", () => {
    const dir = initRepo();
    const base = baseSha(dir);
    writeDoc(dir, "docs/research/f.md", "---\ntitle: t\ncapability_test: n/a\n---\n");
    commitAll(dir, "add bad doc");
    fs.unlinkSync(path.join(dir, "docs/research/f.md"));
    commitAll(dir, "delete it");
    // 净 diff 干净，但历史提交里出现过越界字段
    const r = run({ cwd: dir, scopes: SCOPES, range: `${base}..HEAD`, exec: git });
    expect(r.ok).toBe(false);
    expect(r.violations.some((v) => v.detail.includes("capability_test"))).toBe(true);
  });

  it("解析失败 → FAIL（fail-closed）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/features/f.md", "---\nid: [unclosed\n---\n");
    commitAll(dir, "bad yaml");
    const r = runRepo(dir, `${baseSha(dir)}..HEAD`);
    expect(r.ok).toBe(false);
    expect(r.violations[0].reason).toBe("parse-failed");
  });

  it("无 frontmatter 的 md 跳过内容面（不算文档产物）", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/features/note.md", "# 无 frontmatter\n正文\n");
    commitAll(dir, "plain md");
    const r = runRepo(dir, `${baseSha(dir)}..HEAD`);
    expect(r.ok).toBe(true);
  });

  it("同路径语义作用域 → 标「无法判定」FAIL（样本 25，不取并集/交集）", () => {
    const dir = initRepo();
    const dup = compileScopes([
      { glob: "docs/features/**", allowed: ["id"] },
      { glob: "docs/features/**", allowed: ["title"] },
    ]);
    writeDoc(dir, "docs/features/f.md", "---\nid: F1\n---\n");
    commitAll(dir, "add doc");
    const r = run({ cwd: dir, scopes: dup, range: `${baseSha(dir)}..HEAD`, exec: git });
    expect(r.ok).toBe(false);
    expect(r.violations[0].reason).toBe("scope-ambiguous");
    expect(r.violations[0].detail).toContain("无法判定");
  });

  it("工作区未提交改动：untracked 越界 md → FAIL；合规 → PASS", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/research/f.md", "---\ntitle: t\nbad_key: x\n---\n");
    let r = runRepo(dir, null);
    expect(r.ok).toBe(false);
    expect(r.violations[0].where).toBe("工作区");
    writeDoc(dir, "docs/research/f.md", "---\ntitle: t\nsummary: s\n---\n");
    r = runRepo(dir, null);
    expect(r.ok).toBe(true);
  });

  it("工作区 M：同键改值越界 → FAIL", () => {
    const dir = initRepo();
    writeDoc(dir, "docs/research/f.md", "---\ntitle: t\nlegacy_field: x\n---\n");
    commitAll(dir, "native doc");
    writeDoc(dir, "docs/research/f.md", "---\ntitle: t\nlegacy_field: y\n---\n");
    const r = runRepo(dir, null);
    expect(r.ok).toBe(false);
    expect(r.violations[0].detail).toContain("legacy_field");
  });
});


it.each([".github/pull_request_template.md", "docs/README.md", "docs/designs/bash-guard-constitution.md"])("%s allows only existing repository prose", (file) => {
  const dir = initRepo();
  try {
    const scopes = compileScopes(deriveAllowedConfig(truth));
    const prose = "# Existing prose\nBody\n";
    writeDoc(dir, file, prose);
    commitAll(dir, "existing prose");
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    const runRange = () => run({ cwd: dir, scopes, range: `${base}..HEAD`, exec: git });
    writeDoc(dir, file, `${prose}Updated body\n`);
    commitAll(dir, "edit body in existing file");
    expect(runRange().violations).toEqual([]);
    writeDoc(dir, file, `---\nmetadata: {}\n---\n${prose}`);
    commitAll(dir, "add an unapproved field");
    writeDoc(dir, file, prose);
    writeDoc(dir, file.replace(/\.md$/, "-other.md"), prose);
    commitAll(dir, "remove field and introduce similar unregistered path");
    expect(runRange().violations.map(v => v.reason).sort()).toEqual(["keys-out-of-allowed", "path-no-match"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


describe("exact-path Git operation authorization", () => {
  const retired = [
    "extensions/colink-agent-app/README.md",
    "extensions/colink-agent-app/vendor/app-sdk/README.md",
  ];
  const scopes = compileScopes(deriveAllowedConfig(truth));
  function withRepo(fn: (dir: string) => void) {
    const dir = initRepo();
    try { fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const head = (dir: string) => git(dir, ["rev-parse", "HEAD"]).trim();
  const check = (dir: string, base: string) => run({ cwd: dir, scopes, range: `${base}..HEAD`, exec: git });

  it("permits only the two registered deletions, including in committed history", () => withRepo((dir) => {
    const unknown = "extensions/colink-agent-app/other.md";
    for (const file of [...retired, unknown]) writeDoc(dir, file, `# ${file}\n`);
    commitAll(dir, "before retirement");
    const base = head(dir);
    git(dir, ["rm", ...retired]);
    expect(check(dir, base)).toMatchObject({ ok: true, candidates: 2 });
    commitAll(dir, "retire exact files");
    expect(check(dir, base)).toMatchObject({ ok: true, candidates: 2 });
    git(dir, ["rm", unknown]);
    expect(check(dir, base).violations.map((v) => v.reason)).toEqual(["path-no-match"]);
  }));

  it("rejects modification, type change, (re)addition, and A→D history", () => withRepo((dir) => {
    const [file] = retired;
    const plain = "# Existing prose\n";
    writeDoc(dir, file, plain);
    commitAll(dir, "original");
    const original = head(dir);
    writeDoc(dir, file, `${plain}more prose\n`);
    expect(check(dir, original).violations[0]?.reason).toBe("operation-not-allowed");
    fs.unlinkSync(path.join(dir, file));
    fs.symlinkSync("README.other", path.join(dir, file));
    expect(check(dir, original).violations[0]?.reason).toBe("operation-not-allowed");
    fs.unlinkSync(path.join(dir, file));
    commitAll(dir, "retire");
    const retiredAt = head(dir);
    writeDoc(dir, file, plain);
    expect(check(dir, retiredAt).violations[0]?.reason).toBe("operation-not-allowed");
    commitAll(dir, "reintroduce");
    const readdedAt = head(dir);
    git(dir, ["rm", file]);
    commitAll(dir, "hide reintroduction in aggregate diff");
    expect(git(dir, ["diff", "--name-only", retiredAt, "HEAD"])).toBe("");
    expect(check(dir, retiredAt).violations).toMatchObject([{ where: readdedAt.slice(0, 9), reason: "operation-not-allowed" }]);
  }));

  it.each([false, true])("rejects a rename involving the retired path (incoming=%s)", (incoming) => withRepo((dir) => {
    const active = "ordinary file.txt";
    const [file] = retired;
    const from = incoming ? active : file;
    const to = incoming ? file : active;
    writeDoc(dir, from, "# Body to rename\n");
    commitAll(dir, "native doc");
    const base = head(dir);
    fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
    git(dir, ["mv", from, to]);
    commitAll(dir, "rename");
    expect(git(dir, ["show", "--name-status", "--format=", "-M"])).toContain("R100");
    expect(check(dir, base).violations.map((v) => v.reason)).toEqual(["operation-not-allowed"]);
  }));

  it("permits only in-place plain-prose edits to the current ECS handbook", () => withRepo((dir) => {
    const file = "deploy/ecs/README.md";
    writeDoc(dir, "docs/README.md", "# Unrelated native doc\n");
    commitAll(dir, "before handbook");
    const original = head(dir);
    writeDoc(dir, file, "# Handbook\n");
    expect(check(dir, original).violations[0]?.reason).toBe("operation-not-allowed");
    commitAll(dir, "handbook setup");
    const base = head(dir);
    writeDoc(dir, file, "# Handbook\nUpdated prose\n");
    expect(check(dir, base).ok).toBe(true);
    for (const prefix of ["---\n---\n", "---\n{}\n---\n", "---\ntitle: foo\n---\n", "---\nno closing delimiter\n"]) {
      writeDoc(dir, file, `${prefix}# Handbook\n`);
      expect(check(dir, base).violations[0]?.reason).toBe("frontmatter-not-allowed");
    }
    git(dir, ["add", file]);
    writeDoc(dir, file, "# Handbook\n");
    expect(check(dir, base).violations).toMatchObject([{ where: "暂存区", reason: "frontmatter-not-allowed" }]);
    fs.unlinkSync(path.join(dir, file));
    expect(check(dir, base).violations.some((v) => v.reason === "operation-not-allowed")).toBe(true);
    fs.symlinkSync("README.other", path.join(dir, file));
    expect(check(dir, base).violations.some((v) => v.reason === "operation-not-allowed")).toBe(true);
  }));

  it.each([false, true])("rejects a committed handbook mode change (body changed=%s)", (bodyChanged) => withRepo((dir) => {
    const file = "deploy/ecs/README.md";
    const plain = "# Handbook\n";
    writeDoc(dir, file, plain);
    commitAll(dir, "original handbook");
    const base = head(dir);
    const main = git(dir, ["branch", "--show-current"]).trim();
    git(dir, ["checkout", "-b", "mode-fixture"]);
    if (bodyChanged) writeDoc(dir, file, `${plain}Changed body\n`);
    git(dir, ["add", file]);
    git(dir, ["update-index", "--chmod=+x", file]);
    fs.chmodSync(path.join(dir, file), 0o755);
    git(dir, ["commit", "-qm", "changed handbook mode"]);
    const changed = head(dir);
    expect(git(dir, ["rev-parse", `${base}:${file}`]) === git(dir, ["rev-parse", `${changed}:${file}`])).toBe(!bodyChanged);
    expect(git(dir, ["diff", "--raw", base, changed])).toMatch(/^:100644 100755 .* M\t/);
    expect(check(dir, base).violations).toContainEqual({ where: changed.slice(0, 9), reason: "mode-not-allowed", detail: expect.stringContaining("100644 → 100755") });
    git(dir, ["checkout", main]);
    git(dir, ["merge", "--no-ff", "mode-fixture", "-m", "merge handbook mode change"]);
    expect(check(dir, base).violations).toContainEqual({ where: head(dir).slice(0, 9), reason: "mode-not-allowed", detail: expect.stringContaining("100644 → 100755") });
  }));

  it("rejects an index mode change hidden by a normal mode in the worktree", () => withRepo((dir) => {
    const file = "deploy/ecs/README.md";
    git(dir, ["config", "core.filemode", "true"]);
    writeDoc(dir, file, "# Handbook\n");
    commitAll(dir, "original handbook");
    const base = head(dir);
    git(dir, ["update-index", "--chmod=+x", file]);
    fs.chmodSync(path.join(dir, file), 0o644);
    expect(git(dir, ["diff", "--raw", "HEAD", "--", file])).toBe("");
    expect(git(dir, ["diff", "--cached", "--raw", "--", file])).toMatch(/^:100644 100755 .* M\t/);
    expect(check(dir, base).violations).toMatchObject([{ where: "暂存区", reason: "mode-not-allowed" }]);
  }));

  it("fails closed for a handbook modification with missing mode evidence", () => {
    const file = "deploy/ecs/README.md";
    expect(checkEntry({ status: "M", path: file }, scopes, () => "# Handbook\n", "base", "head"))
      .toMatchObject([{ reason: "mode-not-allowed" }]);
  });

  it("rejects a cross-extension rename in the workspace and on a merge's first-parent diff", () => withRepo((dir) => {
    const file = retired[1];
    const destination = "package notes.txt";
    writeDoc(dir, file, "# SDK notes\n");
    commitAll(dir, "before rename");
    const base = head(dir);
    const main = git(dir, ["branch", "--show-current"]).trim();
    git(dir, ["checkout", "-b", "rename-fixture"]);
    git(dir, ["mv", file, destination]);
    expect(check(dir, base).violations).toMatchObject([
      { where: "暂存区", reason: "operation-not-allowed", detail: expect.stringContaining("R") },
      { where: "工作区", reason: "operation-not-allowed", detail: expect.stringContaining("R") },
    ]);
    commitAll(dir, "rename side");
    git(dir, ["checkout", main]);
    git(dir, ["merge", "--no-ff", "rename-fixture", "-m", "merge through first parent"]);
    expect(check(dir, base).violations).toContainEqual({ where: head(dir).slice(0, 9), reason: "operation-not-allowed", detail: expect.stringContaining(file) });
  }));

  it.each([false, true])("rejects a Git-detected rename of the handbook (incoming=%s)", (incoming) => withRepo((dir) => {
    const handbook = "deploy/ecs/README.md";
    const txt = "plain.txt";
    const [from, to] = incoming ? [txt, handbook] : [handbook, txt];
    writeDoc(dir, from, "# Handbook\n");
    commitAll(dir, "fixture base");
    const base = head(dir);
    fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
    git(dir, ["mv", from, to]);
    commitAll(dir, "rename");
    expect(check(dir, base).violations).toMatchObject([{ reason: "operation-not-allowed", detail: expect.stringContaining("R") }]);
  }));

  it("fails closed on wildcard, field-bearing or ambiguous retirement configuration", () => {
    for (const glob of ["extensions/**/*.md", "extensions/readm?.md"]) {
      expect(() => compileScopes([{ glob, allowed: [], operation: "D" }])).toThrow(/operation/);
    }
    expect(() => compileScopes([{ glob: retired[0], allowed: ["title"], operation: "D" }])).toThrow(/operation/);
    expect(() => compileScopes([{ glob: retired[0], allowed: [], operation: "A" } as never])).toThrow(/operation/);
    expect(() => compileScopes([{ glob: retired[0], allowed: [], obsoleteOption: true } as never])).toThrow(/未知/);
    expect(() => compileScopes([{ glob: "docs/README.txt", allowed: [], operation: "M" }])).toThrow(/operation/);
    const duplicate = compileScopes([{ glob: retired[0], allowed: [] }, { glob: retired[0], allowed: [], operation: "D" }]);
    expect(selectAllowed(retired[0], duplicate).status).toBe("ambiguous");
  });
});
