/**
 * check-sdk-patch 的 git apply cwd 解析（issue #2307 回归）。
 *
 * 覆盖：真实 node_modules 原地解析 / 整目录 symlink（worktree 惯例）解析到真实父目录 /
 * node_modules 缺失时回退原 cwd；并用最小 git 仓库实证 symlink 场景下
 * `git apply --reverse --check` 经解析后的 cwd 能通过、未打补丁场景仍正确失败。
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { resolveGitApplyCwd } from "../../scripts/check-sdk-patch.mjs";

const PATCH = `diff --git a/node_modules/pkg/f.js b/node_modules/pkg/f.js
--- a/node_modules/pkg/f.js
+++ b/node_modules/pkg/f.js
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

describe("resolveGitApplyCwd", () => {
  it("node_modules 是真实目录 → 返回原 cwd（行为不变）", () => {
    const cwd = sandbox();
    mkdirSync(join(cwd, "node_modules"));
    expect(resolveGitApplyCwd(cwd)).toBe(cwd);
  });

  it("node_modules 是指向别处的 symlink → 返回真实位置的父目录", () => {
    const cwd = sandbox();
    const main = sandbox();
    mkdirSync(join(main, "node_modules"));
    symlinkSync(join(main, "node_modules"), join(cwd, "node_modules"));
    // macOS /var → /private/var：期望值同样过 realpath，与实现口径一致
    expect(resolveGitApplyCwd(cwd)).toBe(realpathSync(main));
  });

  it("node_modules 缺失 → 回退原 cwd（错误留给后续校验原样报）", () => {
    const cwd = sandbox();
    expect(resolveGitApplyCwd(cwd)).toBe(cwd);
  });
});

describe("git apply 端到端（最小仓库）", () => {
  function setup(patched: boolean, symlink: boolean) {
    const main = sandbox();
    mkdirSync(join(main, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(main, "node_modules/pkg/f.js"), patched ? "line1\nline2-patched\nline3\n" : "line1\nline2\nline3\n");
    const cwd = symlink ? sandbox() : main;
    if (symlink) symlinkSync(join(main, "node_modules"), join(cwd, "node_modules"));
    const patch = join(sandbox(), "p.patch");
    writeFileSync(patch, PATCH);
    return { cwd, patch };
  }
  const apply = (cwd: string, patch: string) =>
    spawnSync("git", ["apply", "--reverse", "--check", patch], { cwd, encoding: "utf8" });

  it("symlink node_modules + 补丁已落上：原 cwd 必失败（#2307 现场），解析后 cwd 通过", () => {
    const { cwd, patch } = setup(true, true);
    const before = apply(cwd, patch);
    expect(before.status).not.toBe(0);
    expect(before.stderr).toContain("beyond a symbolic link");
    expect(apply(resolveGitApplyCwd(cwd), patch).status).toBe(0);
  });

  it("真实目录 + 补丁未落上 → 仍失败（真阴性能力不回退）", () => {
    const { cwd, patch } = setup(false, false);
    expect(apply(resolveGitApplyCwd(cwd), patch).status).not.toBe(0);
  });

  it("真实目录 + 补丁已落上 → 通过", () => {
    const { cwd, patch } = setup(true, false);
    expect(apply(resolveGitApplyCwd(cwd), patch).status).toBe(0);
  });
});
