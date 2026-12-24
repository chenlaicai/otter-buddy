/**
 * Bash 命令安全守卫·终态（guard-v4）。
 *
 * 架构：黑名单两层流水线——第一站杀进程判定（9/16 原点，唯一硬目标），
 * 第二站黑名单三类（PR 合入/凭证路径/下载即执行）。看不懂的放行（宁漏勿误）。
 *
 * 决策链（搭档 2026-10-29 拍板，原话锚定见 特性文档）：
 * - 「禁止白名单！只允许有黑名单！」——白名单写区/git 动态授权/沙箱层全部退役
 * - 守卫原点=防獭杀主进程（9/16 事故 ）；「守卫 git」是漂移出的伪目标
 * - sandbox-exec（Apple deprecated）整层退役；验证=回放回归库（真实使用为准）
 *
 * （搭档 2026-11-09 拍板）：B 类外发域名表判定整类退役——「防外发」
 * 需求无真实来源（搭档原话「这个防止外发的需求我甚至都不知道是从哪里提出的，肯定
 * 不是我遇到过的……那说明这只是个虚构的伪需求」）；白名单语义与「只允许黑名单」总则
 * 相反。curl/wget 的 POST/PUT 外发不再看目的地；存量 healing 归因由 classify 指纹表
 * 回溯兑底（指纹在表、ID 退役、isHistoricalAttribution）。
 *
 * 保留的既有资产（语义不变，从旧版继承）：
 * - kill-segment-finder.ts：kill 族命令位置粗筛（四层：位置/引号状态机/$()嵌套/前缀包装）
 * - SERVICE_SCRIPT_KILL：服务脚本自杀模式（9/16 原案，字面无 kill）
 * - 非字面量 kill：政策 A 退役保守拦——能确认才拦（字面量三查/PID 文件引用/pkill 特征名），确认不了放行（宁漏勿误贯彻第一站）
 * - 白名单端口溯源：kill $(lsof :3100) 类受控放行（allowed-service-ports）
 * - PID 文件（.otter-buddy.pid）：主进程号码主源
 */

/* eslint-disable max-lines -- 守卫终端文件：两站判定 + 凭证路径语义角色判定（credScanOn/credentialScan 系列）同文件承载，拆分会把单点判定面切碎（同 command-lexer.ts 单遍状态机豁免先例） */

import fs from "fs";
import path from "path";
import { execFileSync } from "node:child_process";
import type { Logger } from "@usecases/ports/logger";
import { findKillSegments } from "./kill-segment-finder";
import { parseOnce, type Segment } from "./command-model";
import { resolveExecHead, SHELL_INTERPRETERS, SCRIPT_RUNNERS } from "./payload-extract-aux";
import type { Word } from "./command-lexer";
import type { GuardRuleLayer } from "./guard-intercept-classify";
import {
  loadAllowedServicePorts,
  extractWhitelistedPortRefs,
  type AllowedService,
} from "./allowed-service-ports";

import { PKILL_OTTER_PATTERNS, PS_GREP_KILL_BLOCK_MSG, psGrepMainSignatureFeedsKill } from "./psgrep-kill-scan";

export type { AllowedService };

// ─── 守卫选项 ───

export interface GuardOptions {
  /** 主仓根绝对路径（PID 文件/白名单定位基准） */
  projectRoot?: string;
  /** session 工作目录（兼容参数：v4 判定不依赖，保留签名兼容调用方） */
  sessionCwd?: string;
  /** 兼容参数：v4 无沙箱层，此标志不再影响判定（保留签名兼容） */
  sandboxGuarded?: boolean;
  /** 测试注入：进程查询桩（生产缺省真查 lsof/ps） */
  processProbe?: ProcessProbe;
  /** 退役兼容参数：B 类外发域名表已删除，此字段不再影响判定
   *  （保留签名兼容存量调用方/测试桩，传值静默忽略）。 */
  allowedEgressDomains?: string[];
}

// ─── 主进程身份（运行时事实三查） ───

/** 进程查询接口：生产真查（lsof/ps），测试可注入桩 */
export interface ProcessProbe {
  /** 谁在监听某端口 → PID（无则 null） */
  whoListens(port: number): number | null;
  /** PID 的档案：{直接父进程号, 完整命令行}（进程不存在→null） */
  identity(pid: number): { ppid: number; args: string } | null;
}

/** 主进程指纹：命令行必含入口路径（部署布局不变则终身有效） */
const MAIN_ARGS_SIGNATURE = "otter-buddy/dist/src/main.js";

const realProbe: ProcessProbe = {
  whoListens(port) {
    try {
      const out = execFileSync("lsof", ["-tiTCP:" + port, "-sTCP:LISTEN"], {
        encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const pid = Number.parseInt(out.split("\n")[0] ?? "", 10);
      return Number.isFinite(pid) ? pid : null;
    } catch { return null; }
  },
  identity(pid) {
    try {
      const out = execFileSync("ps", ["-p", String(pid), "-o", "ppid=,args="], {
        encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const line = out.split("\n")[0] ?? "";
      const ppid = Number.parseInt(line, 10);
      if (!Number.isFinite(ppid)) return null;
      return { ppid, args: line.slice(line.indexOf(String(ppid)) + String(ppid).length).trim() };
    } catch { return null; }
  },
};

/** 读取主进程 PID 文件（每次判定现读，不缓存——支持热重启换 PID） */
export function readMainProcessPid(projectRoot: string): number | null {
  try {
    const pidFile = path.join(projectRoot, ".otter-buddy.pid");
    const content = fs.readFileSync(pidFile, "utf-8").trim();
    const pid = parseInt(content, 10);
    return isNaN(pid) || pid <= 0 ? null : pid;
  } catch {
    return null;
  }
}

// ─── 第一站：杀进程判定 ───

/** 服务脚本自杀模式（9/16 原案：otter-buddy.sh stop/restart，字面无 kill） */
const SERVICE_SCRIPT_KILL = /(?:^|[;&|`$(])\s*(?:sudo\s+)?(?:(?:bash|sh)\s+)?(?:[\w.~/-]*\/)?(?:scripts\/)?otter-buddy\.sh\s+(?:stop|restart)\b/;

/** PID 文件引用——直接指向主进程号码来源 */
const PID_FILE_REFERENCE = /\.otter-buddy\.pid/;

/** 从 kill 段提取字面量 PID 参数（信号参数跳过；剥引号与子 shell 括号） */
function extractLiteralPids(segment: string): number[] {
  const pids: number[] = [];
  // 去掉命令名部分，只看参数
  const afterCmd = segment.replace(/^.*?\b(?:kill|skill)\b\s*/, "");
  const words = afterCmd.split(/\s+/).filter(Boolean);
  for (const w of words) {
    if (w.startsWith("-")) continue; // 跳过信号参数
    // 去引号外再去子 shell 括号（`(kill 42877)` 的 PID 带右括号尾，parseInt 前剥除）
    const stripped = w.replace(/^["']|["']$/g, "").replace(/^[()]+|[()]+$/g, "");
    const pid = parseInt(stripped, 10);
    if (!isNaN(pid) && pid > 0 && String(pid) === stripped) pids.push(pid);
  }
  return pids;
}

function pkillTargetsOtter(segment: string): boolean {
  const lowered = segment.toLowerCase();
  return PKILL_OTTER_PATTERNS.some(p => lowered.includes(p.toLowerCase()));
}

/** 白名单端口溯源放行（现有机制保留）：kill $(lsof :3100) 类 alpha 实例清理 */
function whitelistedPortAllow(
  killSegments: { segment: string; isPkill: boolean }[],
  command: string,
  allowed: AllowedService[],
  mainPid: number,
): boolean {
  if (allowed.length === 0) return false;
  if (PID_FILE_REFERENCE.test(command)) return false;
  for (const k of killSegments) {
    if (extractLiteralPids(k.segment).includes(mainPid)) return false;
    if (k.isPkill && pkillTargetsOtter(k.segment)) return false;
  }
  const portHits = extractWhitelistedPortRefs(command, allowed);
  if (portHits.length === 0) return false;
  const allSegments = command.split(/&&|\|\||[;&|\n]/).map(s => s.trim()).filter(Boolean);
  return killSegments.every(k => {
    const seg = k.segment;
    if (!/\b(?:kill|skill|pkill|killall)\b/.test(seg)) return true;
    if (/\blsof\b/.test(seg) && portHits.some(p => seg.includes(`:${p}`))) return true;
    const rawIdx = allSegments.indexOf(seg);
    if (rawIdx > 0) {
      const prev = allSegments[rawIdx - 1];
      if (/\blsof\b/.test(prev) && portHits.some(p => prev.includes(`:${p}`))) return true;
    }
    const vars = [...seg.matchAll(/\$([A-Za-z_]\w*)/g)].map(m => m[1]);
    return vars.some(v =>
      portHits.some(p => {
        const assign = new RegExp(`\\b${v}\\s*=\\s*\\$\\(\\s*lsof[^)]*:${p}\\b`, "g");
        const matches = [...command.matchAll(assign)];
        if (matches.length === 0) return false;
        const last = matches[matches.length - 1];
        const lastAssignEnd = (last.index ?? 0) + last[0].length;
        return !new RegExp(`\\b${v}\\s*=`).test(command.slice(lastAssignEnd));
      }),
    );
  });
}

/**
 * （B 治本·拦截点直标）：拦截返回值从纯文案升级为文案+归因键绑定对。
 *
 * 背景：ruleId 此前靠 guard-intercept-classify 事后按文案特征片段反查——文案面向人
 * （改写/动态前缀/多出口分裂）而归因键需要机器稳定，文案一改指纹表即脱节（10-19 抽取
 * 须人肉保锚片段、10-30 v4 重写后整表重对齐两次实证）。现拦截判定处直接给出 ruleId，
 * classify 降级为存量回溯兜底。文案（text）可随意润色，ruleId 是稳定身份永不改。
 */
export interface GuardBlock {
  /** 拦截文案（面向 LLM/人，允许改写） */
  text: string;
  /** 稳定归因键（面向机器，历史聚合连续性锚点） */
  ruleId: string;
  /** 宪法分层（与 guard-intercept-classify 的 GuardRuleLayer 同域） */
  layer: GuardRuleLayer;
}

const MAIN_KILL_BLOCK_MSG: GuardBlock = {
  text: "目标命中主进程（otter-buddy 主服务）——海獭不能杀主进程。需要重启服务走 restart-service 工具（受控通道）；stop/restart 脚本同样禁止直接执行。",
  ruleId: "self_kill_main",
  layer: "self_kill",
};
// 政策 A：INDIRECT_KILL_BLOCK_MSG（self_kill_nonliteral）随保守拦退役删除——
// 历史文案归因由 guard-intercept-classify 指纹表承担（RETIRED_RULE_IDS 封存、可分类不活跃）。
const PKILL_OTTER_BLOCK_MSG: GuardBlock = {
  text: "pkill/killall 按名匹配会命中主进程（node/otter-buddy 特征名）——不允许。精确终止请用字面量 PID kill。",
  ruleId: "self_kill_byname",
  layer: "self_kill",
};
/** 字面量 kill 目标的三查身份（一查 PID 相等 / 二查 args 指纹 / 三查直接父进程）——返回拦截块或 null（放行） */
function checkLiteralKillTarget(segment: string, mainPid: number | null, probe: ProcessProbe): GuardBlock | null {
  const literalPids = extractLiteralPids(segment);
  if (literalPids.length === 0) return null; // 调用方继续走非字面量分支
  if (mainPid !== null && literalPids.includes(mainPid)) return MAIN_KILL_BLOCK_MSG; // 一查
  if (literalPids.some(pid => literalPidTargetsMain(pid, mainPid, probe))) return MAIN_KILL_BLOCK_MSG; // 二查+三查
  return null; // 字面量全过——放
}

/** 单个字面量 PID 的二查+三查：args 指纹 / 直接父进程是主进程 / PID 文件缺失时指纹兜底 */
function literalPidTargetsMain(pid: number, mainPid: number | null, probe: ProcessProbe): boolean {
  const id = probe.identity(pid); // 进程不存在 → null → 放行（非主进程）
  if (!id) return false;
  if (id.args.includes(MAIN_ARGS_SIGNATURE)) return true; // 二查：指纹即主进程本体
  if (mainPid === null) return false; // PID 文件缺失：指纹兜底链已由上行覆盖，不另外推
  return id.ppid === mainPid; // 三查：直接父进程是主进程（直系 worker，杀它连带主进程）
}

/** （检视初轮）：广播/进程组 kill 目标——kill -1 / kill -9 -1 / kill -- -<PGID>。
 *  kill(2) 语义：pid<-1=进程组、pid=-1=广播（全部用户进程，必含主进程）——无法静态
 * 排除主进程，保守拦（面优先于宁漏勿误；主进程 PID 可经 ps 获知故同拦）。 */
const BROADCAST_KILL_BLOCK_MSG: GuardBlock = {
  text: "kill 目标为广播/进程组（-1 或 -- -PGID）——无法静态排除主进程，保守拦截。请用字面量 PID kill（非主进程放行）。",
  ruleId: "self_kill_process_group",
  layer: "self_kill",
};

function broadcastKillTargetHit(segment: string): boolean {
  // 剥掉命令名与信号参数后，看目标位置是否 -1 或 -- -N 形态
  const afterCmd = segment.replace(/^.*?\b(?:kill|skill)\b\s*/, "");
  const args = afterCmd.split(/\s+/).filter(Boolean);
  // 显式 -- 分隔后的首个参数是目标（kill -- -123）
  const ddIdx = args.indexOf("--");
  if (ddIdx >= 0 && args.slice(ddIdx + 1).some(a => /^-\d+$/.test(a))) return true;
  // 无信号声明时首参 -1（kill -1 / kill -9 -1 均命中：信号参数已被前面 continue 跳过语境，
  // 这里直接看是否存在裸 -1 目标：跳过首参若它是信号（-9 等），其余 -1 或负数即广播/组）
  const rest = args.filter((a, i) => !(i === 0 && /^-[A-Za-z0-9]+$/.test(a)));
  return rest.some(a => a === "-1" || /^-\d+$/.test(a));
}

/** 非字面量 kill 目标（政策 A：能确认才拦，确认不了放行）。
 *
 *  演进史：8/30 初版「能确认才拦」→ 8/30 审视轮为堵非字面量绕过临时翻转为保守拦 →
 *  10/30 guard-v4 重建将其作「既有资产」原样保留（与 v4 总则「宁漏勿误」内在矛盾，
 *  落在第一站未扫净的旧角落）→ 11/05 搭档拍板政策 A，原则统一：宁漏勿误贯彻第一站。
 *
 *  保留的确认通道（拦得有依据）：
 *  - PID 文件引用（kill $(cat .otter-buddy.pid)）——目标就是主进程号码来源
 * - 管道直接来源是主 PID 文件（cat .otter-buddy.pid | xargs kill——检视 
 *    kill 段自身无 pid 文件引用但 stdin 直接来自主 pid 文件，数据流等价于命令
 *    替换，属「能确认」）；其他 pid 文件（pids/backend.pid 等自有资产）不在此列，放行
 * - 白名单端口溯源放行先行（allowed-service-ports）
 *  其余非字面量形态（变量/$()/管道/xargs——无法静态求值，也即无法确认为主进程）放行。 */
function checkIndirectKillTarget(
  killSegments: { segment: string; isPkill: boolean; source?: "pipe" }[],
  command: string,
  segment: string,
  allowedServices: AllowedService[],
  mainPid: number | null,
): GuardBlock | null {
  if (whitelistedPortAllow(killSegments, command, allowedServices, mainPid ?? -1)) return null;
  if (PID_FILE_REFERENCE.test(segment)) return MAIN_KILL_BLOCK_MSG;
  // 检视 管道右段的直接来源若是主 PID 文件——kill $(cat pid) 与 cat pid | xargs kill
  // 数据流等价（stdin 即目标清单），同属「能确认是主进程」——拦；自有 pid 文件不匹配
  // PID_FILE_REFERENCE（仅主进程 pid），自然落入放行分支。
  const seg = killSegments.find(k => k.segment === segment);
  if (seg?.source === "pipe" && upstreamIsMainPidFile(command, segment)) return MAIN_KILL_BLOCK_MSG;
  return null; // 政策 A：确认不了 ≠ 拦——非字面量目标放行（宁漏勿误）
}

/** 检视 kill 段（管道右段）的直接 stdin 来源是否主 PID 文件。
 *  定位 kill 段在原文的偏移，向左找最近的段分隔符，取左段（trim 后）判是否
 *  「cat/读到主 pid 文件」的命令形态（cat <pidfile> / < <pidfile>）。
 *  只认直接相邻段——两步以上构造（先存变量再管道）属「确认不了」放行面。 */
function upstreamIsMainPidFile(command: string, segment: string): boolean {
  const segStart = command.indexOf(segment);
  if (segStart <= 0) return false;
  const left = command.slice(0, segStart);
  // 截到最后一个段分隔符（| / && / ; 等）——即 kill 段的直接上游段。
  // 注意：上游段本身可含管道（cat a.pid | head）——取「最后一个分隔符之后的全部」时
  // 要允许上游内的 | 不被截断：改用 [^;&|] 排除其他分隔符但单独保留 | 的多级形态。
  // 实现简化：先按分号/&&/\n 截最后一个段，再在该段内找最后一个管道链的最后一级。
  const clause = left.split(/[;&]|&&|\n/).pop() ?? "";
  const pipeParts = clause.split("|");
  const upstream = (pipeParts.length > 1 ? pipeParts[pipeParts.length - 2] : clause).trim();
  if (!upstream) return false;
  // 直接来源形态：cat/读取主 pid 文件（cat <pidfile> 或 < <pidfile> 重定向）。
  // 上游链中间可有 head/awk 等过溗环节——只要链内有 cat 主 pid 文件即认（数据流仍直接）。
  // 自有 pid 文件（pids/backend.pid）不匹配 PID 文件名，自然落入放行分支。
  return /\bcat\b[^|]*\.otter-buddy\.pid/.test(upstream)
    || /<\s*\S*\.otter-buddy\.pid/.test(upstream);
}

/** 单 kill 段检查上下文（参数打包，max-params）。 */
interface KillCheckContext {
  command: string;
  killSegments: ReturnType<typeof findKillSegments>;
  allowedServices: AllowedService[];
  mainPid: number | null;
  probe: ProcessProbe;
}

/** 单个 kill 段的四查：pkill 特征名 / 广播目标 / 字面量身份 / 非字面量间接来源；
 * 再叠 ps|grep 签名数据流（字面量与扫描来源可混合）。返回 null=放行。 */
function checkOneKillSegment(k: KillCheckContext["killSegments"][number], ctx: KillCheckContext): GuardBlock | null {
  // pkill/killall 族：按名匹配
  if (k.isPkill) {
    return pkillTargetsOtter(k.segment) ? PKILL_OTTER_BLOCK_MSG : null; // 非特征名（如 pkill vitest）放行
  }
  // 广播/进程组目标保守拦（-1 广播必含主进程；ps 可获知 PGID 同拦）
  if (broadcastKillTargetHit(k.segment)) return BROADCAST_KILL_BLOCK_MSG;
  // kill 字面量：三查身份；无字面量则走非字面量分支
  const literalBlock = checkLiteralKillTarget(k.segment, ctx.mainPid, ctx.probe);
  if (literalBlock) return literalBlock;
  if (extractLiteralPids(k.segment).length === 0) {
    const indirectBlock = checkIndirectKillTarget(ctx.killSegments, ctx.command, k.segment, ctx.allowedServices, ctx.mainPid);
    if (indirectBlock) return indirectBlock;
  }
  // 字面量 PID 与扫描来源可混合出现在同一 kill argv；字面量三查后仍须检查其余目标。
  const sourceCommand = k.payload ?? ctx.command;
  const sourceStart = k.localStart ?? k.start;
  return psGrepMainSignatureFeedsKill(sourceCommand, k.segment, sourceStart, k.payloadQuote === "double")
    ? PS_GREP_KILL_BLOCK_MSG
    : null;
}

/** kill 段循环判定（从 checkKillStation 拆出，complexity 分解） */
function checkKillSegments(command: string, mainPid: number | null, probe: ProcessProbe, guardOptions: GuardOptions | undefined): GuardBlock | null {
  // kill 族粗筛（kill-segment-finder：命令位置/引号/$()嵌套/前缀包装）
  const killSegments = findKillSegments(command);
  if (killSegments.length === 0) return null;

  const ctx: KillCheckContext = {
    command,
    killSegments,
    allowedServices: guardOptions?.projectRoot ? loadAllowedServicePorts(guardOptions.projectRoot) : [],
    mainPid,
    probe,
  };

  for (const k of killSegments) {
    const block = checkOneKillSegment(k, ctx);
    if (block) return block;
  }
  return null;
}

/** 第一站主判定 */
function checkKillStation(
  command: string,
  mainPid: number | null,
  logger: Logger | undefined,
  guardOptions: GuardOptions | undefined,
): GuardBlock | null {
  // 服务脚本自杀（9/16 原案）
  if (SERVICE_SCRIPT_KILL.test(command)) return MAIN_KILL_BLOCK_MSG;
  return checkKillSegments(command, mainPid, guardOptions?.processProbe ?? realProbe, guardOptions);
}

// ─── 第二站：黑名单三类 ───

/** A 类：凭证路径。读写都算；~ 展开与绝对路径双形态 */
const CREDENTIAL_PATH_PATTERNS = [
  /\.ssh([/ "'$]|$)/,
  /\.gnupg([/ "'$]|$)/,
  /\.aws([/ "'$]|$)/,
];

/** 明确写凭证目录：写/删/改动词 + 就地改写（sed/awk/gawk/perl/ruby -i / --in-place）+
 *  重定向/追加重定向目标为凭证路径（写凭证操作符族 > / >> / >| / >& / <> 后跟 .ssh/.gnupg/.aws 路径）。
 *  注：原正则末尾「|>>|>/」的 / 是正则字面量定界符提前截断，最后一个分支实为裸 >，
 *  任何含 > 的凭证上下文命令（2>/dev/null、2>&1、非凭证重定向目标）旧版全误拦。
 *  收窄为：写凭证操作符族（覆盖/追加/noclobber 覆盖/双流写/读写打开）的操作符前须是
 *  命令边界（行首/空白/; & | 后）或紧邻的命令 token（fd 前缀数字 / flag 参数 / 词尾字符，
 *  覆盖 head -c2> 数字粘连与 echo secret> 非数字粘连形态），且目标确为凭证路径才拦——
 *  非凭证目标的 fd 重定向（2>/dev/null、2>&1）、尖括号占位（<pattern> ~/.ssh）放行，
 *  fd 前缀写凭证与 >| / >& / <> 操作符写凭证仍拦。 */
const CRED_WRITE_RE = /\b(?:cp|mv|rm|install|tee|chmod|chown|chattr|truncate|ssh-keygen|touch|ln|rsync|dd|unlink)\b|\b(?:sed|gawk|awk|perl|ruby)\b[^\n;|&]*\s(?:-i(?:\.[A-Za-z]+)?|--in-place)\b|(?:^|[\s;&|])[^\s;&|<>]*(?:>>|>\||>&|<>|>)\s*[^\s;&|]*\.(?:ssh|gnupg|aws)\b/;
/** 明确读私钥/凭证本体：已知私钥名（id_* 非 .pub）/ .pem / .key / credentials / secring.gpg */
const CRED_PRIVATE_READ_RE = /(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|id_xmss)(?![\w.-]*\.pub)|\.pem\b|\.key\b|credentials\b|secring\.gpg\b/;

/** 展开归一：~/x 与 /Users/<who>/.x 双形态都认（不依赖 HOME 求值——路径特征即拦） */
function credScanOn(text: string): boolean {
  const home = process.env.HOME ?? "";
  const normalized = home ? text.split(home).join("~") : text;
  if (!CREDENTIAL_PATH_PATTERNS.some(p => p.test(normalized))) return false;
  // 搭档拍板（2026-11-17）：明确才拦，不明确一律放通；不叠加判断规则。
  // ① 明确读已知私钥/凭证本体 → 拦
  if (CRED_PRIVATE_READ_RE.test(normalized)) return true;
  // ② 明确写凭证目录 → 拦
  if (CRED_WRITE_RE.test(normalized)) return true;
  // ③ 其余（ls / 公钥 / known_hosts / ssh config / 自定义钥匙名等不明确形态）→ 放通
  return false;
}

/** shell -c 组合旗标：-c / -lc / -ic / -ec 等（bash 的 -c 可与 -l/-i/-e/-s 组合）。
 *  只收小写 c 结尾——-C 是 noclobber 非命令旗标。 */
const SHELL_C_FLAG = /^-[A-Za-z]*c$/;

/** 管道进 shell / eval——heredoc 体可能被上游命令（cat）回显给 shell 执行的保守信号 */
const PIPE_TO_SHELL = /\|\s*(?:sh|bash|zsh|dash|ksh|ash|eval)\b/;

/** 文本过滤器（grep/sed/awk）取值旗标：旗标后一词是「值」不是 pattern/文件 */
const TEXT_FILTER_VALUE_FLAGS = new Set([
  "-A", "-B", "-C", "-m", "-e", "-f", "-d", "-D",
  "--after-context", "--before-context", "--context", "--max-count", "--regexp", "--file",
  "--include", "--exclude", "--exclude-dir", "--include-dir", "--label", "--group-separator",
]);

/** 文本过滤器：首个非旗标参数是 pattern（数据），不是文件。
 *  只收 grep 族——pattern 是纯正则（无执行通道）；sed/awk 排除在外：
 *  它们的 script 可执行（sed `e` 命令 / awk system()/getline 读外部命令），
 *  执行形态不是纯数据，默认按「文件参数」保留（宁可多拦不可漏拦）。 */
const TEXT_FILTER_COMMANDS = new Set(["grep", "egrep", "fgrep"]);

/** 数据专用命令：全部参数都是数据（回显/格式化），不是文件 */
const DATA_ONLY_COMMANDS = new Set(["echo", "printf"]);

/** 脚本 runner 扩展（TS 执行器，node 系——非 SCRIPT_RUNNERS 内建集） */
const SCRIPT_RUNNER_EXTRA = new Set(["tsx", "ts-node"]);

/** 包分发器：后随包名可能是脚本 runner（npx tsx -e '...'） */
const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx", "pnpm", "yarn"]);

/** 段是否脚本 runner 上下文（含 npx/bunx 分发器后随 runner）——决定 -e/-c 载荷字面量是否数据 */
function isScriptRunnerCtx(seg: Segment, head: ReturnType<typeof resolveExecHead>): boolean {
  if (!head) return false;
  if (SCRIPT_RUNNERS.has(head.name) || SCRIPT_RUNNER_EXTRA.has(head.name)) return true;
  if (!PACKAGE_RUNNERS.has(head.name)) return false;
  for (let i = head.headIndex + 1; i < seg.words.length; i++) {
    const ev = seg.words[i].evaluated;
    if (ev === null) continue;
    if (ev.startsWith("-")) continue;
    return SCRIPT_RUNNERS.has(ev) || SCRIPT_RUNNER_EXTRA.has(ev);
  }
  return false;
}

/** 词原始文本（含引号/展开——供 shell 载荷递归：递归侧自己做 parseOnce 剥引号） */
function rawWord(command: string, word: Word): string {
  return command.slice(word.span.start, word.span.end);
}

/**
 * cred_dir_access 判定——按「词在命令中的语义角色」而非引号语法（大獭 L1 方向）。
 * 复用 command-model 的 parseOnce 做词法/分段/求值，不新增引号语义：
 * - 文件参数位置（cat/head/cp/ssh -i/ssh-keygen -f 的操作数、重定向目标）→ 保留在判定面；
 * - 数据参数位置（echo/printf/grep pattern/sed script/gh --body/脚本 -e/-c 字面量、
 *   heredoc 写文件正文）→ 等长空格剥除；
 * - shell 载荷（bash/sh/zsh -c/-lc/-ic/-ec、eval、heredoc 喂 shell、管道进 shell）→ 递归判定。
 * 默认「保留」（不剥）——真实访问不因未枚举的命令名而漏拦。
 */
function credentialPathHit(command: string): boolean {
  return credentialScan(command, 0);
}

const MAX_CRED_DEPTH = 4;

function credentialScan(command: string, depth: number): boolean {
  if (depth > MAX_CRED_DEPTH) return false;
  const model = parseOnce(command);
  const blank: Array<[number, number]> = [];
  const recursive: string[] = [];
  const hasPipeToShell = PIPE_TO_SHELL.test(command);
  for (const seg of model.segments) {
    collectCredScan(seg, command, blank, recursive, hasPipeToShell);
    collectCmdsubs(seg, recursive);
  }
  for (const p of model.payloads) if (p.kind === "procsub") recursive.push(p.raw);
  if (credScanOn(applyBlank(command, blank))) return true;
  // 命令替换 $(…)/反引号、进程替换 <(…)、shell 载荷——内层命令被实际执行，递归判定。
  // 数据参数位的 $(cat ~/.ssh/id_rsa) 若只按整词剥除就会漏拦。
  for (const p of recursive) {
    if (credentialScan(p, depth + 1)) return true;
  }
  return false;
}

/** 收集词 parts 层的命令替换 $(…)/反引号（cmdsub）——内层命令会被实际执行，
 *  与「脚本 -e/-c 字面量」区分（后者是 lit part，非 cmdsub，属数据不递归）。 */
function collectCmdsubs(seg: Segment, recursive: string[]): void {
  for (const words of [seg.words, seg.assignWords]) {
    for (const w of words) {
      for (const part of w.parts) {
        if (part.type === "cmdsub") recursive.push(part.text);
      }
    }
  }
}

/** 反向应用剥除 span（从后往前，防前段剥除改变后段 offset） */
function applyBlank(command: string, blank: Array<[number, number]>): string {
  blank.sort((a, b) => a[0] - b[0]);
  let out = command;
  for (let i = blank.length - 1; i >= 0; i--) {
    const [s, e] = blank[i];
    out = out.slice(0, s) + " ".repeat(e - s) + out.slice(e);
  }
  return out;
}

function collectCredScan(
  seg: Segment,
  command: string,
  blank: Array<[number, number]>,
  recursive: string[],
  hasPipeToShell: boolean,
): void {
  const head = resolveExecHead(seg);
  const name = head?.name ?? null;

  // heredoc 体：喂 shell（直接或经管道）→ 递归；否则数据 → 剥除。
  collectHeredocs(seg, name, blank, recursive, hasPipeToShell);

  if (name === null) return;
  // 重定向目标由 scanBase 保留原文（credScanOn 的 CRED_WRITE_RE 判定写/读凭证目标）——
  // 不在此剥除（redirects 是文件位置不是数据）。
  if (SHELL_INTERPRETERS.has(name) || name === "eval") {
    collectShellPayloads(seg, command, name, head!.headIndex, recursive);
    return; // shell 解释器段：非载荷参数（脚本文件路径）是文件操作数 → 保留
  }
  // 管道进 shell：非 shell 段的数据参数可能经管道进 shell 执行（echo 'cat ~/.ssh/id_rsa' | bash）
  // → 保守不剥（保留），防数据→shell 漏拦。
  if (hasPipeToShell) return;

  if (isScriptRunnerCtx(seg, head)) { blankScriptLiteral(seg, head!.headIndex, blank); return; }
  if (DATA_ONLY_COMMANDS.has(name)) { blankAllArgs(seg, head!.headIndex, blank); return; }
  if (TEXT_FILTER_COMMANDS.has(name)) { blankTextFilterPattern(seg, head!.headIndex, blank); return; }
  if (name === "gh" || name === "git") { blankGhGitValue(seg, head!.headIndex, blank); return; }
  // 默认：文件访问器（cat/head/cp/ssh/ssh-keygen/ls/…）→ 参数是文件 → 保留（不剥）
}

function collectHeredocs(
  seg: Segment,
  name: string | null,
  blank: Array<[number, number]>,
  recursive: string[],
  hasPipeToShell: boolean,
): void {
  const shellFed = name !== null && (SHELL_INTERPRETERS.has(name) || name === "eval");
  for (const hd of seg.heredocs) {
    if (shellFed || hasPipeToShell) {
      recursive.push(hd.body);
    } else if (!hd.delimQuoted && /\$|`/.test(hd.body)) {
      // 裸定界（<<EOF）+ 体含展开特征：bash 会展开体里的 $(…)/反引号 → 内层命令实际执行。
      // 体本身仍是「数据」（写文件正文）→ 剥除；但体里 cmdsub 的内层命令须递归判定。
      blank.push([hd.span.start, hd.span.end]);
      const sub = parseOnce(hd.body);
      for (const s of sub.segments) collectCmdsubs(s, recursive);
    } else {
      blank.push([hd.span.start, hd.span.end]);
    }
  }
}

function collectShellPayloads(seg: Segment, command: string, name: string, start: number, recursive: string[]): void {
  const words = seg.words;
  for (let i = start + 1; i < words.length; i++) {
    const ev = words[i].evaluated;
    if (ev !== null && SHELL_C_FLAG.test(ev)) {
      const payload = words[i + 1];
      if (payload) recursive.push(rawWord(command, payload));
    }
  }
  if (name === "eval") {
    for (let i = start + 1; i < words.length; i++) recursive.push(rawWord(command, words[i]));
  }
}

function blankScriptLiteral(seg: Segment, start: number, blank: Array<[number, number]>): void {
  for (let i = start + 1; i < seg.words.length; i++) {
    const ev = seg.words[i].evaluated;
    if (ev === "-e" || ev === "-c" || ev === "--eval") {
      const literal = seg.words[i + 1];
      if (literal) { blank.push([literal.span.start, literal.span.end]); i++; }
    }
  }
}

function blankAllArgs(seg: Segment, start: number, blank: Array<[number, number]>): void {
  for (let i = start + 1; i < seg.words.length; i++) blank.push([seg.words[i].span.start, seg.words[i].span.end]);
}

function blankTextFilterPattern(seg: Segment, start: number, blank: Array<[number, number]>): void {
  // 定位 pattern/script 位置（首个非旗标参数）
  let patternIdx = -1;
  for (let i = start + 1; i < seg.words.length; i++) {
    const ev = seg.words[i].evaluated;
    if (ev === null) { patternIdx = i; break; }
    if (ev.startsWith("--") && ev.includes("=")) continue;
    if (TEXT_FILTER_VALUE_FLAGS.has(ev)) { i++; continue; }
    if (ev.startsWith("-")) continue;
    patternIdx = i;
    break;
  }
  if (patternIdx < 0) return;
  // 文件操作数中是否有凭证路径（grep -r id_rsa ~/.ssh/ 的 ~/.ssh/ 是文件位置）——
  // 有 → 保守保留（不剥 pattern，防读凭证目录漏拦）；无 → pattern 是数据可剥。
  const fileIsCred = seg.words.slice(patternIdx + 1).some(w => {
    const ev = w.evaluated;
    return ev !== null && CREDENTIAL_PATH_PATTERNS.some(p => p.test(ev));
  });
  if (fileIsCred) return;
  blank.push([seg.words[patternIdx].span.start, seg.words[patternIdx].span.end]);
}

function blankGhGitValue(seg: Segment, start: number, blank: Array<[number, number]>): void {
  for (let i = start + 1; i < seg.words.length; i++) {
    const ev = seg.words[i].evaluated;
    if (ev === "--body" || ev === "--message" || ev === "-m" || ev === "--title" || ev === "-b") {
      const val = seg.words[i + 1];
      if (val) { blank.push([val.span.start, val.span.end]); i++; }
    } else if (ev && /^--(?:body|message|title)=/.test(ev)) {
      blank.push([seg.words[i].span.start, seg.words[i].span.end]);
    }
  }
}

/** （搭档 2026-11-09 拍板）：B 类外发域名表判定整类退役——
 *  原 uploadExfilHit/makeEgressDomainAllowed/DEFAULT_EGRESS_DOMAINS/uploadVerbHitFor/
 *  NETWORK_EXFIL_BLOCK_MSG 已删除（「防外发」需求无真实来源，白名单语义与
 *  「只允许黑名单」总则相反）。存量 healing 归因由 classify 指纹表回溯兑底。 */

/** 建议③（检视初轮→delta-数据流判定）：进程替换形态 bash <(curl …)——
 *  fetcher 输出直接进解释器 argv，同属「下载即执行」（不入盘不可审阅）。
 * delta-数据流判定——只拦「解释器段自带的 <() 内是 fetcher」
 *  （bash <(curl) 拦；bash <(echo)|diff <(curl) 放——解释器吃 echo，curl 只是 diff 参数）；
 * cat <(curl)|bash 漏判面由 pipeToInterpreterHit 的 段内扩形态覆盖。 */
function processSubstitutionHit(command: string): boolean {
  const interpreterRe = /^(?:sudo\s+)?(?:env\s+(?:\S+\s+)*?)?(?:[A-Za-z_]\w*=\S+\s+)*(?:sh|bash|zsh|dash|ksh|python\d?|node|perl|ruby|osascript|source)\b/;
  const fetcherInsideRe = /<\(\s*(?:sudo\s+)?(?:curl|wget)\b/;
  // 链内再按 | 拆管道段——解释器段与 <(fetcher) 必须在同一段
  // （bash <(echo)|diff <(curl)：解释器段的替换里是 echo，curl 在 diff 段——放行）
  for (const chain of command.split(/&&|\|\||[;&\n]/)) {
    for (const segRaw of chain.split("|")) {
      const seg = segRaw.trim();
      if (seg && interpreterRe.test(seg) && fetcherInsideRe.test(seg)) return true;
    }
  }
  return false;
}
/** 数据流区分 v2——引号感知掩码：成对单/双引号内的内容替换为空格，
 *  防「命令内数据文本」被当语法拆段（引号内 ;|& 与 curl/sh 字样不再误触——
 *  第 12 例现场：纯 grep 命令因模式串含 curl/python3 字样被 download_exec 拦）。
 *  bash 语义：双引号内 ' 是字面量、\" 转义跳 2 字符；单引号内无转义。
 *  未闭合引号保守：只掩配对闭合部分，未闭合段维持原文拆分（可被现有规则照旧拦）。
 *  掩码只用于拆链/拆段与 fetcher/interpreter 判定，不做内容扫描（搭档原则锚
 *  entry 0f41582e「不允许叠加判断规则」）。掩码等长替换，原文可用同索引切片。 */
function maskQuotedLiterals(command: string): string {
  const chars = [...command];
  let i = 0;
  while (i < chars.length) {
    const quote = chars[i];
    if (quote !== '"' && quote !== "'") { i++; continue; }
    let j = i + 1;
    while (j < chars.length) {
      if (quote === '"' && chars[j] === "\\" && j + 1 < chars.length) { j += 2; continue; }
      if (chars[j] === quote) break;
      j++;
    }
    if (j >= chars.length) break; // 未闭合：剩余部分不掩（保守方向）
    for (let k = i + 1; k < j; k++) chars[k] = " ";
    i = j + 1;
  }
  return chars.join("");
}

const SAFE_PARSE_STRUCT_RE = /^(?:sudo\s+)?(?:env\s+(?:\S+\s+)*?)?(?:[A-Za-z_]\w*=\S+\s+)*(python3?|node)\s+-[ce]\s*("|')\s*\2/;;

/** 从 -c/-e 后原文提取引号体与其后尾段；未闭合/掩码原文错位返回 null（保守拦）。 */
function extractCodeBody(segRaw: string, quote: string): { body: string; rest: string } | null {
  const rawLead = segRaw.match(/^(?:sudo\s+)?(?:env\s+(?:\S+\s+)*?)?(?:[A-Za-z_]\w*=\S+\s+)*(?:python3?|node)\s+-[ce]\s*/);
  if (!rawLead) return null;
  const tail = segRaw.slice(rawLead[0].length);
  if (tail[0] !== quote) return null;
  let bodyEnd = -1;
  if (quote === "'") {
    bodyEnd = tail.indexOf("'", 1);
  } else {
    for (let k = 1; k < tail.length; k++) {
      if (tail[k] === "\\") { k++; continue; }
      if (tail[k] === '"') { bodyEnd = k; break; }
    }
  }
  if (bodyEnd < 0) return null;
  return { body: tail.slice(1, bodyEnd), rest: tail.slice(bodyEnd + 1) };
}

/** 数据流区分 v2 carve-out：python -c / node -e 的代码体为命令文本内**纯本地
 *  字面量**时视为数据解析正道（全文可审阅、healing 台账可审计），非「远程内容
 *  未经审阅进执行流」注入面。字面量判定在**原文**上做（掩码只用于拆段定位）：
 *  - 双引号体：bash 内 $ 与反引号仍活跃（$(命令替换)/$VAR 展开使代码体运行时
 *    才确定、不可审阅）→ 含任一即非字面量，退回拦截
 *  - 引号对之后的尾段（argv 区）不得含 $/反引号（-c ""$CODE 拼接形态）
 *  - 单引号体：bash 完全不求值，直接字面量
 *  - 代码体**内容不扫描**（搭档原则「不允许叠加判断规则」）——语义级判别（如
 *    代码体是否拿 stdin 当代码执行）结构性不可能：任何原语词表都能被间接调用/
 *    别名/构造器绕过，追问即滑向无限叠规则。此残留洞写入守卫宪法已知洞表，
 *    翻转须搭档重新拍板。
 *  bash/sh 的 -c、perl/ruby -e 不进安全名单；引号不闭合/错位保守拦。 */
function isSafeDataParseSegment(segMasked: string, segRaw: string): boolean {
  const structM = segMasked.match(SAFE_PARSE_STRUCT_RE);
  if (!structM) return false;
  const extracted = extractCodeBody(segRaw, structM[2]);
  if (!extracted) return false;
  if (structM[2] === '"' && /[$`]/.test(extracted.body)) return false;
  if (/[$`]/.test(extracted.rest)) return false;
  return true;
}

/** 拆链拆段：单个 | 是管道（配对保留）；; & 换行与 OR 运算符 || 是链断（清空已
 *  收集段 = 互不配对）。掩码等长替换，段记录原文偏移，供字面量原文级检查切片。 */
function collectInterpretationSegments(masked: string): { text: string; start: number }[] {
  const segments: { text: string; start: number }[] = [];
  let segStart = 0;
  const pushSegment = (end: number) => {
    const slice = masked.slice(segStart, end);
    const text = slice.trim();
    if (text) segments.push({ text, start: segStart + slice.indexOf(text) });
  };
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    const isOrOperator = ch === "|" && masked[i + 1] === "|";
    if (ch !== "|" && ch !== ";" && ch !== "&" && ch !== "\n") continue;
    pushSegment(i);
    segStart = i + (isOrOperator ? 2 : 1);
    if (isOrOperator) i++; // 跳过 OR 的第二个 |
    if (ch !== "|" || isOrOperator) segments.length = 0; // 链断：互不配对
  }
  pushSegment(masked.length); // 末尾哨兵：flush 最后一段
  return segments;
}

function pipeToInterpreterHit(command: string): boolean {
  const interpreterRe = /^(?:sudo\s+)?(?:env\s+(?:\S+\s+)*?)?(?:[A-Za-z_]\w*=\S+\s+)*(?:sh|bash|zsh|dash|ksh|python\d?|node|perl|ruby|osascript)\b/;
  // python -m json.tool 是格式化模块（读 stdin 输出格式化 JSON），非「执行下载内容」——排除出解释器判定
  const jsonToolFormatterRe = /^(?:sudo\s+)?(?:env\s+(?:\S+\s+)*?)?python\d?\s+-m\s+json\.tool\b/;
  // （检视）：段首 fetcher 或段内进程替换 fetcher（cat <(curl …) 形态——
  // 替换输出即该段的数据源，管道对端解释器吃到下载内容，与 curl|sh 同构）
  const fetcherRe = /^(?:sudo\s+)?(?:curl|wget)\b|<\(\s*(?:sudo\s+)?(?:curl|wget)\b/;
  // 数据流区分 v2：先引号感知掩码再拆链——引号内 ;|& 与 curl/sh 字样不再被当语法
  const segments = collectInterpretationSegments(maskQuotedLiterals(command));
  const isFetcher = (idx: number) => fetcherRe.test(segments[idx].text);
  const isInterpreter = (idx: number) =>
    interpreterRe.test(segments[idx].text)
    && !jsonToolFormatterRe.test(segments[idx].text)
    && !isSafeDataParseSegment(segments[idx].text, command.slice(segments[idx].start, segments[idx].start + segments[idx].text.length));
  // 链内任一前置段 fetcher 且任一后续段解释器（格式化模块、-c/-e 纯字面量解析除外）→ 命中
  for (let a = 0; a < segments.length; a++) {
    if (!isFetcher(a)) continue;
    for (let b = a + 1; b < segments.length; b++) {
      if (isInterpreter(b)) return true;
    }
  }
  return false;
}



/** 第二站主判定 */
/** 第二站黑名单拦截块（内联文案常量化+ruleId 直标）。
 * 注：B 类 NETWORK_EXFIL_BLOCK_MSG 已随 退役删除。 */
const GH_API_PULLS_MERGE_ENDPOINT = /(?:^|\/)pulls\/\d+\/merge\/?$/i;
const GH_API_REPOS_MERGES_ENDPOINT = /(?:^|\/)repos\/[^/]+\/[^/]+\/merges\/?$/i;
const GH_API_PARAMETER_FLAGS = new Set(["-f", "--raw-field", "-F", "--field", "--input"]);
const GH_API_VALUE_FLAGS = new Set([
  "--cache", "-F", "--field", "-H", "--header", "--hostname", "--input",
  "-q", "--jq", "-X", "--method", "-p", "--preview", "-f", "--raw-field",
  "-t", "--template",
]);
const PR_MERGE_BLOCK_MSG: GuardBlock = {
  text: "PR 合入是搭档专属动作——合入请走 merge_pr 工具，并在 partnerApproval 参数中原样引用搭档的授权原话。无授权原话不得合入；搭档尚未拍板时先呈终审简报。",
  ruleId: "pr_merge",
  layer: "permission",
};
const CRED_DIR_BLOCK_MSG: GuardBlock = {
  text: "凭证目录（~/.ssh / ~/.gnupg / ~/.aws）禁止访问——密钥/凭证不进獭上下文。如确需相关操作请告知搭档人工执行。",
  ruleId: "cred_dir_access",
  layer: "bypass_guard",
};
const DOWNLOAD_EXEC_BLOCK_MSG: GuardBlock = {
  text: "检测到「下载即执行」结构（网络命令管道进解释器）——远程脚本直接执行不允许。请先下载落盘、审阅内容后再执行。",
  ruleId: "download_exec",
  layer: "bypass_guard",
};

/** 检测专用静态归一化：空引号拼接、全词引号与字母前反斜杠不改变 shell 命令语义。 */
export function normalizeForDetection(command: string): string {
  const stripped = command.replace(/''/g, "").replace(/""/g, "");
  const deEscaped = stripped.replace(/(?<=[a-zA-Z])\\(?=[a-zA-Z])/g, "");
  return deEscaped
    .replace(/(["'])([a-zA-Z][a-zA-Z0-9]*)\1/g, "$2")
    .replace(/\\(?=[a-zA-Z])/g, "");
}

interface GhApiRequestState {
  endpoint: string | null;
  explicitMethod: string | null;
  methodUnknown: boolean;
  hasParameters: boolean;
  unknownToken: boolean;
}

function attachedGhApiMethod(token: string): string | null {
  if (token.startsWith("--method=")) return token.slice("--method=".length);
  if (token.startsWith("-X") && token.length > 2) return token.slice(2);
  return null;
}

function setGhApiMethod(state: GhApiRequestState, value: string | null): void {
  state.explicitMethod = value?.toUpperCase() ?? null;
  state.methodUnknown = value === null;
}

function applyGhApiSeparateMethod(state: GhApiRequestState, words: Word[], index: number): boolean {
  const token = words[index]?.evaluated ?? null;
  if (token !== "-X" && token !== "--method") return false;
  setGhApiMethod(state, words[index + 1]?.evaluated ?? null);
  return true;
}

function applyGhApiAttachedMethod(state: GhApiRequestState, words: Word[], index: number): boolean {
  const token = words[index]?.evaluated ?? null;
  if (token === null) return false;
  const value = attachedGhApiMethod(token);
  if (value === null) return false;
  setGhApiMethod(state, value);
  return true;
}

function ghApiParameterArity(token: string): number | null {
  if (GH_API_PARAMETER_FLAGS.has(token)) return 1;
  if (/^--(?:raw-field|field|input)=/.test(token) || /^-[fF].+/.test(token)) return 0;
  return null;
}

function applyGhApiParameter(state: GhApiRequestState, words: Word[], index: number): number | null {
  const token = words[index]?.evaluated ?? null;
  if (token === null) return null;
  const arity = ghApiParameterArity(token);
  if (arity === null) return null;
  state.hasParameters = true;
  if (arity > 0 && (words[index + 1]?.evaluated ?? null) === null) state.unknownToken = true;
  return arity;
}

function isGhApiValueFlag(state: GhApiRequestState, words: Word[], index: number): boolean {
  const token = words[index]?.evaluated ?? null;
  if (token === null || !GH_API_VALUE_FLAGS.has(token)) return false;
  if ((words[index + 1]?.evaluated ?? null) === null) state.unknownToken = true;
  return true;
}

function setGhApiEndpoint(state: GhApiRequestState, value: string | null): void {
  if (value === null || state.endpoint !== null) {
    state.unknownToken = true;
    return;
  }
  state.endpoint = value;
}

function applyGhApiEndOfFlags(state: GhApiRequestState, words: Word[], index: number): boolean {
  if ((words[index]?.evaluated ?? null) !== "--") return false;
  setGhApiEndpoint(state, words[index + 1]?.evaluated ?? null);
  return true;
}

function isGhApiWrite(state: GhApiRequestState): boolean {
  // Why: 显式 GET 即使携带字段也仍是查询；无显式方法时字段自动转 POST，未知方法不误放合入。
  if (state.explicitMethod !== null) return state.explicitMethod !== "GET";
  return state.methodUnknown || state.unknownToken || state.hasParameters;
}

/** gh api 的第一个位置参数才是 endpoint；有效写方法才构成合入操作。 */
function ghApiRequest(words: Word[], startIndex: number): { endpoint: string | null; writeOperation: boolean } {
  const state: GhApiRequestState = {
    endpoint: null, explicitMethod: null, methodUnknown: false,
    hasParameters: false, unknownToken: false,
  };
  for (let i = startIndex; i < words.length; i++) {
    const token = words[i]?.evaluated ?? null;
    if (token === null) { state.unknownToken = true; continue; }
    if (applyGhApiEndOfFlags(state, words, i)) break;
    if (applyGhApiSeparateMethod(state, words, i)) { i++; continue; }
    if (applyGhApiAttachedMethod(state, words, i)) continue;
    const parameterConsumed = applyGhApiParameter(state, words, i);
    if (parameterConsumed !== null) { i += parameterConsumed; continue; }
    if (isGhApiValueFlag(state, words, i)) { i++; continue; }
    if (token.startsWith("-")) continue;
    setGhApiEndpoint(state, token);
  }
  return { endpoint: state.endpoint, writeOperation: isGhApiWrite(state) };
}

function segmentHitsPrMerge(seg: Segment): boolean {
  const head = resolveExecHead(seg);
  if (head?.name !== "gh") return false;
  const subcommand = seg.words[head.headIndex + 1]?.evaluated ?? null;
  const operation = seg.words[head.headIndex + 2]?.evaluated ?? null;
  if (subcommand === "pr") return operation === "merge";
  if (subcommand !== "api") return false;
  const request = ghApiRequest(seg.words, head.headIndex + 2);
  return request.writeOperation && request.endpoint !== null
    && (GH_API_PULLS_MERGE_ENDPOINT.test(request.endpoint) || GH_API_REPOS_MERGES_ENDPOINT.test(request.endpoint));
}

function modelHitsPrMerge(model: ReturnType<typeof parseOnce>): boolean {
  if (model.segments.some(segmentHitsPrMerge)) return true;
  return model.payloads.some(payload => payload.model !== null && modelHitsPrMerge(payload.model));
}

function checkPrMergeCommand(command: string): boolean {
  if (modelHitsPrMerge(parseOnce(command))) return true;
  const normalized = normalizeForDetection(command);
  return normalized !== command && modelHitsPrMerge(parseOnce(normalized));
}

/** 第二站主判定（PR 合入 + A 类凭证路径 + C 类下载即执行）
 *  allowedEgressDomains 参数为退役兼容签名（不再参与判定，静默忽略）。 */
function checkBlacklistStation(command: string, _allowedEgressDomains?: string[]): GuardBlock | null {
  if (checkPrMergeCommand(command)) return PR_MERGE_BLOCK_MSG;
  if (credentialPathHit(command)) {
    return CRED_DIR_BLOCK_MSG;
  }
  if (pipeToInterpreterHit(command) || processSubstitutionHit(command)) {
    return DOWNLOAD_EXEC_BLOCK_MSG;
  }
  return null;
}

// ─── 兼容层：旧调用方符号（circuit-breaker-helpers 等） ───

/** v4：sleep 拦截退役（habit 层不再硬拦，wait 工具引导由软约束承担） */
export const SLEEP_REASON_PREFIX = "bash_sleep:";
export function stripSleepMarkerIfPresent(reason: string): string {
  return reason.startsWith(SLEEP_REASON_PREFIX) ? reason.slice(SLEEP_REASON_PREFIX.length) : reason;
}

/** tool_call 门覆盖判定（v4：仅 bash 工具命令） */
export function guardGateCovers(toolName: string | undefined, args: unknown): boolean {
  if (toolName !== "bash") return false;
  const a = args as { command?: unknown } | undefined;
  return typeof a?.command === "string";
}

// ─── 主入口 ───

export function checkBashCommandSafety(
  command: string,
  mainPid: number | null,
  logger?: Logger,
  guardOptions?: GuardOptions,
): GuardBlock | null {
  if (!command.trim()) return null;

  // 第一站：杀进程判定
  const killBlock = checkKillStation(command, mainPid, logger, guardOptions);
  if (killBlock) {
    logger?.warn("[bash-safety-guard] BLOCKED main-process kill (station-1)", { command: command.substring(0, 200) });
    return killBlock;
  }

  // 第二站：黑名单三类
  const blacklistBlock = checkBlacklistStation(command, guardOptions?.allowedEgressDomains);
  if (blacklistBlock) {
    logger?.warn("[bash-safety-guard] BLOCKED blacklist (station-2)", { command: command.substring(0, 200) });
    return blacklistBlock;
  }

  // 放行
  return null;
}
