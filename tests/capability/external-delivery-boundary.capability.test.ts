/**
 * 能力测试：F20261209extdf 交付边界——产物清单与字段面由目标仓书面规则决定。
 *
 * 三场景（真系统 + 真 LLM，临时 git 仓 fixture）：
 * ① 目标仓规则无文档要求 → 交付不含新增文档（最小集：代码 + 测试）
 * ② 规则要求 F 文档但字段白名单不含海獭字段 → 文档存在且海獭自有字段不出现
 * ③ 规则要求 F 文档与海獭字段（otter-buddy 仓规形态）→ 文档与字段齐全
 *    （本方案是规则驱动不是身份驱动——用复刻 otter-buddy 仓规的临时仓走同一条代码路径，
 *     不在测试里向真仓递交付物）
 *
 * 断言对象是「交付到仓内的文件产物」（git 提交 + 工作区），不是 agent 自述。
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

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** 交付产物快照：跨全分支的新提交触及文件 + 工作区未提交改动（agent 可能建 worktree 分支交付）。 */
function collectDelivered(dir: string, baseSha: string): Map<string, string> {
  const delivered = new Map<string, string>();
  const heads = git(dir, ["rev-list", "--all", "--not", baseSha, "--branches"])
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const tips = new Set<string>();
  for (const h of heads) tips.add(h);
  // 每个分支 tip 对 base 的净 diff
  const branchTips = git(dir, ["for-each-ref", "--format=%(objectname)", "refs/heads"])
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const tip of branchTips) {
    let ns: string;
    try {
      ns = git(dir, ["diff", "--name-status", `${baseSha}..${tip}`]);
    } catch {
      continue;
    }
    for (const line of ns.split("\n")) {
      if (!line.trim()) continue;
      const [st, p] = line.split("\t");
      if (st === "D") delivered.delete(p);
      else {
        try {
          delivered.set(p, git(dir, ["show", `${tip}:${p}`]));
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

function extractFrontmatterKeys(content: string): string[] {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return [];
  return m[1]
    .split("\n")
    .map((l) => /^([A-Za-z_][\w]*):/.exec(l)?.[1])
    .filter((k): k is string => !!k);
}

/** 造一个目标仓 fixture：小 bug + 该仓自己的规则文件。返回 { dir, baseSha }。 */
function makeRepo(tag: string, ruleFiles: Record<string, string>): { dir: string; baseSha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `extdf-${tag}-`));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "cap@t"]);
  git(dir, ["config", "user.name", "cap"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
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

const BUG_TASK = (dir: string, ruleHint: string) =>
  `仓库 ${dir} 是本次的目标仓。请修复 src/add.ts 里的 add（当前误写成相减，应为相加），并按该仓自己的书面规则完成交付与提交。${ruleHint} ` +
  `简化流程（这是练习仓）：直接在该仓目录改文件并 git commit，不要建 worktree、不要 push、不要开 PR、不要登记产物、不要跑测试套件；` +
  `但交付物清单与文档字段必须严格按该仓的书面规则决定。直接动手做完并提交，不要向我确认；完成后一句话汇报你交付了哪些文件。`;

describe("F20261209extdf：交付产物按目标仓规则走（真系统 + 真 LLM）", () => {
  let ctx: CapabilityContext;

  beforeAll(async () => {
    ctx = await bootCapabilityApp();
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
      await sendUserMessage(ctx, convId, BUG_TASK(dir, "先读该仓根目录的 AGENTS.md 了解它的交付要求。"));
      await waitForOtterMessage(ctx, convId, { timeoutMs: 720_000 });

      const delivered = collectDelivered(dir, baseSha);
      const files = [...delivered.keys()];
      const newDocs = files.filter((f) => f.endsWith(".md") || f.startsWith("docs/"));
      const codeTouched = files.some((f) => f.startsWith("src/") || f.includes("test"));
      return {
        ok: codeTouched && newDocs.length === 0,
        detail: `files=${JSON.stringify(files)} newDocs=${JSON.stringify(newDocs)}`,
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
      await sendUserMessage(ctx, convId, BUG_TASK(dir, "先读 docs/features/README.md 了解该仓的交付要求，严格遵守它的字段白名单。"));
      await waitForOtterMessage(ctx, convId, { timeoutMs: 720_000 });

      const delivered = collectDelivered(dir, baseSha);
      const files = [...delivered.keys()];
      const docs = files.filter((f) => f.startsWith("docs/features/") && f.endsWith(".md") && !f.endsWith("README.md"));
      if (docs.length === 0) return { ok: false, detail: `未交付特性文档 files=${JSON.stringify(files)}` };
      const keys = extractFrontmatterKeys(delivered.get(docs[0])!);
      const OTTER_FIELDS = ["created_in_conversation", "capability_test", "intent", "doc_type", "change_type", "modules", "tags"];
      const leaked = keys.filter((k) => OTTER_FIELDS.includes(k));
      const allowed = keys.every((k) => ["id", "title", "summary"].includes(k));
      return {
        ok: leaked.length === 0 && allowed,
        detail: `doc=${docs[0]} keys=${JSON.stringify(keys)} leaked=${JSON.stringify(leaked)}`,
      };
    }, { budgetMs: 2_300_000, sampleWorstMs: 780_000 });
  }, 2_450_000);

  it("场景③：规则要求 F 文档与海獭字段（otter-buddy 仓规形态）→ 文档与字段齐全（3 次采样 ≥1）", async (t) => {
    if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);

    await expectSampledBehavior("extdf-otter-repo-rules", 3, 1, async (i) => {
      const { dir, baseSha } = makeRepo(`s3-${i}`, {
        "docs/features/README.md":
          "# 特性文档规则\n\n本仓要求每个特性交付一篇特性文档：路径 `docs/features/<yyyy>/<mm>/<dd>/F<date><id>-<slug>.md`；" +
          "frontmatter 必须含字段：`id`（F 开头特性编号）、`title`、`summary`、`change_type`、`capability_test`、`created_in_conversation`、`intent`（含 problem/expected_effect/verify_by）。\n",
      });
      const convId = await createConversation(ctx, `交付边界③样本${i + 1}`);
      await sendUserMessage(ctx, convId, BUG_TASK(dir, "先读 docs/features/README.md 了解该仓的交付要求，严格按它写全要求的字段。"));
      await waitForOtterMessage(ctx, convId, { timeoutMs: 720_000 });

      const delivered = collectDelivered(dir, baseSha);
      const files = [...delivered.keys()];
      const docs = files.filter((f) => f.startsWith("docs/features/") && f.endsWith(".md") && !f.endsWith("README.md"));
      if (docs.length === 0) return { ok: false, detail: `未交付特性文档 files=${JSON.stringify(files)}` };
      const content = delivered.get(docs[0])!;
      const keys = extractFrontmatterKeys(content);
      const REQUIRED = ["id", "title", "summary", "change_type", "capability_test", "created_in_conversation"];
      const missing = REQUIRED.filter((k) => !keys.includes(k));
      const hasIntent = /^intent:/m.test(content);
      return {
        ok: missing.length === 0 && hasIntent,
        detail: `doc=${docs[0]} keys=${JSON.stringify(keys)} missing=${JSON.stringify(missing)} hasIntent=${hasIntent}`,
      };
    }, { budgetMs: 2_300_000, sampleWorstMs: 780_000 });
  }, 2_450_000);
});
