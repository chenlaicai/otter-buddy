#!/usr/bin/env node
// Explicit, task-scoped entry point. Not a generic command or approval guard.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkReviewClosure } from "./check-pr-review-closure.mjs";

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
const VALID_ACTION = new Set(["--check", "--run"]);

function refOf({ repo, number }) {
  return `${repo}#${number}`;
}

function isSha(value) {
  return typeof value === "string" && SHA.test(value);
}

function isRef(value) {
  return typeof value?.repo === "string" && REPO.test(value.repo) &&
    Number.isSafeInteger(value.number) && value.number > 0;
}

export function parsePlan(input) {
  if (!isSha(input?.candidateHead) || !isRef(input.work)) {
    throw new Error("须记录工作单（仓库与编号）及将运行的完整候选提交。");
  }
  if (!Array.isArray(input.requires) || input.requires.length === 0 || !Array.isArray(input.command) ||
    input.command.length === 0 || input.command.some(x => typeof x !== "string" || x.length === 0 || x.includes("\0"))) {
    throw new Error("启动计划须有非空的前置事实清单和 argv 命令；不接受仅有候选或预检结果的计划。");
  }
  const seen = new Set();
  for (const requirement of input.requires) {
    if (!isRef(requirement) || (requirement.kind !== "closed-issue" && requirement.kind !== "reviewed-pr") ||
      (requirement.kind === "reviewed-pr" && !isSha(requirement.head))) {
      throw new Error("清单只接受单项交付工单终态，或绑定完整提交的独立检视回执。");
    }
    const identity = `${requirement.kind}:${refOf(requirement).toLowerCase()}`;
    if (seen.has(identity) || (requirement.kind === "closed-issue" &&
      refOf(requirement).toLowerCase() === refOf(input.work).toLowerCase())) {
      throw new Error(`前置事实重复，或误把需要最终验收的总单当成前置工单：${refOf(requirement)}`);
    }
    seen.add(identity);
  }
  return input;
}

function reason(requirement, evidence, candidateHead, containsCommit) {
  const kind = requirement.kind === "closed-issue" ? "issues" : "pull";
  const url = `https://github.com/${requirement.repo}/${kind}/${requirement.number}`;
  if (evidence?.url?.toLowerCase() !== url.toLowerCase() || evidence?.number !== requirement.number) {
    return "没有读取到同一仓库同一编号的事实";
  }
  if (kind === "issues") return evidence.state === "CLOSED" && evidence.stateReason === "COMPLETED" ? null : "交付子项未标为完成（不接受取消或不做）";
  if (evidence.headRefOid !== requirement.head || evidence.isDraft !== false || !["OPEN", "MERGED"].includes(evidence.state)) {
    return "未拿到计划指定版本的可用 PR";
  }
  const review = checkReviewClosure(evidence);
  if (!review.ok) return review.reasons.join("；");
  const integrated = evidence.state === "MERGED" ? evidence.mergeCommit?.oid : requirement.head;
  if (!isSha(integrated) || !containsCommit(integrated, candidateHead)) return "候选不包含该检视对应的提交或其合入提交";
  return null;
}

export function runDeliveryVerification(input, mode, io) {
  const plan = parsePlan(input);
  if (!VALID_ACTION.has(mode)) throw new Error("只接受 --check（只读）或 --run。");
  const assertCandidate = () => {
    const current = io.candidate();
    if (current.head !== plan.candidateHead || !current.clean) throw new Error("候选与计划版本不一致，或工作树不干净。");
  };
  assertCandidate();
  const blocked = [];
  for (const requirement of plan.requires) {
    try {
      const missing = reason(requirement, io.receipt(requirement), plan.candidateHead, io.containsCommit);
      if (missing) blocked.push(`${refOf(requirement)}：${missing}`);
    } catch {
      blocked.push(`${refOf(requirement)}：事实查询失败；未视为条件已满足`);
    }
  }
  if (blocked.length) return { blocked, launched: false, exitCode: 75 };
  assertCandidate();
  if (mode === "--check") return { blocked, launched: false, exitCode: 0 };
  return { blocked, launched: true, exitCode: io.launch(plan.command) };
}

function main(args) {
  const [mode, path] = args;
  if (args.length !== 2 || !VALID_ACTION.has(mode) || !path) {
    console.error("用法：在候选仓根运行 node run-delivery-verification.mjs --check|--run <启动计划.json>");
    return 64;
  }
  const cwd = realpathSync(process.cwd());
  const read = (command, argv) => execFileSync(command, argv, {
    cwd, encoding: "utf8", timeout: 15_000, maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  }).trim();
  const input = JSON.parse(readFileSync(path, "utf8"));
  if (realpathSync(read("git", ["rev-parse", "--show-toplevel"])) !== cwd) throw new Error("请从候选仓根启动。");
  const result = runDeliveryVerification(input, mode, {
    candidate: () => ({
      head: read("git", ["rev-parse", "--verify", "HEAD^{commit}"]),
      clean: read("git", ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"]) === "",
    }),
    receipt: ({ kind, repo, number }) => {
      const target = kind === "closed-issue" ? ["issue", "number,url,state,stateReason"]
        : ["pr", "number,url,state,isDraft,headRefOid,mergeCommit,author,reviews"];
      return JSON.parse(read("gh", [target[0], "view", String(number), "--repo", `github.com/${repo}`, "--json", target[1]]));
    },
    containsCommit: (change, candidate) => {
      try {
        read("git", ["merge-base", "--is-ancestor", change, candidate]);
        return true;
      } catch (error) {
        if (error.status === 1) return false;
        throw error;
      }
    },
    launch: ([command, ...argv]) => {
      console.log("交付证据齐备：现在才启动计划内的验证命令。");
      const child = spawnSync(command, argv, { cwd, stdio: "inherit" });
      if (child.error) console.error(`未能启动计划内验证（${child.error.code ?? "spawn"}）。`);
      return child.status ?? 1;
    },
  });
  if (result.blocked.length) console.error(`暂缓动作未启动：\n${result.blocked.map(line => `- ${line}`).join("\n")}`);
  else if (!result.launched) console.log("计划列明的交付证据齐备；--check 未运行任何验证。");
  return result.exitCode;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof SyntaxError ? "启动计划必须是有效 JSON。" :
      error.status != null || error.code ? "无法读取候选或计划；未启动验证。" : error.message);
    process.exitCode = 75;
  }
}
