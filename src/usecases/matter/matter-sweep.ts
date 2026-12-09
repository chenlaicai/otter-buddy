import type { MatterLevel, MatterState } from '@entities/matter/matter';
import type { MatterRepository } from './matter-repository';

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

/** 扫描结果汇总 */
export interface MatterSweepResult {
  stalled: MatterSweepStall[];
  /** 无载体 OPEN（登记载体闸的漏网/存量祖父债——要求 owner/搭档当场三选一处置，语义强于「提醒」） */
  carrierlessOpen: MatterSweepStall[];
  /** 停滞/无载体节截断标记——命中 limit 时置真（repo 多取一条探测溢出），输出提示不静默漏件 */
  truncated: { stalled: boolean; carrierlessOpen: boolean };
  /** 超阈 yield 条目（候选漏登记——调用方按 originMessageId 去重后决定补登记） */
  unregisteredYields: MatterSweepStalledRow[];
  scannedAt: string;
}

/** 24h 基准（跨日未收尾；阈值常量集中在此，便于后续调整） */
const STALL_THRESHOLD_HOURS = 24;

/** 单节清单上限（与 repo limit 默认值对齐——repo 多取一条做溢出探测） */
const SWEEP_LIMIT = 200;

export class MatterSweep {
  constructor(private readonly repo: MatterRepository) {}

  /**
   * 执行扫描：停滞 matter + 漏登记 yield 兜底。
   * @param now 当前时间（ISO，测试可注入）
   * @param yieldLookbackDays yield 兜底回看天数（默认 7 天——漏登记不会跨周仍高频提醒）
   */
  async execute(now: Date, yieldLookbackDays = 7): Promise<MatterSweepResult> {
    const nowIso = now.toISOString();
    const stallThreshold = new Date(now.getTime() - STALL_THRESHOLD_HOURS * 3_600_000).toISOString();
    const yieldSince = new Date(now.getTime() - yieldLookbackDays * 24 * 3_600_000).toISOString();

    // repo 多取一条做溢出探测——命中 limit 截断并置标记（输出提示，不静默漏件）
    const stalledRaw = await this.repo.stalledOpen(nowIso, stallThreshold);
    const carrierlessRaw = await this.repo.carrierlessOpen(nowIso, stallThreshold);
    const unregisteredYields = await this.repo.unregisteredYieldsToUser(yieldSince);

    const stalledTruncated = stalledRaw.length > SWEEP_LIMIT;
    const carrierlessTruncated = carrierlessRaw.length > SWEEP_LIMIT;
    const stalled = stalledTruncated ? stalledRaw.slice(0, SWEEP_LIMIT) : stalledRaw;
    const carrierlessOpen = carrierlessTruncated ? carrierlessRaw.slice(0, SWEEP_LIMIT) : carrierlessRaw;

    return {
      stalled,
      carrierlessOpen,
      truncated: { stalled: stalledTruncated, carrierlessOpen: carrierlessTruncated },
      unregisteredYields,
      scannedAt: nowIso,
    };
  }
}
