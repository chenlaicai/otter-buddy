/**
 * 内嵌文本脱敏测试。
 *
 * 覆盖：
 * - shouldSanitizeForScan 判定（引号内词元 + 无危险通道才脱敏）
 * - sanitizeQuotedText 只动引号内、等长替换
 * - 守卫集成：现场形态（gh --body 引 review 文本 / heredoc 描述 / 测试字符串）
 *   放行；真实危险命令（引号外命令位 / bash -c / pipe-to-shell）维持拦截
 * - 回归：原守卫 91 用例语义不变（在 bash-safety-guard.test.ts 内，此处只测增量）
 */
import { describe, it, expect } from "vitest";
import { shouldSanitizeForScan, sanitizeQuotedText, stripQuotedForCredScan } from "@frameworks/agent/quoted-text-sanitizer";

const K = ["k", "i", "l", "l"].join("");

describe("#858 shouldSanitizeForScan 判定", () => {
  it("引号内含敏感词元的数据文本 → true", () => {
    expect(shouldSanitizeForScan(`gh pr review 855 --comment --body "review: ${K} 命令在 ${K} guard 里的误拦分析"`)).toBe(true);
    expect(shouldSanitizeForScan(`echo "the ${K} command was blocked"`)).toBe(true);
  });

  it("引号内无敏感词元 → false（无需脱敏）", () => {
    expect(shouldSanitizeForScan('echo "hello world"')).toBe(false);
  });

  it("无引号文本 → false", () => {
    expect(shouldSanitizeForScan("git status")).toBe(false);
  });

  it("危险通道存在 → false（引号内是执行内容）", () => {
    expect(shouldSanitizeForScan(`bash -c 'echo "${K} analysis"'`)).toBe(false);
    expect(shouldSanitizeForScan(`echo "x" | sh -c 'echo "${K}"'`)).toBe(false);
    expect(shouldSanitizeForScan(`cat <<< "heredoc with ${K}"`)).toBe(false);
  });

  it("#923 建议 1 回归：双引号内 $() 命令替换 → 不脱敏（真实执行，拦截路径不变）", () => {
    expect(shouldSanitizeForScan(`echo "result: $( ${K} 42877 )"`)).toBe(false);
    expect(shouldSanitizeForScan(`echo "pid: \`ps aux\` and ${K} desc"`)).toBe(false); // 反引号
    expect(shouldSanitizeForScan(`echo "var: ${K} of ${'${'}HOME}"`)).toBe(false); // 参数展开保守
  });

  it("单词全引号（无空格）不匹配 QUOTED_TEXT（归一化路径领地）", () => {
    expect(shouldSanitizeForScan(`'${K}' 42877`)).toBe(false);
  });
});

describe("#858 sanitizeQuotedText 替换", () => {
  it("只动引号内：引号外词元零触碰", () => {
    const before = `echo "the ${K} word"; ${K} 42877`;
    const after = sanitizeQuotedText(before);
    expect(after).not.toContain(`${K} word`);
    expect(after.endsWith(`${K} 42877`)).toBe(true); // 引号外命令位原样保留
  });

  it("等长替换（命令结构/位置不变形）", () => {
    const before = `echo "a ${K} b"`;
    const after = sanitizeQuotedText(before);
    expect(after.length).toBe(before.length);
    expect(after).toBe(`echo "a XXXX b"`);
  });

  it("多引号段逐一处理", () => {
    const before = `echo "x ${K} y" "z ${K} w"`;
    expect(sanitizeQuotedText(before)).toBe(`echo "x XXXX y" "z XXXX w"`);
  });
});

describe("#2070 stripQuotedForCredScan 剥离（cred 专用）", () => {
  it("单引号段剥——含脚本 one-liner 载荷", () => {
    expect(stripQuotedForCredScan("node -e 'fs.readFileSync(\"~/.ssh/id_rsa\")'")).not.toContain(".ssh");
  });
  it("双引号纯字面量剥", () => {
    expect(stripQuotedForCredScan("echo \"~/.ssh/id_rsa\"")).not.toContain(".ssh");
  });
  it("双引号 $() 命令替换保守", () => {
    expect(stripQuotedForCredScan("cat \"$(echo ~/.ssh/id_rsa)\"")).toContain(".ssh");
  });
  it("双引号未转义反引号保守", () => {
    expect(stripQuotedForCredScan("echo \"`cat ~/.ssh/id_rsa`\"")).toContain(".ssh");
  });
  it("双引号转义反引号剥（markdown 代码标记）", () => {
    expect(stripQuotedForCredScan("echo \"\\`~/.ssh/id_rsa\\`\"")).not.toContain(".ssh");
  });
  it("双引号 ${} 参数展开保守", () => {
    expect(stripQuotedForCredScan("cat \"${HOME}/.ssh/id_rsa\"")).toContain(".ssh");
  });
  it("shell 载荷（bash -c）保守", () => {
    expect(stripQuotedForCredScan("bash -c 'cat ~/.ssh/id_rsa'")).toContain(".ssh");
  });
});

