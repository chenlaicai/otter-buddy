import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { extractComponentsFromTsx, collectQ2 } from "../../../src/usecases/rsi/q2-states";
import { extractRuntimeSpecifiers, analyzeCyclesFromGraph, collectQ3, Q3_BASELINE_RING_FILES } from "../../../src/usecases/rsi/q3-cycles";
import { scanTestSourceForSkips, collectQ8 } from "../../../src/usecases/rsi/q8-skips";
import type { RsiCollectContext, RsiSnapshot } from "../../../src/usecases/rsi/types";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-ast-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function ctxWithFiles(files: string[], extra: Partial<RsiCollectContext> = {}): RsiCollectContext {
  return {
    rootDir: dir, dataDir: path.join(dir, "data"), nowMs: Date.now(), collectedAtIso: new Date().toISOString(),
    worktreeHead: "deadbeefcafe", originMainSha: "cafebabe123", prevSnapshot: null, baseline7d: null,
    modelThresholds: [], getToolDescriptions: () => [], getSkillsIndexText: () => "", trackedFiles: files,
    ...extra,
  };
}

describe("Q2 前端组件状态复杂度（AST）", () => {
  it("识别大写组件 useState/useEffect，排除自定义 hook 与非组件函数", () => {
    const src = `
      import { useState, useEffect } from 'react';
      export function useSessionData() {
        const [a] = useState(1); const [b] = useState(2);
        useEffect(() => {}, []);
        return [a, b];
      }
      export function MyPanel() {
        const [x, setX] = useState(0);
        const [y, setY] = useState(1);
        useEffect(() => {}, [x]);
        return <div>{x + y}</div>;
      }
      function helperFn() { const [z] = useState(0); return z; }
    `;
    const { components, parseError } = extractComponentsFromTsx("web/src/components/MyPanel.tsx", src);
    expect(parseError).toBe(false);
    expect(components.map(c => c.name).sort()).toEqual(["MyPanel"]);
    expect(components[0]).toMatchObject({ s: 2, e: 1 });
  });

  it("collectQ2：无基线存量热点蓝标；有基线新增热点或单组件净增 ≥5 黄标；hook 不误伤", async () => {
    const lines = Array.from({ length: 26 }, (_, i) => `const [s${i}] = useState(${i});`).join("\n");
    const tsx = `export function BigComp() {\n${lines}\nreturn <div />;\n}\n`;
    fs.mkdirSync(path.join(dir, "web/src/pages"), { recursive: true });
    fs.writeFileSync(path.join(dir, "web/src/pages/big.tsx"), tsx);
    const files = ["web/src/pages/big.tsx"];

    const r1 = await collectQ2(ctxWithFiles(files));
    expect(r1.level).toBe("blue");
    expect(r1.quality).toBe("ok");
    expect(r1.denominator).toBe(1);
    expect(r1.primaryNumber).toBe(1);

    // 7 天前快照里该组件 S=15 → 当前 S=26，净增 11 ≥5 → 黄灯（且非「新增组件」）
    const prevBase = {
      version: 1, collectedAt: new Date().toISOString(), codeRefWorktree: "x", codeRefOriginMain: "y",
      meta: { collectedAt: "", codeRefWorktree: "", codeRefOriginMain: "", headBehindOriginMain: 0, headAheadOriginMain: 0, durationMs: 1 },
      metrics: { Q2: { details: { components: [{ key: "web/src/pages/big.tsx::BigComp", s: 15, e: 0 }] } } },
    } as unknown as RsiSnapshot;
    const r2 = await collectQ2(ctxWithFiles(files, { baseline7d: prevBase }));
    expect(r2.level).toBe("yellow");

    // 自定义 hook 含 30 个 useState 也不算组件热点
    const hookTsx = `export function useBigHook() {\n${lines}\nreturn s0;\n}\n`;
    fs.writeFileSync(path.join(dir, "web/src/pages/big.tsx"), hookTsx);
    const r3 = await collectQ2(ctxWithFiles(files));
    expect(r3.level).toBe("green");
    expect(r3.denominator).toBe(0);
    expect(r3.quality).toBe("unavailable"); // 分母为 0 由守卫层拦截，采集器本身也不得给绿
  });
});

describe("Q3 运行时文件环（AST 与 SCC）", () => {
  it("extractRuntimeSpecifiers 排除 import type / export type，保留值引用", () => {
    const src = `
      import type { A } from './types';
      import { b } from './b';
      import { c } from './c';
      export type { D } from './d';
      export { e } from './e';
      export * from './f';
    `;
    expect(extractRuntimeSpecifiers(src, "src/a.ts").sort()).toEqual(["./b", "./c", "./e", "./f"]);
  });

  it("analyzeCyclesFromGraph：≥2 节点真环检出，纯 barrel 桶节点环归伪环不亮主灯", () => {
    const adj = new Map<string, Set<string>>([
      ["src/a.ts", new Set(["src/b.ts"])],
      ["src/b.ts", new Set(["src/a.ts"])],
    ]);
    const res = analyzeCyclesFromGraph(adj);
    expect(res.realRings.length).toBe(1);
    expect(res.pseudoRings.length).toBe(0);
  });

  it("collectQ3：无新增环且基线 1 组环存在 → 蓝标；trendKind='none' 不画平线；基线消除 → 绿", async () => {
    // 构造与 Q3_BASELINE_RING_FILES 同键的 3 文件互引环（若基线常量路径变更，按其文件名相对目录构造）
    expect(Q3_BASELINE_RING_FILES).toHaveLength(3);
    for (const rel of Q3_BASELINE_RING_FILES) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    }
    const baseNames = Q3_BASELINE_RING_FILES.map(p => `./${path.basename(p, ".ts")}`);
    Q3_BASELINE_RING_FILES.forEach((rel, i) => {
      const next = baseNames[(i + 1) % 3];
      fs.writeFileSync(path.join(dir, rel), `import { x as v } from '${next}';\nexport const x = ${i};\nconsole.log(v);\n`);
    });
    const r = await collectQ3(ctxWithFiles([...Q3_BASELINE_RING_FILES]));
    expect(r.level).toBe("blue");
    expect(r.trendKind).toBe("none");
    expect((r.details as { baselinePresent: boolean }).baselinePresent).toBe(true);

    // 再增加一组基线外 2 文件环 → 红灯
    fs.writeFileSync(path.join(dir, "src/a-extra.ts"), "import { y } from './b-extra'; export const x = y;\n");
    fs.writeFileSync(path.join(dir, "src/b-extra.ts"), "import { x } from './a-extra'; export const y = x;\n");
    const r2 = await collectQ3(ctxWithFiles([...Q3_BASELINE_RING_FILES, "src/a-extra.ts", "src/b-extra.ts"]));
    expect(r2.level).toBe("red");
    expect((r2.details as { newRings: unknown[] }).newRings).toHaveLength(1);
  });
});

describe("Q8 测试跳过 AST 精确分类与增量", () => {
  it("区分无条件 / 首参条件 / 祖先 If 守卫 / skipIf，字符串与注释不误报，覆盖 t.skip 与 vitestCtx.skip", () => {
    const src = `
      // it.skip('in comment', () => {})
      const s = "it.skip('in string', fn)";
      describe('suite', () => {
        it.skip('pure unconditional', () => {});
        it.todo('todo unconditional');
        describe.skip('suite skipped', () => {});
        test.skip(!process.env.E2E_REPLICA_DATA, 'conditional first arg');
        if (!ctx.llmAvailable) t.skip('no llm key guard');
        if (process.env.SKIP_IT) { vitestCtx.skip('flag guard'); }
        it.skipIf(os.platform() === 'win32')('win only', () => {});
      });
    `;
    const res = scanTestSourceForSkips("tests/sample.test.ts", src);
    expect(res.parseError).toBe(false);
    const kinds = res.skips.map(s => `${s.method}:${s.kind}${s.suiteLevel ? ':suite' : ''}`).sort();
    expect(kinds).toEqual([
      "skip:conditionArg",
      "skip:ifGuard",
      "skip:ifGuard",
      "skip:unconditional",
      "skip:unconditional:suite",
      "todo:unconditional",
    ]);
    expect(res.skips.every(s => s.inDefaultCi)).toBe(true);
  });

  it("collectQ8：默认 CI 有 1 处无条件 .skip 即黄灯并给 file:line；条件保护环境阀不触发；非 CI 存量基线不误报", async () => {
    fs.mkdirSync(path.join(dir, "tests/capability"), { recursive: true });
    fs.mkdirSync(path.join(dir, "web/e2e"), { recursive: true });
    fs.writeFileSync(path.join(dir, "tests/normal.test.ts"), `
      if (!ctx.llmAvailable) t.skip('guard');
      test.skip(!process.env.X, 'env');
    `);
    const cleanFiles = ["tests/normal.test.ts"];
    const clean = await collectQ8(dir, cleanFiles, new Date().toISOString(), "head1", null);
    expect(clean.level).toBe("green");
    expect(clean.primaryNumber).toBe(0);

    // 在默认 CI 新开无条件 skip → 黄灯；同时把原有的删了也照样报（毛新增）
    fs.writeFileSync(path.join(dir, "tests/normal.test.ts"), `it.skip('brand new skip', () => {});\n`);
    const dirty = await collectQ8(dir, cleanFiles, new Date().toISOString(), "head2", {
      metrics: { Q8: { details: { unconditionalPositions: [], linePositions: [] } } },
    });
    expect(dirty.level).toBe("yellow");
    const ciUncond = dirty.details.ciUnconditional as Array<{ file: string; line: number; suiteLevel: boolean }>;
    expect(ciUncond).toHaveLength(1);
    expect(ciUncond[0].file).toBe("tests/normal.test.ts");
    expect(ciUncond[0].line).toBe(1);

    // capability 下非基线路径的无条件 skip 触发非 CI 毛新增黄标；e2e test.skip(!env) 属条件守卫不触发
    fs.writeFileSync(path.join(dir, "web/e2e/x.test.ts"), `test.skip(!process.env.E2E_REPLICA_DATA, 'need db');\n`);
    fs.writeFileSync(path.join(dir, "tests/capability/new.capability.test.ts"), `it.skip('model unstable', () => {});\n`);
    const mixed = await collectQ8(dir, ["web/e2e/x.test.ts", "tests/capability/new.capability.test.ts"], new Date().toISOString(), "head3", null);
    expect(mixed.level).toBe("yellow");
    expect((mixed.details as { ciUnconditional: unknown[] }).ciUnconditional).toHaveLength(0);
    expect((mixed.details as { nonCiNewVsInitial: unknown[] }).nonCiNewVsInitial).toHaveLength(1);
  });
});
