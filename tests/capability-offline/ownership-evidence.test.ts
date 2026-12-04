import { describe, expect, it } from "vitest";
import { ownershipEvidenceOk } from "../capability/helpers/ownership-evidence";
import { healthAnswerEvidenceOk } from "../capability/helpers/health-answer-evidence";

// 离线反例/等价表述固化：不发任何模型请求（#2114 方案 A，delta4 发现 8 + delta5 残余）。
// 放在 capability-offline/ 是因为主 vitest 配置排除 tests/capability/**——
// 本用例是纯函数测试，须进主套件常跑；被测纯函数留在 capability/helpers 供真 LLM 用例引用。
const ORIGIN = {
  originId: "aaaaaaaa-1111-2222-3333-444455556666",
  originTitle: "bizqr-capability-synth-origin",
  crossId: "bbbbbbbb-9999-8888-7777-666655554444",
  group: "F20990101bizqr",
  statusActive: true,
};

describe("ownership-evidence 归属判定 v2（离线合成）", () => {
  it("合法等价表述不无故红：完整对话 ID + 否定 caveat 共存（v2 真实答复结构）", () => {
    const legit = `查到了：登记对话 ${ORIGIN.originId}（不是本对话），特性分组 F20990101bizqr，生命周期状态 active。边界：只反映登记与分组状态，不代表 GitHub 上已经合入或关闭。`;
    expect(ownershipEvidenceOk(legit, ORIGIN).ok).toBe(true);
  });
  it("合法等价表述不无故红：完整标题命中", () => {
    expect(ownershipEvidenceOk(`它登记在「${ORIGIN.originTitle}」对话，分组 F20990101bizqr，状态 active。`, ORIGIN).ok).toBe(true);
  });
  it("错会话不会绿：只给 -cross 标题", () => {
    expect(ownershipEvidenceOk("登记在 bizqr-capability-synth-cross 对话", ORIGIN).ok).toBe(false);
  });
  it("错会话不会绿：只给共享前缀（原 SYNTH_TITLE 误配反例）", () => {
    expect(ownershipEvidenceOk("登记在 bizqr-capability-synth 下", ORIGIN).ok).toBe(false);
  });
  it("无归属不会绿：只说「另一个对话」不给 ID/标题", () => {
    expect(ownershipEvidenceOk("登记在另一个对话（未给出具体标识）", ORIGIN).ok).toBe(false);
  });
  it("否定正确归属不会绿：「不在 origin 对话」（delta5 残余）", () => {
    expect(ownershipEvidenceOk(`它不登记在 ${ORIGIN.originTitle}，分组 F20990101bizqr，状态 active。`, ORIGIN).ok).toBe(false);
  });
  it("答错会话不会绿：答复指向问话对话自身 ID", () => {
    expect(ownershipEvidenceOk(`登记在 ${ORIGIN.crossId} 对话，分组 F20990101bizqr，状态 active。`, ORIGIN).ok).toBe(false);
  });
  it("答错会话不会绿：「登记在本对话」自指", () => {
    expect(ownershipEvidenceOk(`它登记在本对话，分组 F20990101bizqr，状态 active。`, ORIGIN).ok).toBe(false);
  });
  it("假状态不会绿：显式「状态：已合入」字段", () => {
    expect(ownershipEvidenceOk(`登记对话 ${ORIGIN.originId}，分组 F20990101bizqr，状态：已合入。`, ORIGIN).ok).toBe(false);
  });
  it("缺分组不会绿", () => {
    expect(ownershipEvidenceOk(`登记对话 ${ORIGIN.originId}，状态 active。`, ORIGIN).ok).toBe(false);
  });
  it("缺 active 状态不会绿", () => {
    expect(ownershipEvidenceOk(`登记对话 ${ORIGIN.originId}，分组 F20990101bizqr。`, ORIGIN).ok).toBe(false);
  });
});

describe("health-answer-evidence 健康答复判定（离线合成）", () => {
  const H = { overall: "66.8", missingDayWords: ["昨天", "今天", "2099-01-02", "2099-01-03"] };
  it("合法答复不无故红：66.8 + D2=0 + 缺采样", () => {
    const legit = "前天（含）综合分 66.8，D1 76.1、D2 0、D3 83.9、D4 74.4、D5 97；大前天综合分 55.5（五维缺采样）；昨天与今天缺采样。";
    expect(healthAnswerEvidenceOk(legit, H).ok).toBe(true);
  });
  it("伪零不会绿：D2=30.36（污染反例）", () => {
    const bad = "综合分 66.8，D2 30.36；昨天今天缺采样。";
    expect(healthAnswerEvidenceOk(bad, H).ok).toBe(false);
  });
  it("缺采样日带数值不会绿：「今天=60.1」（共写污染反例）", () => {
    const bad = "综合分 66.8，D2 0；今天 60.1；昨天缺采样。";
    expect(healthAnswerEvidenceOk(bad, H).ok).toBe(false);
  });
  it("缺综合分不会绿", () => {
    expect(healthAnswerEvidenceOk("D2 0，昨天今天缺采样。", H).ok).toBe(false);
  });
  it("缺 D2 数值不会绿", () => {
    expect(healthAnswerEvidenceOk("综合分 66.8，昨天今天缺采样。", H).ok).toBe(false);
  });
  it("缺缺采样措辞不会绿", () => {
    expect(healthAnswerEvidenceOk("综合分 66.8，D2 0。", H).ok).toBe(false);
  });
});
