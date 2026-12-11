/**
 * yield 路由校验——参数传输丢失引导 + 单一 to 参数语义（outcome 收敛删除后）。
 *
 * 案发现场（2026-12-09，对话 82f71e1a，大獭 kimi-256k）：
 * kimi 流式间歇性只交付 yield 参数的首个键（落地存档为合法 JSON {"to":["user"]}，
 * 无 argumentsError），其余键静默丢失 → 路由校验拒绝 → 模型原样重试 8-13 次同样被截
 * → no_yield 耗尽 invoke failed → 自重启恢复。
 *
 * 收敛为单一 `to` 参数后触发面缩小（如实标注）：丢失 reason / expects_partner_decision
 * 不再必然撞闸（reason 已放宽；只有呈递闸会因缺少 L2 标拒绝，且该拒绝文案不带本引导）。
 * 仍保留引导的分支：`to` 缺失/畸形、受限档收件人非法、assignmentRole 用于交回搭档。
 */
import { describe, expect, it } from "vitest";
import { validateFullYieldRoute, validateYieldParams } from "@interface-adapters/agent-runtime/tools/tool-factory";

const HINT_MARKERS = ["参数在传输中丢失", "restart_otter"];

describe("validateFullYieldRoute 传输丢失引导（F20261209erbom 保留部分）", () => {
  it("assignmentRole 用于交回搭档（含截断后只剩 to 的形态）→ 错误附传输丢失引导", () => {
    const err = validateFullYieldRoute({
      to: ["user"], assignmentRole: "reviewer", decision: undefined, reason: undefined, receivedKeys: ["to", "assignmentRole"],
    });
    expect(err).toContain("assignmentRole 只用于獭间派工");
    for (const marker of HINT_MARKERS) expect(err).toContain(marker);
    // 实收回显（判别客观化）：报错点回传实收键，模型与自己的意图客观对账，不靠自述
    expect(err).toContain("实收参数键：to/assignmentRole");
  });

  it("类型错误（非截断症状）保持原样，不附传输丢失引导", () => {
    const err = validateFullYieldRoute({
      to: ["user"], assignmentRole: undefined, decision: "yes", reason: "x", receivedKeys: ["to", "expects_partner_decision"],
    });
    expect(err).toContain("expects_partner_decision 必须是布尔值");
    expect(err).not.toContain("参数在传输中丢失");
  });

  it("合法调用不受影响：交回搭档 / 獭间 / L2 拍板 均返回 null", () => {
    expect(validateFullYieldRoute({ to: ["user"], assignmentRole: undefined, decision: undefined, reason: undefined, receivedKeys: ["to"] })).toBeNull();
    expect(validateFullYieldRoute({ to: ["user"], assignmentRole: undefined, decision: undefined, reason: "请看看", receivedKeys: ["to", "reason"] })).toBeNull();
    expect(validateFullYieldRoute({ to: ["user"], assignmentRole: undefined, decision: true, reason: "请拍板 X", receivedKeys: ["to", "expects_partner_decision", "reason"] })).toBeNull();
    expect(validateFullYieldRoute({ to: ["某獭"], assignmentRole: undefined, decision: undefined, reason: undefined, receivedKeys: ["to"] })).toBeNull();
  });

  it("空收件人 → 拒绝并附引导（獭间交棒必须有实际收件人）", () => {
    const err = validateFullYieldRoute({ to: [], assignmentRole: undefined, decision: undefined, reason: undefined, receivedKeys: ["to"] });
    expect(err).toContain("獭间交棒须给实际收件人");
    for (const marker of HINT_MARKERS) expect(err).toContain(marker);
  });
});

describe("yield mode 参数校验（F20261210ymode：interrupt 标急打断）", () => {
  it("mode=interrupt 缺 reason → 拒绝（理由是接收獭处置的唯一依据）", () => {
    const resp = validateYieldParams({ to: ["某獭"], mode: "interrupt" }, false);
    expect(resp?.isError).toBe(true);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("mode=interrupt");
    expect(text).toContain("reason");
  });

  it("mode=interrupt + reason 空白 → 同样拒绝", () => {
    const resp = validateYieldParams({ to: ["某獭"], mode: "interrupt", reason: "   " }, false);
    expect(resp?.isError).toBe(true);
  });

  it("mode 非法值 → 拒绝并提示两档枚举", () => {
    const resp = validateYieldParams({ to: ["某獭"], mode: "urgent" }, false);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("queue");
    expect(text).toContain("interrupt");
  });

  it("mode=interrupt + 纯 user 交棒 → 拒绝（对搭档无打断语义）；混合目标 → 通过", () => {
    const pure = validateYieldParams({ to: ["user"], mode: "interrupt", reason: "急事" }, false);
    expect(pure?.isError).toBe(true);
    expect((pure?.content[0] as { text: string }).text).toContain("纯 user 交棒");
    expect(validateYieldParams({ to: ["user", "某獭"], mode: "interrupt", reason: "急事" }, false)).toBeNull();
  });

  it("mode=interrupt + reason → 通过；mode=queue / 缺省 → 通过", () => {
    expect(validateYieldParams({ to: ["某獭"], mode: "interrupt", reason: "线上事故止血" }, false)).toBeNull();
    expect(validateYieldParams({ to: ["某獭"], mode: "queue" }, false)).toBeNull();
    expect(validateYieldParams({ to: ["某獭"] }, false)).toBeNull();
  });
});

describe("validateYieldParams——单一 to 参数语义 + 截断引导", () => {
  it("to 非数组/缺失（首键被截时 to 整键丢失）→ 附传输丢失引导与实收回显", () => {
    const resp = validateYieldParams({ reason: "x" }, false);
    expect(resp?.isError).toBe(true);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("to 必须是参与者名称数组");
    for (const marker of HINT_MARKERS) expect(text).toContain(marker);
    expect(text).toContain("实收参数键：reason");
  });

  it("空参数对象（全键丢失）→ 回显「（空）」", () => {
    const resp = validateYieldParams({}, false);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("to 必须是参与者名称数组");
    expect(text).toContain("实收参数键：（空）");
  });

  it("传已删除的 outcome → 明确提示只指定收件人（不当作截断）", () => {
    const resp = validateYieldParams({ to: ["user"], outcome: "close" }, false);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("outcome 参数已移除");
    expect(text).toContain("to: ['user']");
  });

  it("受限档收件人缺失（截断症状）→ 同样附引导", () => {
    const resp = validateYieldParams({ to: [] }, true);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("只能 yield 给 'user'");
    for (const marker of HINT_MARKERS) expect(text).toContain(marker);
    expect(text).toContain("实收参数键：to");
  });

  it("受限档传内部编排参数（模型真填了，非截断）→ 拒绝且不附引导", () => {
    // outcome 已被全局删除：所有档位统一提示「参数已移除」
    const removed = validateYieldParams({ to: ["user"], outcome: "close" }, true);
    const removedText = (removed?.content[0] as { text: string }).text;
    expect(removedText).toContain("outcome 参数已移除");
    expect(removedText).not.toContain("参数在传输中丢失");
    // 仍在参数面内但受限档不允许的项：走 restrictedYieldParamError
    const restricted = validateYieldParams({ to: ["user"], assignmentRole: "reviewer" }, true);
    const restrictedText = (restricted?.content[0] as { text: string }).text;
    expect(restrictedText).toContain("不支持 assignmentRole");
    expect(restrictedText).not.toContain("参数在传输中丢失");
  });
});
