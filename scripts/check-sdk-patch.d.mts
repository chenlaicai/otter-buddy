/** check-sdk-patch 类型声明（.mjs 模块供 TS 测试 import） */
export declare function nodeModulesRealPath(cwd: string): string | null;
export declare function buildGitApplyCheck(
  patchPath: string,
  nmReal: string,
): { command: string; args: string[]; options: { cwd: string; encoding: string; env: NodeJS.ProcessEnv } };
export declare function checkSdkPatch(cwd: string): string[];
export declare function healWithPatchPackage(cwd: string): boolean;
