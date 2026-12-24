/** check-sdk-patch 类型声明（.mjs 模块供 TS 测试 import） */
export interface SdkPatchError {
  kind: "install" | "version" | "patch" | "env";
  message: string;
}
export declare function nodeModulesRealPath(cwd: string): string | null;
export declare function makeApplySandbox(): string;
export declare function buildGitApplyCheck(
  patchPath: string,
  nmReal: string,
  sandboxDir: string,
): { command: string; args: string[]; options: { cwd: string; encoding: string; env: NodeJS.ProcessEnv } };
export declare function checkSdkPatch(cwd: string, sandboxDir?: string): SdkPatchError[];
export declare function shouldHeal(errors: SdkPatchError[]): boolean;
export declare function patchPackageEntry(cwd: string): string | null;
export declare function packageNameFromPatch(patchFileName: string): string | null;
export declare function packageSpecFromPatch(patchFileName: string): { name: string; version: string } | null;
export declare function healWithPatchPackage(cwd: string): boolean;
