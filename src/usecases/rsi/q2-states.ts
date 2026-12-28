import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import type { RsiCollectContext, RsiMetricResult, RsiLevel, RsiQuality } from "./types";
import { yieldToEventLoop } from "./file-rules";

export interface ComponentStateStat {
  key: string;
  name: string;
  file: string;
  s: number;
  e: number;
}

function isComponentName(name: string): boolean {
  if (name === "default") return true;
  if (/^use[A-Z0-9]/.test(name)) return false; // 自定义 hook 不算组件
  return /^[A-Z]/.test(name);
}

function resolveCallableName(node: ts.Node, sf: ts.SourceFile): string | null {
  if (ts.isFunctionDeclaration(node)) {
    if (node.name) return node.name.text;
    return node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ? "default" : null;
  }
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent) {
    if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
    if (ts.isPropertyAssignment(node.parent)) return node.parent.name.getText(sf);
  }
  return null;
}

function hookCalleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "React") return expr.name.text;
  return null;
}

function countDirectHooks(fnBody: ts.Node): { s: number; e: number } {
  let s = 0;
  let e = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return; // 只数组件函数体直接调用，不进嵌套函数
    if (ts.isCallExpression(node)) {
      const name = hookCalleeName(node.expression);
      if (name === "useState") s++;
      else if (name === "useEffect") e++;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fnBody, visit);
  return { s, e };
}

/** 从单个 tsx 文件源码提取合规组件函数及其直接 useState/useEffect 数（纯函数，供测试） */
export function extractComponentsFromTsx(relPath: string, text: string): { components: ComponentStateStat[]; parseError: boolean } {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const parseDiagnostics = (sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics;
  const components: ComponentStateStat[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const name = resolveCallableName(node, sf);
      if (name && isComponentName(name) && node.body) {
        const { s, e } = countDirectHooks(node.body);
        components.push({ key: `${relPath}::${name}`, name, file: relPath, s, e });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { components, parseError: (parseDiagnostics?.length ?? 0) > 0 };
}

interface Q2PrevItem { key: string; s: number; e: number }

function isHotspot(c: { s: number; e: number }): boolean {
  return c.s >= 25 || c.s + c.e >= 15;
}

function compareQ2Hotspots(allComponents: ComponentStateStat[], baseline7d: RsiCollectContext["baseline7d"]): { level: RsiLevel; hasBaseline: boolean; newHotspots: ComponentStateStat[]; growthGe5: Array<{ cur: ComponentStateStat; delta: number }> } {
  const prevDetails = baseline7d?.metrics?.Q2?.details as { components?: Q2PrevItem[] } | undefined;
  const hotspots = allComponents.filter(isHotspot);
  if (!Array.isArray(prevDetails?.components)) {
    return { level: hotspots.length > 0 ? "blue" : "green", hasBaseline: false, newHotspots: [], growthGe5: [] };
  }
  const prevMap = new Map(prevDetails.components.map((p) => [p.key, p]));
  const newHotspots = hotspots.filter((h) => !prevMap.has(h.key));
  const growthGe5 = hotspots
    .filter((h) => prevMap.has(h.key))
    .map((cur) => ({ cur, delta: cur.s + cur.e - (prevMap.get(cur.key)!.s + prevMap.get(cur.key)!.e) }))
    .filter((x) => x.delta >= 5);
  const level: RsiLevel = (newHotspots.length > 0 || growthGe5.length > 0) ? "yellow" : hotspots.length > 0 ? "blue" : "green";
  return { level, hasBaseline: true, newHotspots, growthGe5 };
}

async function scanAllTsxFiles(rootDir: string, tsxFiles: string[]): Promise<{ allComponents: ComponentStateStat[]; parseFailed: number }> {
  const allComponents: ComponentStateStat[] = [];
  let parseFailed = 0;
  for (let i = 0; i < tsxFiles.length; i++) {
    if (i > 0 && i % 30 === 0) await yieldToEventLoop();
    try {
      const text = fs.readFileSync(path.join(rootDir, tsxFiles[i]), "utf8");
      const res = extractComponentsFromTsx(tsxFiles[i], text);
      if (res.parseError) parseFailed++;
      allComponents.push(...res.components);
    } catch {
      parseFailed++;
    }
  }
  return { allComponents, parseFailed };
}

function buildQ2Summary(a: { denominator: number; cmpLevel: RsiLevel; hotspotsCount: number; hasBaseline: boolean; newCount: number; growthCount: number }): string {
  if (a.denominator === 0) return "未识别到前端组件函数（分母=0 禁假绿）";
  if (a.cmpLevel === "yellow") return `前端状态热点净膨胀：新增达标组件 ${a.newCount} 个，状态数单组件净增 ≥5 的组件 ${a.growthCount} 个`;
  if (a.cmpLevel === "blue") return `存量状态热点 ${a.hotspotsCount} 个（S≥25 或 S+E≥15）${a.hasBaseline ? "，较 7 天前未膨胀" : "（7 天增量积累中）"}`;
  return `已扫描 ${a.denominator} 个组件函数，无 S≥25 或 S+E≥15 热点`;
}

export async function collectQ2(ctx: RsiCollectContext): Promise<RsiMetricResult> {
  const tsxFiles = ctx.trackedFiles.filter((f) => f.startsWith("web/src/") && f.endsWith(".tsx") && !/\.(test|spec)\.tsx$/.test(f)).sort();
  const { allComponents, parseFailed } = await scanAllTsxFiles(ctx.rootDir, tsxFiles);
  const hotspots = allComponents.filter(isHotspot).sort((a, b) => (b.s + b.e) - (a.s + a.e) || b.s - a.s);
  const cmp = compareQ2Hotspots(allComponents, ctx.baseline7d);
  const denominator = allComponents.length;
  const quality: RsiQuality = denominator === 0 ? "unavailable" : (parseFailed > 0 ? "partial" : "ok");

  return {
    id: "Q2", group: "A", title: "前端组件状态复杂度",
    summary: buildQ2Summary({ denominator, cmpLevel: cmp.level, hotspotsCount: hotspots.length, hasBaseline: cmp.hasBaseline, newCount: cmp.newHotspots.length, growthCount: cmp.growthGe5.length }),
    primaryValue: `${hotspots.length} 个状态热点`, primaryNumber: hotspots.length, trendKind: "line", unit: "状态热点组件数",
    level: cmp.level, quality, denominator, denominatorUnit: "组件数",
    denominatorDetail: `AST 识别前端组件函数 ${denominator} 个（扫描 tsx 文件 ${tsxFiles.length} 个，解析失败 ${parseFailed}）`,
    collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead, refName: "HEAD",
    reason: quality === "unavailable" ? "组件分母为 0" : (quality === "partial" ? `${parseFailed} 个 tsx 文件解析失败` : undefined),
    highlights: [
      "只数组件函数体直接 useState/useEffect，不误伤自定义 hook（useXxx）",
      "纯软提示不卡 CI；优先 useReducer / 抽自定义 hook 收敛相关状态",
    ],
    details: {
      parseFailed, scannedTsxFiles: tsxFiles.length,
      hotspots, top10: hotspots.slice(0, 10),
      newHotspots: cmp.newHotspots, growthGe5: cmp.growthGe5, baseline7dAvailable: cmp.hasBaseline,
      components: allComponents.map(({ key, s, e }) => ({ key, s, e })),
    },
  };
}
