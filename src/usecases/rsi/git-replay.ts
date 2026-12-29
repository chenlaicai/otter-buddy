import { runCommand } from "./exec";

export interface NumstatEntry {
  oldPath: string;
  newPath: string;
  added: number;
  deleted: number;
  binary: boolean;
  isRename: boolean;
  isDeleted: boolean;
}

export interface ReplayCommit {
  sha: string;
  shortSha: string;
  parents: string[];
  ts: number;
  isoTime: string;
  subject: string;
  /** 在 -n 400 重放序列中的全局序号（0 为最老热身提交，向后递增） */
  seq: number;
  files: NumstatEntry[];
}

export interface GitRefs {
  head: string;
  originMain: string;
  headBehindOriginMain: number;
  headAheadOriginMain: number;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 9);
}

export async function getGitRefs(cwd: string): Promise<GitRefs> {
  const [headRes, originRes] = await Promise.all([
    runCommand("git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 30_000 }),
    runCommand("git", ["rev-parse", "--verify", "origin/main"], { cwd, timeoutMs: 30_000 }),
  ]);
  const head = headRes.stdout.trim();
  const originMain = originRes.stdout.trim();
  const [behindRes, aheadRes] = await Promise.all([
    runCommand("git", ["rev-list", "--count", `${head}..${originMain}`], { cwd, timeoutMs: 30_000 }),
    runCommand("git", ["rev-list", "--count", `${originMain}..${head}`], { cwd, timeoutMs: 30_000 }),
  ]);
  return {
    head,
    originMain,
    headBehindOriginMain: Number.parseInt(behindRes.stdout.trim(), 10) || 0,
    headAheadOriginMain: Number.parseInt(aheadRes.stdout.trim(), 10) || 0,
  };
}

export async function revListCount(cwd: string, fromSha: string, toRef: string): Promise<number | null> {
  try {
    const res = await runCommand("git", ["rev-list", "--count", `${fromSha}..${toRef}`], { cwd, timeoutMs: 30_000 });
    return Number.parseInt(res.stdout.trim(), 10) || 0;
  } catch {
    return null;
  }
}

export async function listTrackedFiles(cwd: string): Promise<string[]> {
  const res = await runCommand("git", ["ls-files", "-z"], { cwd, timeoutMs: 30_000 });
  return res.stdout.split("\0").filter(Boolean);
}

/** 当前 origin/main 树文件集合（用于判定 numstat 中非 rename 的删除行，避免与 --name-status 互斥冲突） */
export async function listRefTreeFiles(cwd: string, refName: string): Promise<Set<string>> {
  const res = await runCommand("git", ["ls-tree", "-r", "--name-only", "-z", refName], { cwd, timeoutMs: 30_000 });
  return new Set(res.stdout.split("\0").filter(Boolean));
}

/** 解析 git numstat 的 rename 路径（支持 `a/{x => y}/b` 与 `old => new`），失败保守按原路径 */
export function parseRenamePaths(rawPath: string): { oldPath: string; newPath: string; isRename: boolean } {
  const unquote = (s: string) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);
  const raw = unquote(rawPath);
  const brace = raw.match(/^(.*)\{([^{}]*) => ([^{}]*)\}(.*)$/);
  if (brace) {
    const oldPath = `${brace[1]}${brace[2]}${brace[4]}`.replace(/\/{2,}/g, "/");
    const newPath = `${brace[1]}${brace[3]}${brace[4]}`.replace(/\/{2,}/g, "/");
    return { oldPath, newPath, isRename: oldPath !== newPath };
  }
  const arrowIdx = raw.indexOf(" => ");
  if (arrowIdx !== -1) {
    return { oldPath: raw.slice(0, arrowIdx), newPath: raw.slice(arrowIdx + 4), isRename: true };
  }
  return { oldPath: raw, newPath: raw, isRename: false };
}

function buildNumstatEntry(line: string, tipTreeFiles: Set<string>): NumstatEntry | null {
  const parts = line.split("\t");
  if (parts.length < 3) return null;
  const isBinary = parts[0] === "-" || parts[1] === "-";
  const added = isBinary ? 0 : Number.parseInt(parts[0], 10);
  const deleted = isBinary ? 0 : Number.parseInt(parts[1], 10);
  if (Number.isNaN(added) || Number.isNaN(deleted)) return null;
  const p = parseRenamePaths(parts.slice(2).join("\t"));
  const isDeleted = !p.isRename && added === 0 && deleted > 0 && !tipTreeFiles.has(p.newPath);
  return {
    oldPath: p.oldPath,
    newPath: p.newPath,
    added,
    deleted,
    binary: isBinary,
    isRename: p.isRename,
    isDeleted,
  };
}

/** 解析 git log --numstat 输出为「由老到新」序列（git 默认输出新→老，反转后赋全局 seq） */
export function parseGitLogOutput(stdout: string, tipTreeFiles: Set<string>): ReplayCommit[] {
  const newestFirst: Array<Omit<ReplayCommit, "seq">> = [];
  let current: Omit<ReplayCommit, "seq"> | null = null;

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    if (/^[0-9a-f]{40}\t/.test(line)) {
      const parts = line.split("\t");
      current = {
        sha: parts[0],
        shortSha: shortSha(parts[0]),
        parents: (parts[1] ?? "").split(" ").filter(Boolean),
        isoTime: parts[2] ?? "",
        ts: Date.parse(parts[2] ?? ""),
        subject: parts.slice(3).join("\t"),
        files: [],
      };
      newestFirst.push(current);
      continue;
    }
    if (current && /^(?:\d+|-)\t(?:\d+|-)\t/.test(line)) {
      const entry = buildNumstatEntry(line, tipTreeFiles);
      if (entry) current.files.push(entry);
    }
  }

  const chronological = newestFirst.reverse();
  return chronological.map((c, i) => ({ ...c, seq: i }));
}

/** 单次子进程拉取 --numstat（Q4–Q7 共享内存重放，禁逐笔 git show） */
export async function loadGitReplay(cwd: string, refName = "origin/main", maxCount = 400): Promise<ReplayCommit[]> {
  const args = [
    "-c", "core.quotePath=false",
    "log",
    "--first-parent",
    "-M",
    "--diff-merges=first-parent",
    "-n", String(maxCount),
    "--numstat",
    `--format=%H%x09%P%x09%aI%x09%s`,
    refName,
  ];
  const res = await runCommand("git", args, { cwd, timeoutMs: 30_000 });
  const tipFiles = await listRefTreeFiles(cwd, refName);
  return parseGitLogOutput(res.stdout, tipFiles);
}

export function isBugFixSubject(subject: string): boolean {
  return /^\[[^\]]*\]\[[^\]]*\]\[BugFix\]/.test(subject) || subject.includes("修复");
}

export function isRevertSubject(subject: string): boolean {
  return /^Revert|^revert/i.test(subject) || subject.includes("回滚");
}
