import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, existsSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Logger } from "@usecases/ports/logger";
import type {
  ActionRecord,
  ActionKind,
  SettleVerdict,
  StartActionInput,
  SweepReport,
} from "@entities/execution/action-record";
import type { ActionLedger } from "@usecases/ports/action-ledger";
import { readProcessStart, killProcessGroup } from "../process-identity";

/**
 * 本机动作台账 sqlite 实现。
 *
 * 存储：`<dataDir>/execution-machines/<deviceId>/actions.db`（WAL）。
 * 每机一库——「执行机本地的动作真相」语义：/5 远程机各自持有台账，
 * 中枢只经机器接口查询；工具执行热路径与主库隔离。
 *
 * 纪元（boot epoch）：meta.boot_seq 单调递增（单语句原子自增），每次开机 +1；
 * 行携带铸造时的 boot_seq，清扫裁决「旧纪元 running 行」。单调计数器规避时钟回拨。
 *
 * 修剪：succeeded/failed/interrupted 终态行保留 retentionDays 天 / maxRows 封顶
 * （开机修剪，best-effort）；unknown 留 30 天检查宽限窗后修剪；running 行永不修剪。
 */
export interface SqliteActionLedgerOptions {
  /** 台账行归属设备（必填——统一注册制下无隐式默认机；connector 生产路径恒显式传入） */
  deviceId: string;
  retentionDays?: number;
  maxRows?: number;
  logger?: Logger;
}

interface ActionRow {
  action_id: string;
  device_id: string;
  online_session_id: string | null;
  invoke_id: string | null;
  conversation_id: string | null;
  tool_call_id: string | null;
  source: string;
  kind: string;
  target: string | null;
  content_hash: string | null;
  content_bytes: number | null;
  status: string;
  error: string | null;
  result_summary: string | null;
  boot_epoch: number;
  pid: number | null;
  process_started_at: string | null;
  started_at: string;
  settled_at: string | null;
}

const HASH_VERIFIABLE_KINDS = new Set<ActionKind>(["file.write", "file.append", "workspace.write"]);
const INTERRUPTIBLE_KINDS = new Set<ActionKind>(["file.truncate", "file.rename", "file.remove", "file.mkdir", "file.stageAttachment", "workspace.delete"]);
/** unknown（转检查）行的保留窗：比常规终态长，检查语义的宽限期 */
const UNKNOWN_RETENTION_DAYS = 30;

export class SqliteActionLedger implements ActionLedger {
  private readonly db: Database.Database;
  private readonly deviceId: string;
  private readonly retentionDays: number;
  private readonly maxRows: number;
  private readonly logger?: Logger;
  /** 当前进程纪元（meta.boot_seq 当前值） */
  readonly bootEpoch: number;
  private mintSeq = 0;

  constructor(readonly file: string, options: SqliteActionLedgerOptions) {
    this.deviceId = options.deviceId;
    this.retentionDays = options.retentionDays ?? 14;
    this.maxRows = options.maxRows ?? 100_000;
    this.logger = options.logger;
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.initTables();
    this.bootEpoch = this.bumpBootEpoch();
  }

  /** 开机接线：清扫旧纪元 running 行 + 修剪终态行。组合根 await 它，
   * 保证恢复链读台账前机器真相已裁决。失败自吞（non-fatal）。 */
  async open(): Promise<SweepReport> {
    return this.sweepStaleBoot();
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS execution_actions (
        action_id     TEXT PRIMARY KEY,
        device_id     TEXT NOT NULL,
        online_session_id TEXT,
        invoke_id     TEXT,
        conversation_id TEXT,
        tool_call_id  TEXT,
        source        TEXT NOT NULL,
        kind          TEXT NOT NULL,
        target        TEXT,
        content_hash  TEXT,
        content_bytes INTEGER,
        status        TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','interrupted','unknown')),
        error         TEXT,
        result_summary TEXT,
        boot_epoch    INTEGER NOT NULL,
        pid           INTEGER,
        process_started_at TEXT,
        started_at    TEXT NOT NULL,
        settled_at    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_actions_invoke ON execution_actions(invoke_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_actions_status ON execution_actions(status);
      CREATE TABLE IF NOT EXISTS action_ledger_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const columns = this.db.prepare("PRAGMA table_info(execution_actions)").all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === "process_started_at")) {
      this.db.exec("ALTER TABLE execution_actions ADD COLUMN process_started_at TEXT");
    }
  }

  private bumpBootEpoch(): number {
    // MINOR-6：先建基线再单语句原子自增（RETURNING），多进程并发开机也铸出互异纪元
    this.db.prepare("INSERT OR IGNORE INTO action_ledger_meta (key, value) VALUES ('boot_seq', '0')").run();
    const row = this.db.prepare(
      "UPDATE action_ledger_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'boot_seq' "
      + "RETURNING value",
    ).get() as { value: string };
    const next = Number(row.value);
    const prevPid = this.db.prepare("SELECT value FROM action_ledger_meta WHERE key = 'boot_pid'").get() as { value: string } | undefined;
    if (prevPid) {
      const pid = Number(prevPid.value);
      // MINOR-6 软守卫：上一纪元进程若仍存活，共享同一台账库的多进程会互相清扫对方 running 行
      // ——部署假设「每 data 目录单进程」，违反时告警不阻断
      if (Number.isInteger(pid) && pid !== process.pid) {
      try { process.kill(pid, 0); this.logger?.warn("action ledger shared by multiple live processes (single-process-per-data-dir assumption violated)", { previousBootPid: pid }); } catch { /* 已退出：正常换代 */ }
      }
    }
    this.db.prepare("INSERT OR REPLACE INTO action_ledger_meta (key, value) VALUES ('boot_pid', ?)").run(String(process.pid));
    return next;
  }

  async start(input: StartActionInput): Promise<{ record: ActionRecord; deduped: boolean }> {
    const actionId = input.actionId;
    const dedup = this.settleStaleExistingRow(actionId);
    if (dedup) return dedup;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO execution_actions (
        action_id, device_id, online_session_id, invoke_id, conversation_id, tool_call_id,
        source, kind, target, content_hash, content_bytes, status, error, result_summary,
        boot_epoch, pid, process_started_at, started_at, settled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, ?, ?, ?, ?, NULL)
      ON CONFLICT(action_id) DO UPDATE SET
        invoke_id = excluded.invoke_id,
        conversation_id = excluded.conversation_id,
        tool_call_id = excluded.tool_call_id,
        target = excluded.target,
        content_hash = excluded.content_hash,
        content_bytes = excluded.content_bytes,
        boot_epoch = excluded.boot_epoch,
        pid = excluded.pid,
        process_started_at = excluded.process_started_at,
        started_at = excluded.started_at,
        status = 'running',
        error = NULL,
        result_summary = NULL,
        settled_at = NULL
    `).run(
      actionId, input.deviceId ?? this.deviceId, input.onlineSessionId ?? null,
      input.invokeId ?? null, input.conversationId ?? null, input.toolCallId ?? null,
      input.source, input.kind, truncate(input.target), input.contentHash ?? null,
      input.contentBytes ?? null, this.bootEpoch,
      input.pid === undefined ? process.pid ?? null : input.pid,
      input.processStartedAt ?? null, now,
    );
    const row = this.db.prepare("SELECT * FROM execution_actions WHERE action_id = ?").get(actionId) as ActionRow;
    return { record: rowToRecord(row), deduped: false };
  }

  /** 同 actionId 已有行的去重预处理：仅 succeeded 去重（已完成确定性结果）；
   *  failed/interrupted/unknown 不是「已完成」——重开新一轮，重做合法。
   *  MINOR-1：不再内联清扫旧纪元 running 行（open() 已覆盖；内联裁决会被随后的 upsert
   *  覆写，只在多进程共享库时可达且有書）——残留行留给下次开机清扫。 */
  private settleStaleExistingRow(actionId: string): { record: ActionRecord; deduped: boolean } | null {
    const existing = this.db.prepare("SELECT * FROM execution_actions WHERE action_id = ?").get(actionId) as ActionRow | undefined;
    if (!existing) return null;
    if (existing.status === "succeeded") {
      return { record: rowToRecord(existing), deduped: true };
    }
    return null;
  }

  async recordProcessGroup(actionId: string, identity: { pgid: number; processStartedAt: string | null }): Promise<void> {
    this.db.prepare(`
      UPDATE execution_actions SET pid = ?, process_started_at = ?
      WHERE action_id = ? AND status = 'running' AND boot_epoch = ?
    `).run(identity.pgid, identity.processStartedAt, actionId, this.bootEpoch);
  }

  async settle(actionId: string, verdict: SettleVerdict, settledAt?: string): Promise<void> {
    this.db.prepare(`
      UPDATE execution_actions
      SET status = ?, error = ?, result_summary = ?, settled_at = ?
      WHERE action_id = ? AND status = 'running'
    `).run(
      verdict.status,
      "error" in verdict && verdict.error !== undefined ? truncate(verdict.error, 2000) : null,
      verdict.resultSummary !== undefined ? JSON.stringify(verdict.resultSummary) : null,
      settledAt ?? new Date().toISOString(),
      actionId,
    );
  }

  async getByActionId(actionId: string): Promise<ActionRecord | null> {
    const row = this.db.prepare("SELECT * FROM execution_actions WHERE action_id = ?").get(actionId) as ActionRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  async listByInvoke(invokeId: string, limit = 200): Promise<ActionRecord[]> {
    const rows = this.db.prepare("SELECT * FROM execution_actions WHERE invoke_id = ? ORDER BY started_at ASC, action_id ASC LIMIT ?").all(invokeId, limit) as ActionRow[];
    return rows.map(rowToRecord);
  }

  async sweepStaleBoot(): Promise<SweepReport> {
    const report: SweepReport = { upgradedToSucceeded: 0, markedInterrupted: 0, markedUnknown: 0, pruned: 0 };
    try {
      const stale = this.db.prepare("SELECT * FROM execution_actions WHERE status = 'running' AND boot_epoch < ?").all(this.bootEpoch) as ActionRow[];
      for (const row of stale) {
        const delta = this.applySweepVerdict(row);
        report.upgradedToSucceeded += delta.upgradedToSucceeded;
        report.markedInterrupted += delta.markedInterrupted;
        report.markedUnknown += delta.markedUnknown;
      }
      report.pruned = this.pruneTerminalRows();
      if (stale.length > 0 || report.pruned > 0) {
        this.logger?.info("action ledger boot sweep", {
          file: this.file, stale: stale.length,
          upgraded: report.upgradedToSucceeded, interrupted: report.markedInterrupted,
          unknown: report.markedUnknown, pruned: report.pruned,
        });
      }
    } catch (err) {
      // 台账清扫失败不阻断启动（non-fatal 纪律）——残留 running 行保留，下次开机再扫
      this.logger?.warn("action ledger boot sweep failed (non-fatal)", { error: err instanceof Error ? err.message : String(err) });
    }
    return report;
  }

  /** 单行清扫裁决（文件写 hash 核对；exec → unknown；幂等类 → interrupted）。
   *  dspro minor：UPDATE 带 status='running' 守卫——清扫与落定在多进程下交错时不覆写已裁决行。 */
  private applySweepVerdict(row: ActionRow): { upgradedToSucceeded: number; markedInterrupted: number; markedUnknown: number } {
    const kind = row.kind as ActionKind;
    const now = new Date().toISOString();
    const settle = (status: string, error: string | null, summary: Record<string, unknown> | null) => {
      this.db.prepare("UPDATE execution_actions SET status = ?, error = ?, result_summary = ?, settled_at = ? WHERE action_id = ? AND status = 'running'")
        .run(status, error, summary ? JSON.stringify(summary) : null, now, row.action_id);
    };
    if (HASH_VERIFIABLE_KINDS.has(kind) && row.target && row.content_hash) {
      const verdict = this.verifyHashOnDisk(row.target, row.content_hash, row.content_bytes, kind);
      if (verdict.matched) {
        settle("succeeded", null, { receiptRecovered: true, ...verdict.detail });
        return { upgradedToSucceeded: 1, markedInterrupted: 0, markedUnknown: 0 };
      }
      // dspro minor：append 尾不匹配不能证明「没追加上」（可能已追加且后续又有写入）——
      // 重做会重复追加，必须转检查（unknown）；全量写不匹配=确认未完成，重做幂等（interrupted）。
      if (kind === "file.append") {
        settle("unknown", "append tail hash mismatch; re-appending would duplicate — inspect before redo", { receiptRecovered: false });
        return { upgradedToSucceeded: 0, markedInterrupted: 0, markedUnknown: 1 };
      }
      settle("interrupted", "crash before completion; hash mismatch", { receiptRecovered: false });
      return { upgradedToSucceeded: 0, markedInterrupted: 1, markedUnknown: 0 };
    }
    if (kind === "shell.exec") {
      // 进程组回收只解决「还在不在跑」，不能把不可验证的副作用改写成确定结局。
      const recovery = this.recoverStaleProcessGroup(row);
      settle(
        "unknown",
        `interrupted by crash; side effects unverifiable; process group recovery=${recovery.status}`,
        { receiptRecovered: false, processGroupRecovery: recovery },
      );
      return { upgradedToSucceeded: 0, markedInterrupted: 0, markedUnknown: 1 };
    }
    if (INTERRUPTIBLE_KINDS.has(kind)) {
      settle("interrupted", "interrupted by crash; idempotent redo safe", null);
      return { upgradedToSucceeded: 0, markedInterrupted: 1, markedUnknown: 0 };
    }
    settle("unknown", "unrecognized kind after crash", null);
    return { upgradedToSucceeded: 0, markedInterrupted: 0, markedUnknown: 1 };
  }

  private recoverStaleProcessGroup(row: ActionRow): Record<string, unknown> {
    const pgid = row.pid;
    if (!Number.isInteger(pgid) || pgid === null || pgid <= 1) {
      return { status: "missing_pgid", pgid: null };
    }
    if (!row.process_started_at) return { status: "missing_start_time", pgid };
    // 自指防护（两平台共用）：台账里记录的 pid 若等于回收器自身——identity 校验防
    // 复用误杀，自指防把回收器自己列为击杀目标，两者缺一不可
    if (pgid === process.pid) return { status: "identity_mismatch", pgid };
    const observedStartedAt = readProcessStart(pgid);
    if (!observedStartedAt) return { status: "leader_not_found", pgid };
    if (observedStartedAt !== row.process_started_at) {
      return { status: "identity_mismatch", pgid, expectedProcessStartedAt: row.process_started_at, observedStartedAt };
    }
    // 平台差异收口在 killProcessGroup（POSIX 组杀 / win32 taskkill /F /T）——
    // 旧 win32 unsupported_platform 分支随平台化 readProcessStart 退役
    const kill = killProcessGroup(pgid);
    if (kill.status === "signaled") return { status: "signaled", pgid, processStartedAt: observedStartedAt };
    if (kill.status === "process_not_found") return { status: "process_not_found", pgid };
    return { status: "signal_failed", pgid, error: kill.error };
  }

  /**
   * 磁盘 hash 核对：file.write → 全文件 sha256 == content_hash；
   * file.append → 文件尾部 content_bytes 字节 sha256 == content_hash。
   */
  private verifyHashOnDisk(target: string, contentHash: string, contentBytes: number | null, kind: ActionKind): { matched: boolean; detail?: Record<string, unknown> } {
    try {
      const real = this.resolveExisting(target);
      if (!real || !statSync(real).isFile()) return { matched: false };
      if (kind === "file.append" && contentBytes !== null) {
        const buf = readFileSync(real);
        if (buf.length < contentBytes) return { matched: false };
        const tail = buf.subarray(buf.length - contentBytes);
        return { matched: sha256(tail) === contentHash, detail: { verified: "append-tail" } };
      }
      return { matched: sha256(readFileSync(real)) === contentHash, detail: { verified: "full-file" } };
    } catch {
      return { matched: false };
    }
  }

  /** 跟随 symlink 后返回存在的最终路径；不存在返回 null。 */
  private resolveExisting(target: string): string | null {
    try {
      return realpathSync(target);
    } catch {
      return existsSync(target) ? target : null;
    }
  }

  private pruneTerminalRows(): number {
    const cutoff = new Date(Date.now() - this.retentionDays * 86_400_000).toISOString();
    // MINOR-4：interrupted 与终态同窗修剪（常规 abort 也会产生，不修则无界增长）；
    // unknown 留 30 天检查窗（转检查语义），超期仍未处置则随历史退场
    const unknownCutoff = new Date(Date.now() - UNKNOWN_RETENTION_DAYS * 86_400_000).toISOString();
    const byAge = this.db.prepare(`
      DELETE FROM execution_actions WHERE (
        (status IN ('succeeded','failed','interrupted') AND settled_at IS NOT NULL AND settled_at < ?)
        OR (status = 'unknown' AND settled_at IS NOT NULL AND settled_at < ?)
      )
    `).run(cutoff, unknownCutoff).changes;
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM execution_actions WHERE status IN ('succeeded','failed','interrupted')").get() as { n: number }).n;
    let byCap = 0;
    if (count > this.maxRows) {
      byCap = this.db.prepare(`
        DELETE FROM execution_actions WHERE action_id IN (
          SELECT action_id FROM execution_actions WHERE status IN ('succeeded','failed','interrupted')
          ORDER BY settled_at ASC LIMIT ?
        )
      `).run(count - this.maxRows).changes;
    }
    return byAge + byCap;
  }

  close(): void {
    this.db.close();
  }
}

function rowToRecord(row: ActionRow): ActionRecord {
  return {
    actionId: row.action_id,
    deviceId: row.device_id,
    onlineSessionId: row.online_session_id,
    invokeId: row.invoke_id,
    conversationId: row.conversation_id,
    toolCallId: row.tool_call_id,
    source: row.source as ActionRecord["source"],
    kind: row.kind as ActionKind,
    target: row.target,
    contentHash: row.content_hash,
    contentBytes: row.content_bytes,
    status: row.status as ActionRecord["status"],
    error: row.error,
    resultSummary: row.result_summary,
    bootEpoch: row.boot_epoch,
    pid: row.pid,
    processStartedAt: row.process_started_at,
    startedAt: row.started_at,
    settledAt: row.settled_at,
  };
}

function truncate(value: string | undefined | null, max = 512): string | null {
  if (value === undefined || value === null) return null;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function sha256(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 测试/清理辅助：删除临时文件失败残留（best-effort）。 */
export function cleanupTempQuietly(tmpPath: string): void {
  try { rmSync(tmpPath, { force: true }); } catch { /* best-effort */ }
}
