#!/usr/bin/env node
// Windows runner 上的连接器执行底座探针——CI「windows-connector」job 专用。
// 实证项（结论进 CI 日志，供平台适配实现取证）：
//   S-shell  Git Bash 可用性（SDK shell 解析的前置依赖；探 where + 版本 + 真执行）
//   exec 基础  pi-durable NodeExecutionEnv 基础 exec（shell 解析 → bash -c 链）
//   identity  进程启动时间身份锚（PowerShell StartTime.Ticks 双读一致且为纯数字
//            ——台账回收/孤儿判定的 pid 复用防护数据源）
//   ppid 探测  ppid 存活探测（process.kill(ppid, 0) 在 Windows 的语义确认）
//   tree-kill 树杀（bash 拉起 node 孙进程，cleanup 后孙进程必须全灭——Win32_Process
//            按命令行 marker 取 pid、要求存在 pid≠shellPid 的孙进程，防「杀父不死孙」与
//            「shell 命令行含 marker」两种假绿；带 30s 看门狗防挂死，且排在轻量探针之后——
//            挂死不吞掉已得结论）
// 退出码：0=全过（PASS 才算过），1=存在 FAIL/超时。
import { spawnSync } from "node:child_process";
import { setTimeout as sleepImpl } from "node:timers/promises";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

const probe = process.argv[2] ?? "all";
let failures = 0;
const pass = (name, detail) => console.log(`PASS ${name} :: ${detail}`);
const fail = (name, detail) => { failures += 1; console.log(`FAIL ${name} :: ${detail}`); };
const sleep = (ms) => sleepImpl(ms, undefined, { ref: false });

// 按 marker 取进程 pid（PowerShell CIM 查询命令行）——返回 pid 列表；查询失败返回 null。
// 三个防坑：①查询进程自身命令行含 marker 字符串，必须排除自身（$PID）；
// ② spawnSync 带 10s 超时（CIM 服务未就绪时防挂死）；
// ③ 必须拿 pid 而不是计数——pi-durable 1.8.0 起 Windows bash 的命令文本改走环境变量，
//    不再出现在 shell 自身命令行里；旧计数法在 1.7.0 上靠 shell argv 含 marker 假绿，
//    升级后立刻现形（2026-12-10 CI 实证）。树长出来 = 存在 pid≠shellPid 的命中进程。
function pidsByMarker(marker) {
  const ps = `Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${marker}%'" | Where-Object { $_.ProcessId -ne $PID } | Select-Object -ExpandProperty ProcessId`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 10_000 });
  if (r.error || r.status !== 0) {
    console.log(`WARN pidsByMarker failed :: status=${String(r.status)} err=${String(r.error ?? r.stderr).slice(0, 200)}`);
    return null;
  }
  return r.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => Number.parseInt(line, 10)).filter(Number.isFinite);
}

// 收尾清理由进程 cwd / file 句柄占住时 rmSync 会抛 EBUSY——不能盖掉探针结论
// （2026-12-10 实证：FAIL 后 EBUSY 直接 crash 进程）。
function rmSyncSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true }); }
  catch (err) { console.log(`WARN rmSync ${dir} :: ${String(err)}`); }
}

// 带 30s 硬看门狗的异步段——超时报挂点并按 FAIL 计（CI 不无限等）
async function withWatchdog(name, promise, ms = 30_000) {
  const guard = sleepImpl(ms).then(() => ({ watchdog: true }));
  const raced = await Promise.race([promise, guard]);
  if (raced && raced.watchdog === true) {
    fail(`${name}.watchdog`, `>${String(ms)}ms 无进展——分段挂死`);
    return false;
  }
  return true;
}

// identity-ticks：启动时间身份锚——双读一致、纯数字（Ticks）
function probeIdentity() {
  const read = () => {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${String(process.pid)} -ErrorAction Stop).StartTime.Ticks`], { encoding: "utf8", timeout: 10_000 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const t1 = read();
  const t2 = read();
  if (t1 === null || t2 === null) return fail("probe-identity-ticks", `read failed: t1=${String(t1)} t2=${String(t2)}`);
  if (!/^\d+$/.test(t1)) return fail("probe-identity-ticks", `non-numeric: ${String(t1)}`);
  if (t1 !== t2) return fail("probe-identity-ticks", `unstable: ${String(t1)} vs ${String(t2)}`);
  pass("probe-identity-ticks", `ticks=${String(t1.slice(0, 8))}…（双读一致）`);
}

// S-shell：Git Bash 在场 + 可执行
function probeShell() {
  const whereBash = spawnSync("where.exe", ["bash"], { encoding: "utf8", timeout: 10_000 });
  const bashPath = whereBash.status === 0 ? whereBash.stdout.trim().split(/\r?\n/)[0] : null;
  if (!bashPath) return fail("probe-shell-present", `where.exe bash status=${String(whereBash.status)}`);
  const ver = spawnSync(bashPath, ["--version"], { encoding: "utf8", timeout: 10_000 });
  if (ver.status !== 0) return fail("probe-shell-present", `${String(bashPath)} --version exit=${String(ver.status)}`);
  pass("probe-shell-present", `${String(bashPath)} :: ${ver.stdout.split("\n")[0].trim()}`);
  const echo = spawnSync(bashPath, ["-c", "echo git-bash-works"], { encoding: "utf8", timeout: 10_000 });
  if (!echo.stdout.includes("git-bash-works")) {
    return fail("probe-shell-exec", JSON.stringify({ status: echo.status, out: echo.stdout, err: echo.stderr }));
  }
  pass("probe-shell-exec", echo.stdout.trim());
}

// tree-kill：bash 拉起带 marker 的 node 孙进程，cleanup 后孙进程必须归零
async function probeTreeKill() {
  const tmp = mkdtempSync(join(tmpdir(), "sdk-spike-"));
  const marker = `spiketree${String(Date.now())}`;
  const grandchild = join(tmp, "grandchild.js");
  // marker 进 argv（命令行可查）——只写文件内容时 Win32_Process 的 CommandLine
  // 不含 marker，清点会漏检（首轮实证：清点到的是查询进程自身）
  // argv[1] 是脚本路径，marker 在 argv[2]——旧写法拿 argv[1] 比较，孙进程每次都 exit(2)，
  // 树杀断言因此从未真正执行（靠 shell argv 含 marker 的计数假绿，1.8.0 传输变更后现形）。
  writeFileSync(grandchild, `// ${marker}\nconst markerArg = process.argv[2];\nif (markerArg !== "${marker}") process.exit(2);\nsetInterval(() => {}, 500);\n`);
  const env = new NodeExecutionEnv({ cwd: tmp });
  let shellPid = null;
  console.log(`PROGRESS B2 :: staged marker=${marker}`);
  const execPromise = env.exec(
    `node grandchild.js ${marker} & sleep 60`,
    { cwd: tmp, onSpawn: (pid) => { shellPid = pid; console.log(`PROGRESS B2 :: onSpawn pid=${String(pid)}`); } },
    BACKGROUND_CONTEXT,
  ).catch((err) => ({ thrown: String(err) }));
  await sleep(4000); // 等 bash 与孙进程都长出来
  const before = pidsByMarker(marker);
  const descendantsBefore = before === null ? [] : before.filter((pid) => pid !== shellPid);
  console.log(`PROGRESS B2 :: before=${JSON.stringify(before)} descendants=${JSON.stringify(descendantsBefore)} shellPid=${String(shellPid)}`);
  if (descendantsBefore.length < 1) {
    fail("probe-tree-kill", `孙进程未检出（before=${JSON.stringify(before)} shellPid=${String(shellPid)}）——树没长出来`);
    await env.cleanup(BACKGROUND_CONTEXT).catch(() => {});
    rmSyncSafe(tmp);
    return;
  }
  const cleanupStart = Date.now();
  await env.cleanup(BACKGROUND_CONTEXT).catch(() => {});
  console.log(`PROGRESS B2 :: cleanup returned in ${String(Date.now() - cleanupStart)}ms`);
  const settled = await Promise.race([execPromise.then(() => true), sleep(15_000).then(() => false)]);
  console.log(`PROGRESS B2 :: exec settled=${String(settled)}`);
  await sleep(1500); // 给 taskkill /T 与进程退出留收尾窗口
  const after = pidsByMarker(marker);
  let shellGone = false;
  if (shellPid !== null) {
    try { process.kill(shellPid, 0); } catch { shellGone = true; }
  }
  if (after !== null && after.length === 0 && settled) {
    pass("probe-tree-kill", `marker ${String(descendantsBefore.length)} 个孙进程→0，shell(pid=${String(shellPid)}) gone=${String(shellGone)}，cleanup+settle=${String(Date.now() - cleanupStart)}ms`);
  } else {
    fail("probe-tree-kill", `after=${JSON.stringify(after)}（期望 0）settled=${String(settled)} shellGone=${String(shellGone)} shellPid=${String(shellPid)}`);
  }
  rmSyncSafe(tmp);
}

async function main() {
  if (probe === "all" || probe === "shell") probeShell();

  if (probe === "all" || probe === "sdk") {
    // 基础 exec
    const env = new NodeExecutionEnv({ cwd: process.cwd() });
    const r = await env.exec("echo sdk-exec-ok", {}, BACKGROUND_CONTEXT);
    if (r.ok && r.value.exitCode === 0) pass("probe-exec-basic", `exit=${String(r.value.exitCode)}`);
    else fail("probe-exec-basic", JSON.stringify(r.ok ? r.value : r.err));
    await env.cleanup(BACKGROUND_CONTEXT).catch(() => {});

    // 轻量探针先行（树杀段若挂死不吞掉已得结论）
    probeIdentity();
    try {
      process.kill(process.ppid, 0);
      pass("probe-ppid-alive", `kill(${String(process.ppid)}, 0) 不抛——存活探测语义可用`);
    } catch (err) {
      fail("probe-ppid-alive", `kill(${String(process.ppid)}, 0) 抛出：${String(err)}`);
    }

    // 树杀（看门狗包住——cleanup/exec 任一挂死即 TIMEOUT FAIL，不拖死整个 job）
    if (!(await withWatchdog("probe-tree-kill", probeTreeKill()))) failures += 0; // FAIL 已在 watchdog 内计
  }

  console.log(failures === 0 ? "SPIKE-RESULT: ALL PASS" : `SPIKE-RESULT: ${String(failures)} FAIL`);
  process.exit(failures === 0 ? 0 : 1);
}

await main();
