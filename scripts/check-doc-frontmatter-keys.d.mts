/** check-doc-frontmatter-keys 类型声明（.mjs 模块供 TS 测试 import，先例 check-pr-evidence.d.mts） */
export declare function extractFrontmatter(text: string): string | null;
export declare function parseFrontmatter(text: string): Record<string, unknown> | null;
export declare function expandDotPaths(
  obj: Record<string, unknown>,
  prefix?: string,
  out?: Map<string, string>,
): Map<string, string>;
export declare function globToRegExp(glob: string): RegExp;
export declare function selectAllowed(
  filePath: string,
  scopes: Array<{ glob: string; allowed: Set<string>; regex: RegExp; score: number }>,
):
  | { status: "ok"; entry: { glob: string; allowed: Set<string>; regex: RegExp; score: number } }
  | { status: "no-match" }
  | { status: "ambiguous"; entries: Array<{ glob: string; allowed: Set<string>; regex: RegExp; score: number }> };
export declare function isAllowed(dotPath: string, allowedSet: Set<string>): boolean;
export declare function offendingPaths(dotPaths: string[], allowedSet: Set<string>): string[];
export declare function touchedDotPaths(preMap: Map<string, string>, postMap: Map<string, string>): string[];
export declare function parseNameStatus(
  text: string,
): Array<{ status: "A" | "M" | "D" | "R"; path: string; oldPath?: string; score?: number }>;
export declare function checkEntry(
  entry: { status: "A" | "M" | "D" | "R"; path: string; oldPath?: string; score?: number },
  scopes: Array<{ glob: string; allowed: Set<string>; regex: RegExp; score: number }>,
  getContent: (ref: string, p: string) => string | null,
  preRef: string,
  postRef: string,
): Array<{ reason: string; detail: string }>;
export declare function compileScopes(
  json: Array<{ glob: string; allowed: string[] }>,
): Array<{ glob: string; allowed: Set<string>; regex: RegExp; score: number }>;
export declare function run(opts: {
  cwd: string;
  scopes: Array<{ glob: string; allowed: Set<string>; regex: RegExp; score: number }>;
  range: string | null;
  exec?: (cwd: string, args: string[]) => string;
}): {
  ok: boolean;
  violations: Array<{ where: string; reason: string; detail: string }>;
  candidates: number;
  vacuous: boolean;
};
