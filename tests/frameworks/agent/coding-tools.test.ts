/**
 * 测试 getCodingToolsForOtterType 和 getOtterToolNamesForType
 * 
 * A 类测试：验证工具列表的正确性
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { getCodingToolsForOtterType, getOtterToolNamesForType } from "@frameworks/agent/session-helpers";

describe("getCodingToolsForOtterType", () => {
  // Why: 函数现在返回常量数组，但测试多个输入确保没有隐藏的分支逻辑
  // 如果未来有人恢复了 otterType 分支，这些测试会捕获回归
  // F20260904：+grep/find/ls 专用工具（bash 一把梭 → 结构化搜索/浏览）
  it("big otter 应包含全部编码工具（含 grep/find/ls 专用工具）", () => {
    const tools = getCodingToolsForOtterType("big");
    expect(tools).toContain("read");
    expect(tools).toContain("write");
    expect(tools).toContain("edit");
    expect(tools).toContain("bash");
    expect(tools).toContain("grep");
    expect(tools).toContain("find");
    expect(tools).toContain("ls");
    expect(tools).toHaveLength(7);
  });

  it("small otter 应包含全部编码工具（含 grep/find/ls 专用工具）", () => {
    const tools = getCodingToolsForOtterType("small");
    expect(tools).toContain("read");
    expect(tools).toContain("write");
    expect(tools).toContain("edit");
    expect(tools).toContain("bash");
    expect(tools).toContain("grep");
    expect(tools).toContain("find");
    expect(tools).toContain("ls");
    expect(tools).toHaveLength(7);
  });

  it("undefined otterType 应按 big otter 处理", () => {
    const tools = getCodingToolsForOtterType(undefined);
    expect(tools).toContain("read");
    expect(tools).toContain("write");
    expect(tools).toContain("edit");
    expect(tools).toContain("bash");
    expect(tools).toContain("grep");
    expect(tools).toContain("find");
    expect(tools).toContain("ls");
    expect(tools).toHaveLength(7);
  });

  it("空字符串 otterType 应按 big otter 处理", () => {
    const tools = getCodingToolsForOtterType("");
    expect(tools).toContain("read");
    expect(tools).toContain("write");
    expect(tools).toContain("edit");
    expect(tools).toContain("bash");
    expect(tools).toContain("grep");
    expect(tools).toContain("find");
    expect(tools).toContain("ls");
    expect(tools).toHaveLength(7);
  });

  // night-reviewer 受限写者獭只审不写码
  it("night-reviewer otter 不持任何编码工具（只审不写码）", () => {
    expect(getCodingToolsForOtterType("night-reviewer")).toEqual([]);
  });
});

describe("getOtterToolNamesForType", () => {
  it("big otter 应包含所有工具", () => {
    const tools = getOtterToolNamesForType("big");
    expect(tools).toContain("speak");
    expect(tools).toContain("create_otter");
    expect(tools).toContain("dissolve_otter");
    expect(tools).toContain("search_memory");
    expect(tools).toContain("create_linked_resource");
    expect(tools).toContain("get_memory_detail");
    expect(tools).toContain("get_message");
    expect(tools).toContain("list_messages");
    expect(tools).toContain("search_messages");
    expect(tools).toContain("get_context");
    expect(tools).toContain("set_context");
    expect(tools).toContain("delete_context");
    expect(tools).toContain("search_terminology");
    expect(tools).toContain("add_terminology");
    expect(tools).toContain("list_artifacts");
    expect(tools).toContain("update_artifact_status");
    expect(tools).toContain("get_active_participants");
    expect(tools).toContain("get_html_card_contract");
    expect(tools).toContain("manage_healing_events");
    expect(tools).toContain("create_scheduled_task");
    expect(tools).toContain("manage_scheduled_task_pending");
    expect(tools).toContain("restart_otter");
    expect(tools).toContain("workspace_info");
    expect(tools).toContain("workspace_list");
    expect(tools).toContain("workspace_read");
    expect(tools).toContain("workspace_write");
    expect(tools).toContain("workspace_delete"); // 临时件回收机械路径
    // 记忆关系层工具
    expect(tools).toContain("link_memory");
    expect(tools).toContain("get_related");
    expect(tools).toContain("unlink_memory");
    expect(tools).toContain("yield");
    expect(tools).toContain("query_dispatch_ledger");
    expect(tools).toContain("query_signals"); // 
    expect(tools).toContain("resolve_signal"); // 裁决写路径（big）
    expect(tools).toContain("unhalt_otter"); // halt 解除（big 编排域）
    expect(tools).toContain("merge_pr"); // PR 合入授权闸（big 型唯一合入通道）
    expect(tools).toContain("track_work"); // 工作账本登记
    expect(tools).toContain("restart_service"); // 受控服务重启
    expect(tools).toContain("list_partner_pending_matters"); // 跨对话等待搭档清单（big 专属）
    expect(tools).toHaveLength(43); // +list_partner_pending_matters（42→43）
  });

  it("small otter 应包含消息/记忆/上下文/术语/产物/参与者/工作区/定时任务/自愈管理/自身重启工具，不含管理类工具", () => {
    const tools = getOtterToolNamesForType("small");
    expect(tools).toContain("speak");
    expect(tools).toContain("yield");
    expect(tools).toContain("search_memory");
    expect(tools).toContain("create_linked_resource");
    expect(tools).toContain("get_memory_detail");
    expect(tools).toContain("get_message");
    expect(tools).toContain("list_messages");
    expect(tools).toContain("search_messages");
    expect(tools).toContain("get_context");
    expect(tools).toContain("set_context");
    expect(tools).toContain("delete_context");
    expect(tools).toContain("search_terminology");
    expect(tools).toContain("add_terminology");
    expect(tools).toContain("list_artifacts");
    expect(tools).toContain("update_artifact_status");
    expect(tools).toContain("get_active_participants");
    expect(tools).toContain("get_html_card_contract");
    expect(tools).toContain("create_scheduled_task");
    expect(tools).toContain("manage_healing_events");
    expect(tools).toContain("restart_otter");
    expect(tools).toContain("workspace_info");
    expect(tools).toContain("workspace_list");
    expect(tools).toContain("workspace_read");
    expect(tools).toContain("workspace_write");
    expect(tools).toContain("workspace_delete"); // 临时件回收（大小獭均可）
    // 记忆关系层工具（大小獭都能用）
    expect(tools).toContain("link_memory");
    expect(tools).toContain("get_related");
    expect(tools).toContain("unlink_memory");
    expect(tools).toContain("query_signals"); // 小獭可查信号台账
    expect(tools).toContain("list_matters"); // 小獭可查待办板
    expect(tools).toContain("transition_matter"); // 通道 A 代执行迁移（守卫在 usecase）
    expect(tools).not.toContain("resolve_signal"); // 裁决仅 big
    expect(tools).toContain("track_work"); // 工作账本登记（大小獭都可用）
    expect(tools).toContain("restart_service"); // 受控服务重启（两型都可用）
    // list_partner_pending_matters 跨对话决策证据仅 big 型可见，small 不在名单
    expect(tools).not.toContain("list_partner_pending_matters");
    expect(tools).toHaveLength(34); // -list_partner_pending_matters（35→34，权限收窄）
    // halt_otter / resolve_signal / unhalt_otter 是编排/裁决动作，仅 big 型
    expect(tools).not.toContain("halt_otter");
    expect(tools).not.toContain("unhalt_otter"); // 解除同样仅 big
    expect(tools).not.toContain("resolve_signal"); // 
    expect(tools).not.toContain("merge_pr"); // 合入权恒在大獭呈终审链路，小獭无场景
    // 管理类工具不包含
    expect(tools).not.toContain("create_otter");
    expect(tools).not.toContain("dissolve_otter");
  });

  // 审视处置（严重发现 1）：生产环境走 manifest 路径（pi-session-factory 传 process.cwd()），
  // 此前断言未传 projectRoot 走的是 fallback——断言面与生产面不是同一个面，隔离在生产失效。
  // 本组断言走真实 manifest（仓库根 config/tool-manifest.json），与生产同构。
  // 原路径多算一级（../../../../ 落在 .claude/worktrees/ 上，无 config/ 目录），
  // 导致本组「生产路径」断言实际从未走过 manifest，一直在测 fallback（碰巧也绿）。
  // 修正为 3 级，现在真正走 worktree 根的 config/tool-manifest.json。
  it("生产路径（manifest）：small 型有 wait，但不含 big 型的编排/裁决工具", () => {
    const projectRoot = join(import.meta.dirname, "../../../"); // worktree 根
    const tools = getOtterToolNamesForType("small", undefined, projectRoot);
    expect(tools).toContain("wait");
    expect(tools).toContain("query_signals"); // 信号台账查询开放给 small
    // stock_data/paper_trade 随炒股能力移除，small 展开不得再含
    expect(tools).not.toContain("stock_data");
    expect(tools).not.toContain("paper_trade");
    expect(tools).not.toContain("halt_otter");
    expect(tools).not.toContain("unhalt_otter"); // 解除同样仅 big
    expect(tools).not.toContain("resolve_signal");
    expect(tools).not.toContain("create_otter");
    expect(tools).not.toContain("dissolve_otter");
    // （检视处置）：matter 域登记入 orchestration 后，small 展开仍不得含两工具
    // （声明现状零权限变化的测试锁定——与 halt_otter 断言同构）
    expect(tools).not.toContain("register_matter");
    expect(tools).not.toContain("matter_sweep");
  });

  it("生产路径（manifest）：big 型应含编排/裁决工具", () => {
    const projectRoot = join(import.meta.dirname, "../../../"); // worktree 根
    const allToolNames = [
      "speak", "yield", "halt_otter", "resolve_signal", "query_signals",
      "create_otter", "dissolve_otter", "search_memory",
    ];
    const tools = getOtterToolNamesForType("big", allToolNames, projectRoot);
    expect(tools).toContain("halt_otter");
    expect(tools).toContain("resolve_signal");
    expect(tools).toEqual(allToolNames); // "*" 展开为全部
  });

  it("undefined otterType 应按 big otter 处理", () => {
    const tools = getOtterToolNamesForType(undefined);
    expect(tools).toContain("create_otter");
    expect(tools).toContain("dissolve_otter");
    expect(tools).toContain("restart_otter");
    expect(tools).toContain("yield");
    expect(tools).toContain("query_dispatch_ledger");
    expect(tools).toContain("query_signals"); // 
    expect(tools).toContain("unhalt_otter"); // halt 解除（big 编排域）
    expect(tools).toContain("merge_pr"); // undefined 按 big 处理，含合入授权闸
    expect(tools).toContain("workspace_delete"); // undefined 路径同样含回收动词
    expect(tools).toContain("track_work"); // 工作账本登记
    expect(tools).toContain("restart_service"); // 受控服务重启
    expect(tools).toContain("list_partner_pending_matters"); // 跨对话等待搭档清单（big 专属）
    expect(tools).toHaveLength(43); // +list_partner_pending_matters（42→43）
  });

  // belief 迁移三工具仅 night-reviewer 可见
  describe("night-reviewer 受限写者獭白名单（P2a）", () => {
    it("fallback 路径：night-reviewer 有且仅有 speak/yield + 三迁移工具", () => {
      expect(getOtterToolNamesForType("night-reviewer")).toEqual([
        "speak", "yield", "belief_verify", "belief_reject", "belief_supersede",
      ]);
    });

    it("夜审编排阶段：belief_dispute（搭档否决打回）不在 night-reviewer 白名单（它有 belief_reject）", () => {
      expect(getOtterToolNamesForType("night-reviewer")).not.toContain("belief_dispute");
    });

    it("夜审编排阶段：belief_dispute 对 big 可见（打回执行体）/对 small 不可见（memory 组未列入）", () => {
      const universe = ["speak", "belief_dispute", "record_belief"];
      const bigTools = getOtterToolNamesForType("big", universe);
      expect(bigTools).toContain("belief_dispute"); // 不在排除集，big 的 universe 过滤后保留
      const projectRoot = join(import.meta.dirname, "../../../");
      const manifestSmall = getOtterToolNamesForType("small", undefined, projectRoot);
      expect(manifestSmall).not.toContain("belief_dispute"); // manifest memory 组未列入
      expect(manifestSmall).toContain("record_belief");
    });

    it("fallback 路径：big 白名单不含三迁移工具（registered universe 含它们也被剔除）", () => {
      const universe = ["speak", "yield", "search_memory", "belief_verify", "belief_reject", "belief_supersede"];
      const tools = getOtterToolNamesForType("big", universe);
      expect(tools).toContain("search_memory");
      expect(tools).not.toContain("belief_verify");
      expect(tools).not.toContain("belief_reject");
      expect(tools).not.toContain("belief_supersede");
    });

    it('生产路径（manifest）：big 白名单不含三迁移工具（"*" 展开后剔除）', () => {
      const projectRoot = join(import.meta.dirname, "../../../"); // worktree 根
      const universe = [...getOtterToolNamesForType("big", undefined), "belief_verify", "belief_reject", "belief_supersede"];
      const tools = getOtterToolNamesForType("big", universe, projectRoot);
      expect(tools).not.toContain("belief_verify");
      expect(tools).not.toContain("belief_reject");
      expect(tools).not.toContain("belief_supersede");
    });

    it("生产路径（manifest）：small 白名单不含三迁移工具", () => {
      const projectRoot = join(import.meta.dirname, "../../../"); // worktree 根
      const tools = getOtterToolNamesForType("small", undefined, projectRoot);
      expect(tools).not.toContain("belief_verify");
      expect(tools).not.toContain("belief_reject");
      expect(tools).not.toContain("belief_supersede");
      expect(tools).toContain("record_belief"); // 现场记录工具 small 可用（memory 组）
    });

    it("生产路径（manifest）：night-reviewer 有且仅有 5 工具，恒不依赖 manifest defaultType fallback", () => {
      const projectRoot = join(import.meta.dirname, "../../../"); // worktree 根
      const universe = ["speak", "yield", "create_otter", "belief_verify", "belief_reject", "belief_supersede", "search_memory"];
      expect(getOtterToolNamesForType("night-reviewer", universe, projectRoot)).toEqual([
        "speak", "yield", "belief_verify", "belief_reject", "belief_supersede",
      ]);
    });
  });
});
