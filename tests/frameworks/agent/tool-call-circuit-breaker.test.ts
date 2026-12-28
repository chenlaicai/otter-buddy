import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ToolCallCircuitBreaker,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  buildToolSignature,
} from "@frameworks/agent/tool-call-circuit-breaker";
import type { CircuitBreakerConfig } from "@frameworks/agent/tool-call-circuit-breaker";
import { createTestLogger } from "../../helpers/logger";

function makeConfig(overrides?: Partial<CircuitBreakerConfig>): CircuitBreakerConfig {
  return { ...DEFAULT_CIRCUIT_BREAKER_CONFIG, ...overrides };
}

describe("buildToolSignature", () => {
  it("bash 签名取命令词，参数不计（同一命令不同参数视为相同行为）", () => {
    expect(buildToolSignature("bash", { command: "git commit -m 'a'" })).toBe("bash: git commit");
    expect(buildToolSignature("bash", { command: "git commit -m '完全不同的消息'" })).toBe("bash: git commit");
  });

  it("bash 签名区分子命令（git status 与 git commit 是不同行为）", () => {
    expect(buildToolSignature("bash", { command: "git status" })).toBe("bash: git status");
    expect(buildToolSignature("bash", { command: "git commit -m x" })).toBe("bash: git commit");
  });

  it("bash 复合命令按 shell 操作符切段", () => {
    expect(buildToolSignature("bash", { command: "cd /repo && git add x && git commit -m y" }))
      .toBe("bash: cd | git add | git commit");
    expect(buildToolSignature("bash", { command: "cat a; ls -l | grep x" }))
      .toBe("bash: cat | ls | grep");
  });

  it("bash 签名跳过前导环境变量赋值与路径前缀", () => {
    expect(buildToolSignature("bash", { command: "FOO=bar /usr/bin/git status" })).toBe("bash: git status");
  });

  it("read/write/edit 签名带目标路径", () => {
    expect(buildToolSignature("read", { path: "/a.ts" })).toBe("read: /a.ts");
    expect(buildToolSignature("edit", { filePath: "/b.ts" })).toBe("edit: /b.ts");
    expect(buildToolSignature("write", { path: "/c.ts" })).toBe("write: /c.ts");
  });

  it("无参数或其他工具退化为工具名", () => {
    expect(buildToolSignature("bash")).toBe("bash");
    // 起搜案接 query 指纹（同词重搜算重复）；无参仍退化工具名
    expect(buildToolSignature("search_memory")).toBe("search_memory");
  });

  it("bash 穿透包装层与带值 flag（git -C / sudo / time 不塌缩）", () => {
    expect(buildToolSignature("bash", { command: "git -C /repoA status" })).toBe("bash: git status");
    expect(buildToolSignature("bash", { command: "git -C /repoB commit -m x" })).toBe("bash: git commit");
    expect(buildToolSignature("bash", { command: "git -c user.name=x commit -m y" })).toBe("bash: git commit");
    expect(buildToolSignature("bash", { command: "sudo git commit -m x" })).toBe("bash: git commit");
    expect(buildToolSignature("bash", { command: "sudo -E systemctl restart x" })).toBe("bash: systemctl");
    expect(buildToolSignature("bash", { command: "time npm test" })).toBe("bash: npm test");
  });

  it("write 签名含内容指纹：同路径不同内容不算重复，同内容重写算重复", () => {
    const v1 = buildToolSignature("write", { path: "/a.ts", content: "版本一" });
    const v2 = buildToolSignature("write", { path: "/a.ts", content: "版本二" });
    const v1Retry = buildToolSignature("write", { path: "/a.ts", content: "版本一" });
    expect(v1).not.toBe(v2);
    expect(v1).toBe(v1Retry);
    expect(v1).toContain("write: /a.ts#");
  });

  it("edit 签名含编辑内容指纹：同文件不同编辑不算重复，同一编辑重试算重复", () => {
    const e1 = buildToolSignature("edit", { path: "/a.ts", edits: [{ oldText: "x", newText: "y" }] });
    const e2 = buildToolSignature("edit", { path: "/a.ts", edits: [{ oldText: "x", newText: "z" }] });
    const e1Retry = buildToolSignature("edit", { path: "/a.ts", edits: [{ oldText: "x", newText: "y" }] });
    expect(e1).not.toBe(e2);
    expect(e1).toBe(e1Retry);
  });

  it("speak 签名含 body 内容指纹：不同内容不算重复，同一内容重试算重复（F20260820d338）", () => {
    const s1 = buildToolSignature("speak", { body: "## 进度汇报\n已完成 A" });
    const s2 = buildToolSignature("speak", { body: "## 进度汇报\n已完成 B" });
    const s1Retry = buildToolSignature("speak", { body: "## 进度汇报\n已完成 A" });
    expect(s1).not.toBe(s2);
    expect(s1).toBe(s1Retry);
    expect(s1).toContain("speak#");
  });

  it("speak 无 body 时退化为工具名", () => {
    expect(buildToolSignature("speak")).toBe("speak");
    expect(buildToolSignature("speak", {})).toBe("speak");
  });

  it("dissolve_otter 签名含 otterId——不同 otter 不算重复", () => {
    expect(buildToolSignature("dissolve_otter", { otterId: "otter-1" })).toBe("dissolve_otter: otter-1");
    expect(buildToolSignature("dissolve_otter", { otterId: "otter-2" })).toBe("dissolve_otter: otter-2");
    expect(buildToolSignature("dissolve_otter", { otterId: "otter-1" })).toBe("dissolve_otter: otter-1");
  });

  it("dissolve_otter 无 otterId 时退化为工具名", () => {
    expect(buildToolSignature("dissolve_otter")).toBe("dissolve_otter");
    expect(buildToolSignature("dissolve_otter", {})).toBe("dissolve_otter");
  });

  it("restart_otter 签名含 otterId——不同 otter 不算重复", () => {
    expect(buildToolSignature("restart_otter", { otterId: "otter-A" })).toBe("restart_otter: otter-A");
    expect(buildToolSignature("restart_otter", { otterId: "otter-B" })).toBe("restart_otter: otter-B");
  });

  it("create_otter 签名含 name——不同名字不算重复", () => {
    expect(buildToolSignature("create_otter", { name: "小獭甲" })).toBe("create_otter: 小獭甲");
    expect(buildToolSignature("create_otter", { name: "小獭乙" })).toBe("create_otter: 小獭乙");
    expect(buildToolSignature("create_otter", { name: "小獭甲" })).toBe("create_otter: 小獭甲");
  });

  it("create_otter 无 name 时退化为工具名", () => {
    expect(buildToolSignature("create_otter")).toBe("create_otter");
    expect(buildToolSignature("create_otter", {})).toBe("create_otter");
  });

  // ---- 带实体参数的管理工具签名 ----

  it("merge_pr 签名含 prNumber——不同 PR 不算重复", () => {
    expect(buildToolSignature("merge_pr", { prNumber: 1381 })).toBe("merge_pr: 1381");
    expect(buildToolSignature("merge_pr", { prNumber: 1382 })).toBe("merge_pr: 1382");
    expect(buildToolSignature("merge_pr")).toBe("merge_pr");
    expect(buildToolSignature("merge_pr", {})).toBe("merge_pr");
  });

  it("halt_otter/unhalt_otter 签名取 otterId，缺失时回退 otterName", () => {
    expect(buildToolSignature("halt_otter", { otterId: "ot-1" })).toBe("halt_otter: ot-1");
    expect(buildToolSignature("unhalt_otter", { otterName: "小獭甲" })).toBe("unhalt_otter: 小獭甲");
    expect(buildToolSignature("halt_otter", { otterId: "ot-1", otterName: "小獭甲" })).toBe("halt_otter: ot-1");
    expect(buildToolSignature("halt_otter", {})).toBe("halt_otter");
  });

  it("transition_matter 签名含 matter_id——不同 matter 不算重复", () => {
    expect(buildToolSignature("transition_matter", { matter_id: "M-a1b2c3d4" })).toBe("transition_matter: M-a1b2c3d4");
    expect(buildToolSignature("transition_matter", { matter_id: "M-e5f6g7h8" })).toBe("transition_matter: M-e5f6g7h8");
    expect(buildToolSignature("transition_matter", { to: "CLOSED" })).toBe("transition_matter");
  });

  it("get_message 签名含 messageId", () => {
    expect(buildToolSignature("get_message", { messageId: "msg-1" })).toBe("get_message: msg-1");
    expect(buildToolSignature("get_message", { messageId: "msg-2" })).toBe("get_message: msg-2");
    expect(buildToolSignature("get_message")).toBe("get_message");
  });

  it("get_memory_detail 签名含 ids 摘要——不同 ids 集合不算重复", () => {
    const a = buildToolSignature("get_memory_detail", { ids: ["id-1"] });
    const b = buildToolSignature("get_memory_detail", { ids: ["id-2"] });
    const aRetry = buildToolSignature("get_memory_detail", { ids: ["id-1"] });
    expect(a).toBe("get_memory_detail: id-1");
    expect(a).not.toBe(b);
    expect(a).toBe(aRetry);
    // 长列表压成 数量+指纹
    const long1 = buildToolSignature("get_memory_detail", { ids: ["i1", "i2", "i3", "i4"] });
    const long2 = buildToolSignature("get_memory_detail", { ids: ["i1", "i2", "i3", "i5"] });
    expect(long1).toContain("get_memory_detail: 4#");
    expect(long1).not.toBe(long2);
    expect(buildToolSignature("get_memory_detail", { ids: [] })).toBe("get_memory_detail");
    expect(buildToolSignature("get_memory_detail", {})).toBe("get_memory_detail");
  });

  it("get_related 签名含 entry_id", () => {
    expect(buildToolSignature("get_related", { entry_id: "e-1" })).toBe("get_related: e-1");
    expect(buildToolSignature("get_related", { entry_id: "e-2", depth: 2 })).toBe("get_related: e-2");
    expect(buildToolSignature("get_related", {})).toBe("get_related");
  });

  it("manage_healing_events 签名 = action + 过滤特征，无特征时退化为 action 级", () => {
    expect(buildToolSignature("manage_healing_events", { action: "resolve", eventIds: ["ev-1"] }))
      .toBe("manage_healing_events: resolve [ev-1]");
    expect(buildToolSignature("manage_healing_events", { action: "resolve", eventIds: ["ev-2"] }))
      .toBe("manage_healing_events: resolve [ev-2]");
    expect(buildToolSignature("manage_healing_events", { action: "batch_resolve", filterBoundIssue: 1015 }))
      .toBe("manage_healing_events: batch_resolve [bound:1015]");
    expect(buildToolSignature("manage_healing_events", { action: "batch_bind", filterErrorType: "guard_intercept", filterRuleId: "r-9" }))
      .toBe("manage_healing_events: batch_bind [r-9,guard_intercept]");
    // 无过滤特征：同 action 连发仍算重复（query 连发是卡壳语义）
    expect(buildToolSignature("manage_healing_events", { action: "query" }))
      .toBe("manage_healing_events: query");
    expect(buildToolSignature("manage_healing_events", { action: "query", status: "open" }))
      .toBe("manage_healing_events: query");
    expect(buildToolSignature("manage_healing_events", {})).toBe("manage_healing_events");
  });

  it("manage_healing_events：issueNumber / 时间窗 / bound:issue: 前缀互不混淆（#475 审视补充）", () => {
    // batch_bind 归口目标 issueNumber 入签名——bind 到不同 issue 是不同操作
    expect(buildToolSignature("manage_healing_events", { action: "batch_bind", issueNumber: 1398 }))
      .toBe("manage_healing_events: batch_bind [issue:1398]");
    expect(buildToolSignature("manage_healing_events", { action: "batch_bind", issueNumber: 1401 }))
      .not.toBe(buildToolSignature("manage_healing_events", { action: "batch_bind", issueNumber: 1398 }));
    // bound:N 与 issue:N 是不同参数不同前缀——filterBoundIssue=1015 与 issueNumber=1015 不同签名
    expect(buildToolSignature("manage_healing_events", { action: "batch_bind", filterBoundIssue: 1015 }))
      .not.toBe(buildToolSignature("manage_healing_events", { action: "batch_bind", issueNumber: 1015 }));
    // 时间窗过滤特征：不同窗分批是不同操作
    expect(buildToolSignature("manage_healing_events", { action: "batch_resolve", filterCreatedBefore: "2026-10-01T00:00:00Z" }))
      .toBe("manage_healing_events: batch_resolve [before:2026-10-01T00:00:00Z]");
    expect(buildToolSignature("manage_healing_events", { action: "batch_resolve", filterCreatedAfter: "2026-10-09T00:00:00Z" }))
      .not.toBe(buildToolSignature("manage_healing_events", { action: "batch_resolve", filterCreatedBefore: "2026-10-01T00:00:00Z" }));
    // 无效值不入签名
    expect(buildToolSignature("manage_healing_events", { action: "batch_bind", issueNumber: "NaN" }))
      .toBe("manage_healing_events: batch_bind");
  });

  it("eventIds 超 5 个收敛为「前 5 + 计数 + 指纹」——100 ID 不直拼签名（#475 审视补充）", () => {
    const many = Array.from({ length: 100 }, (_, i) => `evt-20261009-${String(i).padStart(3, "0")}`);
    const sig = buildToolSignature("manage_healing_events", { action: "resolve", eventIds: many });
    expect(sig.length).toBeLessThanOrEqual(200);
    expect(sig).toContain("+95#");
    // 全量参与指纹：增删任一 ID 换指纹
    const removed = many.slice(0, 99);
    expect(buildToolSignature("manage_healing_events", { action: "resolve", eventIds: removed }))
      .not.toBe(sig);
    const added = [...many, "evt-extra"];
    expect(buildToolSignature("manage_healing_events", { action: "resolve", eventIds: added }))
      .not.toBe(sig);
    // 同一批 100 ID 重试签名稳定
    expect(buildToolSignature("manage_healing_events", { action: "resolve", eventIds: [...many] })).toBe(sig);
    // ≤5 仍直拼
    expect(buildToolSignature("manage_healing_events", { action: "resolve", eventIds: ["ev-1", "ev-2", "ev-3", "ev-4", "ev-5"] }))
      .toBe("manage_healing_events: resolve [ev-1,ev-2,ev-3,ev-4,ev-5]");
  });

  it("超长签名出口 cap 200：截断+指纹，不同超长内容仍可区分（#475 审视补充）", () => {
    // bash 多段命令拼出超长签名
    const longBashA = Array.from({ length: 40 }, () => "git status").join(" && ");
    const sigA = buildToolSignature("bash", { command: longBashA });
    expect(sigA.length).toBeLessThanOrEqual(200);
    expect(sigA.endsWith("…") || sigA.includes("#")).toBe(true);
    const longBashB = Array.from({ length: 39 }, () => "git status").join(" && ");
    expect(buildToolSignature("bash", { command: longBashB })).not.toBe(sigA);
  });

  it("register_matter 签名含 title 内容指纹——不同标题不算重复", () => {
    const a = buildToolSignature("register_matter", { title: "修熔断误报" });
    const b = buildToolSignature("register_matter", { title: "写特性文档" });
    const aRetry = buildToolSignature("register_matter", { title: "修熔断误报" });
    expect(a).toContain("register_matter#");
    expect(a).not.toBe(b);
    expect(a).toBe(aRetry);
    expect(buildToolSignature("register_matter", {})).toBe("register_matter");
  });

  it("无参查询工具保留名称兜底（设计决策：连续 5 次无参调用正是卡壳目标语义）", () => {
    expect(buildToolSignature("get_active_participants")).toBe("get_active_participants");
    expect(buildToolSignature("get_context")).toBe("get_context");
    expect(buildToolSignature("list_matters", {})).toBe("list_matters");
    expect(buildToolSignature("list_artifacts")).toBe("list_artifacts");
  });
});

describe("buildToolSignature —— #1399 残余口子收口", () => {

  it("link_memory/unlink_memory 签名含 from→to 组合——不同记忆对不算重复（#1399）", () => {
    const a = buildToolSignature("link_memory", { from_id: "m-1", to_id: "m-2", type: "produced" });
    const b = buildToolSignature("link_memory", { from_id: "m-3", to_id: "m-4", type: "produced" });
    const aRetry = buildToolSignature("link_memory", { from_id: "m-1", to_id: "m-2", type: "relates-to" });
    expect(a).toBe("link_memory: m-1→m-2");
    expect(a).not.toBe(b);
    // 同对 relates-to 与有向边分桶（≈ 标记）：同对混 type 连发不互累计（B-3b 滑窗兜底），
    // 同桶内连发（如反复 produced）仍累计
    expect(aRetry).toBe("link_memory: m-1→m-2≈");
    // relates-to 对称边：反向建边是同义重试变体，归一累计
    expect(buildToolSignature("link_memory", { from_id: "m-2", to_id: "m-1", type: "relates-to" }))
      .toBe("link_memory: m-1→m-2≈");
    // produced 有向边：两方向独立签名（A produced B ≠ B produced A）
    expect(buildToolSignature("link_memory", { from_id: "m-2", to_id: "m-1", type: "produced" }))
      .toBe("link_memory: m-2→m-1");
    expect(buildToolSignature("link_memory", {})).toBe("link_memory");
    expect(buildToolSignature("unlink_memory", { from_id: "m-1", to_id: "m-2" })).toBe("unlink_memory: m-1→m-2");
  });

  it("workspace_read/workspace_write 签名含 path——正当批量写不同文件不误拦（#1399，healing 0b984c73 实锤）", () => {
    expect(buildToolSignature("workspace_read", { path: "draft-a.md" })).toBe("workspace_read: draft-a.md");
    expect(buildToolSignature("workspace_write", { path: "a.md", content: "内容甲" })).toMatch(/^workspace_write: a\.md#/);
    // 同一文件不同内容迭代：不同编辑不算重复（与 write 同构）
    const it1 = buildToolSignature("workspace_write", { path: "c1203.md", content: "v1 草稿" });
    const it2 = buildToolSignature("workspace_write", { path: "c1203.md", content: "v2 修订" });
    expect(it1).not.toBe(it2);
    expect(it1).toContain("workspace_write: c1203.md#");
    // 同一编辑反复重试：仍算重复（卡壳目标）
    expect(it1).toBe(buildToolSignature("workspace_write", { path: "c1203.md", content: "v1 草稿" }));
    expect(buildToolSignature("workspace_write", {})).toBe("workspace_write");
  });

  it("create_linked_resource 签名含类型+标题/url 指纹——不同产物登记不算重复（#1399）", () => {
    const fact = buildToolSignature("create_linked_resource", { resourceType: "fact", content: "某事实文本" });
    const pr = buildToolSignature("create_linked_resource", { resourceType: "pr", url: "https://x/pull/1" });
    expect(fact).toContain("create_linked_resource: fact#");
    expect(fact).not.toBe(pr);
    expect(fact).toBe(buildToolSignature("create_linked_resource", { resourceType: "fact", content: "某事实文本" }));
    expect(buildToolSignature("create_linked_resource", {})).toBe("create_linked_resource");
    // url 优先于 title——同 title 不同 url 的正当批量不算重复
    const prA = buildToolSignature("create_linked_resource", { resourceType: "pr", url: "https://x/pull/100", title: "同名登记 A" });
    const prB = buildToolSignature("create_linked_resource", { resourceType: "pr", url: "https://x/pull/101", title: "同名登记 A" });
    expect(prA).not.toBe(prB);
    // 同 url 改 title 的幂等重登记仍算重复（url 是资源主键）
    const prRetitled = buildToolSignature("create_linked_resource", { resourceType: "pr", url: "https://x/pull/100", title: "改名后" });
    expect(prRetitled).toBe(prA);
  });

  it("set_context/delete_context 签名含 key——写不同 key 连发不误报（#1399）", () => {
    expect(buildToolSignature("set_context", { key: "task_status", value: "a" })).toBe("set_context: task_status");
    expect(buildToolSignature("set_context", { key: "next_step", value: "b" })).toBe("set_context: next_step");
    // 同 key 更新：仍算重复（同 key 反复写正是值得提醒的模式）
    expect(buildToolSignature("set_context", { key: "task_status", value: "c" }))
      .toBe(buildToolSignature("set_context", { key: "task_status", value: "d" }));
    expect(buildToolSignature("delete_context", { key: "task_status" })).toBe("delete_context: task_status");
    expect(buildToolSignature("set_context", {})).toBe("set_context");
  });

  it("search_* 签名含 query 内容指纹——换关键词重搜不算重复（#1399，与 speak 同构）", () => {
    const q1 = buildToolSignature("search_memory", { query: "分支改名" });
    const q2 = buildToolSignature("search_memory", { query: "配额观察" });
    expect(q1).toContain("search_memory#");
    expect(q1).not.toBe(q2);
    expect(q1).toBe(buildToolSignature("search_memory", { query: "分支改名" }));
    // 同关键词反复重搜：算重复（换着法子搜不到才该换策略）
    expect(buildToolSignature("search_messages", { query: "x" })).toContain("search_messages#");
    expect(buildToolSignature("search_terminology", { query: "y" })).toContain("search_terminology#");
    expect(buildToolSignature("search_memory", {})).toBe("search_memory");
  });
});

describe("buildToolSignature —— #1761 批量处置收口", () => {
  it("update_artifact_status 按产物与目标状态分签名，同操作重试仍重复", () => {
    const first = buildToolSignature("update_artifact_status", { artifactId: "artifact-1", status: "archived" });
    const other = buildToolSignature("update_artifact_status", { artifactId: "artifact-2", status: "archived" });
    const nextState = buildToolSignature("update_artifact_status", { artifactId: "artifact-1", status: "superseded" });
    expect(first).not.toBe(other);
    expect(first).not.toBe(nextState);
    expect(first).toBe(buildToolSignature("update_artifact_status", { artifactId: "artifact-1", status: "archived" }));
    expect(buildToolSignature("update_artifact_status", {})).toBe("update_artifact_status");
  });

  it("连续归档不同产物不触发连续同构拦截", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 7; i++) {
      expect(cb.check("update_artifact_status", { artifactId: `artifact-${i}`, status: "archived" }).action).toBe("allow");
    }
  });

  it("同一产物同一状态反复更新仍触发连续同构拦截", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 5; i++) {
      expect(cb.check("update_artifact_status", { artifactId: "artifact-1", status: "archived" }).action).toBe("allow");
    }
    expect(cb.check("update_artifact_status", { artifactId: "artifact-1", status: "archived" }).action).toBe("steer");
  });
});

describe("buildToolSignature —— #1895 archive_artifact_for_reconciliation 签名", () => {
  it("按 artifactId 分签名，evidence 不入签名", () => {
    expect(buildToolSignature("archive_artifact_for_reconciliation", { artifactId: "a-1", evidence: "gh pr view 1801 --json state" }))
      .toBe("archive_artifact_for_reconciliation: a-1");
    expect(buildToolSignature("archive_artifact_for_reconciliation", { artifactId: "a-2", evidence: "worktree 路径不存在" }))
      .toBe("archive_artifact_for_reconciliation: a-2");
    // 同一产物不同 evidence 仍是同一归档目标，同签名（幂等重试值得提醒）。
    expect(buildToolSignature("archive_artifact_for_reconciliation", { artifactId: "a-1", evidence: "other evidence" }))
      .toBe("archive_artifact_for_reconciliation: a-1");
    expect(buildToolSignature("archive_artifact_for_reconciliation", {})).toBe("archive_artifact_for_reconciliation");
  });

  it("同日连续归档不同产物不触发连续同构拦截（#1895 现场）", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 8; i++) {
      expect(cb.check("archive_artifact_for_reconciliation", { artifactId: `artifact-${i}`, evidence: `evidence-${i}` }).action).toBe("allow");
    }
  });

  it("同一产物反复归档仍触发连续同构拦截", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 5; i++) {
      expect(cb.check("archive_artifact_for_reconciliation", { artifactId: "artifact-1", evidence: "e" }).action).toBe("allow");
    }
    expect(cb.check("archive_artifact_for_reconciliation", { artifactId: "artifact-1", evidence: "e" }).action).toBe("steer");
  });
});

describe("buildToolSignature —— #1895 同族收口（五个带实体工具入表）", () => {
  it("resolve_signal 按 signalId 分签名", () => {
    expect(buildToolSignature("resolve_signal", { signalId: "sig-1", status: "resolved", resolution: "r" })).toBe("resolve_signal: sig-1");
    expect(buildToolSignature("resolve_signal", { signalId: "sig-2", status: "dismissed", resolution: "r" })).toBe("resolve_signal: sig-2");
    expect(buildToolSignature("resolve_signal", {})).toBe("resolve_signal");
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 6; i++) {
      expect(cb.check("resolve_signal", { signalId: `sig-${i}`, status: "resolved", resolution: "r" }).action).toBe("allow");
    }
  });

  it("triage_signal 单条按 signalId（number）分签名，批量按动作+过滤特征分签名", () => {
    expect(buildToolSignature("triage_signal", { signalId: 101, action: "dismiss", note: "n" })).toBe("triage_signal: 101");
    expect(buildToolSignature("triage_signal", { signalId: 102, action: "dismiss", note: "n" })).toBe("triage_signal: 102");
    expect(buildToolSignature("triage_signal", { action: "batch_bind", issueNumber: 11 })).toBe("triage_signal: batch_bind [issue:11]");
    expect(buildToolSignature("triage_signal", { action: "batch_bind", issueNumber: 22 })).toBe("triage_signal: batch_bind [issue:22]");
    expect(buildToolSignature("triage_signal", { action: "batch_dismiss", filterSignalType: "x" })).toBe("triage_signal: batch_dismiss [type:x]");
    expect(buildToolSignature("triage_signal", { action: "batch_dismiss", filterSignalType: "y" })).toBe("triage_signal: batch_dismiss [type:y]");
    expect(buildToolSignature("triage_signal", { action: "batch_dismiss" })).toBe("triage_signal: batch_dismiss");
    expect(buildToolSignature("triage_signal", {})).toBe("triage_signal");
  });

  it("get_context 按 key 分签名（与 set/delete 对称），不传 key 退回工具名", () => {
    expect(buildToolSignature("get_context", { key: "task_status" })).toBe("get_context: task_status");
    expect(buildToolSignature("get_context", { key: "next_step" })).toBe("get_context: next_step");
    expect(buildToolSignature("get_context", {})).toBe("get_context");
  });

  it("add_terminology 按 term 分签名", () => {
    expect(buildToolSignature("add_terminology", { term: "海獭", definition: "d" })).toBe("add_terminology: 海獭");
    expect(buildToolSignature("add_terminology", { term: "搭档", definition: "d" })).toBe("add_terminology: 搭档");
    expect(buildToolSignature("add_terminology", {})).toBe("add_terminology");
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 6; i++) {
      expect(cb.check("add_terminology", { term: `term-${i}`, definition: "d" }).action).toBe("allow");
    }
  });

  it("create_scheduled_task 按 name 分签名", () => {
    expect(buildToolSignature("create_scheduled_task", { name: "每日摘要", body: "b" })).toBe("create_scheduled_task: 每日摘要");
    expect(buildToolSignature("create_scheduled_task", { name: "定时提醒", body: "b" })).toBe("create_scheduled_task: 定时提醒");
    expect(buildToolSignature("create_scheduled_task", {})).toBe("create_scheduled_task");
  });
});

describe("buildToolSignature —— #1802 workspace_delete 清理签名", () => {
  it("连续清理不同 path 不触发连续同构拦截", () => {
    expect(buildToolSignature("workspace_delete", { path: "review-1782", recursive: true })).toBe("workspace_delete: review-1782");
    // recursive 不改变删除目标；同目标重试仍须归入同一签名。
    expect(buildToolSignature("workspace_delete", { path: "review-1782", recursive: false })).toBe("workspace_delete: review-1782");
    expect(buildToolSignature("workspace_delete", {})).toBe("workspace_delete");
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 7; i++) {
      expect(cb.check("workspace_delete", { path: `cleanup-${i}`, recursive: true }).action).toBe("allow");
    }
  });

  it("同一 path 反复删除仍触发连续同构拦截", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 5; i++) {
      expect(cb.check("workspace_delete", { path: "same-target", recursive: true }).action).toBe("allow");
    }
    expect(cb.check("workspace_delete", { path: "same-target", recursive: true }).action).toBe("steer");
  });
});

describe("buildToolSignature —— #1767 workspace_list 列举签名", () => {
  it("连续列举不同 path 不触发连续同构拦截", () => {
    expect(buildToolSignature("workspace_list", { path: "review-a" })).toBe("workspace_list: review-a");
    expect(buildToolSignature("workspace_list", {})).toBe("workspace_list");
    expect(buildToolSignature("workspace_list", { path: "" })).toBe("workspace_list");
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 7; i++) {
      expect(cb.check("workspace_list", { path: `cleanup-${i}` }).action).toBe("allow");
    }
  });

  it("同一 path 反复列举仍触发连续同构拦截", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 5; i++) {
      expect(cb.check("workspace_list", { path: "same-target" }).action).toBe("allow");
    }
    expect(cb.check("workspace_list", { path: "same-target" }).action).toBe("steer");
  });
});

describe("ToolCallCircuitBreaker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows tool calls under threshold (AC-7: normal execution unaffected)", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "otter-1", createTestLogger());
    for (let i = 0; i < 19; i++) {
      const result = cb.check(`tool_${i}`);
      expect(result.action).toBe("allow");
      expect(result.blocked).toBe(false);
    }
  });

  it("triggers steer on consecutive identical signatures (AC-4: B-3)", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 3 }),
      "otter-1",
      createTestLogger(),
    );

    // First 3 calls: allow
    expect(cb.check("search_memory").action).toBe("allow");
    expect(cb.check("search_memory").action).toBe("allow");
    expect(cb.check("search_memory").action).toBe("allow");

    // 4th consecutive: steer
    const result = cb.check("search_memory");
    expect(result.action).toBe("steer");
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("search_memory");
    expect(result.reason).toContain("4");
  });

  it("bash 连续调用不同命令不算重复（正常工作序列不误报）", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 3 }),
      "otter-1",
      createTestLogger(),
    );

    // 模拟排查现场：bash 连击但每条命令不同
    const commands = [
      "git status",
      "git add x && git commit -m a",
      "git branch --show-current",
      "git checkout -b feat && git commit -m b",
      "cat .husky/commit-msg",
      "ls .githooks",
      "cat package.json",
    ];
    for (const command of commands) {
      expect(cb.check("bash", { command }).action).toBe("allow");
    }
  });

  it("bash 同一命令反复执行才累计（真卡壳抓得住）", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 3 }),
      "otter-1",
      createTestLogger(),
    );

    const retry = () => cb.check("bash", { command: "git commit -m '重试'" });
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("allow");

    const result = retry();
    expect(result.action).toBe("steer");
    expect(result.reason).toContain("bash: git commit");
  });

  it("resets consecutive count when tool changes", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 3 }),
      "otter-1",
      createTestLogger(),
    );

    expect(cb.check("tool_a").action).toBe("allow");
    expect(cb.check("tool_a").action).toBe("allow");
    expect(cb.check("tool_a").action).toBe("allow");

    // Different tool resets counter
    expect(cb.check("tool_b").action).toBe("allow");

    // Can call tool_a again without triggering
    expect(cb.check("tool_a").action).toBe("allow");
  });

  it("批量解散 8 只 otter 不误报重复——每只 otterId 不同，签名各异 (#464)", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig(),
      "big-otter",
      createTestLogger(),
    );

    // 模拟大獭批量解散 8 只小獭
    for (let i = 1; i <= 8; i++) {
      const result = cb.check("dissolve_otter", { otterId: `small-otter-${i}` });
      expect(result.action).toBe("allow");
    }
  });

  it("真正重复解散同一只 otter 仍能检测 (#464 边界)", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 3 }),
      "big-otter",
      createTestLogger(),
    );

    const retry = () => cb.check("dissolve_otter", { otterId: "small-otter-1" });
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("allow");
    // 第 4 次重复解散同一只 → steer
    expect(retry().action).toBe("steer");
  });

  it("批量管理操作不同实体不误报——PR 合入/halt/迁移 matter 混合序列 (#475)", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig(),
      "big-otter",
      createTestLogger(),
    );

    for (let i = 1; i <= 6; i++) {
      expect(cb.check("merge_pr", { prNumber: 1300 + i }).action).toBe("allow");
      expect(cb.check("halt_otter", { otterId: `ot-${i}` }).action).toBe("allow");
      expect(cb.check("transition_matter", { matter_id: `M-${i}` }).action).toBe("allow");
      expect(cb.check("manage_healing_events", { action: "resolve", eventIds: [`ev-${i}`] }).action).toBe("allow");
    }
  });

  it("同一实体连续操作仍累计——merge 同一 PR 超限触发 steer (#475 边界)", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 3 }),
      "big-otter",
      createTestLogger(),
    );

    const retry = () => cb.check("merge_pr", { prNumber: 1381 });
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("steer");
  });
});

describe("ToolCallCircuitBreaker — 两档制与签名判据", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("steer 后行为纠正（出现 allow）即解除警告状态，不升级 terminate", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 2, maxRepeatAfterWarning: 2 }),
      "otter-1",
      createTestLogger(),
    );

    // 3 次相同 → 第 3 次 steer（strike 1）
    cb.check("bash", { command: "git commit -m x" });
    cb.check("bash", { command: "git commit -m x" });
    expect(cb.check("bash", { command: "git commit -m x" }).action).toBe("steer");

    // 纠正：换成其他命令 → allow 清零 strikes
    expect(cb.check("bash", { command: "git status" }).action).toBe("allow");

    // 再次进入相同循环：重新从 steer 起步，而非直接 terminate
    cb.check("bash", { command: "git commit -m x" });
    cb.check("bash", { command: "git commit -m x" });
    expect(cb.check("bash", { command: "git commit -m x" }).action).toBe("steer");
  });

  it("steer 警告后继续触发满 maxRepeatAfterWarning 次则 terminate（两档制）", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 2, maxRepeatAfterWarning: 3 }),
      "otter-1",
      createTestLogger(),
    );

    const stuck = () => cb.check("bash", { command: "git commit -m x" });
    stuck();
    stuck();
    // 第 3 次起 steer（strike 1,2,3）
    expect(stuck().action).toBe("steer");
    expect(stuck().action).toBe("steer");
    expect(stuck().action).toBe("steer");

    // 第 4 次 steer（strike 4 > 3）→ terminate
    const result = stuck();
    expect(result.action).toBe("terminate");
    expect(result.trigger).toBe("ignored_steer");
    expect(result.reason).toContain("steers ignored");
  });

  it("同一文件的不同编辑连续执行不算重复（重构场景不误杀）", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 3 }),
      "otter-1",
      createTestLogger(),
    );

    for (let i = 0; i < 7; i++) {
      const result = cb.check("edit", { path: "/a.ts", edits: [{ oldText: `old_${i}`, newText: `new_${i}` }] });
      expect(result.action).toBe("allow");
    }
  });

  it("同一编辑反复重试才累计（edit 卡壳抓得住）", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({ maxConsecutiveIdentical: 3 }),
      "otter-1",
      createTestLogger(),
    );

    const retry = () => cb.check("edit", { path: "/a.ts", edits: [{ oldText: "x", newText: "y" }] });
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("allow");
    expect(retry().action).toBe("allow");

    const result = retry();
    expect(result.action).toBe("steer");
    expect(result.reason).toContain("edit: /a.ts#");
  });

  it("滑窗 steer 被持续无视也会升级为 terminate（全局 strike 覆盖跨规则路径；F20261027cbfp 更新：滑窗 steer 清窗后需重灌满 windowSize*repeat 才再次命中，终止点后移但仍在）", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({
        slidingWindowSize: 6,
        slidingWindowRepeat: 3,
        maxRepeatAfterWarning: 2,
      }),
      "otter-1",
      createTestLogger(),
    );

    // A-B-C 交替：旧版每次 check 命中即 strike+1（旧 20 次内必 terminate）；
    // 后：滑窗 steer 清窗 → 重灌满 18 条才再次命中（strike+1）→
    // strike 3 > maxRepeatAfterWarning=2 → terminate。约需 18×3+18 次调用。
    const tools = ["A", "B", "C"];
    let lastAction = "";
    let terminatedAt = -1;
    for (let i = 0; i < 120; i++) {
      lastAction = cb.check(tools[i % 3]).action;
      if (lastAction === "terminate") { terminatedAt = i; break; }
    }
    expect(lastAction).toBe("terminate");
    expect(terminatedAt).toBeGreaterThan(20); // 终止点后移是修复的预期代价（误伤逃生 vs 真循环晚断）
  });

  it("detects sliding window cross-tool alternating loop (AC-8: B-3b；F20261027cbfp 更新：首命中后清窗，检测能力不变、命中节奏变化)", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({
        slidingWindowSize: 6,
        slidingWindowRepeat: 3,
      }),
      "otter-1",
      createTestLogger(),
    );

    // A-B-C ×6（18 次调用）触发首次滑窗 steer（能力断言保留：跨工具交替循环抓得住）
    let steerSeen = false;
    let steerResult: { blocked?: boolean; reason?: string } | null = null;
    const tools = ["A", "B", "C"];
    for (let i = 0; i < 18; i++) {
      const result = cb.check(tools[i % 3]);
      if (result.action === "steer") { steerSeen = true; steerResult = result; break; }
    }
    expect(steerSeen).toBe(true);
    expect(steerResult?.blocked).toBe(true); // 旧 AC-8 能力断言回补
    expect(steerResult?.reason).toContain("Repeating tool call pattern");
    // steer 后清窗进入未成熟期——紧接着的同模式调用不再连发 steer
    //（重灌满 18 条前不判定），这是修复「窗口残留致 strike 快速涨满」的预期行为。
    const after = cb.check("A");
    expect(after.action).toBe("allow");
  });

  it("does not trigger sliding window for non-repeating patterns", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({
        slidingWindowSize: 6,
        slidingWindowRepeat: 3,
      }),
      "otter-1",
      createTestLogger(),
    );

    // Different tools each time: no repeating pattern
    for (let i = 0; i < 18; i++) {
      const result = cb.check(`unique_tool_${i}`);
      expect(result.action).toBe("allow");
    }
  });

  it("records call history as signatures (B-6)", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "otter-1", createTestLogger());

    cb.check("bash", { command: "git status" });
    cb.check("read", { path: "/a.ts" });
    cb.check("tool_a");

    expect(cb.getCallHistory()).toEqual(["bash: git status", "read: /a.ts", "tool_a"]);
  });

  it("metadata has no circuitReason when under limit", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "otter-1", createTestLogger());

    cb.check("tool_1");

    const meta = cb.getMetadata();
    expect(meta.totalCalls).toBe(1);
    expect(meta.circuitReason).toBeUndefined();
  });

  it("getCallHistory returns a copy, not a reference", () => {
    const cb = new ToolCallCircuitBreaker(makeConfig(), "otter-1", createTestLogger());
    cb.check("tool_a");

    const history = cb.getCallHistory();
    history.push("injected");

    expect(cb.getCallHistory()).toEqual(["tool_a"]);
  });
});

describe("F20261027cbfp：滑窗误伤修复（#1653）", () => {
  it("steer 后獭改换全新调用序列应恢复自由——不再被残留窗口拖入 terminate", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({
        slidingWindowSize: 6,
        slidingWindowRepeat: 3,
        maxRepeatAfterWarning: 5,
      }),
      "otter-1",
      createTestLogger(),
    );

    // 正当但形态重复的节奏流：read 同文件（签名无 offset 维度）与 grep 交替 ×18 → 滑窗命中 steer
    let steered = false;
    for (let i = 0; i < 18; i++) {
      const r = cb.check("read", { path: "/a.ts" });
      if (r.action === "steer") steered = true;
      const g = cb.check("grep", { pattern: "x", path: "/a" });
      if (g.action === "steer") steered = true;
    }
    expect(steered).toBe(true); // 前置确认：确实命中了滑窗 steer

    // 獭响应警告：改用全新调用序列（新工具新参数）
    // 修复前：窗口残留旧记录，每次检查继续命中 → strike 涨满 → terminate（死刑链）
    // 修复后：steer 时清空窗口，新序列 allow → strike 清零 → 恢复自由
    let terminated = false;
    let allowedCount = 0;
    for (let i = 0; i < 12; i++) {
      const r = cb.check(`unique_tool_${i}`, { arg: `v${i}` });
      if (r.action === "terminate") terminated = true;
      if (r.action === "allow") allowedCount++;
    }
    expect(terminated).toBe(false);
    expect(allowedCount).toBe(12);
  });

  it("真死循环持续无视 steer 仍升级 terminate（防护不弱化）", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({
        slidingWindowSize: 6,
        slidingWindowRepeat: 3,
        maxRepeatAfterWarning: 5,
      }),
      "otter-1",
      createTestLogger(),
    );

    // A-B 无限交替：steer 清窗后窗口重新积累再次命中，strike 累计满 6 次 → terminate
    let lastAction = "";
    for (let i = 0; i < 130; i++) {
      lastAction = cb.check(i % 2 === 0 ? "A" : "B").action;
      if (lastAction === "terminate") break;
    }
    expect(lastAction).toBe("terminate");
  });

  it("S1 回归：B-3 连发+变调穿插的间歇复犯——同签名第 2 次 steer 标记 repeatOffender（交由门物理拦截）", () => {
    const cb = new ToolCallCircuitBreaker(
      makeConfig({
        slidingWindowSize: 6,
        slidingWindowRepeat: 3,
        maxRepeatAfterWarning: 5,
      }),
      "otter-1",
      createTestLogger(),
    );

    // 检视实证逃逸构造：[clr×6 + 7 个变化工具]×周期。
    // 无 repeatOffender 时：strike 每周期被穿插 allow 洗掉、滑窗多重集永不命中 → 780 次 0 terminate
    let clrSteerCount = 0;
    let repeatOffenderSeenAt = -1;
    let terminated = false;
    for (let cycle = 0; cycle < 60 && !terminated; cycle++) {
      for (let i = 0; i < 6; i++) {
        const r = cb.check("create_linked_resource");
        if (r.action === "steer") {
          clrSteerCount++;
          if (r.repeatOffender && repeatOffenderSeenAt < 0) repeatOffenderSeenAt = cycle;
        }
        if (r.action === "terminate") { terminated = true; break; }
      }
      // 7 个变化工具（每周期全新签名）——LLM 复犯时的天然穿插形态
      for (let i = 0; i < 7; i++) {
        const r = cb.check(`vary_${cycle}_${i}`);
        if (r.action === "terminate") { terminated = true; break; }
      }
    }
    // 不再依赖 terminate 兑住：第 2 次复犯即打 repeatOffender 标记（门拉黑物理拦截）
    expect(clrSteerCount).toBeGreaterThanOrEqual(2);
    expect(repeatOffenderSeenAt).toBe(1); // 第 2 个周期即标记（逃逸窗口从无界降到 ~2 周期）
  });
});

describe("buildToolSignature —— #2123 archive_artifact_for_reconciliation 批量 items 签名", () => {
  it("不同 items 批次签名不同且与顺序无关（连续归档多批不触发同构 steer），同一批重发仍累计", () => {
    const batch1 = { items: [{ artifactId: "a-1", evidence: "MERGED" }, { artifactId: "a-2", evidence: "MERGED" }] };
    const batch1Reordered = { items: [{ artifactId: "a-2", evidence: "MERGED" }, { artifactId: "a-1", evidence: "MERGED" }] };
    const batch2 = { items: [{ artifactId: "a-3", evidence: "MERGED" }, { artifactId: "a-4", evidence: "MERGED" }] };
    const s1 = buildToolSignature("archive_artifact_for_reconciliation", batch1);
    const s2 = buildToolSignature("archive_artifact_for_reconciliation", batch2);
    expect(s1).not.toBe(s2);
    expect(buildToolSignature("archive_artifact_for_reconciliation", batch1Reordered)).toBe(s1);
    expect(s1).toContain("archive_artifact_for_reconciliation: batch#2#");

    // 大批次跑完后仅对失败子集换 evidence 重试：子集条数/集合变化 → 签名不同，不误计整批额度
    const bigBatch = { items: Array.from({ length: 10 }, (_, i) => ({ artifactId: `f-${i}`, evidence: "MERGED" })) };
    const retryFailedTwo = { items: [{ artifactId: "f-3", evidence: "补充 MERGED 证据A" }, { artifactId: "f-7", evidence: "补充 MERGED 证据B" }] };
    expect(buildToolSignature("archive_artifact_for_reconciliation", retryFailedTwo))
      .not.toBe(buildToolSignature("archive_artifact_for_reconciliation", bigBatch));

    const cb = new ToolCallCircuitBreaker(makeConfig(), "big-otter", createTestLogger());
    for (let i = 0; i < 8; i++) {
      expect(cb.check("archive_artifact_for_reconciliation", {
        items: [{ artifactId: `b-${i}-1`, evidence: "MERGED" }, { artifactId: `b-${i}-2`, evidence: "MERGED" }],
      }).action).toBe("allow");
    }
    for (let i = 0; i < 5; i++) {
      expect(cb.check("archive_artifact_for_reconciliation", batch1).action).toBe("allow");
    }
    expect(cb.check("archive_artifact_for_reconciliation", batch1).action).toBe("steer");
  });
});
