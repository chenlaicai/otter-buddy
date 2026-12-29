import type { RsiCollectContext, RsiMetricResult, RsiMetricId } from "./types";
import { loadGitReplay, listRefTreeFiles, type ReplayCommit } from "./git-replay";
import { collectQ1 } from "./q1-size";
import { collectQ2 } from "./q2-states";
import { collectQ3 } from "./q3-cycles";
import { computeQ4FromCommits, computeQ5FromCommits } from "./git-q45";
import { computeQ6FromCommits, computeQ7FromCommits } from "./git-q67";
import { collectQ8 } from "./q8-skips";
import { collectQ9 } from "./q9-ci";
import { collectQ10 } from "./q10-tools";
import { collectQ11 } from "./q11-context";

export type CollectableMetricId = Exclude<RsiMetricId, "Q12">;
export type CollectorFn = (ctx: RsiCollectContext) => Promise<RsiMetricResult>;

export const COLLECTABLE_IDS: readonly CollectableMetricId[] = [
  "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10", "Q11",
];

/** 默认采集器表：Q4–Q7 通过 WeakMap 按本轮 ctx 共享同一次 git log numstat 与 tip 树（禁逐笔 git show） */
export function createDefaultCollectors(): Record<CollectableMetricId, CollectorFn> {
  const replayMap = new WeakMap<RsiCollectContext, Promise<ReplayCommit[]>>();
  const treeMap = new WeakMap<RsiCollectContext, Promise<Set<string>>>();

  const getReplay = (ctx: RsiCollectContext): Promise<ReplayCommit[]> => {
    let p = replayMap.get(ctx);
    if (!p) {
      p = loadGitReplay(ctx.rootDir, "origin/main", 400);
      replayMap.set(ctx, p);
    }
    return p;
  };
  const getTree = (ctx: RsiCollectContext): Promise<Set<string>> => {
    let p = treeMap.get(ctx);
    if (!p) {
      p = listRefTreeFiles(ctx.rootDir, "origin/main");
      treeMap.set(ctx, p);
    }
    return p;
  };
  const gitCodeRef = (ctx: RsiCollectContext): string => ctx.originMainSha || ctx.worktreeHead;

  return {
    Q1: (ctx) => collectQ1(ctx),
    Q2: (ctx) => collectQ2(ctx),
    Q3: (ctx) => collectQ3(ctx),
    Q4: async (ctx) => computeQ4FromCommits(await getReplay(ctx), await getTree(ctx), ctx.nowMs, gitCodeRef(ctx), ctx.collectedAtIso),
    Q5: async (ctx) => computeQ5FromCommits(await getReplay(ctx), gitCodeRef(ctx), ctx.collectedAtIso),
    Q6: async (ctx) => computeQ6FromCommits(await getReplay(ctx), ctx.nowMs, gitCodeRef(ctx), ctx.collectedAtIso),
    Q7: async (ctx) => computeQ7FromCommits(await getReplay(ctx), ctx.nowMs, gitCodeRef(ctx), ctx.collectedAtIso),
    Q8: (ctx) => collectQ8(ctx.rootDir, ctx.trackedFiles, ctx.collectedAtIso, ctx.worktreeHead, ctx.prevSnapshot),
    Q9: (ctx) => collectQ9(ctx),
    Q10: (ctx) => collectQ10(ctx),
    Q11: (ctx) => collectQ11(ctx),
  };
}
