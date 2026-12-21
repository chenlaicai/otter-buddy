import { DomainError } from '@entities/errors';
import type { MatterMergeTarget } from '@entities/matter/matter';
import { parseGitHubPrUrl } from '@usecases/conversation/github-pr-identity';
import { parseHtmlCardFences } from '@entities/conversation/html-card-markdown';
import type { MatterEvidenceEntry, MatterMergeTargetIdentity, MatterRepository } from './matter-repository';

const REPOSITORY_PATTERN = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const PR_URL_RE = /https:\/\/github\.com\/[^\s<>()[\]{}"',，。；]+/gi;
const CARD_REPLY_RE = /```html-card-reply[ \t]+card=["']([^"']+)["'][^\n]*\n([\s\S]*?)```/g;
const BUTTON_RE = /<button\b([^>]*)>[\s\S]*?<\/button\s*>/gi;
const ONCLICK_RE = /(?:^|\s)onclick\s*=\s*(["'])([\s\S]*?)\1/i;
const SCRIPT_RE = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
const BUTTON_DISPLAY_RE = /<!--[\s\S]*?-->|<(code|pre|textarea|script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const SCRIPT_DISPLAY_RE = /<!--[\s\S]*?-->|<(code|pre|textarea|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const BUTTON_SUBMIT_RE = /^\s*otterCard\.submit\s*\(\s*\{\s*summary\s*:\s*(['"`])([^'"`]*?)\1\s*,\s*data\s*:\s*\{([^}]*)\}\s*,?\s*\}\s*\)\s*;?\s*$/;
const SCRIPT_SUBMIT_RE = /^otterCard\.submit\s*\(\s*\{\s*summary\s*:\s*(['"`])([^'"`]*?)\1\s*,\s*data\s*:\s*\{([^}]*)\}\s*,?\s*\}\s*\)\s*;?/;

interface SubmissionScan {
  numbers: number[];
  invalid: boolean;
}

interface CardReceipt {
  originalEntryId: string;
  fenceIndex: number;
  pr: number;
}

function validationError(message: string): DomainError {
  return new DomainError(`merge_target 校验失败：${message}`, 'validation');
}

function normalizedString(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function sourceRefString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isPrNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** 机械形态与规范化；证据是否真实存在由 assertMergeTargetEvidence 另查。 */
export function normalizeMergeTarget(value: unknown): MatterMergeTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('必须是 {host, repository, number, sourceRef} 对象');
  }
  const candidate = value as Record<string, unknown>;
  const host = normalizedString(candidate.host);
  const repository = normalizedString(candidate.repository);
  const number = candidate.number;
  const sourceRef = sourceRefString(candidate.sourceRef);
  if (host !== 'github.com') throw validationError('host 只允许 github.com，任意外部主机不进入查询');
  if (!REPOSITORY_PATTERN.test(repository)) throw validationError('repository 必须是合法的 owner/name');
  if (!isPrNumber(number)) throw validationError('number 必须是正整数 PR 编号');
  if (!sourceRef) throw validationError('sourceRef 必填，且必须指向同会话原始证据条目');
  return { host: 'github.com', repository, number, sourceRef };
}

function uniqueCanonicalPr(body: string): MatterMergeTargetIdentity | null {
  const targets = new Map<string, MatterMergeTargetIdentity>();
  for (const match of body.matchAll(PR_URL_RE)) {
    const identity = parseGitHubPrUrl(match[0].replace(/[.!;:！？；：]+$/u, ''));
    if (!identity) {
      if (/\/pull\//i.test(match[0])) return null;
      continue;
    }
    const repository = `${identity.owner}/${identity.repo}`.toLowerCase();
    targets.set(`${repository}/${identity.prNumber}`, {
      host: 'github.com', repository, number: identity.prNumber,
    });
  }
  return targets.size === 1 ? [...targets.values()][0]! : null;
}

function defaultCardFenceEntries(body: string) {
  return parseHtmlCardFences(body);
}

function defaultCardFenceValues(body: string): string[] {
  return defaultCardFenceEntries(body).map(card => card.content);
}

function decodeOnclick(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&');
}

function matchedGroup(source: string, pattern: RegExp, group = 1): string | null {
  return source.match(pattern)?.[group] ?? null;
}

/** number=合入提交；undefined=非合入选项；null=合入意图存在但载荷不完整或矛盾。 */
function submissionNumber(source: string, pattern: RegExp): number | null | undefined {
  const submit = source.match(pattern);
  if (!submit) return source.includes('合入') ? null : undefined;
  const summaryNumber = matchedGroup(submit[2] ?? '', /^(?:PR\s*)?#?(\d+)\s*合入$/i);
  if (!summaryNumber) return undefined;
  const prMatches = [...(submit[3] ?? '').matchAll(/(?:^|,)\s*pr\s*:\s*(\d+)\s*(?=,|$)/g)];
  if (prMatches.length !== 1 || prMatches[0]?.[1] !== summaryNumber) return null;
  return Number(summaryNumber);
}

function recordSubmission(scan: SubmissionScan, submission: number | null | undefined): void {
  if (submission === null) scan.invalid = true;
  if (typeof submission === 'number') scan.numbers.push(submission);
}

function skipQuoted(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '\\') index += 2;
    else if (source[index] === quote) return index + 1;
    else index++;
  }
  return source.length;
}

function skippedScriptRegionEnd(source: string, index: number): number | null {
  if (source.startsWith('//', index)) {
    const end = source.indexOf('\n', index + 2);
    return end < 0 ? source.length : end;
  }
  if (source.startsWith('/*', index)) {
    const end = source.indexOf('*/', index + 2);
    return end < 0 ? source.length : end + 2;
  }
  if (source[index] === "'" || source[index] === '"' || source[index] === '`') return skipQuoted(source, index);
  return null;
}

/** 只定位固定 API 调用；跳过注释和字符串，不执行脚本，也不分析其他 JS 表达式。 */
function scanScriptCalls(source: string, scan: SubmissionScan): void {
  let index = 0;
  while (index < source.length) {
    const skippedEnd = skippedScriptRegionEnd(source, index);
    if (skippedEnd !== null) {
      index = skippedEnd;
      continue;
    }
    if (source.startsWith('otterCard.submit', index) && !/[\w$.]/.test(source[index - 1] ?? '')) {
      const rest = source.slice(index);
      const call = rest.match(SCRIPT_SUBMIT_RE)?.[0];
      if (!call) {
        if (rest.slice(0, 300).includes('合入')) scan.invalid = true;
        index += 'otterCard.submit'.length;
        continue;
      }
      recordSubmission(scan, submissionNumber(call, SCRIPT_SUBMIT_RE));
      index += call.length;
      continue;
    }
    index++;
  }
}

function scanButtonSubmissions(cards: string[]): SubmissionScan {
  const scan: SubmissionScan = { numbers: [], invalid: false };
  for (const card of cards) {
    for (const button of card.replace(BUTTON_DISPLAY_RE, '').matchAll(BUTTON_RE)) {
      const onclick = matchedGroup(button[1] ?? '', ONCLICK_RE, 2);
      if (!onclick) continue;
      const source = decodeOnclick(onclick);
      if (source.includes('otterCard.submit')) recordSubmission(scan, submissionNumber(source, BUTTON_SUBMIT_RE));
    }
  }
  return scan;
}

function scanScriptSubmissions(cards: string[]): SubmissionScan {
  const scan: SubmissionScan = { numbers: [], invalid: false };
  for (const card of cards) {
    for (const script of card.replace(SCRIPT_DISPLAY_RE, '').matchAll(SCRIPT_RE)) {
      scanScriptCalls(script[1] ?? '', scan);
    }
  }
  return scan;
}

function mergeSubmissionNumbers(cards: string[]): number[] | null {
  const buttons = scanButtonSubmissions(cards);
  const scripts = scanScriptSubmissions(cards);
  return buttons.invalid || scripts.invalid ? null : [...buttons.numbers, ...scripts.numbers];
}

/** 同一 speak 的唯一 canonical PR 与唯一固定字面量合入提交必须同号。 */
export function parseMergePresentationTarget(
  body: string,
  cards: string[] = defaultCardFenceValues(body),
): MatterMergeTargetIdentity | null {
  const target = uniqueCanonicalPr(body);
  if (!target) return null;
  const submissions = mergeSubmissionNumbers(cards);
  if (!submissions || submissions.length !== 1 || submissions[0] !== target.number) return null;
  return target;
}

export function parseCardLocation(cardId: string): { originalEntryId: string; fenceIndex: number } | null {
  const separator = cardId.lastIndexOf(':');
  const fenceIndex = Number(cardId.slice(separator + 1));
  if (separator <= 0 || !Number.isSafeInteger(fenceIndex) || fenceIndex < 0) return null;
  return { originalEntryId: cardId.slice(0, separator), fenceIndex };
}

/** Verify the selected fence, not some other card in the same speak. */
export function parseMergeConfirmationTarget(body: string, index: number): MatterMergeTargetIdentity | null {
  const fence = defaultCardFenceEntries(body)[index];
  return fence?.language === 'html-card' ? parseMergePresentationTarget(body, [fence.content]) : null;
}

function parseReceiptPr(source: string): number | null {
  let data: unknown;
  try { data = JSON.parse(source); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const pr = (data as Record<string, unknown>).pr;
  return isPrNumber(pr) ? pr : null;
}

function parseCardReceipt(body: string): CardReceipt | null {
  const matches = [...body.matchAll(CARD_REPLY_RE)];
  if (matches.length !== 1) return null;
  const location = parseCardLocation(matches[0]?.[1] ?? '');
  if (!location) return null;
  const pr = parseReceiptPr(matches[0]?.[2] ?? '');
  if (pr === null) return null;
  const summary = body.replace(matches[0]![0], '');
  if (!new RegExp(`(?:PR\\s*)?#?${pr}\\s*合入`, 'i').test(summary)) return null;
  return { ...location, pr };
}

function isTargetIdentity(identity: MatterMergeTargetIdentity | null, target: MatterMergeTarget): boolean {
  return identity?.number === target.number && identity.repository === target.repository;
}

async function assertReceiptReference(
  repo: MatterRepository,
  conversationId: string,
  target: MatterMergeTarget,
  evidence: MatterEvidenceEntry,
): Promise<void> {
  const receipt = parseCardReceipt(evidence.body ?? '');
  if (!receipt || receipt.pr !== target.number) throw validationError('html-card-reply 回执必须含与目标一致的 pr 和合入摘要');
  const original = await repo.findEntryEvidence(receipt.originalEntryId);
  if (!original || original.conversationId !== conversationId || original.entryType !== 'speak') {
    throw validationError('回执引用的原 speak 必须真实存在且属于同一会话');
  }
  const fence = defaultCardFenceEntries(original.body ?? '')[receipt.fenceIndex];
  if (!fence || fence.language !== 'html-card') throw validationError('回执引用的原卡序号不存在或不是 html-card');
  const presentation = uniqueCanonicalPr(original.body ?? '');
  if (!isTargetIdentity(presentation, target)) {
    throw validationError('回执原卡与目标 PR 身份不一致');
  }
}

/** 原始 speak 用于自动绑定；html-card-reply 只供 owner/搭档人工补绑定位，点击真伪归人。 */
export async function assertMergeTargetEvidence(
  repo: MatterRepository,
  conversationId: string,
  value: unknown,
  options: { allowReceipt?: boolean } = {},
): Promise<MatterMergeTarget> {
  const target = normalizeMergeTarget(value);
  const evidence = await repo.findEntryEvidence(target.sourceRef);
  if (!evidence || evidence.conversationId !== conversationId) {
    throw validationError('sourceRef 必须是同一会话中真实存在的证据条目');
  }
  if (evidence.entryType === 'user') {
    if (!options.allowReceipt) throw validationError('回执只允许 owner/搭档人工 transition_matter 补绑，不能自动登记绑定');
    await assertReceiptReference(repo, conversationId, target, evidence);
    return target;
  }
  if (evidence.entryType !== 'speak') throw validationError('sourceRef 必须是原始 speak 或 html-card-reply 用户回执');
  const presentation = parseMergePresentationTarget(evidence.body ?? '');
  if (!presentation || presentation.number !== target.number || presentation.repository !== target.repository) {
    throw validationError('sourceRef 必须是唯一 PR 与合入提交编号一致的原始条目');
  }
  return target;
}
