import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { RsiSnapshot } from "./types";

const NINETY_DAYS_MS = 90 * 24 * 3600 * 1000;

/**
 * 独立 JSONL 快照仓库：`<dataDir>/rsi/snapshots-YYYY-MM.jsonl`（按月 append-only）
 * + `latest.json`（tmp + rename 原子覆盖）。不触碰 `health_snapshots` 表，不建 SQLite 表。
 */
export class RsiSnapshotStore {
  private writeChain: Promise<void> = Promise.resolve();
  private tmpSeq = 0;

  constructor(private readonly dir: string) {}

  get directory(): string {
    return this.dir;
  }

  private latestPath(): string {
    return path.join(this.dir, "latest.json");
  }

  private monthlyPath(monthKey: string): string {
    return path.join(this.dir, `snapshots-${monthKey}.jsonl`);
  }

  private monthKeyOf(iso: string): string {
    return iso.slice(0, 7);
  }

  /** 初始化目录并清理 mtime 超过 90 天的月文件 */
  async initAndCleanup(nowMs = Date.now()): Promise<number> {
    await fs.mkdir(this.dir, { recursive: true });
    const entries = await fs.readdir(this.dir);
    let removed = 0;
    for (const name of entries) {
      if (!/^snapshots-\d{4}-\d{2}\.jsonl$/.test(name)) continue;
      const full = path.join(this.dir, name);
      try {
        const st = await fs.stat(full);
        if (nowMs - st.mtimeMs > NINETY_DAYS_MS) {
          await fs.unlink(full);
          removed++;
        }
      } catch {
        // 并发删除忽略
      }
    }
    return removed;
  }

  async readLatest(): Promise<RsiSnapshot | null> {
    try {
      const raw = await fs.readFile(this.latestPath(), "utf8");
      const parsed = JSON.parse(raw) as RsiSnapshot;
      if (!parsed || parsed.version !== 1 || !parsed.metrics) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** 串行写锁：单行 append + latest.json 原子 rename */
  async writeSnapshot(snapshot: RsiSnapshot): Promise<void> {
    const run = this.writeChain.then(async () => {
      await fs.mkdir(this.dir, { recursive: true });
      const monthFile = this.monthlyPath(this.monthKeyOf(snapshot.collectedAt));
      await fs.appendFile(monthFile, JSON.stringify(snapshot) + "\n", "utf8");
      const tmp = path.join(this.dir, `latest.json.tmp-${process.pid}-${++this.tmpSeq}`);
      await fs.writeFile(tmp, JSON.stringify(snapshot), "utf8");
      await fs.rename(tmp, this.latestPath());
    });
    this.writeChain = run.catch(() => undefined);
    await run;
  }

  /** 读取覆盖 [fromMs, toMs] 月份的全部快照（按 collectedAt 升序，跳过坏行） */
  async readSnapshotsBetween(fromMs: number, toMs: number): Promise<RsiSnapshot[]> {
    const months = new Set<string>();
    const cursor = new Date(Date.UTC(
      new Date(fromMs).getUTCFullYear(),
      new Date(fromMs).getUTCMonth(),
      1,
    ));
    const endMonth = new Date(Date.UTC(
      new Date(toMs).getUTCFullYear(),
      new Date(toMs).getUTCMonth(),
      1,
    ));
    while (cursor.getTime() <= endMonth.getTime()) {
      const y = cursor.getUTCFullYear();
      const m = String(cursor.getUTCMonth() + 1).padStart(2, "0");
      months.add(`${y}-${m}`);
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }

    const out: RsiSnapshot[] = [];
    for (const m of [...months].sort()) {
      const rows = await this.readMonthlyFile(this.monthlyPath(m));
      for (const snap of rows) {
        const t = Date.parse(snap.collectedAt);
        if (!Number.isNaN(t) && t >= fromMs && t <= toMs) out.push(snap);
      }
    }
    return out.sort((a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt));
  }

  private async readMonthlyFile(filePath: string): Promise<RsiSnapshot[]> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      return [];
    }
    const out: RsiSnapshot[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as RsiSnapshot;
        if (parsed && parsed.version === 1 && typeof parsed.collectedAt === "string") {
          out.push(parsed);
        }
      } catch {
        // 跳过截断半行
      }
    }
    return out;
  }

  /** 查找 ≤ cutoffMs 的最近一份成功快照（用于 ≥7 天前基线对比） */
  async findSnapshotAtOrBefore(cutoffMs: number): Promise<RsiSnapshot | null> {
    // 往前多扫 60 天兜底长假空窗；月文件很少（最多 3 个）
    const snapshots = await this.readSnapshotsBetween(cutoffMs - 60 * 24 * 3600 * 1000, cutoffMs);
    return snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
  }
}
