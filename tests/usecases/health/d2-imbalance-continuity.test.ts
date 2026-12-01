import { describe, it, expect } from "vitest";
import {
  scoreD2,
  imbalancePenalty,
} from "@usecases/health/health-score";

/**
 * #2021 D2 失衡连续化——失败用例固化（修复前先跑，证布尔阶跃缺陷）
 *
 * 现场（health_snapshots 实测，排查报告 2026-12-01）：
 * - 11-23 扫描窗口 bugfix:feature = 264:132 = 2.000 → imbalance=true（扣 20），rr=28.90% → D2=7.75
 * - 11-24 扫描窗口 bugfix:feature = 269:139 = 1.935 → imbalance=false（扣 0），rr=29.45% → D2=26.38
 * - 相邻扫描日 D2 跳 +18.62，超 7 日噪声带上带（7.75），误报 issue
 * 根因：isImbalanceTriggered 是布尔阶跃（ratio≥2 → 全额扣 20），ratio 压线微扰即 ±20 分跳变。
 * 修复语义：连续惩罚 clamp((ratio−2)×40, 0, 20)——2.0→0、2.125→5、2.5→20（封顶与原布尔等值）。
 */
describe("D2 失衡连续惩罚（#2021：布尔阶跃致单日 ±20 破带误报）", () => {
  const d2 = (bugfix: number, feature: number, reworkRate: number) =>
    scoreD2(reworkRate, imbalancePenalty(bugfix, feature));

  it("失败证据（修复前编译失败）：imbalancePenalty 未导出即红——修复后本 describe 全绿", () => {
    // 占位断言：真值验证在下方各 it；本条保证 import 失败时整个 describe 可见
    expect(imbalancePenalty).toBeTypeOf("function");
  });

  it("压线微扰不产生大跳变：#2021 现场输入（264:132→269:139）D2 跳幅 < 3", () => {
    const day23 = d2(264, 132, 0.288986); // ratio 2.000，原布尔版 D2=7.75
    const day24 = d2(269, 139, 0.294492); // ratio 1.935，原布尔版 D2=26.38
    expect(Math.abs(day24 - day23)).toBeLessThan(3);
  });

  it("ratio 2.0 阈值零点：恰好压线无惩罚", () => {
    expect(imbalancePenalty(40, 20)).toBe(0);
  });

  it("线性爬升：2.125 → 5 分、2.25 → 10 分", () => {
    expect(imbalancePenalty(42.5, 20)).toBeCloseTo(5, 5);
    expect(imbalancePenalty(45, 20)).toBeCloseTo(10, 5);
  });

  it("2.5 封顶：与原布尔锚点等值（重度失衡罚满 20）", () => {
    expect(imbalancePenalty(50, 20)).toBe(20);
    expect(imbalancePenalty(60, 20)).toBe(20); // 超顶 clamp
  });

  it("ratio<2 无惩罚（11-24 实际形态 269:139=1.935）", () => {
    expect(imbalancePenalty(269, 139)).toBe(0);
  });

  it("feature=0（无 feature 类 commit）不触发惩罚", () => {
    expect(imbalancePenalty(10, 0)).toBe(0);
  });

  it("reworkRate 惩罚与失衡惩罚叠加：rr=0.20 + ratio=2.25 → 100-50-10=40", () => {
    expect(scoreD2(0.20, imbalancePenalty(45, 20))).toBeCloseTo(40, 5);
  });

  it("attribution 带比值与扣分（经 computeHealthScore 由集成测试覆盖，此处验证公式锚点）", () => {
    // 11-23 真实形态重放：压线 2.0 → 只罚线性爬升值，不再全额扣 20
    expect(scoreD2(0.288986, imbalancePenalty(264, 132))).toBeCloseTo(27.75, 1);
  });
});
