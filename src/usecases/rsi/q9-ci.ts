import type { RsiCollectContext, RsiMetricResult, RsiLevel, RsiQuality } from "./types";
import { median } from "./file-rules";
import { runCommand } from "./exec";
import type { CommandRunner } from "./q1-size";

const FOUR_HOURS_MS = 4 * 3600 * 1000;
const FOUR_WEEKS_MS = 28 * 24 * 3600 * 1000;
const MAX_RUN_LIST_PAGES = 12;
const MAX_CANDIDATE_RUNS = 40;

interface GhRun { id: number; created_at: string; html_url?: string }
interface GhStep { name: string; conclusion?: string | null; started_at?: string; completed_at?: string }
interface GhJob { steps?: GhStep[] }
interface CiSample { runId: number; durationSec: number; createdAt: string; htmlUrl: string | null }

function unavailableQ9(reason: string, collectedAtIso: string, codeRef: string): RsiMetricResult {
  return {
    id: "Q9", group: "D", title: "CI 验证耗时退化",
    summary: reason, primaryValue: "未采集", primaryNumber: 0, trendKind: "line", unit: "秒（recent5 中位）",
    level: "unknown", quality: "unavailable", denominator: 0, denominatorUnit: "base4w run 数",
    denominatorDetail: "未拉到有效 CI step 样本", collectedAt: collectedAtIso, codeRef, refName: "origin/main",
    reason, highlights: ["GitHub Jobs API 失败不填 0、不亮假绿；4h TTL 缓存避免频繁打 API"],
    details: { fetchedAt: collectedAtIso },
  };
}

function parseOwnerRepo(remoteUrl: string): string | null {
  const m = remoteUrl.trim().match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
  return m ? m[1] : null;
}

async function resolveOwnerRepo(ctx: RsiCollectContext, runner: CommandRunner): Promise<string | null> {
  try {
    const r = await runner("git", ["remote", "get-url", "origin"], { cwd: ctx.rootDir, timeoutMs: 15_000 });
    const parsed = parseOwnerRepo(r.stdout);
    if (parsed) return parsed;
  } catch {
    // fallback gh repo view
  }
  try {
    const r = await runner("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: ctx.rootDir, timeoutMs: 30_000 });
    const v = r.stdout.trim();
    return v.includes("/") ? v : null;
  } catch {
    return null;
  }
}

function stepDurationSec(step: GhStep): number | null {
  if (!step.started_at || !step.completed_at) return null;
  const t0 = Date.parse(step.started_at);
  const t1 = Date.parse(step.completed_at);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) return null;
  return (t1 - t0) / 1000;
}

function extractRunTestStep(jobs: GhJob[]): { runTestsSec: number | null; stepsBreakdown: Record<string, number> } {
  for (const job of jobs) {
    const steps = job.steps ?? [];
    const target = steps.find((s) => s.name.trim() === "Run tests" && s.conclusion === "success");
    if (!target) continue;
    const dur = stepDurationSec(target);
    if (dur === null) continue;
    const stepsBreakdown: Record<string, number> = {};
    for (const s of steps) {
      const d = stepDurationSec(s);
      if (d !== null) stepsBreakdown[s.name] = Number((stepsBreakdown[s.name] ?? 0) + d);
    }
    return { runTestsSec: dur, stepsBreakdown };
  }
  return { runTestsSec: null, stepsBreakdown: {} };
}

async function fetchPushRuns(ctx: RsiCollectContext, runner: CommandRunner, ownerRepo: string): Promise<{ runs: GhRun[]; hitPageCap: boolean }> {
  const runs: GhRun[] = [];
  let hitPageCap = false;
  for (let page = 1; page <= MAX_RUN_LIST_PAGES; page++) {
    const res = await runner("gh", ["api", `repos/${ownerRepo}/actions/runs?event=push&status=success&per_page=100&page=${page}`], {
      cwd: ctx.rootDir, timeoutMs: 60_000,
    });
    const data = JSON.parse(res.stdout) as { workflow_runs?: GhRun[] };
    const batch = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    for (const r of batch) {
      if (ctx.nowMs - Date.parse(r.created_at) <= FOUR_WEEKS_MS) runs.push(r);
    }
    if (batch.length < 100) break;
    if (page === MAX_RUN_LIST_PAGES) hitPageCap = true;
  }
  return { runs, hitPageCap };
}

async function fetchCiSamples(ctx: RsiCollectContext, runner: CommandRunner, ownerRepo: string, runs: GhRun[]): Promise<{ samples: CiSample[]; recentBreakdowns: Record<string, number>[] }> {
  const samples: CiSample[] = [];
  const recentBreakdowns: Record<string, number>[] = [];
  const recentIds = new Set(runs.slice(0, 5).map((r) => r.id));
  const targetRecent = Math.min(5, runs.length);

  for (const run of runs.slice(0, MAX_CANDIDATE_RUNS)) {
    const recentDone = samples.filter((s) => recentIds.has(s.runId)).length >= targetRecent;
    const baseCount = samples.filter((s) => !recentIds.has(s.runId)).length;
    if (recentDone && baseCount >= 15) break;
    const res = await runner("gh", ["api", `repos/${ownerRepo}/actions/runs/${run.id}/jobs?per_page=100`], {
      cwd: ctx.rootDir, timeoutMs: 60_000,
    });
    const jobsData = JSON.parse(res.stdout) as { jobs?: GhJob[] };
    const extracted = extractRunTestStep(jobsData.jobs ?? []);
    if (extracted.runTestsSec !== null) {
      samples.push({ runId: run.id, durationSec: extracted.runTestsSec, createdAt: run.created_at, htmlUrl: run.html_url ?? null });
      if (recentIds.has(run.id)) recentBreakdowns.push(extracted.stepsBreakdown);
    }
  }
  return { samples, recentBreakdowns };
}

async function fetchRemoteMainComparison(ctx: RsiCollectContext, runner: CommandRunner, ownerRepo: string): Promise<{ remoteMainSha: string | null; originMainBehindRemoteBy: number | null }> {
  try {
    const rm = await runner("gh", ["api", `repos/${ownerRepo}/commits/main`, "--jq", ".sha"], { cwd: ctx.rootDir, timeoutMs: 30_000 });
    const sha = rm.stdout.trim() || null;
    if (!sha || !ctx.originMainSha || sha === ctx.originMainSha) return { remoteMainSha: sha, originMainBehindRemoteBy: sha ? 0 : null };
    const cmp = await runner("gh", ["api", `repos/${ownerRepo}/compare/${ctx.originMainSha}...${sha}`, "--jq", ".behind_by"], { cwd: ctx.rootDir, timeoutMs: 30_000 });
    const n = Number.parseInt(cmp.stdout.trim(), 10);
    return { remoteMainSha: sha, originMainBehindRemoteBy: Number.isFinite(n) ? n : null };
  } catch {
    return { remoteMainSha: null, originMainBehindRemoteBy: null };
  }
}

function averageStepBreakdown(samples: Record<string, number>[]): Record<string, number> {
  if (samples.length === 0) return {};
  const keys = new Set(samples.flatMap((s) => Object.keys(s)));
  const out: Record<string, number> = {};
  for (const k of keys) {
    const vals = samples.map((s) => s[k] ?? 0).filter((v) => v > 0);
    if (vals.length > 0) out[k] = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]).slice(0, 12));
}

function tryReuseQ9Cache(ctx: RsiCollectContext): RsiMetricResult | null {
  const prev = ctx.prevSnapshot?.metrics?.Q9;
  if (!prev || prev.quality === "unavailable") return null;
  const details = prev.details as { fetchedAt?: string; base4w?: CiSample[] };
  if (!details?.fetchedAt || !Array.isArray(details.base4w)) return null;
  const fetchedMs = Date.parse(details.fetchedAt);
  if (!Number.isFinite(fetchedMs) || ctx.nowMs - fetchedMs >= FOUR_HOURS_MS) return null;
  return {
    ...prev, collectedAt: new Date(fetchedMs).toISOString(),
    highlights: [...prev.highlights.filter((h) => !h.startsWith("4h TTL 缓存复用")), `4h TTL 缓存复用（拉取于 ${new Date(fetchedMs).toISOString().slice(11, 16)} UTC）`],
  };
}

interface Q9Verdict { enough: boolean; level: RsiLevel; quality: RsiQuality; pctChange: number; absChange: number }

function computeQ9Verdict(recent5Len: number, base4wLen: number, recentMed: number | null, baseMed: number | null, hitPageCap: boolean): Q9Verdict {
  const enough = recent5Len >= 5 && base4wLen >= 10 && recentMed !== null && baseMed !== null;
  if (!enough) return { enough: false, level: "unknown", quality: hitPageCap ? "partial" : "insufficient", pctChange: 0, absChange: 0 };
  const pctChange = baseMed! > 0 ? (recentMed! - baseMed!) / baseMed! : 0;
  const absChange = recentMed! - baseMed!;
  const slow = pctChange >= 0.2 && absChange >= 60;
  return { enough: true, level: slow ? "yellow" : "green", quality: hitPageCap ? "partial" : "ok", pctChange, absChange };
}

function buildQ9Summary(v: Q9Verdict, m: { recentMed: number | null; baseMed: number | null; recentN: number; baseN: number }): string {
  if (!v.enough) return `CI 样本不足：recent5=${m.recentN}/5、base4w=${m.baseN}/10（不亮假绿）`;
  const pctText = `${(v.pctChange * 100).toFixed(1)}%`;
  if (v.level === "yellow") return `CI 验证耗时 recent5 中位 ${m.recentMed!.toFixed(0)}s 较 base4w 中位 ${m.baseMed!.toFixed(0)}s 上涨 ${pctText}（+${v.absChange.toFixed(0)}s）`;
  return `CI 验证耗时 recent5 中位 ${m.recentMed!.toFixed(0)}s vs base4w ${m.baseMed!.toFixed(0)}s（${v.pctChange >= 0 ? "+" : ""}${pctText}，未达黄线）`;
}

export async function collectQ9(ctx: RsiCollectContext, runner: CommandRunner = runCommand): Promise<RsiMetricResult> {
  const cached = tryReuseQ9Cache(ctx);
  if (cached) return cached;
  const ownerRepo = await resolveOwnerRepo(ctx, runner);
  if (!ownerRepo) return unavailableQ9("无法解析 GitHub owner/repo 或 gh 不可用", ctx.collectedAtIso, ctx.originMainSha || ctx.worktreeHead);

  try {
    const { runs, hitPageCap } = await fetchPushRuns(ctx, runner, ownerRepo);
    const { samples, recentBreakdowns } = await fetchCiSamples(ctx, runner, ownerRepo, runs);
    const remoteInfo = await fetchRemoteMainComparison(ctx, runner, ownerRepo);
    const recent5RunIds = new Set(runs.slice(0, 5).map((r) => r.id));
    return finalizeQ9(ctx, { samples, recent5RunIds, recentBreakdowns, hitPageCap, remoteInfo });
  } catch (err) {
    return unavailableQ9(`GitHub Jobs API 采集失败：${err instanceof Error ? err.message.slice(0, 200) : String(err)}`, ctx.collectedAtIso, ctx.originMainSha || ctx.worktreeHead);
  }
}

function finalizeQ9(
  ctx: RsiCollectContext,
  inputs: { samples: CiSample[]; recent5RunIds: Set<number>; recentBreakdowns: Record<string, number>[]; hitPageCap: boolean; remoteInfo: { remoteMainSha: string | null; originMainBehindRemoteBy: number | null } },
): RsiMetricResult {
  const { samples, recent5RunIds } = inputs;
  const recent5 = samples.filter((s) => recent5RunIds.has(s.runId)).slice(0, 5);
  const base4w = samples.filter((s) => !recent5RunIds.has(s.runId));
  const recentMed = median(recent5.map((s) => s.durationSec));
  const baseMed = median(base4w.map((s) => s.durationSec));
  const v = computeQ9Verdict(recent5.length, base4w.length, recentMed, baseMed, inputs.hitPageCap);
  const { level, quality, pctChange, absChange } = v;

  return {
    id: "Q9", group: "D", title: "CI 验证耗时退化",
    summary: buildQ9Summary(v, { recentMed, baseMed, recentN: recent5.length, baseN: base4w.length }),
    primaryValue: recentMed !== null ? `${recentMed.toFixed(0)}s` : "样本不足",
    primaryNumber: recentMed !== null ? Math.round(recentMed * 10) / 10 : 0, trendKind: "line", unit: "秒（recent5 中位）",
    level, quality, denominator: base4w.length, denominatorUnit: "base4w run 数",
    denominatorDetail: `recent5=${recent5.length}（目标 5），base4w=${base4w.length}（需 ≥10），口径为 GitHub Run tests step（含 pretest npm run lint）`,
    collectedAt: ctx.collectedAtIso, codeRef: ctx.originMainSha || ctx.worktreeHead, refName: "origin/main",
    dataTimestamp: recent5[0]?.createdAt,
    reason: !v.enough ? "base4w 或 recent5 有效样本不足" : undefined,
    highlights: [
      "口径含 pretest npm run lint（Run tests step 总耗时）",
      "4h TTL 缓存：PatrolWorker 1h 巡检命中缓存直接复用，不重复打 GitHub",
    ],
    details: {
      fetchedAt: ctx.collectedAtIso, recent5, base4w, recentMedSec: recentMed, baseMedSec: baseMed,
      pctChange: Number(pctChange.toFixed(4)), absChangeSec: Number(absChange.toFixed(1)),
      recentStepBreakdownAvg: averageStepBreakdown(inputs.recentBreakdowns), ...inputs.remoteInfo, hitPageCap: inputs.hitPageCap,
    },
  };
}
