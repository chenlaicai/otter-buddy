import { describe, expect, it } from "vitest";
import { checkBashCommandSafety } from "@frameworks/agent/bash-safety-guard";
import { bashGuardGate } from "@frameworks/agent/model-runtime-registry";

const PROJECT_ROOT = "/tmp/otter-pr-merge-guard-test";
const PROCESS_PROBE = { whoListens: () => null, identity: () => null };

function judge(command: string, mainPid: number | null = 12345) {
  return checkBashCommandSafety(command, mainPid, undefined, {
    projectRoot: PROJECT_ROOT,
    processProbe: PROCESS_PROBE,
  });
}

describe("PR 合入 bash 授权闸", () => {
  it.each([
    "gh pr merge 2165 --squash",
    "gh pr merge --auto 2165",
    "gh pr merge --merge 2165",
    "gh pr merge https://github.com/chenlaicai/otter-buddy/pull/2165 --rebase",
  ])("拦截合入变体并引导 merge_pr：%s", (command) => {
    const block = judge(command);
    expect(block).toMatchObject({ ruleId: "pr_merge", layer: "permission" });
    expect(block?.text).toContain("合入请走 merge_pr 工具");
    expect(block?.text).toContain("partnerApproval");
  });

  it.each([
    "gh api repos/chenlaicai/otter-buddy/pulls/2165/merge -X PUT",
    "gh api repos/chenlaicai/otter-buddy/merges -X POST -f base=main -f head=feat/guard",
  ])("拦截等价 REST 合入旁路：%s", (command) => {
    expect(judge(command)).toMatchObject({ ruleId: "pr_merge", layer: "permission" });
  });

  it("主进程 PID 不可读时仍拦截合入", () => {
    expect(judge("gh pr merge 2165 --squash", null)).toMatchObject({ ruleId: "pr_merge" });
  });

  it.each([
    "gh pr view 2165 --json state",
    "gh pr checks 2165",
    "gh pr list --state open",
  ])("只读 PR 命令不误伤：%s", (command) => {
    expect(judge(command)).toBeNull();
  });

  it("引号内的合入说明文本不按执行命令拦截", () => {
    expect(judge("echo '合入请执行 gh pr merge 2165 --squash'")).toBeNull();
  });

  it.each([
    "git log --grep='Example: gh api repos/example/project/merges'",
    "gh api repos/example/project/issues -f body='see repos/example/project/merges'",
    "gh pr comment 2165 --body 'use gh api repos/example/project/merges'",
  ])("非合入命令中的 REST 文本不按执行 endpoint 拦截：%s", (command) => {
    expect(judge(command)).toBeNull();
  });

  it.each([
    "gh api repos/example/project/pulls/2165/merge",
    "gh api repos/example/project/pulls/2165/merge -X GET",
    "gh api repos/example/project/pulls/2165/merge --method=GET --paginate",
    "gh api repos/example/project/pulls/2165/merge --method GET -f include=true",
    "gh api repos/example/project/merges --method GET",
  ])("共享 endpoint 的只读 GET 不按合入拦截：%s", (command) => {
    expect(judge(command)).toBeNull();
  });

  it.each([
    "gh api repos/example/project/pulls/2165/merge --method=PATCH",
    "gh api repos/example/project/pulls/2165/merge -f merge_method=squash",
    "gh api repos/example/project/pulls/2165/merge --input payload.json",
    "gh api repos/example/project/merges -X DELETE",
    "gh api repos/example/project/pulls/2165/merge -X \"$METHOD\"",
  ])("共享 endpoint 的写方法、自动 POST 与未知方法继续拦截：%s", (command) => {
    expect(judge(command)).toMatchObject({ ruleId: "pr_merge", layer: "permission" });
  });

  it.each([
    "'gh' 'pr' 'merge' 2165 --squash",
    "gh pr me''rge 2165 --squash",
    "g\\h p\\r m\\erge 2165 --squash",
    "gh a''pi repos/example/project/merges -X POST",
    "env gh pr merge 2165 --squash",
    "printf ok && gh pr merge 2165 --squash",
    "echo $(gh pr merge 2165 --squash)",
    "bash -c 'gh pr merge 2165 --squash'",
  ])("静态词法变体与真实执行嵌套保持合入拦截：%s", (command) => {
    expect(judge(command)).toMatchObject({ ruleId: "pr_merge", layer: "permission" });
  });
});

describe("PR 合入 bash 工具门", () => {
  it("在执行前返回 block 和可执行路径，并记录稳定归因", () => {
    const events: unknown[] = [];
    const store = {
      guardProjectRoot: PROJECT_ROOT,
      guardOnIntercept: (event: unknown) => events.push(event),
    } as unknown as Parameters<typeof bashGuardGate>[0];

    const result = bashGuardGate(store, "bash", { command: "gh pr merge 2165 --squash" });

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("命令未执行");
    expect(result?.reason).toContain("合入请走 merge_pr 工具");
    expect(events).toEqual([
      expect.objectContaining({ ruleId: "pr_merge", ruleLayer: "permission" }),
    ]);
  });

  it("同一 pulls merge 路径 GET 零落账而 PUT 落 pr_merge", () => {
    const events: unknown[] = [];
    const store = {
      guardProjectRoot: PROJECT_ROOT,
      guardOnIntercept: (event: unknown) => events.push(event),
    } as unknown as Parameters<typeof bashGuardGate>[0];
    const endpoint = "repos/example/project/pulls/2165/merge";

    expect(bashGuardGate(store, "bash", { command: `gh api ${endpoint} --method GET` })).toBeUndefined();
    expect(events).toEqual([]);

    const write = bashGuardGate(store, "bash", { command: `gh api ${endpoint} --method PUT` });
    expect(write?.block).toBe(true);
    expect(events).toEqual([
      expect.objectContaining({ ruleId: "pr_merge", ruleLayer: "permission" }),
    ]);
  });

  it("不接管 merge_pr 工具自己的授权合入路径", () => {
    const events: unknown[] = [];
    const store = {
      guardProjectRoot: PROJECT_ROOT,
      guardOnIntercept: (event: unknown) => events.push(event),
    } as unknown as Parameters<typeof bashGuardGate>[0];

    expect(bashGuardGate(store, "merge_pr", { prNumber: 2165 })).toBeUndefined();
    expect(events).toEqual([]);
  });
});
