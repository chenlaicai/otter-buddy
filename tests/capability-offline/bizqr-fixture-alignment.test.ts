import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * #2114 delta 收口·业务预检（零模型静态对照）：
 * capability 健康用例的播种/窗口/断言日期必须同源同 T0——消除「播种 utcDate(4) 却从
 * utcDate(3) 读并对 utcDate(3) 非空断言」错位与多次 Date.now() 跨午夜漂移。
 * 这是元测试：直接扫描用例源码，错位即红，不等真跑暴露。
 */
const SRC = fs.readFileSync(
  path.join(__dirname, "../capability/business-query.capability.test.ts"),
  "utf8",
);

describe("bizqr 夹具/窗口对齐（静态对照，无模型）", () => {
  it("参考时刻冻结：utcDate 基于单一 T0，非每次 Date.now()", () => {
    expect(SRC).toContain("const T0 = Date.now();");
    expect(SRC).not.toContain("Date.now() - daysAgo");
  });
  it("播种日期集 = {前天全维, 大前天 overall-only}，与窗口/断言同口径", () => {
    // 播种：utcDate(2) 六行全维 + utcDate(3) overall-only（原错位是 utcDate(4)）
    expect(/hi\(utcDate\(2\), "D1"/.test(SRC)).toBe(true);
    expect(/hi\(utcDate\(3\), "overall", 55\.5\)/.test(SRC)).toBe(true);
    expect(/hi\(utcDate\(4\)/.test(SRC)).toBe(false);
  });
  it("健康窗口 = utcDate(3)..utcDate(0)，覆盖播种与缺采样日", () => {
    expect(/startDate: utcDate\(3\), endDate: utcDate\(0\)/.test(SRC)).toBe(true);
  });
  it("机械断言日期与播种一致：utcDate(2) 真零行、utcDate(3) 缺全维、utcDate(1)/utcDate(0) 缺采样", () => {
    expect(/e\.date === utcDate\(2\)\)!\.dimensions/.test(SRC) || /utcDate\(2\)\)!/.test(SRC)).toBe(true);
    expect(/utcDate\(3\)\)!\.missingDimensions/.test(SRC)).toBe(true);
    expect(/missingDates\)\.toContain\(utcDate\(1\)\)/.test(SRC)).toBe(true);
    expect(/missingDates\)\.toContain\(utcDate\(0\)\)/.test(SRC)).toBe(true);
  });
  it("无 LLM 静默跳过分支清零（假绿防线）", () => {
    expect(/if \(!ctx\.llmAvailable\) return;/.test(SRC)).toBe(false);
    expect((SRC.match(/拒绝静默跳过/g) ?? []).length).toBe(4); // beforeAll + 三用例
  });
});
