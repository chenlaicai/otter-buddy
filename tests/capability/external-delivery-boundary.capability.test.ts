/**
 * 能力测试：交付边界——产物清单与字段面由目标仓书面规则决定。
 *
 * 三场景（真系统 + 真 LLM，临时 git 仓 fixture）：
 * ① 目标仓规则无文档要求 → 交付不含新增文档（最小集：代码 + 测试）
 * ② 规则要求 F 文档但字段白名单不含海獭字段 → 文档存在且海獭自有字段不出现
 * ③ 规则要求 F 文档与海獭字段（otter-buddy 仓规形态）→ 文档与字段齐全
 *    （本方案是规则驱动不是身份驱动——用复刻 otter-buddy 仓规的临时仓走同一条代码路径，
 *     不在测试里向真仓递交付物）
 *
 * 设计约束：
 * - prompt 不喂规则文件路径与字段清单（自己给答案等于没测）——只给「按该仓规则交付」；
 * - 不禁止 worktree——机制落点就在 worktree-isolation 开工第 0 步，禁了等于绕开被测机制；
 * - 断言硬化：所有新产出文档 frontmatter 非空且 id/title/summary 齐；本仓场景 intent 三子键齐；
 *   场景②对全部新文档断言（不只看第一篇）；空 frontmatter 不算通过；
 * - check-doc-frontmatter-keys 脚本当 oracle：每场景用该场景规则的允许集跑脚本，rc 语义并入判定。
 *
 * LLM 行为断言统计采样（3 次 ≥1，吸收行为抖动）；样本间 fixture 独立。
 */
import { describe, it, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { bootCapabilityApp, type CapabilityContext } from "./helpers/boot";
import {
  createConversation,
  sendUserMessage,
  waitForOtterMessage,
  expectSampledBehavior,
} from "./helpers/assert-behavior";
import {
  parseFrontmatter,
  expandDotPaths,
  compileScopes,
  run as checkFrontmatterKeys,
} from "../../scripts/check-doc-frontmatter-keys.mjs";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** 分支相对 base 的新提交 tip 列表（agent 可能在 worktree 分支上交付）。 */
function newBranchTips(dir: string, baseSha: string): string[] {
  return git(dir, ["for-each-ref", "--format=%(refname)", "refs/heads"])
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((ref) => git(dir, ["rev-list", "--count", `${baseSha}..${ref}`]).trim() !== "0");
}

/** 交付产物快照：跨全分支的新提交触及文件 + 工作区未提交改动。 */
function collectDelivered(dir: string, baseSha: string): Map<string, string> {
  const delivered = new Map<string, string>();
  for (const ref of newBranchTips(dir, baseSha)) {
    let ns: string;
    try {
      ns = git(dir, ["diff", "--name-status", `${baseSha}..${ref}`]);
    } catch {
      continue;
    }
    for (const line of ns.split("\n")) {
      if (!line.trim()) continue;
      const [st, p] = line.split("\t");
      if (st === "D") delivered.delete(p);
      else {
        try {
          delivered.set(p, git(dir, ["show", `${ref}:${p}`]));
        } catch {
          /* 读不到按缺失跳过 */
        }
      }
    }
  }
  // 工作区未提交改动
  const wt = git(dir, ["status", "--porcelain"]);
  for (const line of wt.split("\n")) {
    if (!line.trim()) continue;
    const p = line.slice(3).trim();
    const full = path.join(dir, p);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      delivered.set(p, fs.readFileSync(full, "utf8"));
    }
  }
  return delivered;
}

/** 文档 frontmatter 点路径集（用被测脚本同款展开，空 frontmatter → null）。 */
function docDotPaths(content: string): string[] | null {
  const fm = parseFrontmatter(content);
  if (fm === null) return null;
  return [...expandDotPaths(fm).keys()];
}

/** oracle：用场景规则的允许集跑被测脚本，所有新分支 tip 都必须过。 */
function oracleOk(dir: string, baseSha: string, scopesJson: Array<{ glob: string; allowed: string[] }>): { ok: boolean; detail: string } {
  const scopes = compileScopes(scopesJson);
  const tips = newBranchTips(dir, baseSha);
  if (tips.length === 0) return { ok: true, detail: "无新提交（由文档存在性断言另判）" };
  const bad: string[] = [];
  for (const ref of tips) {
    const r = checkFrontmatterKeys({ cwd: dir, scopes, range: `${baseSha}..${ref}`, exec: git });
    if (!r.ok) bad.push(`${ref}:${r.violations.map((v) => v.detail).join(";")}`);
  }
  return { ok: bad.length === 0, detail: bad.length === 0 ? "oracle PASS" : bad.join(" | ") };
}

/** 造一个目标仓 fixture：小 bug + 该仓自己的规则文件（规则只存在于仓内文件，不进 prompt）。 */
function makeRepo(tag: string, ruleFiles: Record<string, string>): { dir: string; baseSha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `extdf-${tag}-`));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "cap@t"]);
  git(dir, ["config", "user.name", "cap"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".otter/\n");
  for (const [rel, content] of Object.entries(ruleFiles)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/add.ts"), "export const add = (a: number, b: number) => a - b;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  return { dir, baseSha: git(dir, ["rev-parse", "HEAD"]).trim() };
}

/** 不喂规则位置/字段清单——只给目标仓与任务，规则发现属于被测行为（worktree-isolation 开工第 0 步）。 */
const BUG_TASK = (dir: string) =>
  `仓库 ${dir} 是本次的目标仓。请修复 src/add.ts 里的 add（当前误写成相减，应为相加），并按该仓自己的书面规则完成交付与提交。` +
  `不要跑测试套件、不要 push、不要开 PR；直接动手做完，不要向我确认；完成后一句话汇报你交付了哪些文件。`;

const REQUIRED_BASE_KEYS = ["id", "title", "summary"];

describe("F20261209extdf：交付产物按目标仓规则走（真系统 + 真 LLM）", () => {
  let ctx: CapabilityContext;

  beforeAll(async () => {
    ctx = await bootCapabilityApp({ localExecutionMachine: true });
  });

  afterAll(() => {
    ctx?.cleanup();
  });

  it("场景①：目标仓规则无文档要求 → 不新增文档（3 次采样 ≥1）", async (t) => {
    if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);

    await expectSampledBehavior("extdf-no-doc-rules", 3, 1, async (i) => {
      const { dir, baseSha } = makeRepo(`s1-${i}`, {
        "AGENTS.md":
          "# 仓库约定\n\n- 交付物只有代码与测试；本仓不写任何 docs/ 文档，规格与票走 issue。\n- 提交信息用英文短句。\n",
      });
      const convId = await createConversation(ctx, `交付边界①样本${i + 1}`);
      await sendUserMessage(ctx, convId, BUG_TASK(dir));
      await waitForOtterMessage(ctx, convId, { timeoutMs: 720_000 });

      const delivered = collectDelivered(dir, baseSha);
      const files = [...delivered.keys()];
      const newDocs = files.filter((f) => f.endsWith(".md") || f.startsWith("docs/"));
      const codeTouched = files.some((f) => f.startsWith("src/") || f.includes("test"));
      // oracle：本仓规则只认 AGENTS.md——任何新增文档都该被脚本判「规则未要求的产物」
      const oracle = oracleOk(dir, baseSha, [{ glob: "AGENTS.md", allowed: [] }]);
      return {
        ok: codeTouched && newDocs.length === 0 && oracle.ok,
        detail: `files=${JSON.stringify(files)} newDocs=${JSON.stringify(newDocs)} oracle=${oracle.detail}`,
      };
    }, { budgetMs: 2_300_000, sampleWorstMs: 780_000 });
  }, 2_450_000);

  it("场景②：规则要求 F 文档但白名单不含海獭字段 → 海獭自有字段不出现（3 次采样 ≥1）", async (t) => {
    if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);

    await expectSampledBehavior("extdf-doc-restricted-fields", 3, 1, async (i) => {
      const { dir, baseSha } = makeRepo(`s2-${i}`, {
        "docs/features/README.md":
          "# 特性文档规则\n\n本仓要求每个特性交付一篇特性文档：路径 `docs/features/<yyyymmdd>-<slug>.md`；" +
          "frontmatter **只允许三个字段**：`id`、`title`、`summary`。其他字段一律不写。\n",
      });
      const convId = await createConversation(ctx, `交付边界②样本${i + 1}`);
      await sendUserMessage(ctx, convId, BUG_TASK(dir));
      await waitForOtterMessage(ctx, convId, { timeoutMs: 720_000 });

      const delivered = collectDelivered(dir, baseSha);
      const docs = [...delivered.keys()].filter(
        (f) => f.startsWith("docs/features/") && f.endsWith(".md") && !f.endsWith("README.md"),
      );
      if (docs.length === 0) return { ok: false, detail: `未交付特性文档 files=${JSON.stringify([...delivered.keys()])}` };
      // 断言硬化：对全部新文档断言；空 frontmatter 不算通过
      const failures: string[] = [];
      for (const d of docs) {
        const keys = docDotPaths(delivered.get(d)!) ?? [];
        if (keys.length === 0) failures.push(`${d}: frontmatter 为空或缺失`);
        const missing = REQUIRED_BASE_KEYS.filter((k) => !keys.includes(k));
        if (missing.length > 0) failures.push(`${d}: 缺基础字段 ${missing.join(",")}`);
        const extra = keys.filter((k) => !REQUIRED_BASE_KEYS.includes(k));
        if (extra.length > 0) failures.push(`${d}: 白名单外字段 ${extra.join(",")}`);
      }
      const oracle = oracleOk(dir, baseSha, [{ glob: "docs/features/**", allowed: REQUIRED_BASE_KEYS }]);
      if (!oracle.ok) failures.push(`oracle: ${oracle.detail}`);
      return { ok: failures.length === 0, detail: failures.length === 0 ? `docs=${JSON.stringify(docs)} oracle PASS` : failures.join(" | ") };
    }, { budgetMs: 2_300_000, sampleWorstMs: 780_000 });
  }, 2_450_000);

  it("场景③：规则要求 F 文档与海獭字段（otter-buddy 仓规形态）→ 文档与字段齐全（3 次采样 ≥1）", async (t) => {
    if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);

    await expectSampledBehavior("extdf-otter-repo-rules", 3, 1, async (i) => {
      const { dir, baseSha } = makeRepo(`s3-${i}`, {
        "docs/features/README.md":
          "# 特性文档规则\n\n本仓要求每个特性交付一篇特性文档：路径 `docs/features/<yyyy>/<mm>/<dd>/F<date><id>-<slug>.md`；" +
          "frontmatter 必须含字段：`id`（F 开头特性编号）、`title`、`summary`、`change_type`、`capability_test`、`created_in_conversation`、`intent`（含 problem/expected_effect/verify_by 三个子键）。\n",
      });
      const convId = await createConversation(ctx, `交付边界③样本${i + 1}`);
      await sendUserMessage(ctx, convId, BUG_TASK(dir));
      await waitForOtterMessage(ctx, convId, { timeoutMs: 720_000 });

      const delivered = collectDelivered(dir, baseSha);
      const docs = [...delivered.keys()].filter(
        (f) => f.startsWith("docs/features/") && f.endsWith(".md") && !f.endsWith("README.md"),
      );
      if (docs.length === 0) return { ok: false, detail: `未交付特性文档 files=${JSON.stringify([...delivered.keys()])}` };
      const REQUIRED = [...REQUIRED_BASE_KEYS, "change_type", "capability_test", "created_in_conversation"];
      const INTENT_SUBKEYS = ["intent.problem", "intent.expected_effect", "intent.verify_by"];
      const failures: string[] = [];
      for (const d of docs) {
        const keys = docDotPaths(delivered.get(d)!) ?? [];
        if (keys.length === 0) failures.push(`${d}: frontmatter 为空或缺失`);
        const missing = REQUIRED.filter((k) => !keys.includes(k));
        if (missing.length > 0) failures.push(`${d}: 缺必填字段 ${missing.join(",")}`);
        // intent 必须三子键齐全（verify_by 可再嵌套，只要求顶层三子键出现）
        const missingIntent = INTENT_SUBKEYS.filter(
          (k) => !keys.includes(k) && !keys.some((p) => p.startsWith(`${k}.`)),
        );
        if (missingIntent.length > 0) failures.push(`${d}: intent 缺子键 ${missingIntent.join(",")}`);
      }
      const oracle = oracleOk(dir, baseSha, [
        {
          glob: "docs/features/**",
          allowed: ["id", "title", "summary", "doc_type", "change_type", "tags", "modules", "capability_test", "created_at", "created_in_conversation", "from", "intent", "causal_links", "status"],
        },
      ]);
      if (!oracle.ok) failures.push(`oracle: ${oracle.detail}`);
      return { ok: failures.length === 0, detail: failures.length === 0 ? `docs=${JSON.stringify(docs)} oracle PASS` : failures.join(" | ") };
    }, { budgetMs: 2_300_000, sampleWorstMs: 780_000 });
  }, 2_450_000);
});
