#!/usr/bin/env node
/**
 * PR 评估体系 - intent 字段校验脚本（commit-time gate）。
 * 扩展软代码域三值 + 联动可判定检查；validateIntent 导出供测试 import 真实现
 * （测试副本与实现分叉导致假阳性，改为单一真相源）。
 * 软代码 verify_by 声明时间界收口（≥2026-09-17 error）+ golden_replay 执行
 *               记录弱核对（分环境：本地 error / CI 缺文件降 warning）。
 * 缺字段文档静默跳过的灰色绕过窗口收口——
 *               change_type ∈ {feature, prompt, 缺失} 且无 intent 块 → error（非豁免清单内文档）；
 *               存量豁免清单 scripts/intent-exempt-list.txt（ratchet 地板，只减不增）。
 *
 * 检查 F 文档 frontmatter 的 intent 字段，确保每次合入都有明确目标。
 * 依赖：pre-commit hook 已跑 `npm run check`（= build）产出 dist/。
 *
 * 退出码：0 通过 / 1 有违规。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { readGoldenPolicy, GOLDEN_DISABLED_STATUS } from "./golden-gate-policy.mjs";

const root = process.cwd();
// golden_replay 执行核对读此路径。测试通过临时切 cwd 覆盖。
// 注：root 在模块加载时求值；validateIntent 内用 getter 重新读 process.cwd()，
// 使测试的 withTempCwd 切目录生效（脚本主流程仍用上面的 root，行为不变）。
const goldenResultsPath = () => path.join(process.cwd(), "data", "metrics", "golden-results.jsonl");
const distRoot = pathToFileURL(path.join(root, "dist/src")).href;

function walk(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full));
    else if (e.name.endsWith(".md")) out.push(full);
  }
  return out;
}

// Intent 字段校验规则
// prompt 纳入必填（拍板方案 1：change_type=feature/prompt 但无
// intent 块 → error）。prompt 是软代码主力 change_type，缺 intent 时的静默通过是最宽绕过面。
const INTENT_REQUIRED_CHANGE_TYPES = new Set(["feature", "prompt"]);
// RECOMMENDED 与 known-values.ts 真相源对齐（fix/feature-update
// 此前不在任何集合，缺块完全静默）；bugfix/feature_update 历史拼写经 LEGACY_CHANGE_TYPE_ALIAS
// 归一到规范值分类（文案保留原拼写）；tests（test-only 文档）不需要 intent 声明，不分类。
const INTENT_RECOMMENDED_CHANGE_TYPES = new Set(["fix", "refactor", "feature-update"]);
/** 历史拼写 → 规范值（分类用规范值，消息用原拼写，作者对照不迷路） */
// （）：导出供跨表一致性断言（tests 断言与 known-values
// 的 normalizeChangeType 别名面一致——单源守卫，漂移即红）；表本体仍在本模块使用
export const LEGACY_CHANGE_TYPE_ALIAS = new Map([
  ["bugfix", "fix"],
  ["feature_update", "feature-update"],
]);
// change_type 缺失时视同最严类 feature（L0 定夺，理由见特性文档 ）：
// lint:docs 对 change_type 缺失零检查正是 暴露的缺口本身，若缺失仍静默则灰色窗口不闭环。
const FALLBACK_CHANGE_TYPE = "feature";

// 存量豁免清单（ratchet 地板，只减不增）。
// 收录 2026-10-05 基线上触发缺字段规则的全部文档：change_type ∈ {feature, prompt, 缺失} 且
// a) 无 intent 块，或 b) intent 块缺 problem/expected_effect（2026-09-15 goal/why 自创 schema）。
// 清单外文档触发缺字段规则 → error；清单内 → warning（存量豁免）。
// 数量上限 EXEMPT_MAX 冻结当前规模：往清单加 ID 必须同步上调该值，膨胀在 diff 中显形。
const EXEMPT_LIST_PATH = "scripts/intent-exempt-list.txt";
const EXEMPT_MAX = 256;

function loadExemptSet() {
  const p = path.join(process.cwd(), EXEMPT_LIST_PATH);
  if (!fs.existsSync(p)) return new Set();
  const ids = fs.readFileSync(p, "utf8").split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  return new Set(ids);
}
const EXEMPT_IDS = loadExemptSet();
// 扩展软代码域三值。behavior_check 语义保持"人工行为检查"（对齐
// metric_probe/human_judge 的人工语义），capability_test/golden_replay 是自动采样断言设施，
// static_only 是纯文字润色的静态守护——分开声明避免混淆两类不同验证设施。
const VALID_VERIFY_BY_TYPES = new Set([
  "metric_probe",
  "behavior_check",
  "human_judge",
  "capability_test",
  "golden_replay",
  "static_only",
]);

// 软代码域 verify_by：capability_test/golden_replay 要求 expected_effect 可判定（采样断言门禁）
const SOFT_CODE_SAMPLE_TYPES = new Set(["capability_test", "golden_replay"]);

/** 软代码判定：frontmatter modules 含 prompts/ 或 .pi/ 路径（直接消费已有字段，不重新发明判定） */
function isSoftCodeChange(fm) {
  const modules = fm.modules;
  if (!Array.isArray(modules)) return false;
  return modules.some((m) => typeof m === "string" && (m.startsWith("prompts/") || m.startsWith(".pi/")));
}

// 软代码 verify_by 声明收口时间界——created_at ≥ 此日期的新文档缺声明是 error。
// 可伪造性：lint 不防（回填旧日期可降回 warning），由检视獭按 git 首提交时间对照打回（PR 核对点④）。
const SOFT_CODE_ENFORCE_DATE = "2026-09-17";
// （搭档 2026-11-03 拍板）：intent 声明域扩至全部 change_type。
// 此前仅软代码域（modules 含 prompts//.pi/，）与 feature/prompt缺块 error，
// 硬代码 fix/refactor 缺块仅 warning——与 P0-c 统计口径（全量分母，触发链）分裂，
// 11-01/11-02 批次连续漏 5 篇均为此放行面。时间界增量收口：created_at ≥ 此日期的
// 新文档（任何 change_type）缺 intent 块 → error；存量（< 此日期或 created_at 缺失）
// 不追诉，warning 照旧——与 SOFT_CODE_ENFORCE_DATE 同构，不另起机制。
const ALL_DOMAIN_ENFORCE_DATE = "2026-11-03";

/** 时间界判定：文档 created_at ≥ 收口日期（created_at 缺失/不可解析按存量处理，不追诉）。
 * ：无前导零日期（如 2026-9-1）字符串比较会误判为新（'9'>'0'），
 *  先归一化零填充再比；非 `\d{4}-\d{1,2}-\d{1,2}` 前缀的不可解析格式按存量宽容（
 *  收口语义只追诉可证实的新文档，格式错误归 lint:docs 诊断）。
 * ：归一化逻辑参数化为 isNewEnoughFor(fm, enforceDate)——
 *  软代码域与全域两个时间界共用同一归一化实现，防双实现口径漂移。 */
function isNewEnoughFor(fm, enforceDate) {
  if (typeof fm.created_at !== "string") return false;
  const m = fm.created_at.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return false;
  const normalized = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  // 语义非法日期（13 月/32 日/2-31）Date.parse 为 NaN，
  // 与不可解析格式同口径按存量宽容（不追诉）。
  if (Number.isNaN(Date.parse(normalized))) return false;
  return normalized >= enforceDate;
}
function isNewEnough(fm) {
  return isNewEnoughFor(fm, SOFT_CODE_ENFORCE_DATE);
}

/**
 * P0-c 声明率统计：分两层（intent 存在率 / verify_by 率）× 两口径（存量参考 / 本期判定）。
 * 存量参考 = 全量文档；本期判定 = 本次 PR 修改的文档（通过 git diff 获取）。
 */
async function computeDeclarationStats(files, root) {
  // 获取本次 PR 修改/新增的文件列表（diff 仅含 tracked 修改，untracked 新文档单独列）
  // 分母修复（2026-10-05）：diff 三种形态只取新增/改名（A/R）——纯删除（D）与纯内容
  // 修改（M）不算「本期新声明判定」的分母（main 上跑会把全量历史删除/修改文档算进去，
  // 出现「本期判定 1/246 = 0%」的分母爆炸假象；在 PR 分支上跑时 diff 基线是分支点，
  // 本形态不受影响——防御的是 main 本地跑的场景）
  let currentFiles = new Set();
  try {
    const diffOutput = execSync(
      "git diff --name-only --diff-filter=AR origin/main -- docs/features && git ls-files --others --exclude-standard docs/features",
      { encoding: "utf8", cwd: root },
    );
    currentFiles = new Set(
      diffOutput.split("\n").filter(f => f.startsWith("docs/features/") && f.endsWith(".md"))
    );
  } catch {
    // 非 git 环境或无 origin/main，本期判定为空
  }

  const stats = {
    existing: { total: 0, intentExists: 0, verifyByExists: 0, intentRate: 0, verifyByRate: 0 },
    current: { total: 0, intentExists: 0, verifyByExists: 0, intentRate: 0, verifyByRate: 0 },
  };

  const { parseFrontmatterFromContent } =
    await import(distRoot + "/usecases/document/frontmatter-parse.js");

  for (const file of files) {
    const rel = path.relative(root, file);
    const txt = fs.readFileSync(file, "utf8");
    let frontmatter;
    try {
      frontmatter = parseFrontmatterFromContent(txt).frontmatter;
    } catch {
      continue;
    }

    // 存量参考统计
    stats.existing.total++;
    if (frontmatter.intent && typeof frontmatter.intent === "object") {
      stats.existing.intentExists++;
      if (frontmatter.intent.verify_by) {
        stats.existing.verifyByExists++;
      }
    }

    // 本期判定统计（仅统计本次 PR 修改的文档）
    if (currentFiles.has(rel)) {
      stats.current.total++;
      if (frontmatter.intent && typeof frontmatter.intent === "object") {
        stats.current.intentExists++;
        if (frontmatter.intent.verify_by) {
          stats.current.verifyByExists++;
        }
      }
    }
  }

  // 计算百分比。口径（v6.3 方案 P0-c）：intent 存在率分母 = 全部文档；
  // intent 内 verify_by 率分母 = 有 intent 的文档（若分母用全量，3 个 intent 全带 verify_by
  // 会读成 3/393=1%，掩盖「写了 intent 的都声明了验证方式」这一事实）
  stats.existing.intentRate = stats.existing.total > 0
    ? Math.round(stats.existing.intentExists / stats.existing.total * 100)
    : 0;
  stats.existing.verifyByRate = stats.existing.intentExists > 0
    ? Math.round(stats.existing.verifyByExists / stats.existing.intentExists * 100)
    : 0;
  stats.current.intentRate = stats.current.total > 0
    ? Math.round(stats.current.intentExists / stats.current.total * 100)
    : 0;
  stats.current.verifyByRate = stats.current.intentExists > 0
    ? Math.round(stats.current.verifyByExists / stats.current.intentExists * 100)
    : 0;

  return stats;
}

function validateIntent(fm, exemptKey, { goldenEnabled = true } = {}) {
  const errors = [];
  const warnings = [];

  // 审视处置（建议①）：豁免键 = 文件相对路径（docs/ 起算），非 fm.id。
  // 原因：历史上存在重复 ID（治理前 /各 2 篇），id 键下新文档可抄
  // 豁免清单内 ID 继承豁免（检视探针实证）；路径键下抄 ID 无效（新文件路径必不在清单），
  // 改名则 fail-closed（脱离清单变 error，diff 显形）。存量重复 ID 不再影响本 gate。
  // exemptKey 缺失（如测试直调纯函数）时不在豁免名单内，按新口径判定。
  const isExempt = exemptKey !== undefined && EXEMPT_IDS.has(exemptKey);
  // 审视处置（检视獭-1283 严重 2 + delta 轮新发现 2）：
  // YAML 空值（`change_type:`）解析为 null、空串解析为 ''，均属「缺失」语义，
  // `??` 只兜 undefined 会漏掉（实测静默旁路）；truthy 非字符串（`[feature]`/`123`/
  // `true`）同样是绕过形态。typeof 门前置：非字符串一律按缺失口径（feature 必填）。
  // 全线统一引用 effectiveChangeType，不再单独读 fm.change_type。
  // 空白串 trim 后为空按缺失处理（与 intent.problem 的
  // .trim().length===0 判空同口径，不再依赖 lint:docs Unknown warning + baseline
  // 满载的巧合拦截）；带空格值 trim 归位参与分类，消息用 trim 后值。
  const trimmedChangeType =
    typeof fm.change_type === "string" ? fm.change_type.trim() : "";
  const isStringChangeType = trimmedChangeType.length > 0;
  const effectiveChangeType = isStringChangeType
    ? trimmedChangeType
    : FALLBACK_CHANGE_TYPE;
  // 分类判定用归一化值（历史拼写 → 规范值），文案用 effectiveChangeType 原拼写
  const canonicalChangeType =
    LEGACY_CHANGE_TYPE_ALIAS.get(effectiveChangeType) ?? effectiveChangeType;
  // 非字符串（undefined/null/''/数组/数字/布尔）统一按「缺失」出文案
  const changeTypeMissing = !isStringChangeType;

  // 检查 intent 字段是否存在
  // verify_by 位置统一收口——唯一合法位置是 intent 块内嵌套式。
  // 顶层式（frontmatter 顶层 verify_by）是 2026-09-17 后 3 个文档（mfrc/somf/icus）自创旁支，
  // 旁路了本校验的全部规则（类型枚举/expected_effect 联动/golden 核对），一律 error 指回嵌套式。
  if (fm.verify_by !== undefined) {
    errors.push(
      "frontmatter 顶层 verify_by 是非法位置（schema 已统一为 intent 块内嵌套式，见 #1158/F20260924vbsu）——请把 verify_by 移入 intent 块内",
    );
  }
  if (!fm.intent || typeof fm.intent !== "object") {
    // 根据 change_type 决定是错误还是警告（缺 intent 块收口）
    // 审视处置（严重 2）：effectiveChangeType 已把 undefined/null/'' 全部归入 feature（必填），
    // 此处不再需要 `|| changeType === undefined` 旁支——空值形态与键缺失同口径拦截
    if (INTENT_REQUIRED_CHANGE_TYPES.has(canonicalChangeType)) {
      if (isExempt) {
        // 存量豁免：冻结清单内的文档不阻断，但保留可观测提示（ratchet 地板，只减不增）
        warnings.push(
          `Missing intent field for ${effectiveChangeType}（存量豁免 #839，补齐后请从 scripts/intent-exempt-list.txt 移除）`,
        );
      } else {
        errors.push(
          changeTypeMissing
            ? `Missing intent field for ${FALLBACK_CHANGE_TYPE}（change_type 缺失/空值按 ${FALLBACK_CHANGE_TYPE} 判定，#839：新文档必须声明 intent 块）`
            : `Missing intent field for ${effectiveChangeType}（#839：新文档必须声明 intent 块，存量豁免清单见 scripts/intent-exempt-list.txt）`,
        );
      }
    } else if (isSoftCodeChange(fm) && isNewEnough(fm) && !isExempt) {
      // 软代码收口语义覆盖「声明缺失」全形态——软代码新文档
      // 缺整个 intent 块不轻于缺 verify_by 的 error（惩罚梯度倒置修复：bugfix/refactor
      // 此前缺块只 warning，比缺 verify_by 的 error 更轻，缺得越彻底罚得越轻）。
      errors.push(
        `Missing intent block for soft-code change (modules 含 prompts/ 或 .pi/, created_at ≥ ${SOFT_CODE_ENFORCE_DATE})——请在 frontmatter 补 intent 块（problem/expected_effect/verify_by）（#1238）`,
      );
    } else if (isNewEnoughFor(fm, ALL_DOMAIN_ENFORCE_DATE) && !isExempt) {
      // （搭档拍板）：全域缺块收口——created_at ≥ 2026-11-03 的新文档
      // 不论 change_type（硬代码 fix/refactor 等）缺 intent 块均 error，消除 lint 判定域
      // 与 P0-c 统计口径（全量分母）的分裂。存量与 created_at 缺失文档不在此列（宽容口径
      // 与软代码域一致）。注意与 REQUIRED 分支的分工：feature/prompt/缺失在首个 if 已 error。
      errors.push(
        `Missing intent block for all-domain change (created_at ≥ ${ALL_DOMAIN_ENFORCE_DATE}, 搭档拍板声明域=全部 change_type，#1740)——请在 frontmatter 补 intent 块（problem/expected_effect/verify_by）`,
      );
    } else if (INTENT_RECOMMENDED_CHANGE_TYPES.has(canonicalChangeType)) {
      warnings.push(`Recommended intent field for ${effectiveChangeType}`);
    }
    return { errors, warnings };
  }

  const intent = fm.intent;
  // （审视）：字段级校验随全域门同步收口——残块/空块（intent: {}
  // 或仅缺字段）不再比整块缺失罚得更轻（梯度倒置：缺得越彻底罚得越轻）。仅对
  // created_at ≥ 2026-11-03 的新文档生效，存量口径不变。
  const isAllDomainNew = isNewEnoughFor(fm, ALL_DOMAIN_ENFORCE_DATE) && !isExempt;

  // 检查 problem 字段（effectiveChangeType 统一口径，change_type 缺失按 feature 判必填；
  // 存量豁免同口径降级：2026-09-15 goal/why 自创 schema 的 5 篇在此分支触发，冻结豁免）
  if (!intent.problem || typeof intent.problem !== "string") {
    if (INTENT_REQUIRED_CHANGE_TYPES.has(canonicalChangeType)) {
      if (isExempt) {
        warnings.push("Missing intent.problem field（存量豁免 #839，补齐后请从 scripts/intent-exempt-list.txt 移除）");
      } else {
        errors.push("Missing intent.problem field");
      }
    } else if (isAllDomainNew) {
      // 全域门字段级同步收口——新文档 problem 必填（残块绕过修复）
      errors.push("Missing intent.problem field");
    } else if (INTENT_RECOMMENDED_CHANGE_TYPES.has(canonicalChangeType)) {
      warnings.push(`Recommended intent.problem field for ${effectiveChangeType}`);
    }
  } else {
    // 检查 problem 是否为空或只包含空白字符
    if (intent.problem.trim().length === 0) {
      errors.push("intent.problem field is empty");
    }
  }

  // 检查 expected_effect 字段（feature 必填，bugfix/refactor 推荐；存量豁免同口径降级）
  if (!intent.expected_effect || typeof intent.expected_effect !== "string") {
    if (INTENT_REQUIRED_CHANGE_TYPES.has(canonicalChangeType)) {
      if (isExempt) {
        warnings.push("Missing intent.expected_effect field（存量豁免 #839，补齐后请从 scripts/intent-exempt-list.txt 移除）");
      } else {
        errors.push("Missing intent.expected_effect field");
      }
    }
    // bugfix/refactor 存量可不填；全域新文档必填（残块收口）
    if (isAllDomainNew) {
      errors.push("Missing intent.expected_effect field");
    }
  } else {
    // 检查 expected_effect 是否可判定（不含模糊词）
    const fuzzyWords = ["提升", "优化", "改善", "更好", "更优", "增强"];
    const hasFuzzyWord = fuzzyWords.some(word => intent.expected_effect.includes(word));
    if (hasFuzzyWord) {
      warnings.push("intent.expected_effect contains fuzzy words (提升/优化/改善等)");
    }
  }

  // 检查 verify_by 字段（feature 必填，bugfix/refactor 可选）
  if (intent.verify_by) {
    if (typeof intent.verify_by !== "object") {
      errors.push("intent.verify_by must be an object");
    } else {
      // 检查 verify_by.type 是否为合法值
      if (!intent.verify_by.type || !VALID_VERIFY_BY_TYPES.has(intent.verify_by.type)) {
        errors.push(`Invalid intent.verify_by.type: ${intent.verify_by.type}. Must be one of: ${Array.from(VALID_VERIFY_BY_TYPES).join(", ")}`);
      } else if (SOFT_CODE_SAMPLE_TYPES.has(intent.verify_by.type)) {
        // 联动规则：capability_test/golden_replay 要求 expected_effect 可判定——
        // 采样断言的门禁是"评分布移动"翻译成可判定形式，模糊词在这里不是警告是错误。
        const fuzzyWords = ["提升", "优化", "改善", "更好", "更优", "增强"];
        const effect = typeof intent.expected_effect === "string" ? intent.expected_effect : "";
        if (fuzzyWords.some((w) => effect.includes(w))) {
          errors.push(`intent.expected_effect must be measurable when verify_by.type=${intent.verify_by.type}（采样断言门禁，禁用模糊词）`);
        }
      }
    }
  } else {
    // verify_by 缺失：软代码改动（modules 含 prompts/ 或 .pi/）提示必须显式声明。
    // 存量宽容：2026-09-17 之前的文档统一 warning 不阻断。
    // 收口：created_at ≥ ENFORCE_DATE 的新软代码文档缺 verify_by → error
    // （时间界增量收口：新规则管新文档，不追诉存量）。
    const changeType = canonicalChangeType;
    if (isSoftCodeChange(fm)) {
      if (isNewEnough(fm)) {
        errors.push(
          `Missing intent.verify_by for soft-code change (modules 含 prompts/ 或 .pi/, created_at ≥ ${SOFT_CODE_ENFORCE_DATE})——新软代码 PR 必须显式声明 verify_by（推荐 capability_test/golden_replay/human_judge/static_only，metric_probe 在指标验证场景亦合法），纯润色类可用 static_only`,
        );
      } else {
        warnings.push("Recommended intent.verify_by field for soft-code change (modules 含 prompts/ 或 .pi/)——软代码 PR 应显式声明 capability_test/golden_replay/human_judge/static_only 四选一");
      }
    } else if (INTENT_REQUIRED_CHANGE_TYPES.has(changeType)) {
      warnings.push("Recommended intent.verify_by field for feature");
    }
  }

  // 改动 2：golden_replay 声明的执行核对（弱机械核对，分环境）。
  // 文件存在（本地）：无 ts ≥ created_at 记录 → error；文件不存在（CI 干净环境）→ warning
  // 提示不阻断（真实闸门在本地 lint 时机，CI 只兜底提醒——假红与假绿同为伪门禁）。
  // created_at 缺失的文档（存量无此字段）无时间界锚点，跳过核对——与声明收口的
  // 「missing created_at 按存量宽容」同口径，不追诉（实测：/
  // 声明 golden_replay 但无 created_at，不跳过会在主仓本地必误伤）。
  if (goldenEnabled && intent.verify_by && typeof intent.verify_by === "object" &&
      intent.verify_by.type === "golden_replay" && isSoftCodeChange(fm) &&
      typeof fm.created_at === "string") {
    const resultsPath = goldenResultsPath();
    const createdAt = fm.created_at;
    if (fs.existsSync(resultsPath)) {
      const hasRecordAfterCreation = fs.readFileSync(resultsPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .some((line) => {
          try {
            const rec = JSON.parse(line);
            return typeof rec.ts === "string" && rec.ts.slice(0, 10) >= createdAt;
          } catch { return false; }
        });
      if (!hasRecordAfterCreation) {
        errors.push(
          `intent.verify_by.type=golden_replay 但 data/metrics/golden-results.jsonl 无 created_at(${createdAt})之后的执行记录——先跑 npm run test:capability:only，fail 行按 PR 模板 Golden Gate 条款处置`,
        );
      }
    } else {
      warnings.push(
        "golden_replay 执行记录文件 data/metrics/golden-results.jsonl 不存在（CI 干净环境无本地记录）——本核对的真实闸门在本地 lint 时机（文档创建后、PR 前），请确认本地已跑 golden 并留痕",
      );
    }
  }

  // 检查 effect_window 字段（可选，有默认值）
  if (intent.effect_window) {
    if (typeof intent.effect_window !== "string") {
      errors.push("intent.effect_window must be a string (e.g., '72h', '1w')");
    } else {
      // 简单校验格式：数字 + 单位（h/d/w）
      if (!/^\d+[hdw]$/.test(intent.effect_window)) {
        errors.push(`Invalid intent.effect_window format: ${intent.effect_window}. Must be like '72h', '1d', '1w'`);
      }
    }
  }

  return { errors, warnings };
}

// 审视处置（检视獭-1283 严重 1）：「已补齐」判据单一真相源。
// 豁免降级的 error 全部以 "Missing intent" 开头（缺块/problem/expected_effect 三类），
// 过期检测的判据必须与之完全对偶：以非豁免身份重跑 validateIntent，
// 无任何 "Missing intent" 类 error 才算已补齐——否则 bad-schema（intent:{goal,why}）
// 存量会被误判「已补齐」，照提示移出清单即 CI 红（检视实证）。
// 导出供测试锁定（main() 消费同一函数，防止判据与豁免触发条件再分叉）。
function isIntentComplete(fm, options) {
  const nonExempt = validateIntent(fm, undefined, options);
  return nonExempt.errors.every((e) => !e.startsWith("Missing intent"));
}

export { validateIntent, isSoftCodeChange, isNewEnough, isNewEnoughFor, VALID_VERIFY_BY_TYPES, SOFT_CODE_ENFORCE_DATE, ALL_DOMAIN_ENFORCE_DATE, EXEMPT_MAX, EXEMPT_IDS, EXEMPT_LIST_PATH, isIntentComplete };

const isFeatureMarkdown = file => file.startsWith("docs/features/") && file.endsWith(".md");
const replay = fm => fm?.intent?.verify_by?.type === "golden_replay";

export function newGoldenReplayDeclarations(repo, parse, files) {
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  let base;
  try { base = git("merge-base", "origin/main", "HEAD").trim(); }
  catch (error) { throw new Error("[lint:intent] Cannot compare Golden declarations: fetch origin/main with usable history", { cause: error }); }
  const baseFiles = new Set(git("ls-tree", "-r", "--name-only", "-z", base).split("\0"));
  const baseReplay = (file) => {
    if (!isFeatureMarkdown(file) || !baseFiles.has(file)) return false;
    const text = git("show", `${base}:${file}`);
    try { return replay(parse(text)); } catch { return false; }
  };
  const rejected = new Set();
  for (const staged of [false, true]) {
    const fields = git("diff", "--name-status", "-z", "-M", ...(staged ? ["--cached"] : []), base).split("\0");
    const oldPaths = new Map();
    const candidates = new Set(staged ? [] : files);
    while (fields[0]) {
      const status = fields.shift();
      const old = fields.shift();
      const dst = status.startsWith("R") ? fields.shift() : old;
      if (!isFeatureMarkdown(dst) || status === "D") continue;
      if (status.startsWith("R")) oldPaths.set(dst, old);
      candidates.add(dst);
    }
    for (const file of candidates) {
      const text = staged ? git("show", `:${file}`)
        : fs.existsSync(path.join(repo, file)) ? fs.readFileSync(path.join(repo, file), "utf8") : "";
      let fm;
      try { fm = parse(text); } catch { continue; } // ordinary document lint owns invalid frontmatter
      if (replay(fm) && !baseReplay(oldPaths.get(file) ?? file)) rejected.add(file);
    }
  }
  return [...rejected].sort();
}

async function main() {
  if (!fs.existsSync(path.join(root, "dist/src/entities/document/frontmatter-validator.js"))) {
    console.error("[lint:intent] dist/ 未构建。请先 `npm run build`。");
    process.exit(1);
  }

  const { parseFrontmatterFromContent } =
    await import(distRoot + "/usecases/document/frontmatter-parse.js");

  let errors = 0;
  let warnings = 0;
  const files = walk(path.join(root, "docs/features"));
  const goldenEnabled = readGoldenPolicy();
  const validationOptions = { goldenEnabled };
  if (!goldenEnabled) {
    console.log(GOLDEN_DISABLED_STATUS);
    for (const file of newGoldenReplayDeclarations(root, text => parseFrontmatterFromContent(text).frontmatter,
      files.map(file => path.relative(root, file)))) {
      errors++;
      console.error(`✗ ${file}\n    Golden Gate disabled: new intent.verify_by.type=golden_replay is not allowed; declare the verification actually used`);
    }
  }

  // 过期豁免条目检测——已补齐 intent 的文档若 ID 仍在豁免清单，提示移除
  // （ratchet 只减不增的机械推动力；不阻断，但提示要定期清理）。
  // 审视处置（检视獭-1283 严重 1）：判据从「intent 块存在」改为 isIntentComplete()
  // （非豁免身份重跑无 "Missing intent" 类 error）——与豁免触发条件完全对偶，
  // bad-schema 存量不再被误提示「已补齐」（照做即 CI 红的实证见检视报告）。
  // 审视处置（建议①）：键改为文件相对路径，与豁免键对齐。
  const completePaths = new Set();

  for (const file of files) {
    const rel = path.relative(root, file);
    const txt = fs.readFileSync(file, "utf8");
    let frontmatter;
    try {
      frontmatter = parseFrontmatterFromContent(txt).frontmatter;
    } catch {
      // 缺少 frontmatter 的文件由 lint-docs 处理，这里跳过
      continue;
    }
    if (isIntentComplete(frontmatter, validationOptions)) {
      completePaths.add(rel);
    }

    const result = validateIntent(frontmatter, rel, validationOptions);

    if (result.errors.length > 0) {
      errors++;
      console.error(`✗ ${rel}\n    ${result.errors.join("\n    ")}`);
    } else if (result.warnings.length > 0) {
      warnings++;
      console.warn(`⚠ ${frontmatter.id || rel}\n    ${result.warnings.join("\n    ")}`);
    }
  }

  // ratchet 上限核对——豁免清单膨胀（>EXEMPT_MAX）阻断；
  // 收缩时提示同步下调 EXEMPT_MAX（审视处置·建议②：原注释声称提示但代码未实现，
  // 已补齐——收缩后若不同步下调，超出实际规模的余量就是回涨空间，与「只减不增」背道而驰）
  const exemptCount = EXEMPT_IDS.size;
  if (exemptCount > EXEMPT_MAX) {
    errors++;
    console.error(`✗ scripts/intent-exempt-list.txt：豁免清单 ${exemptCount} 条超过上限 ${EXEMPT_MAX}（ratchet 只减不增，#839）——新文档缺 intent 块不进豁免，请补齐 intent 声明`);
  } else if (exemptCount < EXEMPT_MAX) {
    warnings++;
    console.warn(`⚠ scripts/intent-exempt-list.txt：清单 ${exemptCount} 条低于上限 ${EXEMPT_MAX}——请同步下调 lint-intent.mjs 内 EXEMPT_MAX 至 ${exemptCount}（消除回涨空间）`);
  }
  for (const p of EXEMPT_IDS) {
    if (completePaths.has(p)) {
      warnings++;
      console.warn(`⚠ ${p} 已补齐 intent（非豁免身份重跑无缺字段 error），请从 scripts/intent-exempt-list.txt 移除并同步下调 EXEMPT_MAX（ratchet 只减不增）`);
    }
  }

  if (warnings > 0) {
    console.warn(`\n[lint:intent] ${warnings} warnings（不阻断 commit）`);
  }
  if (errors > 0) {
    console.error(`\n[lint:intent] ${errors} errors（阻断 commit）`);
    console.error("修复参考：docs/README.md（硬规则单一真相源）");
    process.exit(1);
  }
  console.log(`[lint:intent] ${files.length} docs OK`);

  // P0-c 声明率上墙：分两层（intent 存在率 / verify_by 率）× 两口径（存量参考 / 本期判定）
  const stats = await computeDeclarationStats(files, root);
  console.log(`\n[lint:intent] 声明率统计（P0-c）：`);
  console.log(`  存量参考（全量文档）：`);
  console.log(`    intent 存在率：${stats.existing.intentExists}/${stats.existing.total} = ${stats.existing.intentRate}%`);
  console.log(`    verify_by 率（分母=有 intent 的文档）：${stats.existing.verifyByExists}/${stats.existing.intentExists} = ${stats.existing.verifyByRate}%`);
  console.log(`  本期判定（本次 PR 修改的文档）：`);
  console.log(`    intent 存在率：${stats.current.intentExists}/${stats.current.total} = ${stats.current.intentRate}%`);
  console.log(`    verify_by 率（分母=有 intent 的文档）：${stats.current.verifyByExists}/${stats.current.intentExists} = ${stats.current.verifyByRate}%`);
}

/** 仅作为脚本直接运行时执行 lint 主流程；被测试 import 时只取纯函数，不触发 dist 依赖与文件遍历 */
const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
