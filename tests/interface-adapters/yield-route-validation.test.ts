/**
 * yield 路由校验错误的「参数传输丢失」引导（失败证据固化）。
 *
 * 案发现场（2026-12-09，对话 82f71e1a，大獭 kimi-256k）：
 * kimi 流式间歇性只交付 yield 参数的首个键（落地存档为合法 JSON {"to":["user"]}，
 * 无 argumentsError），outcome/reason 静默丢失 → 路由校验拒绝 → 模型原样重试
 * 8-13 次同样被截 → no_yield 耗尽 invoke failed → 自重启恢复。
 * 修复前：错误文案不区分「没传」与「传了但丢了」，模型只能空转重试。
 * 修复后：路由类错误附带传输丢失识别与熔断引导（重写一次 → 仍失败立即 restart_otter）。
 */
import { describe, expect, it } from "vitest";
import { validateFullYieldRoute, validateYieldParams } from "@interface-adapters/agent-runtime/tools/tool-factory";

const HINT_MARKERS = ["参数在传输中丢失", "restart_otter"];

describe("validateFullYieldRoute 传输丢失引导（F20261209erbom）", () => {
  it("to=['user'] 且 outcome 缺失（截断症状）→ 错误附传输丢失引导", () => {
    const err = validateFullYieldRoute({ to: ["user"], outcome: undefined, assignmentRole: undefined, decision: undefined, reason: undefined, receivedKeys: ["to"] });
    expect(err).toContain("真需搭档行动才请求接棒");
    for (const marker of HINT_MARKERS) expect(err).toContain(marker);
    // 实收回显（判别客观化）：报错点回传实收键，模型与自己的意图客观对账，不靠自述
    expect(err).toContain("实收参数键：to");
  });

  it("outcome='request_user' 但 reason 丢失（截断症状）→ 错误附传输丢失引导", () => {
    const err = validateFullYieldRoute({ to: ["user"], outcome: "request_user", assignmentRole: undefined, decision: undefined, reason: undefined, receivedKeys: ["to"] });
    expect(err).toContain("非空 reason");
    for (const marker of HINT_MARKERS) expect(err).toContain(marker);
  });

  it("outcome='close' 但 to 被截空（截断症状）→ 错误附传输丢失引导", () => {
    const err = validateFullYieldRoute({ to: ["大獭"], outcome: "close", assignmentRole: undefined, decision: undefined, reason: undefined, receivedKeys: ["to"] });
    expect(err).toContain("收尾也要写明对象");
    for (const marker of HINT_MARKERS) expect(err).toContain(marker);
  });

  it("獭间交棒带了 outcome（组合非法）→ 错误附传输丢失引导", () => {
    const err = validateFullYieldRoute({ to: ["某獭"], outcome: "request_user", assignmentRole: undefined, decision: undefined, reason: "x", receivedKeys: ["to", "outcome"] });
    expect(err).toContain("獭间交棒须给实际收件人");
    for (const marker of HINT_MARKERS) expect(err).toContain(marker);
  });

  it("合法调用不受影响：close / request_user / 獭间 / L2 拍板 均返回 null", () => {
    expect(validateFullYieldRoute({ to: ["user"], outcome: "close", assignmentRole: undefined, decision: undefined, reason: undefined, receivedKeys: ["to", "outcome"] })).toBeNull();
    expect(validateFullYieldRoute({ to: ["user"], outcome: "request_user", assignmentRole: undefined, decision: undefined, reason: "请拍板 X", receivedKeys: ["to", "outcome", "reason"] })).toBeNull();
    expect(validateFullYieldRoute({ to: ["user"], outcome: undefined, assignmentRole: undefined, decision: true, reason: "请拍板 X", receivedKeys: ["to", "expects_partner_decision", "reason"] })).toBeNull();
    expect(validateFullYieldRoute({ to: ["某獭"], outcome: undefined, assignmentRole: undefined, decision: undefined, reason: undefined, receivedKeys: ["to"] })).toBeNull();
  });

  it("类型错误（非截断症状）保持原样，不附传输丢失引导", () => {
    const err = validateFullYieldRoute({ to: ["user"], outcome: "request_user", assignmentRole: undefined, decision: "yes", reason: "x", receivedKeys: ["to", "outcome"] });
    expect(err).toContain("expects_partner_decision 必须是布尔值");
    expect(err).not.toContain("参数在传输中丢失");
  });

  it("to 非数组/缺失（首键被截时 to 整键丢失）→ validateYieldParams 附传输丢失引导", () => {
    const resp = validateYieldParams({ outcome: "close" }, false);
    expect(resp?.isError).toBe(true);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("to 必须是参与者名称数组");
    for (const marker of HINT_MARKERS) expect(text).toContain(marker);
    expect(text).toContain("实收参数键：outcome");
  });

  it("受限档收件人缺失（截断症状）→ 同样附引导", () => {
    const resp = validateYieldParams({ to: [] }, true);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("只能 yield 给 'user'");
    for (const marker of HINT_MARKERS) expect(text).toContain(marker);
    // to 存在但为空数组：回显里键在、只回显键名
    expect(text).toContain("实收参数键：to");
  });

  it("空参数对象（全键丢失）→ 回显「（空）」", () => {
    const resp = validateYieldParams({}, false);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("to 必须是参与者名称数组");
    expect(text).toContain("实收参数键：（空）");
  });

  it("受限档禁内部编排参数（模型真填了 outcome，非截断）→ 不附引导", () => {
    const resp = validateYieldParams({ to: ["user"], outcome: "close" }, true);
    const text = (resp?.content[0] as { text: string }).text;
    expect(text).toContain("不支持 outcome");
    expect(text).not.toContain("参数在传输中丢失");
  });
});
