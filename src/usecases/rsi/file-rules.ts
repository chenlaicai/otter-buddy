import type { RsiLevel } from "./types";
import { RSI_LEVEL_ORDER } from "./types";

/** 业务文件统一口径（Q1/Q4/Q5/Q6/Q7/Q8 共用）：src 与 web/src 下 ts/tsx 源码，排除测试与 .d.ts */
export function isBusinessTsFile(filePath: string): boolean {
  if (filePath.endsWith(".d.ts")) return false;
  if (/\.(test|spec)\.tsx?$/.test(filePath)) return false;
  if (filePath.startsWith("src/")) return filePath.endsWith(".ts");
  if (filePath.startsWith("web/src/")) return filePath.endsWith(".ts") || filePath.endsWith(".tsx");
  return false;
}

/** 测试文件口径：*.test.ts(x) / *.spec.ts(x) */
export function isTestSourceFile(filePath: string): boolean {
  return /\.(test|spec)\.tsx?$/.test(filePath);
}

/** 前端测试文件（用于 Q8 范围分母展示） */
export function isFrontendSourceFile(filePath: string): boolean {
  return filePath.startsWith("web/src/") && (filePath.endsWith(".ts") || filePath.endsWith(".tsx"));
}

export function maxLevel(levels: RsiLevel[]): RsiLevel {
  let best: RsiLevel = "unknown";
  for (const lv of levels) {
    if (RSI_LEVEL_ORDER[lv] > RSI_LEVEL_ORDER[best]) best = lv;
  }
  return best;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 让出事件循环：AST 全量扫描按批执行，防单次长循环冻结 HTTP/SSE */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 简化有效行估计（非空且非纯 // 注释行，扣除块注释内行），仅用于 wFileLoc 附列 */
export function estimateEffectiveLines(text: string): number {
  let inBlock = false;
  let count = 0;
  for (const raw of text.split("\n")) {
    let line = raw.trim();
    if (!line) continue;
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      line = line.slice(end + 2).trim();
      inBlock = false;
      if (!line) continue;
    }
    if (line.startsWith("/*")) {
      const end = line.indexOf("*/", 2);
      if (end === -1) { inBlock = true; continue; }
      line = line.slice(end + 2).trim();
      if (!line) continue;
    }
    if (line.startsWith("//")) continue;
    count++;
  }
  return count;
}
