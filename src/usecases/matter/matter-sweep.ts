import type { Matter, MatterLevel, MatterMergeTarget, MatterState } from '@entities/matter/matter';
import { parseGitHubPrUrl } from '@usecases/conversation/github-pr-identity';
import type { MatterMergeTargetIdentity, MatterPageCursor, MatterRepository } from './matter-repository';

/**
 * MatterSweep——未闭环扫描升格的数据源 usecase。
 *
 * 背景：prompts/scheduled/未闭环扫描.md 此前是「search_memory 捞回头再说」文本启发式
 * （9/20 后未改——承诺的日巡小改是漏项）。升格为确定性查询：
 * 扫描跑在三省吾身对话，但 matters 表全局共享——本 usecase 提供跨对话只读扫描。
 *
 * 停滞定义（+ 升格）：OPEN 无人认领 / WAITING_PARTNER 积压 /
 * WAITING_OTTER 接单未落位——跨日未收尾（24h 基准）。
 * 提醒语义：让等待有声（含短锚+等待时长+等谁的什么动作），不是催办不是自动处置。
 */

/** 停滞 matter（含等待时长，供提醒模板拼装） */
export interface MatterSweepStall {
  id: string;
  conversationId: string;
  title: string;
  ownerOtterId: string | null;
  level: MatterLevel | null;
  state: MatterState;
  waitingOn: string | null;
  waitingFor: string | null;
  createdAt: string;
  updatedAt: string;
  /** 距 updated_at 的小时数（跨日未收尾的量化呈现） */
  stalledHours: number;
}

/** 漏登记的 L2 待裁决项兜底（yield entry，超阈未登记 matter） */
export interface MatterSweepStalledRow {
  id: string;
  conversationId: string;
  createdAt: string;
  senderId: string | null;
  senderName: string;
  yieldTargets: string | null;
  body: string | null;
  /** 去重键：matter 登记时 origin_message_id = yield entry id（准入路径 1 锁定） */
  originMessageId: string;
  /** 已登记的 matter ID（NULL = 未登记——SQL LEFT JOIN 已过滤，恒为 NULL，保留字段供未来扩展） */
  registeredMatterId: string | null;
}

export interface MatterTerminalEvidence {
  host: 'github.com';
  repository: string;
  number: number;
  state: string;
  mergedAt: string | null;
  mergeCommit: string | null;
  url: string;
}

export type MatterTerminalEvidenceResult =
  | { status: 'ok'; evidence: MatterTerminalEvidence }
  | { status: 'unknown'; reason: string };

/** GitHub 只读取证端口；404/权限/限流可返回 unknown，传输中断可 throw 触发分页断点。 */
export interface MatterTerminalEvidenceReader {
  read(identity: MatterMergeTargetIdentity): Promise<MatterTerminalEvidenceResult>;
}

export type MatterTerminalStatus = 'merged' | 'open' | 'closed_unmerged' | 'unknown' | 'unbound';

export interface MatterTerminalReconciliationItem {
  matter: Matter;
  status: MatterTerminalStatus;
  evidence?: MatterTerminalEvidence;
  reason?: string;
}

export interface MatterTerminalReconciliationResult {
  items: MatterTerminalReconciliationItem[];
  /** 本次游标路径是否读到表尾；续扫尾段为 true 也不代表全集完整。 */
  complete: boolean;
  /** 仅从零游标开始且读到表尾才为 true；清零判断只认此字段。 */
  fullCoverage: boolean;
  /** 本次实际成功分流的去重 WAITING_PARTNER 数；失败条目不计入分母。 */
  scannedCount: number;
  pageCount: number;
  /** 本次起始游标；非空即明确标记为续扫尾段。 */
  startedAfter: MatterPageCursor | null;
  /** 失败时指向当前页之前，续扫会重读整页并按 matter id 去重。 */
  nextCursor: MatterPageCursor | null;
  error?: string;
}

export interface MatterTerminalReconciliationOptions {
  reader?: MatterTerminalEvidenceReader;
  batchSize?: number;
  after?: MatterPageCursor;
}

/** 扫描结果汇总 */
export interface MatterSweepResult {
  stalled: MatterSweepStall[];
  /** 无载体 OPEN（登记载体闸的漏网/存量祖父债——要求 owner/搭档当场三选一处置，语义强于「提醒」） */
  carrierlessOpen: MatterSweepStall[];
  /** 停滞/无载体节截断标记——命中 limit 时置真（repo 多取一条探测溢出），输出提示不静默漏件 */
  truncated: { stalled: boolean; carrierlessOpen: boolean };
  /** 超阈 yield 条目（候选漏登记——调用方按 originMessageId 去重后决定补登记） */
  unregisteredYields: MatterSweepStalledRow[];
  terminalReconciliation: MatterTerminalReconciliationResult;
  scannedAt: string;
}

/** 24h 基准（跨日未收尾；阈值常量集中在此，便于后续调整） */
const STALL_THRESHOLD_HOURS = 24;

/** 僵尸债判定（超 14 天停滞件引导归口维护通道；阈值常量集中在此，便于后续调整） */
export const ZOMBIE_STALL_THRESHOLD_HOURS = 14 * 24;

/** 单节清单上限（与 repo limit 默认值对齐——repo 多取一条做溢出探测） */
const SWEEP_LIMIT = 200;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function terminalBatchSize(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(500, Math.trunc(value!))) : 100;
}

export class MatterSweep {
  constructor(private readonly repo: MatterRepository) {}

  /**
   * 执行扫描：停滞 matter + 漏登记 yield 兜底。
   * @param now 当前时间（ISO，测试可注入）
   * @param yieldLookbackDays yield 兜底回看天数（默认 7 天——漏登记不会跨周仍高频提醒）
   */
  async execute(
    now: Date,
    yieldLookbackDays = 7,
    terminalOptions: MatterTerminalReconciliationOptions = {},
  ): Promise<MatterSweepResult> {
    const nowIso = now.toISOString();
    const stallThreshold = new Date(now.getTime() - STALL_THRESHOLD_HOURS * 3_600_000).toISOString();
    const yieldSince = new Date(now.getTime() - yieldLookbackDays * 24 * 3_600_000).toISOString();

    // repo 多取一条做溢出探测——命中 limit 截断并置标记（输出提示，不静默漏件）
    const stalledRaw = await this.repo.stalledOpen(nowIso, stallThreshold);
    const carrierlessRaw = await this.repo.carrierlessOpen(nowIso, stallThreshold);
    const unregisteredYields = await this.repo.unregisteredYieldsToUser(yieldSince);
    const terminalReconciliation = await this.reconcileTerminalMatters(terminalOptions);

    const stalledTruncated = stalledRaw.length > SWEEP_LIMIT;
    const carrierlessTruncated = carrierlessRaw.length > SWEEP_LIMIT;
    const stalled = stalledTruncated ? stalledRaw.slice(0, SWEEP_LIMIT) : stalledRaw;
    const carrierlessOpen = carrierlessTruncated ? carrierlessRaw.slice(0, SWEEP_LIMIT) : carrierlessRaw;

    return {
      stalled,
      carrierlessOpen,
      truncated: { stalled: stalledTruncated, carrierlessOpen: carrierlessTruncated },
      unregisteredYields,
      terminalReconciliation,
      scannedAt: nowIso,
    };
  }

  private async reconcileTerminalMatters(
    options: MatterTerminalReconciliationOptions,
  ): Promise<MatterTerminalReconciliationResult> {
    const items = new Map<string, MatterTerminalReconciliationItem>();
    const seen = new Set<string>();
    const evidenceCache = new Map<string, MatterTerminalEvidenceResult>();
    const batchSize = terminalBatchSize(options.batchSize);
    let cursor = options.after ?? null;
    const startedAfter = cursor;
    let pageCount = 0;

    const finish = (complete: boolean, nextCursor: MatterPageCursor | null, error?: string) => ({
      items: [...items.values()], complete, fullCoverage: complete && startedAfter === null,
      scannedCount: seen.size, pageCount, startedAfter, nextCursor, ...(error ? { error } : {}),
    });

    while (true) {
      const pageStart = cursor;
      let page;
      try {
        page = await this.repo.waitingPartnerPage(pageStart ?? undefined, batchSize);
      } catch (err) {
        return finish(false, pageStart, `分页读取失败：${errorMessage(err)}`);
      }
      pageCount++;
      for (const matter of page.rows) {
        try {
          const item = await this.reconcileMatter(matter, options.reader, evidenceCache);
          items.set(matter.id, item);
          seen.add(matter.id);
        } catch (err) {
          // Why: 当前页可能只处理了一半，游标退回页首；续扫重读并按 id 去重，避免漏掉页内后续事项。
          return finish(false, pageStart, errorMessage(err));
        }
      }
      cursor = page.nextCursor;
      if (!page.hasMore) return finish(true, cursor);
      if (!cursor || page.rows.length === 0) return finish(false, pageStart, '分页游标未前进，停止扫描以防漏页');
    }
  }

  private async reconcileMatter(
    matter: Matter,
    reader: MatterTerminalEvidenceReader | undefined,
    cache: Map<string, MatterTerminalEvidenceResult>,
  ): Promise<MatterTerminalReconciliationItem> {
    const target = matter.mergeTarget;
    if (!target) return { matter, status: 'unbound', reason: '未绑定 merge_target，需人工核验原始交付关联' };
    if (!reader) return { matter, status: 'unknown', reason: '未配置 GitHub 只读取证' };
    const identity = { host: target.host, repository: target.repository, number: target.number };
    const key = `${identity.host}/${identity.repository.toLowerCase()}/${identity.number}`;
    let result = cache.get(key);
    if (!result) {
      result = await reader.read(identity);
      cache.set(key, result);
    }
    if (result.status === 'unknown') return { matter, status: 'unknown', reason: result.reason };
    return classifyTerminalEvidence(matter, target, result.evidence);
  }
}

function classifyTerminalEvidence(
  matter: Matter,
  target: MatterMergeTarget,
  evidence: MatterTerminalEvidence,
): MatterTerminalReconciliationItem {
  const identity = parseGitHubPrUrl(evidence.url);
  const identityMatches = evidence.host === target.host
    && evidence.repository.toLowerCase() === target.repository.toLowerCase()
    && evidence.number === target.number
    && identity
    && `${identity.owner}/${identity.repo}` === target.repository.toLowerCase()
    && identity.prNumber === target.number;
  if (!identityMatches) return { matter, status: 'unknown', reason: 'GitHub 返回的 PR 身份与 merge_target 不一致' };
  if (evidence.state === 'MERGED') {
    if (!evidence.mergedAt || !evidence.mergeCommit) {
      return { matter, status: 'unknown', reason: 'MERGED 终态证据不完整（mergedAt/mergeCommit 缺失）' };
    }
    return { matter, status: 'merged', evidence };
  }
  if (evidence.state === 'OPEN') return { matter, status: 'open', evidence };
  if (evidence.state === 'CLOSED') return { matter, status: 'closed_unmerged', evidence };
  return { matter, status: 'unknown', reason: `未知 PR state=${evidence.state}` };
}
