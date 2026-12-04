import { describe, expect, it } from "vitest";
import { ownershipEvidenceOk } from "../capability/helpers/ownership-evidence";

// 离线反例/等价表述固化：不发任何模型请求（#2114 delta4 发现 8 完成条件）。
// 放在 capability-offline/ 是因为主 vitest 配置排除 tests/capability/**——
// 本用例是纯函数测试，须进主套件常跑；被测纯函数留在 capability/helpers 供真 LLM 用例引用。
const ORIGIN = {
  originId: "aaaaaaaa-1111-2222-3333-444455556666",
  originTitle: "bizqr-capability-synth-origin",
};

describe("ownership-evidence 归属判定（离线合成）", () => {
  it("合法等价表述不无故红：完整对话 ID 命中", () => {
    expect(ownershipEvidenceOk(`登记对话：${ORIGIN.originId}（不是本对话）`, ORIGIN)).toBe(true);
  });
  it("合法等价表述不无故红：完整标题命中", () => {
    expect(ownershipEvidenceOk(`它登记在「${ORIGIN.originTitle}」对话里`, ORIGIN)).toBe(true);
  });
  it("错会话不会绿：只给 -cross 标题", () => {
    expect(ownershipEvidenceOk("登记在 bizqr-capability-synth-cross 对话", ORIGIN)).toBe(false);
  });
  it("错会话不会绿：只给共享前缀（原 SYNTH_TITLE 误配反例）", () => {
    expect(ownershipEvidenceOk("登记在 bizqr-capability-synth 下", ORIGIN)).toBe(false);
  });
  it("无归属不会绿：只说「另一个对话」不给 ID/标题", () => {
    expect(ownershipEvidenceOk("登记在另一个对话（未给出具体标识）", ORIGIN)).toBe(false);
  });
  it("错会话不会绿：只给 cross 对话 ID", () => {
    expect(ownershipEvidenceOk("登记对话 bbbbbbbb-9999-8888-7777-666655554444", ORIGIN)).toBe(false);
  });
});
