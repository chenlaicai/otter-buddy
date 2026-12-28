import type { RsiMetricResult, RsiLevel, RsiQuality } from "./types";
import type { ReplayCommit, NumstatEntry } from "./git-replay";
import { isBugFixSubject, isRevertSubject } from "./git-replay";
import { isBusinessTsFile } from "./file-rules";
import { mapFileToLayer, mapTagToVerticalDomain, extractSecondBracketTag } from "./domain-map";

const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;

export interface Q6PrInfo {
  prNumber: string | null;
  sha: string;
  subject: string;
  date: string;
  cBiz: number;
  touchesShared: boolean;
  domainNames: string[];
  domainShares: Record<string, number>;
  tagLabel: string | null;
  dTag: string | null;
  dMain: string | null;
  tagDrift: number | null;
  topDomainShare: number | null;
  vTot: number;
  hitBlue: boolean;
  hitYellow: boolean;
}

interface DomainAgg {
  verticalGross: Map<string, number>;
  domainFiles: Map<string, Set<string>>;
  touchesShared: boolean;
  totalVerticalGross: number;
}

function extractPrNumber(subject: string): string | null {
  const m = subject.match(/#(\d+)/);
  return m ? m[1] : null;
}

function accumulateDomainEntry(entry: NumstatEntry, acc: DomainAgg): void {
  if (entry.binary) return;
  const gross = entry.added + entry.deleted;
  if (entry.newPath.startsWith("api-contract/")) acc.touchesShared = true;
  if (!isBusinessTsFile(entry.newPath) && !isBusinessTsFile(entry.oldPath)) return;
  const fileKey = entry.newPath || entry.oldPath;
  const layer = mapFileToLayer(fileKey);
  if (layer.kind === "shared") {
    acc.touchesShared = true;
    return;
  }
  acc.verticalGross.set(layer.name, (acc.verticalGross.get(layer.name) ?? 0) + gross);
  acc.totalVerticalGross += gross;
  if (!acc.domainFiles.has(layer.name)) acc.domainFiles.set(layer.name, new Set());
  acc.domainFiles.get(layer.name)!.add(fileKey);
}

function findMaxDomain(verticalGross: Map<string, number>): { name: string | null; gross: number } {
  let argmaxName: string | null = null;
  let maxGross = -1;
  for (const [name, g] of verticalGross) {
    if (g > maxGross) {
      maxGross = g;
      argmaxName = name;
    }
  }
  return { name: argmaxName, gross: maxGross };
}

function computePrDomainMetrics(commit: ReplayCommit): Omit<Q6PrInfo, "hitBlue" | "hitYellow"> | null {
  const acc: DomainAgg = { verticalGross: new Map(), domainFiles: new Map(), touchesShared: false, totalVerticalGross: 0 };
  for (const entry of commit.files) accumulateDomainEntry(entry, acc);

  const cBiz = acc.domainFiles.size;
  if (cBiz === 0) return null;
  const tagLabel = extractSecondBracketTag(commit.subject);
  const dTag = mapTagToVerticalDomain(tagLabel);
  const vTot = acc.totalVerticalGross;
  const tagDrift = dTag !== null && vTot > 0
    ? (vTot - (acc.verticalGross.get(dTag) ?? 0)) / vTot
    : null;
  const top = findMaxDomain(acc.verticalGross);
  const dMain = dTag !== null && acc.verticalGross.has(dTag) ? dTag : top.name;
  const topDomainShare = vTot > 0 ? top.gross / vTot : null;

  return {
    prNumber: extractPrNumber(commit.subject),
    sha: commit.shortSha,
    subject: commit.subject,
    date: commit.isoTime,
    cBiz,
    touchesShared: acc.touchesShared,
    domainNames: [...acc.domainFiles.keys()].sort(),
    domainShares: Object.fromEntries([...acc.verticalGross.entries()].map(([k, v]) => [k, vTot > 0 ? Number(((v / vTot) * 100).toFixed(1)) : 0])),
    tagLabel,
    dTag,
    dMain,
    tagDrift: tagDrift !== null ? Number(tagDrift.toFixed(3)) : null,
    topDomainShare: topDomainShare !== null ? Number(topDomainShare.toFixed(3)) : null,
    vTot,
  };
}

function buildQ6Summary(denominator: number, level: RsiLevel, yellowCount: number, blueCount: number): string {
  if (denominator === 0) return "近 7 天窗内无含垂直业务代码改动的合入提交";
  if (level === "yellow") return `近 7 天 ${yellowCount} 个已映射标签 PR 域外偏离 ≥50%（多为自然落点如界面迁移，核对标题/意图纯度即可）`;
  if (level === "blue") return `近 7 天 ${blueCount}/${denominator} 个 PR 触碰 ≥3 个垂直业务域，核对跨域验证清单，不催拆 PR`;
  return `近 7 天 ${denominator} 个业务 PR 影响半径聚焦（C_biz≤2）`;
}

/** Q6 纯计算：跨业务域影响半径（蓝 C_biz≥3；黄 tagDrift≥50% 且 vTot≥200，仅已映射标签） */
export function computeQ6FromCommits(
  commits: ReplayCommit[],
  nowMs: number,
  codeRef: string,
  collectedAtIso: string,
): RsiMetricResult {
  const windowStart = nowMs - SEVEN_DAYS_MS;
  const windowCommits = commits.filter((c) => c.ts >= windowStart && c.ts <= nowMs);
  const allPrs: Q6PrInfo[] = [];
  for (const c of windowCommits) {
    const base = computePrDomainMetrics(c);
    if (!base) continue;
    const hitYellow = base.tagDrift !== null && base.tagDrift >= 0.5 && base.vTot >= 200;
    const hitBlue = base.cBiz >= 3;
    allPrs.push({ ...base, hitBlue, hitYellow });
  }

  const bluePrs = allPrs.filter((p) => p.hitBlue);
  const yellowPrs = allPrs.filter((p) => p.hitYellow);
  const denominator = allPrs.length;
  const level: RsiLevel = denominator === 0 ? "unknown" : yellowPrs.length > 0 ? "yellow" : bluePrs.length > 0 ? "blue" : "green";
  const quality: RsiQuality = denominator === 0 ? "insufficient" : "ok";
  const unmappedTagCount = allPrs.filter((p) => p.dTag === null).length;

  return {
    id: "Q6",
    group: "C",
    title: "跨业务域耦合面（影响半径体检）",
    summary: buildQ6Summary(denominator, level, yellowPrs.length, bluePrs.length),
    primaryValue: `${bluePrs.length} 蓝标 / ${yellowPrs.length} 黄标`,
    primaryNumber: bluePrs.length + yellowPrs.length,
    trendKind: "line",
    unit: "提示 PR 数",
    level,
    quality,
    denominator,
    denominatorUnit: "PR 数",
    denominatorDetail: `近 7 天窗含垂直业务代码改动的合入 PR ${denominator} 个（窗口全部提交 ${windowCommits.length} 笔）`,
    collectedAt: collectedAtIso,
    codeRef,
    refName: "origin/main",
    reason: quality === "insufficient" ? "窗口内无垂直业务代码 PR" : undefined,
    highlights: [
      "跨域 ≠ 做错、≠ 拆 PR；仅提示补跨域验证清单或核对标题纯度",
      `未映射标签（tagDrift 不计偏离，仅展示中性 topDomainShare）PR ${unmappedTagCount} 个`,
      "v1 不读 PR body 自动核销；随 7 天窗滚动更新",
    ],
    details: {
      totalWindowPrs: windowCommits.length,
      verticalPrs: denominator,
      bluePrs,
      yellowPrs,
      unmappedTagCount,
      allPrs: allPrs.slice(0, 80),
    },
  };
}

export interface Q7PrInfo {
  prNumber: string | null;
  sha: string;
  subject: string;
  date: string;
  netBizLoc: number;
  grossBiz: number;
  testNetLoc: number;
  isBugFix: boolean;
  isRevert: boolean;
  over800: boolean;
  bugOver500: boolean;
}

function buildQ7PrInfo(c: ReplayCommit): Q7PrInfo {
  let add = 0;
  let del = 0;
  let testNet = 0;
  for (const f of c.files) {
    if (f.binary) continue;
    if (isBusinessTsFile(f.newPath)) {
      add += f.added;
      del += f.deleted;
    } else if (/\.(test|spec)\.tsx?$/.test(f.newPath)) {
      testNet += f.added - f.deleted;
    }
  }
  const netBizLoc = add - del;
  const isBugFix = isBugFixSubject(c.subject);
  return {
    prNumber: extractPrNumber(c.subject),
    sha: c.shortSha,
    subject: c.subject,
    date: c.isoTime,
    netBizLoc,
    grossBiz: add + del,
    testNetLoc: testNet,
    isBugFix,
    isRevert: isRevertSubject(c.subject),
    over800: netBizLoc > 800,
    bugOver500: isBugFix && netBizLoc > 500,
  };
}

function buildQ7Summary(denominator: number, level: RsiLevel, overCount: number, bugCount: number): string {
  if (denominator === 0) return "近 7 天窗内无合入提交";
  if (level === "orange") return `${bugCount} 个标题含 BugFix 的 PR 业务净增 >500 行，核查是否混入结构重构`;
  if (level === "yellow") return `${overCount} 个 PR 业务净增 >800 行，建议评审时区分核心修复与结构调整`;
  return `近 7 天 ${denominator} 笔合入业务体量均在 800 行线内`;
}

/** Q7 纯计算：单 PR 业务净增 >800 黄、BugFix 净增 >500 橙 */
export function computeQ7FromCommits(
  commits: ReplayCommit[],
  nowMs: number,
  codeRef: string,
  collectedAtIso: string,
): RsiMetricResult {
  const windowStart = nowMs - SEVEN_DAYS_MS;
  const windowCommits = commits.filter((c) => c.ts >= windowStart && c.ts <= nowMs);
  const prs = windowCommits.map(buildQ7PrInfo);
  const over800 = prs.filter((p) => p.over800);
  const bugOver500 = prs.filter((p) => p.bugOver500);
  const denominator = prs.length;
  const level: RsiLevel = denominator === 0 ? "unknown" : bugOver500.length > 0 ? "orange" : over800.length > 0 ? "yellow" : "green";
  const quality: RsiQuality = denominator === 0 ? "insufficient" : "ok";

  return {
    id: "Q7",
    group: "C",
    title: "单 PR 业务体量与「借修复行大改」",
    summary: buildQ7Summary(denominator, level, over800.length, bugOver500.length),
    primaryValue: `${over800.length} 大PR / ${bugOver500.length} 修复大改`,
    primaryNumber: over800.length + bugOver500.length,
    trendKind: "line",
    unit: "超线 PR 数",
    level,
    quality,
    denominator,
    denominatorUnit: "PR 数",
    denominatorDetail: `近 7 天窗合入提交 ${denominator} 笔：netBizLoc>800 共 ${over800.length} 笔，BugFix 净增>500 共 ${bugOver500.length} 笔`,
    collectedAt: collectedAtIso,
    codeRef,
    refName: "origin/main",
    reason: quality === "insufficient" ? "窗口内无合入提交" : undefined,
    highlights: ["补回归测试的 testNetLoc 不计入 netBizLoc，不误伤认真写测试的修复", "纯软提示，不拦合入"],
    details: {
      over800Prs: over800,
      bugOver500Prs: bugOver500,
      topByNetBiz: [...prs].sort((a, b) => b.netBizLoc - a.netBizLoc).slice(0, 15),
    },
  };
}
