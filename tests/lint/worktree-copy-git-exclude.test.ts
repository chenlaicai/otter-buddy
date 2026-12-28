import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

function readSkill(name: string): string {
  return fs.readFileSync(
    path.join(process.cwd(), ".pi/skills", name, "SKILL.md"),
    "utf8",
  );
}

describe("worktree 临时副本隔离提示（防 .git 指针写穿共享 index）", () => {
  for (const skillName of ["worktree-isolation", "adversarial-review"]) {
    it(`${skillName} 说明 .git gitdir 指针写穿风险并给出排除后独立初始化的做法`, () => {
      const content = readSkill(skillName);
      expect(content).toContain("gitdir");
      expect(content).toContain("--exclude=.git");
      expect(content).toContain("git init");
      expect(content).toContain("共享 index");
    });
  }

  it("明确未剥离 .git 前禁止在副本内执行 git 写命令（逐文件断言，单侧退化即失败）", () => {
    for (const skillName of ["worktree-isolation", "adversarial-review"]) {
      const content = readSkill(skillName);
      expect(content, skillName).toContain("先移除或删除副本内的 .git");
      expect(content, skillName).toMatch(/未剥离 `?\.git`?[^\n]*禁止[^\n]*git/);
    }
  });
});
