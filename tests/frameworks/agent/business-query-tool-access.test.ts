/**
 * F20261203bizqr 业务查询工具的注册与可见性边界（基线红测试）。
 *
 * 验收锚点（特性文档「不绕过任何权限」行）：
 * - find_pr_artifacts / get_rhi_score_history 注册进真实工具全集；
 * - 仅内部 big 可发现（manifest "*" 展开）；small / night-reviewer / restricted
 *   即使知道工具名也不在白名单内（不可执行）；
 * - get_rhi_score_history 条件注册：healthSnapshotRepo 未注入时不出现。
 *
 * 本文件只 import 既有模块——在未实现基线上以断言失败（非 import error）证明能力缺口。
 */
import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { getOtterToolNamesForType } from "@frameworks/agent/session-helpers";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import { HealthSnapshotRepository } from "@usecases/health/health-snapshot-repository";
import type { ToolContext } from "@usecases/ports/agent-tools";
import { createTestDb } from "../../helpers/db";

const NEW_TOOLS = ["find_pr_artifacts", "get_rhi_score_history"] as const;
const projectRoot = join(import.meta.dirname, "../../../");

/** 与生产 buildOtterToolWhitelist 同构：占位 ctx + 条件注册依赖 */
function registeredUniverse(opts: { withHealthSnapshotRepo: boolean }): string[] {
  const db = createTestDb();
  try {
    const ctx = {
      client: undefined,
      otterId: "",
      conversationId: "",
      currentMessageId: "",
      ...(opts.withHealthSnapshotRepo ? { healthSnapshotRepo: new HealthSnapshotRepository(db) } : {}),
    } as unknown as ToolContext;
    return createTools(ctx).map((t) => t.name);
  } finally {
    db.close();
  }
}

describe("F20261203bizqr 业务查询工具：注册与角色可见性", () => {
  it("注册全集（healthSnapshotRepo 注入时）含 find_pr_artifacts 与 get_rhi_score_history", () => {
    const names = registeredUniverse({ withHealthSnapshotRepo: true });
    expect(names).toContain("find_pr_artifacts");
    expect(names).toContain("get_rhi_score_history");
  });

  it("healthSnapshotRepo 未注入时 get_rhi_score_history 不注册（条件注册回归）", () => {
    const names = registeredUniverse({ withHealthSnapshotRepo: false });
    expect(names).not.toContain("get_rhi_score_history");
  });

  it("生产路径（manifest）：big 型可发现两个新工具", () => {
    const universe = registeredUniverse({ withHealthSnapshotRepo: true });
    const big = getOtterToolNamesForType("big", universe, projectRoot);
    for (const name of NEW_TOOLS) expect(big).toContain(name);
  });

  it("生产路径（manifest）：small 型即使知道工具名也拿不到新工具", () => {
    const universe = registeredUniverse({ withHealthSnapshotRepo: true });
    const small = getOtterToolNamesForType("small", universe, projectRoot);
    for (const name of NEW_TOOLS) expect(small).not.toContain(name);
  });

  it("night-reviewer 恒 5 工具，不含新工具（不依赖 manifest fallback）", () => {
    const universe = ["speak", "yield", ...NEW_TOOLS];
    const names = getOtterToolNamesForType("night-reviewer", universe, projectRoot);
    for (const name of NEW_TOOLS) expect(names).not.toContain(name);
  });

  it("restricted 外部会话只有 speak/yield，不含新工具", () => {
    const universe = ["speak", "yield", ...NEW_TOOLS];
    const names = getOtterToolNamesForType("big", universe, projectRoot, undefined, "restricted");
    for (const name of NEW_TOOLS) expect(names).not.toContain(name);
  });

  it("fallback 路径（manifest 缺失）：big 名单含新工具，small 名单不含", () => {
    const big = getOtterToolNamesForType("big");
    const small = getOtterToolNamesForType("small");
    for (const name of NEW_TOOLS) {
      expect(big).toContain(name);
      expect(small).not.toContain(name);
    }
  });
});
