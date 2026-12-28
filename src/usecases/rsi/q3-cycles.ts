import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import type { RsiCollectContext, RsiMetricResult, RsiLevel, RsiQuality } from "./types";
import { isTestSourceFile, yieldToEventLoop } from "./file-rules";

/** B0 初始基线：后端真环 1 组 3 文件（有序排序后签名） */
export const Q3_BASELINE_RING_FILES: readonly string[] = [
  "src/frameworks/execution/remote-execution-env.ts",
  "src/frameworks/execution/remote-execution-machine.ts",
  "src/frameworks/execution/remote-reader-proxies.ts",
];

export interface CycleGroup {
  key: string;
  files: string[];
  cyclePath: string[];
}

const ALIAS_PREFIXES: Array<[string, string]> = [
  ["@entities/", "src/entities/"],
  ["@usecases/", "src/usecases/"],
  ["@interface-adapters/", "src/interface-adapters/"],
  ["@frameworks/", "src/frameworks/"],
  ["@contract/", "api-contract/"],
  ["@components/", "web/src/components/"],
  ["@pages/", "web/src/pages/"],
  ["@lib/", "web/src/lib/"],
  ["@styles/", "web/src/styles/"],
];

function resolveBase(fromFile: string, spec: string): string | null {
  if (spec.startsWith(".")) {
    return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  }
  for (const [alias, target] of ALIAS_PREFIXES) {
    if (spec.startsWith(alias)) return target + spec.slice(alias.length);
  }
  return null;
}

function resolveImport(fromFile: string, spec: string, fileSet: Set<string>): string | null {
  const base = resolveBase(fromFile, spec);
  if (!base) return null;
  const bare = base.endsWith(".js") ? base.slice(0, -3) : base;
  const candidates = [bare, `${bare}.ts`, `${bare}.tsx`, `${bare}/index.ts`, `${bare}/index.tsx`];
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

function hasRuntimeValueImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return true; // side-effect import
  if (clause.isTypeOnly) return false;
  if (clause.name) return true; // default import
  if (!clause.namedBindings) return true;
  if (ts.isNamespaceImport(clause.namedBindings)) return true;
  const elements = clause.namedBindings.elements;
  if (elements.length === 0) return true;
  return elements.some((el) => !el.isTypeOnly);
}

function hasRuntimeValueExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return false;
  if (!node.exportClause) return true; // export * from
  if (ts.isNamedExports(node.exportClause)) {
    return node.exportClause.elements.some((el) => !el.isTypeOnly);
  }
  return true;
}

/** 提取单文件运行时值引用 specifier 列表（剔除纯 import type / export type） */
export function extractRuntimeSpecifiers(text: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const out = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && hasRuntimeValueImport(stmt)) {
      out.add(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) && hasRuntimeValueExport(stmt)) {
      out.add(stmt.moduleSpecifier.text);
    }
  }
  // 动态 import('...') 字面量
  const visitCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) out.add(arg.text);
    }
    ts.forEachChild(node, visitCalls);
  };
  visitCalls(sf);
  return [...out];
}

export type Adjacency = Map<string, Set<string>>;

/** Tarjan 强连通分量，返回 ≥2 文件环或单文件自环 */
export function findCycleSccs(adj: Adjacency): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const result: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length >= 2 || adj.get(v)?.has(v)) result.push(comp);
    }
  };

  for (const node of adj.keys()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return result;
}

/** 在环组内求从起点出发回到自身的最短路径（A→B→C→A） */
export function shortestCyclePath(files: string[], adj: Adjacency): string[] {
  const inRing = new Set(files);
  const start = [...files].sort()[0];
  if (!start) return [];
  const queue: string[][] = [[start]];
  while (queue.length > 0) {
    const pathSoFar = queue.shift()!;
    const tail = pathSoFar[pathSoFar.length - 1];
    for (const next of adj.get(tail) ?? []) {
      if (!inRing.has(next)) continue;
      if (next === start) return [...pathSoFar, start];
      if (!pathSoFar.includes(next) && pathSoFar.length < files.length + 2) {
        queue.push([...pathSoFar, next]);
      }
    }
  }
  return [...files].sort();
}

function filterGraphWithoutBarrels(adj: Adjacency): Adjacency {
  const out: Adjacency = new Map();
  for (const [from, targets] of adj) {
    if (path.posix.basename(from) === "index.ts") continue;
    out.set(from, new Set([...targets].filter((t) => path.posix.basename(t) !== "index.ts")));
  }
  return out;
}

function inducedSubgraph(scc: string[], adj: Adjacency, excludeBarrels: boolean): Adjacency {
  const nodes = new Set(excludeBarrels ? scc.filter((f) => path.posix.basename(f) !== "index.ts") : scc);
  const out: Adjacency = new Map();
  for (const n of nodes) {
    out.set(n, new Set([...adj.get(n) ?? []].filter((t) => nodes.has(t))));
  }
  return out;
}

export interface CycleAnalysis {
  realRings: CycleGroup[];
  pseudoRings: string[][];
}

/** 纯函数：给定运行时依赖图计算真实环（剔 index.ts 桶节点）与纯桶聚合伪环 */
export function analyzeCyclesFromGraph(adj: Adjacency): CycleAnalysis {
  const nonBarrelAdj = filterGraphWithoutBarrels(adj);
  const realGroups = findCycleSccs(nonBarrelAdj).map((comp) => {
    const files = [...comp].sort();
    return { key: files.join("|"), files, cyclePath: shortestCyclePath(files, nonBarrelAdj) };
  });

  const pseudoRings: string[][] = [];
  for (const fullScc of findCycleSccs(adj)) {
    const inducedNonBarrel = inducedSubgraph(fullScc, adj, true);
    if (findCycleSccs(inducedNonBarrel).length === 0) {
      pseudoRings.push([...fullScc].sort());
    }
  }
  return { realRings: realGroups, pseudoRings };
}

export async function buildRuntimeImportGraph(rootDir: string, trackedFiles: string[]): Promise<{ adj: Adjacency; nodeCount: number; edgeCount: number; parseFailed: number }> {
  const files = trackedFiles.filter((f) =>
    !f.endsWith(".d.ts") && !isTestSourceFile(f) &&
    ((f.startsWith("src/") && f.endsWith(".ts")) || (f.startsWith("web/src/") && (f.endsWith(".ts") || f.endsWith(".tsx")))),
  ).sort();
  const fileSet = new Set(files);
  const adj: Adjacency = new Map();
  let edgeCount = 0;
  let parseFailed = 0;

  for (let i = 0; i < files.length; i++) {
    if (i > 0 && i % 80 === 0) await yieldToEventLoop();
    const from = files[i];
    try {
      const specs = extractRuntimeSpecifiers(fs.readFileSync(path.join(rootDir, from), "utf8"), from);
      const targets = new Set<string>();
      for (const spec of specs) {
        const to = resolveImport(from, spec, fileSet);
        if (to && to !== from && fileSet.has(to)) targets.add(to);
      }
      // 单文件自 import 仅保留显式自引用（保守不计无意义的同名解析）
      adj.set(from, targets);
      edgeCount += targets.size;
    } catch {
      parseFailed++;
      adj.set(from, new Set());
    }
  }
  return { adj, nodeCount: files.length, edgeCount, parseFailed };
}

export async function collectQ3(ctx: RsiCollectContext): Promise<RsiMetricResult> {
  const graph = await buildRuntimeImportGraph(ctx.rootDir, ctx.trackedFiles);
  if (graph.nodeCount === 0) {
    return {
      id: "Q3", group: "A", title: "新增运行时文件环", summary: "运行时依赖图文件数为 0，禁止假绿",
      primaryValue: "未采集", primaryNumber: 0, trendKind: "none", unit: "新增环组数",
      level: "unknown", quality: "unavailable", denominator: 0, denominatorUnit: "源码文件数",
      denominatorDetail: "未解析到源码文件", collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead, refName: "HEAD",
      reason: "依赖图空集", highlights: [], details: { rulesActive: true },
    };
  }
  const { realRings, pseudoRings } = analyzeCyclesFromGraph(graph.adj);
  const b0Key = [...Q3_BASELINE_RING_FILES].sort().join("|");
  const baselineRing = realRings.find((r) => r.key === b0Key) ?? null;
  const newRings = realRings.filter((r) => r.key !== b0Key);
  const level: RsiLevel = newRings.length > 0 ? "red" : baselineRing ? "blue" : "green";
  const quality: RsiQuality = graph.parseFailed > 0 ? "partial" : "ok";
  const summary = newRings.length > 0
    ? `发现 ${newRings.length} 组基线外新增运行时文件环：${newRings[0].cyclePath.map((p) => path.posix.basename(p)).join(" → ")}`
    : baselineRing
      ? `仅存量底账环 1 组（${baselineRing.files.length} 文件），无新增环；聚合伪环 ${pseudoRings.length} 组仅附注`
      : `存量基线环已消除（当前无真实环；聚合伪环 ${pseudoRings.length} 组仅附注）`;

  return {
    id: "Q3", group: "A", title: "新增运行时文件环",
    summary, primaryValue: `${newRings.length} 新增环 / ${realRings.length} 总环`,
    primaryNumber: newRings.length, trendKind: "none", unit: "新增运行时环组数",
    level, quality, denominator: graph.nodeCount, denominatorUnit: "源码文件数",
    denominatorDetail: `运行时 import 图节点 ${graph.nodeCount} 个、值依赖边 ${graph.edgeCount} 条（剔除纯 import type / 测试 / .d.ts / 桶节点环）`,
    collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead, refName: "HEAD",
    reason: quality === "partial" ? `${graph.parseFailed} 个文件读取/解析失败` : undefined,
    highlights: [
      "纯 import type 与聚合桶伪环不计主灯；基线 1 组在则蓝标、消除则提示收紧 B0",
      "破环三招：依赖倒置下沉端口 / 提取公共模块 / 回调或事件解耦",
    ],
    details: {
      baselineB0: Q3_BASELINE_RING_FILES,
      baselinePresent: baselineRing !== null,
      realRings,
      newRings,
      baselineRing,
      pseudoRings,
      edgeCount: graph.edgeCount,
      parseFailed: graph.parseFailed,
    },
  };
}
