import { describe, it, expect } from "vitest";
import { computeQ4FromCommits, computeQ5FromCommits } from "../../../src/usecases/rsi/git-q45";
import { computeQ6FromCommits, computeQ7FromCommits } from "../../../src/usecases/rsi/git-q67";
import { isBusinessTsFile, estimateEffectiveLines } from "../../../src/usecases/rsi/file-rules";
import type { NumstatEntry, ReplayCommit } from "../../../src/usecases/rsi/git-replay";

const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);
const HOUR = 3600_000;

function entry(newPath: string, added: number, deleted = 0, oldPath = newPath): NumstatEntry {
  return { oldPath, newPath, added, deleted, binary: false, isRename: oldPath !== newPath, isDeleted: false };
}

function commit(seq: number, ts: number, subject: string, files: NumstatEntry[]): ReplayCommit {
  const sha = `abcdef${String(seq).padStart(6, "0")}`;
  return { sha, shortSha: sha.slice(0, 9), parents: [], ts, isoTime: new Date(ts).toISOString(), subject, seq, files };
}

describe("RSI Q4：返工重放口径（有效触碰 / rework / fixCount 不进灯）", () => {
  it("微触碰(<10行)不计 touch 也不刷新 lastTouch；rework 边界 seqGap≤20 + (BugFix 或 deleted≥20)", () => {
    const ts0 = NOW - 20 * HOUR;
    const commits: ReplayCommit[] = [
      commit(0, ts0, "[F1][session][New Feature] init", [entry("src/usecases/otter/a.ts", 100, 0)]),
      // 微触碰：seq=2 但只改 7 行，不刷新 lastTouch（lastTouch 仍在 seq 0）
      commit(2, ts0 + HOUR, "[F1][session][New Feature] tiny", [entry("src/usecases/otter/a.ts", 5, 2)]),
      // 非 BugFix 但 deleted≥20 且 seqGap=3-0=3 → 计 rework
      commit(3, ts0 + 2 * HOUR, "[F1][session][New Feature] rewrite", [entry("src/usecases/otter/a.ts", 20, 25)]),
      // BugFix seqGap=10-3=7 → 计 rework，同时 fixCount+1
      commit(10, ts0 + 3 * HOUR, "[F1][session][BugFix] fix bug", [entry("src/usecases/otter/a.ts", 15, 3)]),
      // 普通提交 seqGap=35-10=25 >20 → 不算 rework，只算 touch
      commit(35, ts0 + 4 * HOUR, "[F1][session][New Feature] feature", [entry("src/usecases/otter/a.ts", 15, 2)]),
      // 含「修复」也识别为 BugFix
      commit(40, ts0 + 5 * HOUR, "修复登录态边界问题", [entry("src/usecases/otter/a.ts", 12, 4)]),
    ];
    const tip = new Set(["src/usecases/otter/a.ts"]);
    const r = computeQ4FromCommits(commits, tip, NOW, "abc123", new Date(NOW).toISOString());
    expect(r.quality).toBe("ok");
    expect(r.denominator).toBe(6);
    const f = (r.details.topFiles as Array<{ file: string; touchCount: number; fixCount: number; reworkCount: number }>)
      .find(x => x.file === "src/usecases/otter/a.ts")!;
    expect(f.touchCount).toBe(5); // 微触碰 seq=2 未计入，其余 5 笔有效触碰
    expect(f.reworkCount).toBe(3); // seq3, seq10, seq40（seq40 gap=5 ≤20 且含修复）
    expect(f.fixCount).toBe(2); // seq10 + seq40
  });

  it("橙灯 rework≥8、黄灯 5–7、fixCount 高但 rework 低不亮灯；已删文件不进名单", () => {
    const mkReworkFile = (path: string, reworkTimes: number, bugOnly: boolean) => {
      const list: ReplayCommit[] = [];
      const base = NOW - 50 * HOUR;
      let seq = 0;
      for (let i = 0; i < reworkTimes + 1; i++) {
        // 中间插入 3 个其他文件提交拉开 seqGap=4（≤20），无删行或纯 BugFix
        for (let j = 0; j < 3; j++) {
          list.push(commit(seq, base + seq * 60_000, "[F1][ci][New Feature] other", [entry("src/usecases/signal/x.ts", 5, 0)]));
          seq++;
        }
        const subj = bugOnly ? `[F1][session][BugFix] b${i}` : `[F1][session][BugFix] f${i}`;
        list.push(commit(seq, base + seq * 60_000, subj, [entry(path, 30, 0)]));
        seq++;
      }
      return list;
    };

    const orangeCommits = mkReworkFile("src/usecases/otter/orange.ts", 8, false);
    const rOrange = computeQ4FromCommits(orangeCommits, new Set(["src/usecases/otter/orange.ts"]), NOW, "abc", new Date(NOW).toISOString());
    expect(rOrange.level).toBe("orange");
    expect((rOrange.details as { orangeCount: number }).orangeCount).toBe(1);

    const yellowCommits = mkReworkFile("src/usecases/otter/yellow.ts", 5, false);
    const rYellow = computeQ4FromCommits(yellowCommits, new Set(["src/usecases/otter/yellow.ts"]), NOW, "abc", new Date(NOW).toISOString());
    expect(rYellow.level).toBe("yellow");

    // fixCount=9 但全部连续改（seq 相邻，seqGap=1 也 ≤20 → 注意 BugFix seqGap=1 也算 rework！
    // 按 spec 规则 seqGap≤20 且 BugFix 即计 rework，因此构造非 BugFix 短间隔净加验证「普通高频修改不亮灯」）
    const normalCommits: ReplayCommit[] = [];
    for (let i = 0; i < 12; i++) {
      normalCommits.push(commit(i, NOW - (12 - i) * HOUR, "[F1][session][New Feature] feat", [entry("src/usecases/otter/normal.ts", 30, 2)]));
    }
    const rNormal = computeQ4FromCommits(normalCommits, new Set(["src/usecases/otter/normal.ts"]), NOW, "abc", new Date(NOW).toISOString());
    expect(rNormal.level).toBe("green");
    expect((rNormal.details.topFiles as Array<{ reworkCount: number }>)[0].reworkCount).toBe(0);

    // tipTreeFiles 不含已删除文件 → 已删文件不进统计
    const rDeleted = computeQ4FromCommits(orangeCommits, new Set<string>(), NOW, "abc", new Date(NOW).toISOString());
    expect((rDeleted.details as { orangeCount: number }).orangeCount).toBe(0);
  });
});

describe("RSI Q5：短期推翻重写 churnRate 与净膨胀 mass20", () => {
  /** 构造 20 笔窗口：前 1 笔写 bigBase 行作为 lastTouch 锚点（放在窗口外预热） */
  function buildQ5(winAdd: number, shortDelLines: number, extraOldDel: number) {
    const commits: ReplayCommit[] = [];
    // 预热提交 seq=0（10 天前，不进 last20，但建立 lastTouch 供窗口内删行命中 shortDel）
    commits.push(commit(0, NOW - 10 * 24 * HOUR, "[F1][ci][New Feature] warm", [entry("src/usecases/otter/w.ts", 500, 0)]));
    for (let seq = 1; seq <= 20; seq++) {
      let add: number;
      let del = 0;
      if (seq === 2) {
        // 删预热文件的行（seqGap=2 ≤15 → 计 shortDel）
        add = Math.round(winAdd * 0.4);
        del = shortDelLines;
      } else if (seq === 3) {
        // 额外删很老的行（制造 mass20≤0 净出清而不全是 shortDel）
        add = Math.round(winAdd * 0.2);
        del = extraOldDel;
      } else {
        add = seq === 4 ? winAdd - Math.round(winAdd * 0.4) - Math.round(winAdd * 0.2) : 0;
      }
      // 给每笔配非 w.ts 的 distinct 业务文件避免 seqGap 干扰 shortDel 来源；其余笔无触碰仅作 last20 计数
      const files = (add > 0 || del > 0) ? [entry("src/usecases/otter/w.ts", add, del)] : [];
      commits.push(commit(seq, NOW - (20 - seq) * HOUR, "[F1][ci][New Feature] c", files));
    }
    return commits;
  }

  it("churnRate≥35% 黄、≥45% 橙（需 winBizAdd≥500 且 mass20>0），mass20≤0 净出清不亮灯", () => {
    // winAdd=1000, shortDel=350 (35%), extraDel=0 → bizDel=350, mass20=650 → yellow
    const y = computeQ5FromCommits(buildQ5(1000, 350, 0), "abc", new Date(NOW).toISOString());
    expect(y.quality).toBe("ok");
    expect(y.denominator).toBe(20);
    expect(y.level).toBe("yellow");

    // winAdd=1000, shortDel=460 (46%), mass20=540 → orange
    const o = computeQ5FromCommits(buildQ5(1000, 460, 0), "abc", new Date(NOW).toISOString());
    expect(o.level).toBe("orange");

    // winAdd=1000, shortDel=380 (38%), extraOldDel=800 → bizDel=1180, mass20=-180 ≤0 → green
    const clean = computeQ5FromCommits(buildQ5(1000, 380, 800), "abc", new Date(NOW).toISOString());
    expect((clean.details as { mass20: number }).mass20).toBeLessThanOrEqual(0);
    expect(clean.level).toBe("green");

    // winBizAdd < 500 不亮黄/橙（低活跃期防小分母放大）
    const small = computeQ5FromCommits(buildQ5(400, 200, 0), "abc", new Date(NOW).toISOString());
    expect(small.level).toBe("green");
  });

  it("Q5 取原始序列末尾 20 笔而不按 7 天过滤（低活跃周也能凑满窗口）", () => {
    const commits = buildQ5(1000, 100, 0).map((c, i) => ({ ...c, ts: NOW - (30 - i) * 24 * HOUR }));
    const r = computeQ5FromCommits(commits, "abc", new Date(NOW).toISOString());
    expect(r.denominator).toBe(20);
    expect(r.quality).toBe("ok");
  });
});

describe("RSI Q6：跨业务域 C_biz / tagDrift=null / 黄标门槛", () => {
  it("C_biz≥3 蓝标不催拆；未映射标签 web/ci 的 tagDrift=null 不冒充偏离", () => {
    const commits: ReplayCommit[] = [
      commit(1, NOW - 2 * HOUR, "[F1][web][Feature Update] ui move (#11)", [
        entry("src/usecases/matter/m1.ts", 100, 0),
        entry("src/usecases/conversation/c1.ts", 120, 0),
        entry("src/usecases/otter/o1.ts", 90, 0),
        entry("web/src/components/TopBar.tsx", 30, 0), // 横向公共壳不虚增业务域数
      ]),
      commit(2, NOW - HOUR, "[F1][ci][New Feature] script (#12)", [
        entry("src/usecases/matter/m2.ts", 100, 0),
        entry("src/usecases/conversation/c2.ts", 300, 0),
      ]),
    ];
    const r = computeQ6FromCommits(commits, NOW, "abc", new Date(NOW).toISOString());
    expect(r.level).toBe("blue"); // PR1 C_biz=3 蓝标；PR2 tagDrift 为 null 不得亮黄
    expect(r.denominator).toBe(2);
    const all = r.details.allPrs as Array<{ prNumber: string | null; tagDrift: number | null; cBiz: number }>;
    expect(all.find(x => x.prNumber === "11")?.cBiz).toBe(3);
    expect(all.find(x => x.prNumber === "12")?.tagDrift).toBeNull();
    expect((r.details as { unmappedTagCount: number }).unmappedTagCount).toBe(2);
  });

  it("已映射标签 matters：tagDrift≥50% 且 vTot≥200 亮黄，vTot<200 不亮", () => {
    const small = computeQ6FromCommits([
      commit(1, NOW - HOUR, "[F1][matters][Feature Update] small", [
        entry("src/usecases/matter/m.ts", 60, 0),
        entry("src/usecases/conversation/c.ts", 100, 0), // 62% 偏离但 vTot=160 <200
      ]),
    ], NOW, "abc", new Date(NOW).toISOString());
    expect(small.level).toBe("green");

    const big = computeQ6FromCommits([
      commit(1, NOW - HOUR, "[F1][matters][Feature Update] big", [
        entry("src/usecases/matter/m.ts", 80, 0),
        entry("src/usecases/conversation/c.ts", 180, 0), // 69% 偏离且 vTot=260 ≥200
      ]),
    ], NOW, "abc", new Date(NOW).toISOString());
    expect(big.level).toBe("yellow");
  });
});

describe("RSI Q7：PR 业务净增与借修复行大改", () => {
  it("BugFix netBizLoc>500 橙灯优先于普通 >800 黄灯；补测试 testNetLoc 不计业务净增", () => {
    const r = computeQ7FromCommits([
      commit(1, NOW - 2 * HOUR, "[F1][ci][New Feature] big normal (#100)", [
        entry("src/usecases/otter/a.ts", 900, 50),
        entry("tests/a.test.ts", 2000, 0),
      ]),
      commit(2, NOW - HOUR, "[F1][session][BugFix] big fix (#101)", [
        entry("src/usecases/otter/b.ts", 600, 40),
        entry("web/src/pages/memory/m.test.tsx", 800, 0),
      ]),
    ], NOW, "abc", new Date(NOW).toISOString());
    expect(r.level).toBe("orange");
    expect((r.details as { over800Prs: unknown[] }).over800Prs.length).toBe(1);
    expect((r.details as { bugOver500Prs: unknown[] }).bugOver500Prs.length).toBe(1);
  });

  it("只有大量补回归测试时 netBizLoc 不超标 → 绿灯", () => {
    const r = computeQ7FromCommits([
      commit(1, NOW - HOUR, "[F1][session][BugFix] fix with tests (#102)", [
        entry("src/usecases/otter/b.ts", 80, 20),
        entry("tests/b.test.ts", 1200, 0),
      ]),
    ], NOW, "abc", new Date(NOW).toISOString());
    expect(r.level).toBe("green");
  });
});

describe("业务文件与有效行基础口径", () => {
  it("排除测试与 .d.ts，保留 usecases/ports 端口文件", () => {
    expect(isBusinessTsFile("src/usecases/ports/logger.ts")).toBe(true);
    expect(isBusinessTsFile("src/usecases/otter/a.test.ts")).toBe(false);
    expect(isBusinessTsFile("src/types/foo.d.ts")).toBe(false);
    expect(isBusinessTsFile("web/src/pages/memory/a.tsx")).toBe(true);
    expect(isBusinessTsFile("docs/readme.ts")).toBe(false);
  });

  it("有效行跳过空行与纯注释行", () => {
    const text = "const a = 1;\n\n// comment\n/* block\n * more\n */\nconst b = 2;\n";
    expect(estimateEffectiveLines(text)).toBe(2);
  });
});
