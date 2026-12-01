#!/usr/bin/env node
// Windows runner 上的连接器执行底座探针——CI「windows-connector」job 专用。
// 两项实证（结论进 CI 日志，供平台适配实现取证）：
//   S-shell  Git Bash 可用性（SDK shell 解析的前置依赖；探 where + 版本 + 真执行）
//   S-sdk    pi-durable NodeExecutionEnv 在 Windows 的实际语义：
//            B1 基础 exec（shell 解析 → bash -c 链）
//            B2 树杀（bash 及其 node 孙进程在 cleanup 后必须全灭——Win32_Process 按
//               命令行 marker 清点，防「杀父不死孙」假绿）
//            B3 进程启动时间身份锚（PowerShell StartTime.Ticks 双读一致且为纯数字
//               ——台账/孤儿判定的 pid 复用防护数据源）
//            B4 ppid 存活探测（process.kill(ppid, 0) 在 Windows 的语义确认）
// 退出码：0=全过（PASS 才算过），1=存在 FAIL。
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

// 按 marker 清点进程（PowerShell CIM 查询命令行）——返回命中数；查询失败返回 -1
function countByMarker(marker) {
  const ps = `Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${marker}%'" | Measure-Object | Select-Object -ExpandProperty Count`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8" });
  if (r.status !== 0) return -1;
  const n = Number.parseInt(r.stdout.trim(), 10);
  return Number.isFinite(n) ? n : -1;
}

// B3：启动时间身份锚——双读一致、纯数字（Ticks）
function probeIdentity() {
  const read = () => {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${process.pid} -ErrorAction Stop).StartTime.Ticks`], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const t1 = read();
  const t2 = read();
  if (t1 === null || t2 === null) return fail("B3.identity-ticks", `read failed: t1=${t1} t2=${t2}`);
  if (!/^\d+$/.test(t1)) return fail("B3.identity-ticks", `non-numeric: ${t1}`);
  if (t1 !== t2) return fail("B3.identity-ticks", `unstable: ${t1} vs ${t2}`);
  pass("B3.identity-ticks", `ticks=${t1.slice(0, 8)}…（双读一致）`);
}

// S-shell：Git Bash 在场 + 可执行
function probeShell() {
  const whereBash = spawnSync("where.exe", ["bash"], { encoding: "utf8" });
  const bashPath = whereBash.status === 0 ? whereBash.stdout.trim().split(/\r?\n/)[0] : null;
  if (!bashPath) return fail("S-shell.present", `where.exe bash status=${whereBash.status}`);
  const ver = spawnSync(bashPath, ["--version"], { encoding: "utf8" });
  if (ver.status !== 0) return fail("S-shell.present", `${bashPath} --version exit=${ver.status}`);
  pass("S-shell.present", `${bashPath} :: ${ver.stdout.split("\n")[0].trim()}`);
  const echo = spawnSync(bashPath, ["-c", "echo git-bash-works"], { encoding: "utf8" });
  if (!echo.stdout.includes("git-bash-works")) {
    return fail("S-shell.exec", JSON.stringify({ status: echo.status, out: echo.stdout, err: echo.stderr }));
  }
  pass("S-shell.exec", echo.stdout.trim());
}

// S-sdk：SDK exec / 树杀 / 存活探测
async function probeSdk() {
  // B1 基础 exec
  {
    const env = new NodeExecutionEnv({ cwd: process.cwd() });
    const r = await env.exec("echo sdk-exec-ok", {}, BACKGROUND_CONTEXT);
    if (r.ok && r.value.exitCode === 0) pass("B1.exec-basic", `exit=${r.value.exitCode}`);
    else fail("B1.exec-basic", JSON.stringify(r.ok ? r.value : r.err));
    await env.cleanup(BACKGROUND_CONTEXT).catch(() => {});
  }

  // B2 树杀：bash 拉起带 marker 的 node 孙进程，cleanup 后按 marker 清点必须归零
  {
    const tmp = mkdtempSync(join(tmpdir(), "sdk-spike-"));
    const marker = `spiketree${Date.now()}`;
    const grandchild = join(tmp, "grandchild.js");
    writeFileSync(grandchild, `// ${marker}\nsetInterval(() => {}, 500);\n`);
    const env = new NodeExecutionEnv({ cwd: tmp });
    let shellPid = null;
    const execPromise = env.exec(
      `node grandchild.js & child=$!; sleep 60`,
      { cwd: tmp, onSpawn: (pid) => { shellPid = pid; } },
      BACKGROUND_CONTEXT,
    ).catch((err) => ({ thrown: String(err) }));
    await sleep(4000); // 等 bash 与孙进程都长出来
    const before = countByMarker(marker);
    if (before < 1) {
      fail("B2.tree-kill", `marker 进程未检出（before=${before}）——树没长出来，探针自身问题`);
      await env.cleanup(BACKGROUND_CONTEXT).catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
      return;
    }
    const cleanupStart = Date.now();
    await env.cleanup(BACKGROUND_CONTEXT).catch(() => {});
    const settled = await Promise.race([execPromise.then(() => true), sleep(15000).then(() => false)]);
    const cleanupMs = Date.now() - cleanupStart;
    await sleep(1500); // 给 taskkill /T 与进程退出留收尾窗口
    const after = countByMarker(marker);
    const shellGone = shellPid !== null && process.kill(shellPid, 0) === undefined ? false : true;
    if (after === 0 && settled && cleanupMs < 15000) {
      pass("B2.tree-kill", `marker ${before}→0，shell(pid=${shellPid}) 已退出=${shellGone}，cleanup+settle=${cleanupMs}ms`);
    } else {
      fail("B2.tree-kill", `after=${after}（期望 0）settled=${settled} cleanupMs=${cleanupMs} shellGone=${shellGone}`);
    }
    rmSync(tmp, { recursive: true, force: true });
  }

  // B4 ppid 存活探测语义（自进程的父必然在场 → kill(ppid,0) 应不抛）
  try {
    process.kill(process.ppid, 0);
    pass("B4.ppid-alive-probe", `kill(${process.ppid}, 0) 不抛——存活探测语义可用`);
  } catch (err) {
    fail("B4.ppid-alive-probe", `kill(${process.ppid}, 0) 抛出：${String(err)}`);
  }
}

if (probe === "all" || probe === "shell") probeShell();
if (probe === "all" || probe === "sdk") await probeSdk();
if (probe === "all" || probe === "identity") probeIdentity();
else if (probe === "sdk") probeIdentity(); // sdk 探针组合里带上身份锚（回收/孤儿判定同源）

console.log(failures === 0 ? "SPIKE-RESULT: ALL PASS" : `SPIKE-RESULT: ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
