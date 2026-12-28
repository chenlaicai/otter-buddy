#!/usr/bin/env node
/**
 * 检视闭环机械闸：唯一判定器——「当前 head 是否持有有效独立检视通过回执」。
 *
 * 第一性原理：检视结论是对特定 commit 的证书。任何 push（新 commit）都让被审对象
 * 更换，旧证书必须自动失效；断环的本质 = 新 head 静默继承了旧 head 的通过叙事。
 * 本判定器把「变更 → 证书失效」变成可机械判定的状态不变量，被两道闸消费：
 *   - 后闸：merge_pr 工具执行前 fail-closed 调用（合入点物理拦截）
 *   - 前闸：CI 在 pull_request 时调用（断环在呈拍板前即红，不等到合入才爆炸）
 *
 * GitHub 原生 APPROVED / 检视评论回执双路径判定，不要求固定段名或签名格式；
 * 最新检视若要求修改或回执无明确结论，均不沿用之前的通过（fail-closed）。
 * docs-only 豁免不变：仅在文件清单能证明整个 diff 都是文档时生效。
 * 共享 GitHub 账号下脚本不依赖登录名判异体——异体由编排层（独立检视獭 + 异模型）保证。
 *
 * 退出码：0 闭环（含 docs-only 豁免）/ 1 断环 / 2 拒判（数据不足或查询失败——fail-closed 同态）。
 * 用法：
 *   node scripts/check-pr-review-closure.mjs --pr-number <n> [--repo <owner/name>] [--base <ref>]
 *     合入/CI 检查：显式传 --repo 且不传 --base 时，在目标仓按该 PR 固定 base/head SHA
 *     查询文件清单（不依赖进程 cwd 的本地仓库持有目标仓提交）；不传 --repo 或显式传 --base
 *     时使用本地 git diff。查不到完整清单不作纯文档豁免，仍检查检视回执。
 *   node scripts/check-pr-review-closure.mjs --presentation --pr-number <n> [--repo <owner/name>]
 *     从本仓手动核对另一仓 PR：显式传 --repo，不同时传 --base。只读呈递核对，不代替合入检查。
 *   node scripts/check-pr-review-closure.mjs --json-file <path>                读本地 JSON（CI/测试注入，跳过 docs-only）
 * 环境变量：GH_TOKEN（CI 拉 gh 用，本地已登录可省略）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const RECEIPT_GUIDE = "请由独立检视者复核当前 head，并在 GitHub 提交通过 review；共享账号时可用注明检视身份与结论的 review 评论。";
const REVIEW_ROLE_RE = /(?:检视獭|审查者|审视者|复核人|\breviewer\b)/i;
// 否定形态宽匹配：否定词与「通过」间允许夹 0-4 字（不能/未予/未能通过…），
// 以及「通过不了/通过条件不满足」「待处置/存在问题」等含「通过」字样的拒收表达。
const NOT_PASS_RE = new RegExp([
  '需要修改',
  '(?:不|未|没|无|勿|莫|难)[^\\s。；，]{0,4}通过',
  '通过\\s*(?:不了|不满足|不成立)',
  '通过条件[^。；]{0,12}(?:不满足|不成立)',
  '待处置',
  '存在[^。；]{0,12}问题',
  '未予采纳',
  '否决',
  '不予放行',
  '暂缓',
].join('|'));

/** docs-only 豁免集合（与 check-pr-evidence isDocOnlyPath 同源） */
export function isDocOnlyPath(p) {
  if (/^docs\//.test(p)) return true;
  return !p.includes("/") && /^(README|CONTRIBUTING|SECURITY|CHANGELOG)[A-Za-z0-9._-]*\.md$/.test(p);
}

/** diff 路径是否全部 docs-only（空 diff 视为拒判，由调用方处理） */
export function isDocOnlyDiff(paths) {
  if (paths.length === 0) return false;
  return paths.every((p) => isDocOnlyPath(p));
}

function verdictFromLine(text) {
  if (NOT_PASS_RE.test(text)) return "changes";
  return /通过/.test(text) ? "pass" : null;
}

/** 在自然文字中找明确检视结论，不把「测试通过」等旁证误认作验收结论。 */
function commentVerdict(body) {
  if (!REVIEW_ROLE_RE.test(body)) return null;
  const lines = body.split("\n").map(line => line.trim()).filter(Boolean);
  const index = lines.findIndex(line => /^(?:#+\s*|\*\*)?(?:审查|检视|审视|复核)结论(?=$|[\s：:—*])/.test(line));
  if (index >= 0) {
    const next = lines[index + 1];
    return verdictFromLine(lines[index]) ?? (next && !next.startsWith("#") ? verdictFromLine(next) : null);
  }
  const plain = body.match(/(?:审查|检视|审视|复核)\s*(?:[：:]\s*)?(?:通过|需要修改|未通过|不通过)/i)?.[0];
  return plain ? verdictFromLine(plain) : null;
}

/** 判定当前 head 的最后一份有效检视结论。REST reviews 按时间升序返回。 */
export function checkReviewClosure(pr) {
  const headRefOid = pr?.headRefOid;
  const reviews = pr?.reviews;
  if (!headRefOid || !Array.isArray(reviews)) {
    return { ok: false, status: "undeterminable", reasons: ["无法取得 PR head 或 review 列表（数据不完整）"] };
  }

  let covered = false;
  for (const r of [...reviews].reverse()) {
    if (r?.commit?.oid !== headRefOid) continue;
    covered = true;
    // 共享账号只靠编排证明异体（独立检视獭 + 异模型），脚本不依赖登录名；
    // 原生 APPROVED / CHANGES_REQUESTED 状态是 GitHub 的客观判定，同一账号提交也照算。
    if (r.state === "APPROVED") return { ok: true, status: "closed", reasons: [] };
    if (r.state === "CHANGES_REQUESTED") {
      return { ok: false, status: "needs_changes", reasons: ["缺当前 head 的独立通过 review：最新原生 review 要求修改"] };
    }
    if (r.state === "COMMENTED") {
      const body = r.body ?? "";
      // 普通讨论评论（无检视身份）不参与判定，继续找更早的回执。
      if (!REVIEW_ROLE_RE.test(body)) continue;
      const verdict = commentVerdict(body);
      if (verdict === "pass") return { ok: true, status: "closed", reasons: [] };
      if (verdict === "changes") {
        return { ok: false, status: "needs_changes", reasons: ["缺当前 head 的独立通过 review：最新检视要求修改"] };
      }
      // 带检视身份但读不出明确结论：fail-closed，绝不沿用更早的通过（防旧证书覆盖新否决）。
      return { ok: false, status: "unclear_verdict", reasons: ["缺当前 head 的独立通过 review：最新检视回执无明确结论，不沿用更早的通过"] };
    }
  }
  const status = reviews.length === 0 ? "no_review" : !covered ? "head_not_covered" : "no_pass";
  return { ok: false, status, reasons: [`缺当前 head 的独立通过 review（${headRefOid.slice(0, 7)}）`] };
}

/** PR 元数据来自 gh；不把可能截断的 GraphQL reviews 当完整列表。 */
function fetchPrSnapshot(prNumber, repo, compareTarget) {
  const fields = compareTarget ? "number,url,headRefOid,baseRefOid,changedFiles,author" : "number,url,headRefOid,baseRefName,author";
  const stdout = execFileSync(
    "gh", ["pr", "view", String(prNumber), ...(repo ? ["--repo", repo] : []), "--json", fields],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024 },
  );
  return JSON.parse(stdout);
}

function fetchReviews(prNumber, repo) {
  const pages = JSON.parse(execFileSync(
    "gh", ["api", "--hostname", "github.com", "--paginate", "--slurp", `repos/${repo}/pulls/${prNumber}/reviews?per_page=100`],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
  ));
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error("GitHub 返回的 review 分页形态不完整");
  return pages.flat().map(r => ({ commit: { oid: r.commit_id }, author: r.user, state: r.state, body: r.body }));
}

export function fetchPrReviewData(prNumber, repo, compareTarget = false) {
  const pr = fetchPrSnapshot(prNumber, repo, compareTarget);
  return { ...pr, reviews: fetchReviews(prNumber, resolveSnapshotRepository(repo, prNumber, pr)) };
}

/** --pr-number 模式下判断 docs-only：git diff base...head --name-only 全 docs/ 即豁免。 */
export function fetchChangedPaths(baseRef, headRefOid) {
  const stdout = execFileSync(
    "git",
    ["diff", `${baseRef}...${headRefOid}`, "--name-only"],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024 },
  );
  return stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

// 使用固定 SHA 而非分支名或活动 PR 的分页文件端点，避免比较期间 push 把别的 head 的文件带进来。
function fetchTargetChangedPaths(repo, pr) {
  const { baseRefOid, headRefOid, changedFiles } = pr;
  const sha = /^[a-f0-9]{40}$/i;
  // GitHub compare 的文件清单最多 300 条；未知或超限时不能证明纯文档。
  if (!sha.test(baseRefOid) || !sha.test(headRefOid) || !Number.isInteger(changedFiles) || changedFiles < 1 || changedFiles > 300) {
    throw new Error("PR 缺少可比较的提交或完整文件数");
  }
  const { files } = JSON.parse(execFileSync(
    "gh", ["api", "--hostname", "github.com", `repos/${repo}/compare/${baseRefOid}...${headRefOid}`],
    { encoding: "utf8", timeout: 20_000, maxBuffer: 1024 * 1024 },
  ));
  if (!Array.isArray(files) || files.length !== changedFiles || new Set(files.map(file => file?.filename)).size !== changedFiles) {
    throw new Error("GitHub 比较结果未返回完整文件清单");
  }
  return files.flatMap(file => {
    const { filename, status, previous_filename } = file ?? {};
    const knownStatus = ["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"].includes(status);
    const isPath = path => typeof path === "string" && path.length > 0 && !path.includes("\0");
    if (!knownStatus || !isPath(filename) || ((previous_filename !== undefined || status === "renamed" || status === "copied") && !isPath(previous_filename))) {
      throw new Error("GitHub 比较结果缺少文件路径或变更类型");
    }
    return previous_filename === undefined ? [filename] : [filename, previous_filename];
  });
}

function resolveSnapshotRepository(repo, prNumber, pr) {
  const actual = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(pr?.url ?? "");
  if (!actual || pr.number !== Number(prNumber) || actual[2] !== String(prNumber)
      || (repo && actual[1].toLowerCase() !== repo.toLowerCase())) {
    throw new Error("GitHub 返回的 PR 与指定目标仓或编号不符");
  }
  return actual[1];
}

/** CLI 入口：--pr-number / --json-file；退出码 0/1/2。 */
export function main(argv = process.argv.slice(2)) {
  const prNumberIdx = argv.indexOf("--pr-number");
  const jsonFileIdx = argv.indexOf("--json-file");
  const presentation = argv.includes("--presentation");
  let pr;
  try {
    if (prNumberIdx >= 0) {
      const prNumber = argv[prNumberIdx + 1];
      if (!prNumber || (presentation && (!/^[1-9]\d*$/.test(prNumber) || !Number.isSafeInteger(Number(prNumber))))) {
        console.error(`[check-pr-review-closure] --pr-number ${presentation ? "需要有效的正整数" : "缺参数"}`);
        process.exitCode = 2;
        return;
      }
      const repoIdx = argv.indexOf("--repo");
      const repo = repoIdx >= 0 ? argv[repoIdx + 1] : undefined;
      const baseIdx = argv.indexOf("--base");
      if (repoIdx >= 0 && (!repo || (presentation && (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some(part => part === "." || part === ".."))))) {
        console.error(`[check-pr-review-closure] --repo ${presentation ? "需要明确的 owner/name" : "缺参数"}`);
        process.exitCode = 2;
        return;
      }
      if (presentation && repo && baseIdx >= 0) throw new Error("--repo 的文件查询固定按 PR base/head，不支持同时指定本地 --base");
      const useTargetCompare = !!repo && baseIdx < 0;
      pr = fetchPrSnapshot(prNumber, repo, presentation || useTargetCompare);
      const actualRepository = resolveSnapshotRepository(repo, prNumber, pr);
      // 显式 --repo（merge_pr 与 CI）且未指定本地 --base 时，在目标仓按固定 SHA 比较：
      // 跨仓合入的 cwd 是中枢仓，本地 diff 既解析不到目标仓 head，也可能拿错仓对象。
      const baseRef = baseIdx >= 0 ? argv[baseIdx + 1] : "origin/main";
      const headRefOid = pr?.headRefOid;
      if (useTargetCompare || (headRefOid && baseRef)) {
        try {
          const paths = useTargetCompare ? fetchTargetChangedPaths(actualRepository, pr) : fetchChangedPaths(baseRef, headRefOid);
          if (isDocOnlyDiff(paths)) {
            console.log("✅ docs-only 豁免：diff 全部为 docs/ 或仓根文档，无需检视回执");
            process.exitCode = 0;
            return;
          }
        } catch (err) {
          // 文件清单查询/diff 失败（未 fetch base、超 300 文件等）不豁免——fail-closed 继续走 review 判定
          console.error(`[check-pr-review-closure] 警告：${useTargetCompare ? "目标仓文件查询" : "diff 判断"}失败，跳过 docs-only 豁免：${err instanceof Error ? err.message : String(err)}`);
        }
      }
      pr.reviews = fetchReviews(prNumber, actualRepository);
    } else if (jsonFileIdx >= 0) {
      const file = argv[jsonFileIdx + 1];
      if (!file) {
        console.error("[check-pr-review-closure] --json-file 缺参数");
        process.exitCode = 2;
        return;
      }
      pr = JSON.parse(readFileSync(file, "utf8"));
    } else {
      console.error("[check-pr-review-closure] 用法：--pr-number <n> 或 --json-file <path>");
      process.exitCode = 2;
      return;
    }
  } catch (err) {
    console.error(`[check-pr-review-closure] 拉取 PR 数据失败（拒判，fail-closed）：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
    return;
  }

  const result = checkReviewClosure(pr);
  if (result.ok) {
    console.log("✅ 检视闭环：当前 head 有独立检视通过记录");
    process.exitCode = 0;
  } else {
    console.log(`❌ 检视断环（status=${result.status}）：`);
    for (const r of result.reasons) console.log(`   - ${r}`);
    if (presentation && result.status !== "undeterminable") console.log(RECEIPT_GUIDE);
    process.exitCode = result.status === "undeterminable" ? 2 : 1;
  }
}

/** 直接执行判定：realpath 双端解析 symlink 后比较——macOS /tmp→/private/tmp 等
 *  symlink 路径下 import.meta.url 与 argv[1] 字符串形态不同，若用字符串比对会失配致 main() 不跑，
 *  静默 exit 0 假绿（对 fail-closed 安全闸是最坏失败模态）。realpath 后两端口都在真实路径，
 *  相对/绝对/symlink 调用均能正确触发 CLI；被 import 单测时 process.argv[1] 是 vitest 入口，
 *  realpath 不同 → 不跑 main。 */
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

// 直接执行时跑 CLI（被 import 单测时不触发）
if (isMainModule()) {
  main();
}
