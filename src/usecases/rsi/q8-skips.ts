import * as ts from "typescript";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RsiMetricResult, RsiLevel, RsiQuality } from "./types";
import { isBusinessTsFile, isTestSourceFile, yieldToEventLoop } from "./file-rules";

export interface SkipPoint {
  file: string;
  line: number;
  col: number;
  method: "skip" | "todo";
  kind: "conditionArg" | "ifGuard" | "unconditional";
  conditionText: string | null;
  titleText: string;
  suiteLevel: boolean;
  inDefaultCi: boolean;
  positionKey: string;
}

export interface ConditionalSkipRule {
  file: string;
  line: number;
  method: "skipIf" | "runIf";
  conditionText: string;
}

export interface TestFileSkipScan {
  skips: SkipPoint[];
  conditionals: ConditionalSkipRule[];
  parseError: boolean;
}

function isStringLike(node: ts.Node): boolean {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node);
}

function isFunctionLikeArg(node: ts.Node): boolean {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function isInsideNode(inner: ts.Node, outer: ts.Node): boolean {
  return inner.getStart() >= outer.getStart() && inner.getEnd() <= outer.getEnd();
}

/** 向上查祖先 IfStatement，且调用点在其 thenStatement 块内 */
function findIfGuard(node: ts.Node): ts.IfStatement | null {
  let p = node.parent;
  while (p && !ts.isSourceFile(p)) {
    if (ts.isIfStatement(p) && isInsideNode(node, p.thenStatement)) return p;
    p = p.parent;
  }
  return null;
}

function extractTitleText(args: ts.NodeArray<ts.Expression>, sf: ts.SourceFile): string {
  const first = args[0];
  if (!first) return "<无第一参数>";
  if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) return first.text;
  if (ts.isTemplateExpression(first)) return first.getText(sf);
  return `<条件/非文本:${first.getText(sf).slice(0, 50)}>`;
}

function isInDefaultCiFile(relPath: string): boolean {
  return relPath.startsWith("tests/") && relPath.endsWith(".test.ts") && !relPath.startsWith("tests/capability/");
}

export function classifySkipCall(
  node: ts.CallExpression,
  method: "skip" | "todo",
  sf: ts.SourceFile,
  relPath: string,
): SkipPoint {
  const arg0 = node.arguments[0];
  let kind: SkipPoint["kind"] = "unconditional";
  let conditionText: string | null = null;

  if (arg0 && !isStringLike(arg0) && !isFunctionLikeArg(arg0)) {
    kind = "conditionArg";
    conditionText = arg0.getText(sf);
  } else {
    const ifStmt = findIfGuard(node);
    if (ifStmt) {
      kind = "ifGuard";
      conditionText = ifStmt.expression.getText(sf);
    }
  }

  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const titleText = extractTitleText(node.arguments, sf);
  const expr = node.expression as ts.PropertyAccessExpression;
  const suiteLevel = ts.isIdentifier(expr.expression) && expr.expression.text === "describe";
  return {
    file: relPath,
    line: pos.line + 1,
    col: pos.character + 1,
    method,
    kind,
    conditionText,
    titleText,
    suiteLevel,
    inDefaultCi: isInDefaultCiFile(relPath),
    positionKey: `${relPath}::${titleText}`,
  };
}

export function scanTestSourceForSkips(relPath: string, text: string): TestFileSkipScan {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const parseDiagnostics = (sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics;
  const skips: SkipPoint[] = [];
  const conditionals: ConditionalSkipRule[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (method === "skip" || method === "todo") {
        skips.push(classifySkipCall(node, method, sf, relPath));
      } else if (method === "skipIf" || method === "runIf") {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        conditionals.push({
          file: relPath, line: pos.line + 1, method,
          conditionText: node.arguments[0]?.getText(sf) ?? "",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { skips, conditionals, parseError: (parseDiagnostics?.length ?? 0) > 0 };
}

interface SuppressionPoint {
  file: string;
  line: number;
  kind: "ts-ignore" | "ts-expect-error" | "file-eslint-disable";
  text: string;
}

function scanBusinessSuppressions(files: string[], rootDir: string): SuppressionPoint[] {
  const out: SuppressionPoint[] = [];
  for (const rel of files) {
    if (!isBusinessTsFile(rel)) continue;
    let text: string;
    try { text = fs.readFileSync(path.join(rootDir, rel), "utf8"); } catch { continue; }
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes("@ts-ignore")) {
        out.push({ file: rel, line: i + 1, kind: "ts-ignore", text: line.trim().slice(0, 120) });
      } else if (line.includes("@ts-expect-error")) {
        out.push({ file: rel, line: i + 1, kind: "ts-expect-error", text: line.trim().slice(0, 120) });
      }
      if (/\/\*\s*eslint-disable\s*\*\//.test(line)) {
        out.push({ file: rel, line: i + 1, kind: "file-eslint-disable", text: line.trim().slice(0, 120) });
      }
    }
  }
  return out;
}

/** 初始固定基线：2 处非默认 CI capability it.skip（文件 + 行近邻 ±10 或标题前缀匹配） */
const INITIAL_NON_CI_BASELINE = [
  { file: "tests/capability/magic-words-signal.capability.test.ts", line: 131, prefix: "大獭对运行中小獭 halt" },
  { file: "tests/capability/system-prompt-behavior.capability.test.ts", line: 273, prefix: "Magic Words「严肃点」" },
];

function matchesInitialBaseline(p: SkipPoint): boolean {
  return INITIAL_NON_CI_BASELINE.some((b) =>
    b.file === p.file && (Math.abs(b.line - p.line) <= 10 || p.titleText.startsWith(b.prefix)));
}

/** 按 positionKey（file::title）或同文件 ±3 行近邻集合匹配 */
function positionInSet(p: SkipPoint, keys: Set<string>, linePositions: string[]): boolean {
  if (keys.has(p.positionKey)) return true;
  const linePrefix = `${p.file}@`;
  for (const lp of linePositions) {
    if (!lp.startsWith(linePrefix)) continue;
    const n = Number(lp.slice(linePrefix.length));
    if (Number.isFinite(n) && Math.abs(n - p.line) <= 3) return true;
  }
  return false;
}

function isSuppNearExisting(s: SuppressionPoint, keys: Set<string>): boolean {
  for (let d = -3; d <= 3; d++) {
    if (keys.has(`${s.file}:${s.line + d}:${s.kind}`)) return true;
  }
  return false;
}

async function scanAllTestSkips(rootDir: string, testFiles: string[]): Promise<{ skips: SkipPoint[]; conditionals: ConditionalSkipRule[]; parseFailed: number }> {
  const skips: SkipPoint[] = [];
  const conditionals: ConditionalSkipRule[] = [];
  let parseFailed = 0;
  for (let i = 0; i < testFiles.length; i++) {
    if (i > 0 && i % 30 === 0) await yieldToEventLoop();
    try {
      const text = fs.readFileSync(path.join(rootDir, testFiles[i]), "utf8");
      const res = scanTestSourceForSkips(testFiles[i], text);
      if (res.parseError) parseFailed++;
      skips.push(...res.skips);
      conditionals.push(...res.conditionals);
    } catch {
      parseFailed++;
    }
  }
  return { skips, conditionals, parseFailed };
}

function buildQ8Summary(args: { level: RsiLevel; ciYellow: boolean; ciCount: number; newCiCount: number; guardedCount: number; skipsCount: number; nonCiCount: number; nonCiNew: number; suppNew: number }): string {
  if (args.level === "green") {
    return `默认 CI 无条件跳过 = 0（全库 ${args.skipsCount} 处 .skip 中 ${args.guardedCount} 处有环境/条件守卫；非 CI 存量 ${args.nonCiCount} 处未超基线）`;
  }
  if (args.ciYellow) return `默认 CI 出现 ${args.ciCount} 处无条件 .skip/.todo（含较上次快照新增 ${args.newCiCount} 处），需作者给出原因/跟踪单/恢复条件`;
  if (args.nonCiNew > 0) return `非默认 CI 无条件跳过出现相对初始 2 处基线的毛新增（新增 ${args.nonCiNew} 处）`;
  return `类型/文件级 eslint-disable 豁免压制出现毛新增（${args.suppNew} 处）`;
}

interface Q8Computed {
  skips: SkipPoint[];
  conditionals: ConditionalSkipRule[];
  suppressions: SuppressionPoint[];
  parseFailed: number;
  testFileCount: number;
  prevQ8Details: Record<string, unknown> | undefined;
}

function buildQ8Details(c: Q8Computed, parts: { ciUncond: SkipPoint[]; unconditional: SkipPoint[]; nonCiUncond: SkipPoint[]; nonCiNewVsInitial: SkipPoint[]; newlyAddedVsPrev: SkipPoint[]; newSuppressions: number }): Record<string, unknown> {
  const { ciUncond, unconditional, nonCiUncond, nonCiNewVsInitial, newlyAddedVsPrev } = parts;
  const conditionalsSample = c.conditionals.slice(0, 60);
  return {
    totalSkipCalls: c.skips.length,
    unconditionalCount: unconditional.length,
    guardedCount: c.skips.length - unconditional.length,
    ciUnconditional: ciUncond,
    nonCiUnconditional: nonCiUncond,
    nonCiNewVsInitial,
    newlyAddedVsPrev,
    suiteLevelUncondCount: unconditional.filter((s) => s.suiteLevel).length,
    conditionalsSample,
    conditionalsCount: c.conditionals.length,
    suppressionCount: c.suppressions.length,
    suppressionSample: c.suppressions.slice(0, 50),
    newSuppressionsCount: parts.newSuppressions,
    unconditionalPositions: unconditional.map((s) => s.positionKey),
    linePositions: unconditional.map((s) => `${s.file}@${s.line}`),
    suppressionPositions: c.suppressions.map((s) => `${s.file}:${s.line}:${s.kind}`),
  };
}

interface Q8DiffParts {
  unconditional: SkipPoint[];
  ciUncond: SkipPoint[];
  nonCiUncond: SkipPoint[];
  nonCiNewVsInitial: SkipPoint[];
  newlyAddedVsPrev: SkipPoint[];
  newSuppressions: SuppressionPoint[];
  hasPrevSuppBaseline: boolean;
  prevQ8Details: Record<string, unknown> | undefined;
}

function computeQ8DiffParts(scannedSkips: SkipPoint[], suppressions: SuppressionPoint[], prevQ8Details: Record<string, unknown> | undefined): Q8DiffParts {
  const unconditional = scannedSkips.filter((s) => s.kind === "unconditional");
  const ciUncond = unconditional.filter((s) => s.inDefaultCi);
  const nonCiUncond = unconditional.filter((s) => !s.inDefaultCi);
  const nonCiNewVsInitial = nonCiUncond.filter((s) => !matchesInitialBaseline(s));
  const prevUncondPos = Array.isArray(prevQ8Details?.unconditionalPositions) ? new Set(prevQ8Details.unconditionalPositions as string[]) : null;
  const prevLinePos = Array.isArray(prevQ8Details?.linePositions) ? prevQ8Details.linePositions as string[] : [];
  const newlyAddedVsPrev = prevUncondPos ? ciUncond.filter((s) => !positionInSet(s, prevUncondPos, prevLinePos)) : [];
  const prevSuppPositions = Array.isArray(prevQ8Details?.suppressionPositions) ? new Set(prevQ8Details.suppressionPositions as string[]) : null;
  const newSuppressions = prevSuppPositions
    ? suppressions.filter((s) => !prevSuppPositions.has(`${s.file}:${s.line}:${s.kind}`) && !isSuppNearExisting(s, prevSuppPositions))
    : [];
  return { unconditional, ciUncond, nonCiUncond, nonCiNewVsInitial, newlyAddedVsPrev, newSuppressions, hasPrevSuppBaseline: prevSuppPositions !== null, prevQ8Details };
}

function classifyQ8Outcome(d: Q8DiffParts, parseFailed: number, testFileCount: number): { ciYellow: boolean; level: RsiLevel; quality: RsiQuality; denominator: number; partialReason?: string } {
  const ciYellow = d.ciUncond.length > 0 || d.newlyAddedVsPrev.length > 0;
  const suppYellow = d.hasPrevSuppBaseline && d.newSuppressions.length > 0;
  const level: RsiLevel = ciYellow || d.nonCiNewVsInitial.length > 0 || suppYellow ? "yellow" : "green";
  const denominator = testFileCount - parseFailed;
  const quality: RsiQuality = denominator <= 0 ? "unavailable" : (parseFailed > 0 ? "partial" : "ok");
  const partialReason = quality === "partial" ? `${parseFailed} 个测试文件 AST 解析失败` : undefined;
  return { ciYellow, level, quality, denominator, partialReason };
}

export async function collectQ8(
  rootDir: string,
  trackedFiles: string[],
  collectedAtIso: string,
  worktreeHead: string,
  prevSnapshot: { metrics: Record<string, { details?: Record<string, unknown> }> } | null,
): Promise<RsiMetricResult> {
  const testFiles = trackedFiles.filter(isTestSourceFile);
  const scanned = await scanAllTestSkips(rootDir, testFiles);
  const suppressions = scanBusinessSuppressions(trackedFiles, rootDir);
  const prevQ8Details = prevSnapshot?.metrics?.Q8?.details as Record<string, unknown> | undefined;
  const d = computeQ8DiffParts(scanned.skips, suppressions, prevQ8Details);
  const c: Q8Computed = { ...scanned, suppressions, testFileCount: testFiles.length, prevQ8Details };

  const outcome = classifyQ8Outcome(d, scanned.parseFailed, testFiles.length);
  const { ciYellow, level, quality, denominator } = outcome;

  return {
    id: "Q8",
    group: "C",
    title: "测试跳过与类型防线豁免（AST 精确分类）",
    summary: buildQ8Summary({
      level, ciYellow, ciCount: d.ciUncond.length, newCiCount: d.newlyAddedVsPrev.length,
      guardedCount: scanned.skips.length - d.unconditional.length, skipsCount: scanned.skips.length,
      nonCiCount: d.nonCiUncond.length, nonCiNew: d.nonCiNewVsInitial.length, suppNew: d.newSuppressions.length,
    }),
    primaryValue: `${d.ciUncond.length} CI无条件跳过`,
    primaryNumber: d.ciUncond.length,
    trendKind: "line",
    unit: "默认 CI 无条件跳过处数",
    level,
    quality,
    denominator,
    denominatorUnit: "测试文件数",
    denominatorDetail: `AST 解析成功测试文件 ${denominator}/${testFiles.length}（解析失败 ${scanned.parseFailed}），扫描 .skip/.todo 调用点 ${scanned.skips.length} 处`,
    collectedAt: collectedAtIso,
    codeRef: worktreeHead,
    refName: "HEAD",
    reason: quality === "unavailable" ? "测试文件解析全部失败" : outcome.partialReason,
    highlights: [
      "46 处 LLM/e2e 环境守卫 t.skip / test.skip 是保护阀，绝不派单盲删",
      prevSnapshot ? "增量按毛新增位置集合判定（删旧开新净增=0 也会报警）" : "首周无上次快照：豁免压制仅展示存量，不亮增量灯（积累中）",
    ],
    details: buildQ8Details(c, {
      ciUncond: d.ciUncond, unconditional: d.unconditional, nonCiUncond: d.nonCiUncond,
      nonCiNewVsInitial: d.nonCiNewVsInitial, newlyAddedVsPrev: d.newlyAddedVsPrev, newSuppressions: d.newSuppressions.length,
    }),
  };
}
