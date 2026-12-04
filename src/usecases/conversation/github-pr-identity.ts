/**
 * GitHub PR 链接身份解析（F20261203bizqr）。
 *
 * 身份唯一定义：https://github.com/<owner>/<repo>/pull/<正整数>
 * - host/owner/repo 忽略大小写（规范形式 owner/repo 小写）
 * - 允许至多一个尾斜杠、query/fragment（不参与身份、不回传）
 * - 拒绝：其余子路径（/files、/commits…）、显式端口（含 :443）、其他 host、
 *   用户信息、编码路径歧义（%xx）、点段注入、裸号、前导零/非正整数编号、
 *   NUL（U+0000）整串拒绝（见下）
 *
 * 刻意不用 new URL()：URL 解析会静默规范化点段（owner/../repo → repo）
 * 并剥离默认端口（:443 → 空串），两者都会让非法输入漏过身份规则——从原始串直接解析。
 *
 * NUL 拒绝：SQLite 的 LIKE/GLOB 对嵌入式 NUL 有「前缀误命中」怪癖（实测
 * 'canonical\0garbage' 命中 base 模式、'canonical?\0x' 反而不命中通配区）——
 * 读契约明确不收 NUL，SQL 层（findPrRegistrationCandidates）同步 INSTR 排除，
 * 防止结构坏值在排序/限量前挤占候选造成假空。
 */

export interface GitHubPrIdentity {
  /** 小写归一 */
  owner: string;
  /** 小写归一 */
  repo: string;
  prNumber: number;
}

export const PR_URL_INVALID_MESSAGE =
  "非法 GitHub PR 链接。身份定义：https://github.com/<owner>/<repo>/pull/<正整数>——" +
  "允许一个尾斜杠与 query/fragment；拒绝子路径/显式端口/其他 host/用户信息/编码路径/裸号/NUL。";

/**
 * JS String.prototype.trim() 的完整字符集（ECMAScript WhiteSpace + LineTerminator）——
 * 读时规范化的唯一规范：本解析器 trim 与 SQL 层 TRIM（findPrRegistrationCandidates）
 * 共用同一集合，两边表示一致由 github-pr-identity.test.ts 逐字符对照钉住。
 * 注意 ZWSP（U+200B）/ ZWJ（U+200D）等格式字符不可 trim，不在集合内。
 */
export const JS_TRIM_CHARS =
  "\t\n\v\f\r " +
  "\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A" +
  "\u2028\u2029\u202F\u205F\u3000\uFEFF";

/** GitHub owner/repo 字符集：ASCII 字母数字 + - _ .（空格与其他字符一律拒绝） */
const NAME_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** 从原始串拆 authority 与 path（不用 new URL——URL 解析会静默规范化点段并剥默认端口） */
function splitRawUrl(raw: string): { authority: string; path: string } | null {
  const m = /^https:\/\/([^/?#]*)(\/[^?#]*)?([?#][\s\S]*)?$/i.exec(raw.trim());
  if (!m) return null;
  return { authority: m[1]!, path: m[2] ?? "" };
}

/** path → 四段 [owner, repo, "pull", 编号]；至多剥一个尾斜杠 */
function parsePathSegments(path: string): [string, string, string, string] | null {
  let p = path;
  if (p.endsWith("/") && p.length > 1) p = p.slice(0, -1);
  const segments = p.split("/").slice(1); // 去前导空段
  if (segments.length !== 4) return null;
  return segments as [string, string, string, string];
}

/** 编码路径歧义（%xx）、点段注入、空段、非法字符一并拒绝 */
function isValidNameSegment(seg: string): boolean {
  return NAME_SEGMENT.test(seg) && !seg.includes("%") && seg !== "." && seg !== "..";
}

export function parseGitHubPrUrl(raw: string): GitHubPrIdentity | null {
  if (typeof raw !== "string") return null;
  // NUL 整串拒绝：SQLite LIKE/GLOB 对嵌入式 NUL 有前缀误命中怪癖，读契约不收
  if (raw.includes("\0")) return null;
  const parts = splitRawUrl(raw);
  // authority 必须恰好是 github.com——@（用户信息）与 :（显式端口）天然被排除
  if (!parts || parts.authority.toLowerCase() !== "github.com") return null;
  const segments = parsePathSegments(parts.path);
  if (!segments) return null;
  const [owner, repo, pull, num] = segments;
  // pull 字面量不在忽略大小写清单内（GitHub 路径段大小写敏感）
  if (pull !== "pull") return null;
  if (!isValidNameSegment(owner) || !isValidNameSegment(repo)) return null;
  if (!/^[1-9]\d*$/.test(num)) return null;
  const prNumber = Number(num);
  if (!Number.isSafeInteger(prNumber)) return null;
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase(), prNumber };
}

export function canonicalGitHubPrUrl(identity: GitHubPrIdentity): string {
  return `https://github.com/${identity.owner}/${identity.repo}/pull/${identity.prNumber}`;
}
