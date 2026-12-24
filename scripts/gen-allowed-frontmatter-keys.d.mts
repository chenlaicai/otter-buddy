/** gen-allowed-frontmatter-keys 类型声明（.mjs 模块供 TS 测试 import，先例 check-pr-evidence.d.mts） */
export declare function deriveAllowedConfig(truth: {
  feature: string[];
  research: string[];
  retired: string[];
}): Array<{ glob: string; allowed: string[]; operation?: "D" | "M" }>;
