import type { RsiMetricResult, RsiLevel, RsiQuality } from "./types";
import type { ReplayCommit, NumstatEntry } from "./git-replay";
import { isBugFixSubject, isRevertSubject } from "./git-replay";
import { isBusinessTsFile } from "./file-rules";

const DAY_MS = 24 * 3600 * 1000;
const MAX_SEVEN_DAY_COMMITS = 350;
const SEVEN_DAYS_MS = 7 * DAY_MS;

interface LastTouchInfo {
  seq: number;
  ts: number;
  sha: string;
  shortSha: string;
  subject: string;
}

interface ReworkEvent {
  sha: string;
  shortSha: string;
  date: string;
  subject: string;
  added: number;
  deleted: number;
  seqGap: number;
  intervalHours: number;
  isBugFix: boolean;
  isRevert: boolean;
  prevSha: string;
  verifyCmd: string;
}

export interface FileQ4Stat {
  file: string;
  touchCount: number;
  fixCount: number;
  reworkCount: number;
  reworkEvents: ReworkEvent[];
}

interface Q4ReplayState {
  lastTouch: Map<string, LastTouchInfo>;
  stats: Map<string, FileQ4Stat>;
  windowCommits: number;
  warmupCommits: number;
}

function isBizEntry(entry: NumstatEntry): boolean {
  return !entry.binary && (isBusinessTsFile(entry.newPath) || isBusinessTsFile(entry.oldPath));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function shortName(p: string): string {
  const parts = p.split("/");
  return parts[parts.length - 1] ?? p;
}

function migrateRenameTouch(entry: NumstatEntry, lastTouch: Map<string, LastTouchInfo>): void {
  if (entry.isRename && lastTouch.has(entry.oldPath) && !lastTouch.has(entry.newPath)) {
    lastTouch.set(entry.newPath, lastTouch.get(entry.oldPath)!);
    lastTouch.delete(entry.oldPath);
  }
}

function replayOneCommitQ4(
  commit: ReplayCommit,
  state: Q4ReplayState,
  windowStart: number,
  nowMs: number,
  tipTreeFiles: Set<string>,
): void {
  const inWindow = commit.ts >= windowStart && commit.ts <= nowMs;
  if (inWindow) state.windowCommits++;
  else if (commit.ts < windowStart) state.warmupCommits++;

  for (const entry of commit.files) {
    if (entry.binary) continue;
    migrateRenameTouch(entry, state.lastTouch);
    if (!isBusinessTsFile(entry.newPath)) continue;
    if (entry.added + entry.deleted < 10) continue; // 微触碰：不计 touch 也不刷新 lastTouch

    if (inWindow && tipTreeFiles.has(entry.newPath)) {
      recordQ4Touch(commit, entry, state.lastTouch.get(entry.newPath), state.stats);
    }
    state.lastTouch.set(entry.newPath, {
      seq: commit.seq, ts: commit.ts, sha: commit.sha, shortSha: commit.shortSha, subject: commit.subject,
    });
  }
}

/** Q4 纯计算：lastTouch 全序列热身（微触碰不刷新 lastTouch），只累计近 7 天窗且 tip 树未删文件 */
export function computeQ4FromCommits(
  commits: ReplayCommit[],
  tipTreeFiles: Set<string>,
  nowMs: number,
  codeRef: string,
  collectedAtIso: string,
): RsiMetricResult {
  const windowStart = nowMs - SEVEN_DAYS_MS;
  const state: Q4ReplayState = {
    lastTouch: new Map(), stats: new Map(), windowCommits: 0, warmupCommits: 0,
  };
  for (const commit of commits) {
    replayOneCommitQ4(commit, state, windowStart, nowMs, tipTreeFiles);
  }

  const ranked = [...state.stats.values()]
    .filter((s) => s.touchCount > 0)
    .sort((a, b) => b.reworkCount - a.reworkCount || b.touchCount - a.touchCount)
    .map((s) => ({ ...s, reworkEvents: s.reworkEvents.slice(-40) }));
  const orangeFiles = ranked.filter((f) => f.reworkCount >= 8);
  const yellowFiles = ranked.filter((f) => f.reworkCount >= 5 && f.reworkCount < 8);
  const level: RsiLevel = state.windowCommits === 0
    ? "unknown"
    : orangeFiles.length > 0 ? "orange" : yellowFiles.length > 0 ? "yellow" : "green";
  const quality: RsiQuality = state.windowCommits === 0
    ? "insufficient"
    : (state.windowCommits > MAX_SEVEN_DAY_COMMITS ? "partial" : "ok");
  const topNames = [...orangeFiles, ...yellowFiles].slice(0, 3).map((f) => `${shortName(f.file)}(${f.reworkCount})`).join("、");

  return {
    id: "Q4",
    group: "B",
    title: "反复返工文件与根因治理闭环",
    summary: buildQ4Summary({ level, orange: orangeFiles.length, yellow: yellowFiles.length, windowCommits: state.windowCommits, topNames }),
    primaryValue: `${orangeFiles.length} 橙 / ${yellowFiles.length} 黄`,
    primaryNumber: orangeFiles.length + yellowFiles.length,
    trendKind: "line",
    unit: "触发文件数",
    level,
    quality,
    denominator: state.windowCommits,
    denominatorUnit: "提交笔数",
    denominatorDetail: `近 7 天窗 ${state.windowCommits} 笔 origin/main first-parent 提交（热身前缀 ${state.warmupCommits} 笔）`,
    collectedAt: collectedAtIso,
    codeRef,
    refName: "origin/main",
    reason: quality === "insufficient" ? "窗口内无提交" : (quality === "partial" ? `窗内提交 ${state.windowCommits} >350 接近重放上限` : undefined),
    highlights: [
      "滚动观测灯：滑出 7 天窗自动转绿 ≠ 根因已根治",
      "会诊与 14 天观察由大獭人工推动；绝不拦截 BugFix",
    ],
    details: {
      windowStartIso: new Date(windowStart).toISOString(),
      windowCommits: state.windowCommits,
      warmupCommits: state.warmupCommits,
      orangeCount: orangeFiles.length,
      yellowCount: yellowFiles.length,
      topFiles: ranked.slice(0, 50),
    },
  };
}

function buildQ4Summary(args: { level: RsiLevel; orange: number; yellow: number; windowCommits: number; topNames: string }): string {
  if (args.windowCommits === 0) return "近 7 天窗内无主线提交";
  if (args.level === "orange") return `近 7 天 ${args.orange} 个文件高频返工（rework≥8）：${args.topNames}`;
  if (args.level === "yellow") return `近 7 天 ${args.yellow} 个文件返工苗头（rework 5–7）：${args.topNames}`;
  return `近 7 天 ${args.windowCommits} 笔主线提交，无 rework≥5 的返工集中文件`;
}

function recordQ4Touch(
  commit: ReplayCommit,
  entry: NumstatEntry,
  prev: LastTouchInfo | undefined,
  stats: Map<string, FileQ4Stat>,
): void {
  const seqGap = prev ? commit.seq - prev.seq : null;
  const isBug = isBugFixSubject(commit.subject);
  let st = stats.get(entry.newPath);
  if (!st) {
    st = { file: entry.newPath, touchCount: 0, fixCount: 0, reworkCount: 0, reworkEvents: [] };
    stats.set(entry.newPath, st);
  }
  st.touchCount++;
  if (isBug) st.fixCount++;
  if (prev && seqGap !== null && seqGap <= 20 && (isBug || entry.deleted >= 20)) {
    st.reworkCount++;
    st.reworkEvents.push({
      sha: commit.sha,
      shortSha: commit.shortSha,
      date: commit.isoTime,
      subject: commit.subject,
      added: entry.added,
      deleted: entry.deleted,
      seqGap,
      intervalHours: round1((commit.ts - prev.ts) / 3600e3),
      isBugFix: isBug,
      isRevert: isRevertSubject(commit.subject),
      prevSha: prev.sha,
      verifyCmd: `git show ${commit.shortSha} -- ${entry.newPath}`,
    });
  }
}

type TouchMap = Map<string, { seq: number; ts: number; sha: string; subject: string }>;

interface Q5Acc {
  winBizAdd: number;
  bizDel: number;
  shortDel: number;
  shortDelByFile: Map<string, number>;
  pairs: Array<{
    file: string;
    delSha: string;
    prevSha: string;
    deletedLines: number;
    intervalHours: number;
    delSubject: string;
    prevSubject: string;
    isRevert: boolean;
  }>;
}

function emptyQ5Acc(): Q5Acc {
  return { winBizAdd: 0, bizDel: 0, shortDel: 0, shortDelByFile: new Map(), pairs: [] };
}

function recordShortDel(commit: ReplayCommit, prev: { seq: number; ts: number; sha: string; subject: string }, entry: NumstatEntry, pathKey: string, acc: Q5Acc): void {
  acc.shortDel += entry.deleted;
  acc.shortDelByFile.set(pathKey, (acc.shortDelByFile.get(pathKey) ?? 0) + entry.deleted);
  if (acc.pairs.length < 200) {
    acc.pairs.push({
      file: pathKey,
      delSha: commit.shortSha,
      prevSha: prev.sha.slice(0, 9),
      deletedLines: entry.deleted,
      intervalHours: round1((commit.ts - prev.ts) / 3600e3),
      delSubject: commit.subject,
      prevSubject: prev.subject,
      isRevert: isRevertSubject(commit.subject),
    });
  }
}

function updateQ5LastTouch(entry: NumstatEntry, pathKey: string, commit: ReplayCommit, lastTouch: TouchMap): void {
  lastTouch.set(pathKey, { seq: commit.seq, ts: commit.ts, sha: commit.sha, subject: commit.subject });
  if (entry.oldPath !== pathKey) lastTouch.delete(entry.oldPath);
  if (entry.isDeleted) lastTouch.delete(pathKey);
}

function replayOneCommitQ5(
  commit: ReplayCommit,
  lastTouch: TouchMap,
  inWindow: boolean,
  acc: Q5Acc,
  commitNetMap: Map<number, number>,
): void {
  let commitAdd = 0;
  let commitDel = 0;
  for (const entry of commit.files) {
    if (!isBizEntry(entry)) continue;
    const pathKey = isBusinessTsFile(entry.newPath) ? entry.newPath : entry.oldPath;
    const prev = lastTouch.get(entry.oldPath) ?? lastTouch.get(entry.newPath);
    commitAdd += entry.added;
    commitDel += entry.deleted;

    if (inWindow) {
      if (prev && commit.seq - prev.seq <= 15 && entry.deleted > 0) recordShortDel(commit, prev, entry, pathKey, acc);
      acc.winBizAdd += entry.added;
      acc.bizDel += entry.deleted;
    }
    updateQ5LastTouch(entry, pathKey, commit, lastTouch);
  }
  if (inWindow) commitNetMap.set(commit.seq, (commitNetMap.get(commit.seq) ?? 0) + (commitAdd - commitDel));
}

function q5LevelOf(windowFull: boolean, winBizAdd: number, mass20: number, churnRate: number): RsiLevel {
  if (!windowFull) return "unknown";
  if (winBizAdd >= 500 && mass20 > 0 && churnRate >= 45) return "orange";
  if (winBizAdd >= 500 && mass20 > 0 && churnRate >= 35) return "yellow";
  return "green";
}

/** Q5 纯计算：原始未按 7d 过滤序列末尾 20 笔（先算 shortDel 后清 lastTouch） */
export function computeQ5FromCommits(
  commits: ReplayCommit[],
  codeRef: string,
  collectedAtIso: string,
): RsiMetricResult {
  const last20 = commits.slice(-20);
  const last20StartSeq = last20.length > 0 ? last20[0].seq : Number.MAX_SAFE_INTEGER;
  const lastTouch: TouchMap = new Map();
  const acc = emptyQ5Acc();
  const commitNetMap = new Map<number, number>();

  for (const commit of commits) {
    replayOneCommitQ5(commit, lastTouch, commit.seq >= last20StartSeq, acc, commitNetMap);
  }

  const mass20 = acc.winBizAdd - acc.bizDel;
  const churnRate = acc.winBizAdd > 0 ? Math.min(100, (acc.shortDel / acc.winBizAdd) * 100) : 0;
  const windowFull = last20.length === 20 && acc.winBizAdd > 0;
  const level = q5LevelOf(windowFull, acc.winBizAdd, mass20, churnRate);
  const netCleanupShare = last20.length > 0
    ? last20.filter((c) => (commitNetMap.get(c.seq) ?? 0) < -80).length / last20.length
    : 0;
  const topShortDelFiles = [...acc.shortDelByFile.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([file, lines]) => ({ file, shortDelLines: lines }));
  const top3Text = topShortDelFiles.slice(0, 3).map((x) => `${shortName(x.file)} ${x.shortDelLines}行`).join("、");

  return {
    id: "Q5",
    group: "B",
    title: "短期推翻重写率 churnRate 与净膨胀 mass20",
    summary: buildQ5Summary({ windowFull, level, churnRate, mass20, commitCount: last20.length, winBizAdd: acc.winBizAdd, top3Text }),
    primaryValue: windowFull ? `${churnRate.toFixed(1)}%` : "样本不足",
    primaryNumber: Number(churnRate.toFixed(2)),
    trendKind: "line",
    unit: "% churnRate",
    level,
    quality: windowFull ? "ok" : "insufficient",
    denominator: last20.length,
    denominatorUnit: "提交笔数",
    denominatorDetail: `近 20 笔业务新增 winBizAdd=${acc.winBizAdd} 行（亮灯门槛 ≥500），删除 ${acc.bizDel} 行，shortDel=${acc.shortDel} 行`,
    collectedAt: collectedAtIso,
    codeRef,
    refName: "origin/main",
    reason: !windowFull ? "窗口不足 20 笔或 winBizAdd=0" : undefined,
    highlights: [
      "mass20≤0（整体净出清）时不亮黄/橙；文件级 lastTouch 为近似指标，看时间间隔复核",
      "不自动判「合理拆旧」，不拦任何 PR",
    ],
    details: {
      windowCommitShas: last20.map((c) => c.shortSha),
      winBizAdd: acc.winBizAdd,
      bizDel: acc.bizDel,
      mass20,
      shortDel: acc.shortDel,
      churnRate: Number(churnRate.toFixed(2)),
      netCleanupShare: Number((netCleanupShare * 100).toFixed(1)),
      topShortDelFiles,
      deletionPairs: acc.pairs.slice(-30).reverse(),
    },
  };
}

function buildQ5Summary(args: { windowFull: boolean; level: RsiLevel; churnRate: number; mass20: number; commitCount: number; winBizAdd: number; top3Text: string }): string {
  if (!args.windowFull) return `样本积累中：窗口 ${args.commitCount}/20 笔，winBizAdd=${args.winBizAdd}`;
  if (args.level === "green") {
    return `近 20 笔 churn=${args.churnRate.toFixed(1)}%` + (args.mass20 <= 0 ? "（整体净出清 mass20≤0，免黄）" : "（<35%）");
  }
  return `近 20 笔短期删改 ${args.churnRate.toFixed(1)}%，净增 ${args.mass20} 行；Top 删除对：${args.top3Text || "无"}`;
}
