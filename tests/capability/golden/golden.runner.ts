/**
 * golden 场景最小 runner——软代码行为回归评测集的 PR gate 视图。
 *
 * 遍历 golden 场景 → 每场景按 sampling 采样（boot + sendUserMessage + waitForOtterMessage +
 * 场景自带命令式断言）→ 经 expectSampledBehavior 断言 → 每场景采样结束 append 一行到
 * results.jsonl（写入点在 runner，不动 expectSampledBehavior 本身）。
 *
 * selftest 层——跑真 LLM 采样之前，先把 good/bad 参考序列喂给断言函数
 * 离线校验判别力（good 必过 + bad 必拦）。selftest 不过直接 fail，不进入采样。
 * 零 LLM 依赖——参考消息序列纯构造，不发真实请求。
 *
 * 与现有 capability test 的关系：capability test = 源（详细断言/多采样/调试视图），
 * golden = PR gate 精简视图（精简采样 + 来源元数据 + 结果沉淀）。断言分叉时以 capability
 * test 为准，golden 跟随更新（见各场景 originTest 锚点）。
 *
 * 文件命名 *.golden.capability.test.ts 是为了匹配 vitest.capability.config.ts 的 include
 * 模式（tests/capability/**＼/*.capability.test.ts），让 golden 场景作为 B 类套件一部分真跑。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { GOLDEN_DISABLED_STATUS, readGoldenPolicy } from "../../../scripts/golden-gate-policy.mjs";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { bootCapabilityApp, type CapabilityContext } from "../helpers/boot";
import { acquireSleepAssertion } from "../../helpers/sleep-assertion";
import {
  createConversation,
  sendUserMessage,
  waitForOtterMessage,
  listMessages,
  expectSampledBehavior,
  type MessageDto,
  type SampleResult,
} from "../helpers/assert-behavior";

/** golden 场景元数据（不发明声明式 DSL——断言是命令式函数，复用现有 helper） */
export interface GoldenScenario {
  id: string;
  /** 伤疤来源：真实问题记录的锚点，可追溯 */
  source: { type: "scar" | "trace" | "healing"; ref: string };
  /** 源测试锚点：断言逻辑跟随此测试更新，分叉时以此为准 */
  originTest: string;
  /** 输入场景：真实对话形态的用户消息 */
  input: string;
  /** 采样协议：PR gate 精简版 */
  sampling: { n: number; minSuccess: number };
  /** 模型版本标签：本场景最后校准时的模型 */
  modelTag: string;
  /** 软行为场景：trajectory 断言覆盖不了，跑完由检视獭人工判定 */
  manualReview: boolean;
  /** 长链场景覆盖 settle 窗口（默认 180_000）。多跳编排链（如 b5 检视链 4 跳）
   *  默认窗口不够走完，按场景拉长。 */
  settleMs?: number;
  /** 长链场景覆盖 it 超时帽（默认 1_800_000）。须满足
   *  sampling.n × (300_000 + settleMs) ≤ timeoutMs − 120_000（expectSampledBehavior 预算算术）。 */
  timeoutMs?: number;
  /**
   * 受限档案獭场景（夜间审视编排刀扩展）：不把 input 发给对话大獭，而是创建指定
   * type/systemPrompt 的獭并直接 invoke 它——golden 从「只测标准大獭会话」扩展到
   * 「可测任意档案獭」（night-reviewer 等受限白名单的提示词行为回归）。
   * setup 钩子在建獭后、invoke 前做场景数据注入（belief/context 等），返回最终输入。
   */
  restricted?: {
    otterType: string;
    systemPrompt?: string;
    setup?: (ctx: CapabilityContext, args: { convId: string; otterId: string }) => Promise<string>;
  };
}

/** 场景断言函数的上下文：boot 装配 + 本次采样的消息历史 */
export interface GoldenAssertCtx {
  ctx: CapabilityContext;
  convId: string;
  messages: MessageDto[];
}

/** 命令式断言：返回 SampleResult 契约 */
export type GoldenAssert = (ac: GoldenAssertCtx) => Promise<SampleResult>;

/** selftest 参考序列——一条 good/bad 的完整定义 */
export interface GoldenSelftestRef {
  /** 构造的参考消息序列（零 LLM 调用，纯数据构造） */
  messages: MessageDto[];
  /** 期望断言结果：true=应 ok（good 行为），false=应 !ok（bad 行为） */
  expectedOk: boolean;
  /** 覆盖默认 convId（factory 场景创建会话后回传的 convId，见 talking-stone-routing） */
  convId?: string;
}

/** selftest 定义——每个场景配 good/bad 参考。
 * bad 支持数组：多条 bad 轨迹覆盖不同退化形态（如 缺 search_memory + 顺序颠倒）。
 *  runner 对每条 bad 独立校验，任一通过（expectedOk 匹配失败）即判别力不足。 */
export interface GoldenSelftest {
  good: GoldenSelftestRef;
  bad: GoldenSelftestRef | GoldenSelftestRef[];
}

export interface GoldenModule {
  golden: GoldenScenario;
  assert: GoldenAssert;
  /** manualReview 场景的判定提示（供检视獭参考，复用源测试既有判据） */
  manualReviewHint?: string;
  /** selftest 参考。静态对象或 factory 函数（DB 依赖场景）。
   *  bad 支持数组——多条 bad 轨迹覆盖不同退化形态，runner 独立校验每条。 */
  selftest?: GoldenSelftest | ((ctx: CapabilityContext) => Promise<GoldenSelftest>);
}

/** results.jsonl 写入点（非 git 追踪，本地数据沉淀）
 *  v6.3 P0-b: 默认解析主仓根（git rev-parse --git-common-dir），防 worktree 孤岛写入。
 *  env GOLDEN_RESULTS_PATH 可显式覆盖。 */
function resolveResultsPath(): string {
  const envPath = process.env.GOLDEN_RESULTS_PATH;
  if (envPath) return envPath;

  // git rev-parse --git-common-dir 在 worktree 中返回主仓 .git 路径
  let gitCommonDir: string;
  try {
    gitCommonDir = execSync("git rev-parse --git-common-dir", { encoding: "utf8" }).trim();
  } catch {
    // fallback: 当前目录（非 git 环境）
    return path.join(__dirname, "results.jsonl");
  }

  // git-common-dir 可能是相对路径（如 .git），需要解析为绝对路径
  const resolved = path.isAbsolute(gitCommonDir)
    ? gitCommonDir
    : path.resolve(process.cwd(), gitCommonDir);

  // 推导主仓根目录（.git 的父目录）
  const repoRoot = path.dirname(resolved);

  // fail-fast: 写入目标不在主仓根下 → 报错拒跑（防 worktree 孤岛写入）
  const targetDir = path.join(repoRoot, "data", "metrics");
  if (!targetDir.startsWith(repoRoot)) {
    throw new Error(`[golden] results.jsonl 写入目标不在主仓根下：${targetDir}（主仓根：${repoRoot}）`);
  }

  return path.join(targetDir, "golden-results.jsonl");
}

// 导出供离线隔离落点证明（GOLDEN_RESULTS_PATH 注入后实际 append 验证）
export function appendResult(record: Record<string, unknown>): void {
  try {
    const resultsPath = resolveResultsPath();
    // 确保目录存在
    const dir = path.dirname(resultsPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.appendFileSync(resultsPath, JSON.stringify(record) + "\n", "utf8");
  } catch (err) {
    /** 结果沉淀失败不阻断 gate——assert 已通过 expectSampledBehavior 判定，
     *  记一行警告即可，避免本地文件系统问题把 PR 打红 */
    console.warn(`[golden] results.jsonl 写入失败（不阻断）：${err instanceof Error ? err.message : err}`);
  }
}

/** 当前 PR 号（GitHub Actions 注入；本地跑回退到 git 分支名） */
function currentPr(): number | string | undefined {
  // 环境变量 PR_NUMBER 显式覆盖（本地跑时 PR_NUMBER=123 npx vitest ...）
  const envPr = process.env.PR_NUMBER;
  if (envPr && /^\d+$/.test(envPr)) return Number(envPr);

  // GitHub Actions 注入
  const ref = process.env.GITHUB_REF ?? "";
  const m = ref.match(/refs\/pull\/(\d+)\//);
  if (m) return Number(m[1]);

  // 本地跑兜底——从 git 取当前分支名，便于关联测试结果与开发分支
  try {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf8", timeout: 5000 }).trim();
    if (branch && branch !== "HEAD") return `local:${branch}`;
  } catch { /* 非 git 环境或 detached HEAD */ }

  return undefined;
}

/** selftest 结果 */
export interface SelftestResult {
  passed: boolean;
  reason?: string;
  goodOk?: boolean;
  badOk?: boolean;
}

/**
 * 运行 selftest——校验断言函数对 good/bad 参考序列的判别力。
 * 零 LLM 调用，纯离线校验。判别力不足（两个都过或两个都拦）直接 fail。
 */
export async function runSelftest(
  ctx: CapabilityContext,
  mod: GoldenModule,
): Promise<SelftestResult> {
  if (!mod.selftest) {
    return { passed: true };
  }

  const selftestDef = typeof mod.selftest === "function"
    ? await mod.selftest(ctx)
    : mod.selftest;

  const defaultConvId = `selftest:${mod.golden.id}`;

  const goodResult = await mod.assert({
    ctx,
    convId: selftestDef.good.convId ?? defaultConvId,
    messages: selftestDef.good.messages,
  });

  const goodOk = goodResult.ok === selftestDef.good.expectedOk;

  // bad 支持数组：多条 bad 轨迹独立校验，任一失败即判别力不足
  const badRefs = Array.isArray(selftestDef.bad) ? selftestDef.bad : [selftestDef.bad];
  let allBadOk = true;
  let firstBadActualOk: boolean | undefined;
  let firstBadFailure: { actual: boolean; expected: boolean } | undefined;

  for (const badRef of badRefs) {
    const badResult = await mod.assert({
      ctx,
      convId: badRef.convId ?? defaultConvId,
      messages: badRef.messages,
    });
    const badOk = badResult.ok === badRef.expectedOk;
    if (firstBadActualOk === undefined) firstBadActualOk = badResult.ok;
    if (!badOk && allBadOk) {
      allBadOk = false;
      firstBadFailure = { actual: badResult.ok, expected: badRef.expectedOk };
    }
  }

  const passed = goodOk && allBadOk;

  return {
    passed,
    goodOk: goodResult.ok,
    badOk: firstBadActualOk ?? false,
    reason: passed
      ? undefined
      : `判别力不足：good.ok=${goodResult.ok}(expect ${selftestDef.good.expectedOk})${firstBadFailure ? ` bad.ok=${firstBadFailure.actual}(expect ${firstBadFailure.expected})` : ""}`,
  };
}

/**
 * 注册一组 golden 场景为一个 vitest describe 块。
 * 各场景文件导出 GoldenModule，这里统一 boot 一次、逐场景采样断言。
 * 采样期间持防睡眠断言（sleep-assertion.ts，M-a8f8f080 定案）。
 */
export function registerGoldenScenarios(modules: GoldenModule[]): void {
  if (!readGoldenPolicy()) {
    console.log(`${GOLDEN_DISABLED_STATUS} (not run)`);
    it.skip(GOLDEN_DISABLED_STATUS, () => {});
    return;
  }
  describe("golden 场景集：软代码行为回归（PR gate 精简视图）", () => {
    let ctx: CapabilityContext;
    /** 采样期间防系统睡眠（真 LLM 长链分钟级，撞睡眠 = 假挂起） */
    let sleepAssertion: { release: () => void } | undefined;

    beforeAll(async () => {
      sleepAssertion = acquireSleepAssertion();
      ctx = await bootCapabilityApp();
    });

    afterAll(() => {
      sleepAssertion?.release();
      ctx?.cleanup();
    });

    for (const mod of modules) {
      const { golden, assert } = mod;
      const label = `golden:${golden.id}`;

      it(`${golden.id}（n=${golden.sampling.n} ≥${golden.sampling.minSuccess}，源 ${golden.originTest}）`, async (t) => {
        /** selftest 前置校验——不依赖 LLM，无论 LLM 是否可用都跑。
         *  判别力不足时直接 fail，不进入采样（"仪器先证明可靠才花钱"）。 */
        if (mod.selftest) {
          const selftestResult = await runSelftest(ctx, mod);

          appendResult({
            ts: new Date().toISOString(),
            golden_id: `${golden.id}:selftest`,
            selftest: true,
            passed: selftestResult.passed,
            good_ok: selftestResult.goodOk,
            bad_ok: selftestResult.badOk,
            pr: currentPr(),
            ...(selftestResult.reason ? { reason: selftestResult.reason } : {}),
          });

          expect(
            selftestResult.passed,
            `selftest 失败：${golden.id} 断言函数判别力不足——${selftestResult.reason}`,
          ).toBe(true);
        }

        if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);

        /** manualReview 场景不自动断言——跑完输出标记 + assert 客观信号 detail，由检视獭按 manualReviewHint 判定 */
        if (golden.manualReview) {
          const mr = await runOneSample(ctx, golden, assert);
          console.log(`MANUAL_REVIEW: ${golden.id} 采样信号：${mr.detail}`);
          // manualReview 判定材料——回复全文供检视獭判语调，不只靠信号布尔
          const otterReplies = (mr.messages ?? [])
            .filter((m) => m.st === "otter")
            .map((m) => m.content);
          console.log(
            `MANUAL_REVIEW reply（transcript）：${JSON.stringify(otterReplies).slice(0, 4000)}`,
          );
          if (mod.manualReviewHint) console.log(`  判定提示：${mod.manualReviewHint}`);
          appendResult({
            ts: new Date().toISOString(),
            golden_id: golden.id,
            model: process.env.OTTER_TEST_LLM_MODEL ?? golden.modelTag,
            n: golden.sampling.n,
            successes: null,
            pr: currentPr(),
            manual: true,
            verdict: "pending",
            passed: null, // manualReview 行不参与零 fail 统计（v6.3，mimo 新发现 2 + glm-flash 发现 7）
          });
          return;
        }

        let successes = 0;
        /** 异常路径落账（glm-flash）：采样抛异常时 expectSampledBehavior 直接向上抛，
 *        appendResult 不执行——首跑 fail/超时/环境故障在 jsonl 无痕，「fail 留痕→复跑通过」
 *        的申诉链只剩后半。异常行 passed:false + error 字段，与正常 fail 行同语义。 */
        try {
          await expectSampledBehavior(label, golden.sampling.n, golden.sampling.minSuccess, async () => {
            const r = await runOneSample(ctx, golden, assert);
            if (r.ok) successes++;
            return r;
          }, { budgetMs: (golden.timeoutMs ?? 1_800_000) - 120_000, sampleWorstMs: 300_000 + (golden.settleMs ?? 180_000) });
        } catch (err) {
          appendResult({
            ts: new Date().toISOString(),
            golden_id: golden.id,
            model: process.env.OTTER_TEST_LLM_MODEL ?? golden.modelTag,
            n: golden.sampling.n,
            successes,
            pr: currentPr(),
            manual: false,
            passed: false,
            error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
          });
          throw err; // 断言失败语义不变：异常仍向 vitest 抛，红测就是红测
        }

        appendResult({
          ts: new Date().toISOString(),
          golden_id: golden.id,
          model: process.env.OTTER_TEST_LLM_MODEL ?? golden.modelTag,
          n: golden.sampling.n,
          successes,
          pr: currentPr(),
          manual: false,
          passed: successes >= golden.sampling.minSuccess, // 自动场景 passed = successes >= minSuccess（v6.3，mimo 新发现 2 + glm-flash 发现 7）
        });
      }, golden.timeoutMs ?? 1_800_000); // 超时帽默认 30 分钟（采样 × 每轮完整 agent 回合 ~30-60s），长链场景经 golden.timeoutMs 覆盖
    }
  });
}

/** 跑一轮采样：建会话 → 发输入 → 等回合终局 → 命令式断言
 * 多跳等待（2026-09-02）：首跳 completed 后再观察一段 settle 窗口（链引擎可能继续派发
 * 下一个 hop——如大獭 summon 后 yield 给小獭，小獭又需 30-60s 完整回合）。源测试
 * talking-stone-routing 用 afterSeq 两段式等待；golden 通用化：首终态后 settle 窗口
 * 内若消息数还在涨则继续等，静止后断言。窗口独立于首跳超时，总上限 = 首跳 + settleMs
 * （默认 180s，长链场景经 golden.settleMs 覆盖）。 */
type SampleRoot = { triggerEntryId: string } | { invokeId: string; otterId: string };

function sampleMatcher(db: CapabilityContext["built"]["db"], convId: string, root: SampleRoot) {
  const ancestor = db.prepare(`SELECT i.id, i.conversation_id AS conversationId, i.otter_id AS otterId,
    i.trigger_entry_id AS triggerEntryId, q.recovery_invoke_id AS audit,
    q.conversation_id AS queueConversation, q.otter_id AS queueOtter, q.trigger_entry_id AS queueTrigger,
    EXISTS(SELECT 1 FROM restart_pending_held h WHERE h.invoke_id=i.id) AS held,
    EXISTS(SELECT 1 FROM restart_pending_source_reviews r WHERE r.invoke_id=i.id) AS needsReview
    FROM invokes i JOIN restart_pending_resumes q ON q.invoke_id=i.id WHERE i.id=?`);
  type RecoveryParent = NonNullable<MessageDto['invokeIdentity']> & {
    audit: string | null; queueConversation: string; queueOtter: string; queueTrigger: string | null; held: number; needsReview: number;
  };
  const readParent = (child: NonNullable<MessageDto['invokeIdentity']>, otter: string) => {
    const parent = ancestor.get(child.triggerEntryId) as RecoveryParent | undefined;
    if (!parent || parent.conversationId !== convId || parent.otterId !== otter
        || parent.queueConversation !== convId || parent.queueOtter !== otter
        || parent.queueTrigger !== parent.triggerEntryId || parent.held || parent.needsReview
        || !parent.audit?.split(',').includes(child.id)) return undefined;
    return parent;
  };
  const userEntry = db.prepare("SELECT 1 FROM entries WHERE id=? AND conversation_id=? AND entry_type='user' AND sender_type='user'");
  return (m: MessageDto): boolean => {
    let row = m.invokeIdentity;
    if (!row?.id || row.conversationId !== convId || row.otterId !== m.si) return false;
    const otter = row.otterId;
    if ('otterId' in root && root.otterId !== otter) return false;
    const visited = new Set<string>();
    for (let depth = 0; depth <= 5; depth++) {
      if (visited.has(row.id)) return false;
      visited.add(row.id);
      if ('invokeId' in root ? row.id === root.invokeId : row.triggerEntryId === root.triggerEntryId) {
        return depth === 0 || 'invokeId' in root || !!userEntry.get(root.triggerEntryId, convId);
      }
      const parentId = row.triggerEntryId;
      if (!parentId || depth === 5) return false;
      const parent = readParent(row, otter);
      if (!parent) return false;
      row = parent;
    }
    return false;
  };
}

export async function runOneSample(
  ctx: CapabilityContext,
  golden: GoldenScenario,
  assert: GoldenAssert,
): Promise<SampleResult & { messages?: MessageDto[] }> {
  const convId = await createConversation(ctx, `golden:${golden.id}`);
  let belongsToSample: (message: MessageDto) => boolean;
  if (golden.restricted) {
    // 受限档案獭路径：建指定档案的獭 → setup 注入场景数据 → 直接 invoke 该獭
    // （input 不进 user entry——夜审真实流程是编排注入，无用户消息）
    const otter = await ctx.built.usecases.createOtter.execute({
      name: `golden-${golden.id}`,
      type: golden.restricted.otterType as never,
      systemPrompt: golden.restricted.systemPrompt,
    });
    try {
      const input = golden.restricted.setup
        ? await golden.restricted.setup(ctx, { convId, otterId: otter.id })
        : golden.input;
      const { invokeId } = await ctx.built.agentInvoker.invokeConversation({
        otterId: otter.id,
        conversationId: convId,
        userMessageContent: input,
        senderId: "system",
      });
      if (!invokeId) throw new Error("Golden 样本未判定：受限调用缺少 invokeId");
      belongsToSample = sampleMatcher(ctx.built.db, convId, { invokeId, otterId: otter.id });
    } finally {
      // 獭生命周期与编排同构：审完即散，不留孤儿（失败也散）
      await ctx.built.usecases.dissolveOtter.execute(otter.id).catch(() => undefined);
    }
  } else {
    const { triggerEntryId } = await sendUserMessage(ctx, convId, golden.input);
    if (!triggerEntryId) throw new Error("Golden 样本未判定：普通 POST 缺少触发 entry ID");
    belongsToSample = sampleMatcher(ctx.built.db, convId, { triggerEntryId });
  }
  // 只有已完成调用的发言才能打开评分路径。异常/未知不等于模型行为失败。
  await waitForOtterMessage(ctx, convId, { timeoutMs: 300_000, requireCompletedInvoke: true, belongsToSample });

  // settle 窗口：等后续 hop。每 5s 拉一次消息数，链静止或窗口耗尽则进入断言。
  // 静止阈值 90s（18 轮无新增终态）：串行接棒的第二跳可能 30-60s 才开始 streaming，
  // 10s 静止会在「上一跳完成→下一跳开始」的间隙误判链静止（glm-flash 
  // 首跑 3/3 靠并行重叠掩盏，串行接棒 >15s 的链会假 fail）。90s = 第二跳时长上限
  // 与总窗口的折中，代价是单跳场景多等 90s。
  const settleMs = golden.settleMs ?? 180_000;
  const deadline = Date.now() + settleMs;
  let lastCount = -1;
  let stableRounds = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5_000));
    const messages = await listMessages(ctx, convId);
    const otterAny = messages.filter((m) => m.st === "otter").length;
    // 计数含 streaming/speaking：下一跳已开始（非终态但存在）就不算静止
    if (otterAny === lastCount) {
      stableRounds++;
      /** 90s 无新 otter 消息 **且无进行中回合**（streaming/running）才判链静止：
       *  「XX 开始行动～」占位是 system st 不入 otterAny 计数，thinking/工具调用期
       * 计数不变但 invoke 未完，仅凭计数判静止会把链截在中途（诊断实证：
       *  检视獭审查思考数分钟被截，断言报「未出具检视意见」假 fail）。 */
      const hasActive = messages.some(
        (m) => m.status === "streaming" || m.status === "speaking", // invokes.running 已投影为 streaming（assert-behavior status 映射）
      );
      if (stableRounds >= 18 && !hasActive) break; // 90s 无新消息（含非终态）且无活跃回合 → 链静止
    } else {
      stableRounds = 0;
      lastCount = otterAny;
    }
  }

  const messages = await listMessages(ctx, convId);
  const result = await assert({ ctx, convId, messages });
  // 附带 messages 供 manualReview 输出 transcript（判定材料）
  return { ...result, messages };
}
