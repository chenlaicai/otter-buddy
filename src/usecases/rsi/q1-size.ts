import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import type { RsiCollectContext, RsiMetricResult, RsiLevel } from "./types";
import { isBusinessTsFile, estimateEffectiveLines } from "./file-rules";
import { runCommand, type CommandResult, type RunCommandOptions } from "./exec";

export const Q1_BASELINE_OVER_FILE_COUNT = 32;
export const Q1_MAX_FILE_LINES = 450;
export const Q1_MAX_FUNC_LINES = 60;

export type CommandRunner = (cmd: string, args: string[], opts: RunCommandOptions) => Promise<CommandResult>;

function ruleArgs(): string[] {
  const maxLines = JSON.stringify({ "max-lines": ["error", { skipBlankLines: true, skipComments: true, max: Q1_MAX_FILE_LINES }] });
  const maxFunc = JSON.stringify({ "max-lines-per-function": ["error", { skipBlankLines: true, skipComments: true, max: Q1_MAX_FUNC_LINES }] });
  return ["--rule", maxLines, "--rule", maxFunc];
}

export interface OverFileItem { file: string; lines: number; scope: "backend" | "frontend" }
export interface OverFuncItem { file: string; line: number; name: string; lines: number }

function isFunctionLikeNode(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)
    || ts.isConstructorDeclaration(node);
}

function nameOfFunctionNode(node: ts.Node, sf: ts.SourceFile): string {
  const named = node as ts.FunctionLikeDeclaration & { name?: ts.Node };
  if (named.name) return named.name.getText(sf);
  if (node.parent && ts.isVariableDeclaration(node.parent)) return node.parent.name.getText(sf);
  if (node.parent && ts.isPropertyAssignment(node.parent)) return node.parent.name.getText(sf);
  if (node.parent && ts.isBinaryExpression(node.parent) && ts.isPropertyAccessExpression(node.parent.left)) {
    return node.parent.left.getText(sf);
  }
  return "<anonymous>";
}

/** 在 AST 中找覆盖指定行（1 起始）的最内层函数节点并取名 */
export function findFunctionNameAtLine(text: string, fileName: string, targetLine: number): string {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  let best: ts.Node | null = null;
  const visit = (node: ts.Node): void => {
    if (isFunctionLikeNode(node)) {
      const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      if (targetLine >= start && targetLine <= end + 1) best = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return best ? nameOfFunctionNode(best, sf) : "<anonymous>";
}

interface EslintMessage { ruleId?: string | null; line?: number; message?: string }

function parseOverLinesMessage(message: string): number | null {
  const m = message.match(/too many lines \((\d+)\)/) ?? message.match(/of (\d+) lines/);
  return m ? Number(m[1]) : null;
}

function readFileSafe(rootDir: string, rel: string): string | null {
  try { return fs.readFileSync(path.join(rootDir, rel), "utf8"); } catch { return null; }
}

function extractFuncItems(rel: string, msgs: EslintMessage[], rootDir: string): OverFuncItem[] {
  if (msgs.length === 0) return [];
  const text = readFileSafe(rootDir, rel);
  if (text === null) return [];
  const out: OverFuncItem[] = [];
  for (const m of msgs) {
    if (typeof m.line !== "number") continue;
    const lines = m.message ? (parseOverLinesMessage(m.message) ?? 0) : 0;
    out.push({ file: rel, line: m.line, name: findFunctionNameAtLine(text, rel, m.line), lines });
  }
  return out;
}

function parseEslintJson(stdout: string, rootDir: string): { overFiles: OverFileItem[]; overFunctions: OverFuncItem[] } {
  const raw = JSON.parse(stdout) as Array<{ filePath: string; messages: EslintMessage[] }>;
  const overFiles: OverFileItem[] = [];
  const overFunctions: OverFuncItem[] = [];
  for (const item of raw) {
    const rel = path.relative(rootDir, item.filePath).split(path.sep).join("/");
    for (const m of item.messages) {
      if (m.ruleId === "max-lines" && m.message) {
        const lines = parseOverLinesMessage(m.message);
        if (lines !== null) overFiles.push({ file: rel, lines, scope: rel.startsWith("web/") ? "frontend" : "backend" });
      }
    }
    overFunctions.push(...extractFuncItems(rel, item.messages.filter((m) => m.ruleId === "max-lines-per-function"), rootDir));
  }
  overFiles.sort((a, b) => b.lines - a.lines);
  overFunctions.sort((a, b) => b.lines - a.lines);
  return { overFiles, overFunctions };
}

function unavailableQ1(reason: string, denominator: number, collectedAtIso: string, head: string, rulesActive: boolean): RsiMetricResult {
  return {
    id: "Q1", group: "A", title: "文件与函数规模超标（不看豁免）",
    summary: reason, primaryValue: "未采集", primaryNumber: 0, trendKind: "line", unit: "超线文件数",
    level: "unknown", quality: "unavailable", denominator, denominatorUnit: "业务文件数",
    denominatorDetail: `业务 ts/tsx 文件 ${denominator} 个`, collectedAt: collectedAtIso, codeRef: head, refName: "HEAD",
    reason, highlights: [`rulesActive=${String(rulesActive)}`, "永不拦截 BugFix 或任何 PR"],
    details: { rulesActive, overFiles: [], overFunctions: [] },
  };
}

function computeAuxStats(files: string[], rootDir: string): { wFileLocEstimate: number; topByteFiles: Array<{ file: string; bytes: number }> } {
  let sumL = 0;
  let sumL2 = 0;
  const bytesList: Array<{ file: string; bytes: number }> = [];
  for (const rel of files) {
    const text = readFileSafe(rootDir, rel);
    if (text === null) continue;
    const est = estimateEffectiveLines(text);
    sumL += est;
    sumL2 += est * est;
    bytesList.push({ file: rel, bytes: Buffer.byteLength(text, "utf8") });
  }
  bytesList.sort((a, b) => b.bytes - a.bytes);
  return { wFileLocEstimate: sumL > 0 ? Number((sumL2 / sumL).toFixed(1)) : 0, topByteFiles: bytesList.slice(0, 5) };
}

interface Q1CompareResult { level: RsiLevel; firstWeek: boolean; newlyOverFiles: OverFileItem[]; deltaLinesSum: number; funcDelta: number | null }

function compareWithPrevQ1(overFiles: OverFileItem[], prevFiles: OverFileItem[], prevFuncCount: unknown, funcCount: number): Q1CompareResult {
  const prevMap = new Map(prevFiles.map((f) => [f.file, f.lines]));
  const newlyOverFiles = overFiles.filter((f) => !prevMap.has(f.file));
  const deltaLinesSum = overFiles.reduce((sum, f) => sum + (prevMap.has(f.file) ? f.lines - prevMap.get(f.file)! : 0), 0);
  const funcDelta = typeof prevFuncCount === "number" ? funcCount - prevFuncCount : null;
  let level: RsiLevel = "green";
  if (newlyOverFiles.length > 0) level = "red";
  else if (deltaLinesSum > 50 || (funcDelta !== null && funcDelta > 0)) level = "yellow";
  return { level, firstWeek: false, newlyOverFiles, deltaLinesSum, funcDelta };
}

function compareQ1Baseline(overFiles: OverFileItem[], funcCount: number, baseline7d: RsiCollectContext["baseline7d"]): Q1CompareResult {
  const prevDetails = baseline7d?.metrics?.Q1?.details as { overFiles?: OverFileItem[]; overFunctionCount?: number } | undefined;
  if (!Array.isArray(prevDetails?.overFiles)) {
    return { level: overFiles.length > Q1_BASELINE_OVER_FILE_COUNT ? "yellow" : "green", firstWeek: true, newlyOverFiles: [], deltaLinesSum: 0, funcDelta: null };
  }
  return compareWithPrevQ1(overFiles, prevDetails.overFiles, prevDetails.overFunctionCount, funcCount);
}

function parseRulesActive(stdout: string): boolean {
  try {
    const cfg = JSON.parse(stdout) as { rules?: Record<string, unknown> };
    const ml = cfg.rules?.["max-lines"];
    return Array.isArray(ml) && ml[0] !== 0;
  } catch {
    return false;
  }
}

function buildQ1Summary(cmp: Q1CompareResult, overFiles: OverFileItem[]): string {
  if (cmp.firstWeek) {
    return cmp.level === "yellow"
      ? `超线文件 ${overFiles.length} 个高于初始基线 32（7 天增量快照积累中）`
      : `超线文件 ${overFiles.length} 个 ≤ 基线 32（后端 ${overFiles.filter((f) => f.scope === "backend").length} + 前端 ${overFiles.filter((f) => f.scope === "frontend").length}，7 天增量积累中）`;
  }
  if (cmp.newlyOverFiles.length > 0) return `近 7 天新增超线文件 ${cmp.newlyOverFiles.length} 个：${cmp.newlyOverFiles.slice(0, 3).map((f) => f.file).join("、")}`;
  if (cmp.level === "yellow") return `无新增超线文件，但存量净膨胀 ΔL=+${cmp.deltaLinesSum} 行或超线函数净增 ${cmp.funcDelta ?? 0}`;
  return `超线文件与超线函数无新增且未超净膨胀阈值（当前超线文件 ${overFiles.length}）`;
}

export async function collectQ1(ctx: RsiCollectContext, runner: CommandRunner = runCommand): Promise<RsiMetricResult> {
  const businessFiles = ctx.trackedFiles.filter(isBusinessTsFile).sort();
  if (businessFiles.length === 0) return unavailableQ1("git ls-files 未找到业务 ts/tsx 文件（分母=0 禁假绿）", 0, ctx.collectedAtIso, ctx.worktreeHead, false);
  const eslintBin = path.join(ctx.rootDir, "node_modules/eslint/bin/eslint.js");
  if (!fs.existsSync(eslintBin)) return unavailableQ1("未找到 node_modules/eslint/bin/eslint.js", businessFiles.length, ctx.collectedAtIso, ctx.worktreeHead, false);

  const rArgs = ruleArgs();
  const frontSample = businessFiles.find((f) => f.startsWith("web/src/")) ?? businessFiles[0];
  const cfgRes = await runner(process.execPath, [eslintBin, "--no-inline-config", ...rArgs, "--print-config", frontSample], { cwd: ctx.rootDir, timeoutMs: 60_000 });
  if (!parseRulesActive(cfgRes.stdout)) {
    return unavailableQ1(`ESLint --print-config ${frontSample} 未开启 max-lines（rulesActive=false），拒绝假绿`, businessFiles.length, ctx.collectedAtIso, ctx.worktreeHead, false);
  }

  const scanRes = await runner(process.execPath, [eslintBin, ...businessFiles, "--no-inline-config", "--format", "json", ...rArgs], {
    cwd: ctx.rootDir, timeoutMs: 120_000, maxBuffer: 128 * 1024 * 1024, allowExitCodes: [0, 1],
  });
  const { overFiles, overFunctions } = parseEslintJson(scanRes.stdout, ctx.rootDir);
  const cmp = compareQ1Baseline(overFiles, overFunctions.length, ctx.baseline7d);
  const aux = computeAuxStats(businessFiles, ctx.rootDir);
  const backCount = businessFiles.filter((f) => !f.startsWith("web/")).length;
  const frontCount = businessFiles.length - backCount;

  return {
    id: "Q1", group: "A", title: "文件与函数规模超标（不看豁免）",
    summary: buildQ1Summary(cmp, overFiles), primaryValue: `${overFiles.length} 文件 / ${overFunctions.length} 函数`,
    primaryNumber: overFiles.length, trendKind: "line", unit: "超 450 有效行文件数",
    level: cmp.level, quality: "ok", denominator: businessFiles.length, denominatorUnit: "业务文件数",
    denominatorDetail: `后端 ${backCount} + 前端 ${frontCount} = ${businessFiles.length} 个业务文件（--no-inline-config，--rule 显式开启）`,
    collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead, refName: "HEAD",
    highlights: [
      cmp.firstWeek ? "7 天增量快照积累中（对比项需 ≥7 天前自有快照）" : `对比基线采集于 ${ctx.baseline7d!.collectedAt.slice(0, 16).replace("T", " ")}`,
      "永不因文件超线拦截 BugFix；--no-inline-config 使行内豁免不影响测量",
    ],
    details: {
      rulesActive: true, backendCount: backCount, frontendCount: frontCount,
      overFiles, overFileCount: overFiles.length,
      overFunctions: overFunctions.slice(0, 200), overFunctionCount: overFunctions.length,
      firstWeekAccumulating: cmp.firstWeek,
      newlyOverFiles: cmp.newlyOverFiles, deltaLinesSum: cmp.deltaLinesSum, funcDelta: cmp.funcDelta,
      wFileLocEstimate: aux.wFileLocEstimate, topByteFiles: aux.topByteFiles,
    },
  };
}
