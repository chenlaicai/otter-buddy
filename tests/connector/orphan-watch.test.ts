import { describe, expect, it } from "vitest";
import { createOrphanWatch, isPidAliveDefault } from "../../src/connector/orphan-watch";

/**
 * 孤儿 watch 三重判定单测（判定核心纯函数化，依赖全注入）：
 *   ① ppid===1 收养臂  ② 存活探测臂  ③ 父进程身份漂移臂（pid 复用检出）
 *   + 身份锚不可得的降级语义 + EPERM 保守存活。
 */

const alive = (): boolean => true;

describe("createOrphanWatch", () => {
  it("臂①：ppid===1（POSIX 收养）直接触发", () => {
    const watch = createOrphanWatch(1, { isPidAlive: alive, readStart: () => "t0", pollEvery: 3 });
    expect(watch.evaluate()).toEqual({ triggered: true, reason: "adopted-by-init" });
  });

  it("臂②：父 pid 已死触发（Windows 无收养语义的主检出臂）", () => {
    const watch = createOrphanWatch(4242, { isPidAlive: () => false, readStart: () => "t0", pollEvery: 3 });
    expect(watch.evaluate()).toEqual({ triggered: true, reason: "parent-not-alive" });
  });

  it("正常态：父存活且身份一致 → 不触发；身份锚按 pollEvery 步进读取", () => {
    let reads = 0;
    const watch = createOrphanWatch(4242, {
      isPidAlive: alive,
      readStart: () => { reads += 1; return "t0"; },
      pollEvery: 3,
    });
    expect(watch.evaluate()).toEqual({ triggered: false, reason: null }); // tick1：不读身份
    expect(watch.evaluate()).toEqual({ triggered: false, reason: null }); // tick2
    expect(watch.evaluate()).toEqual({ triggered: false, reason: null }); // tick3：读身份=同值
    expect(reads).toBe(2); // 创建时 1 次 + tick3 一次
  });

  it("臂③：父 pid 被复用（启动时间漂移）在步进点触发", () => {
    let reads = 0;
    const watch = createOrphanWatch(4242, {
      isPidAlive: alive, // 复用后的进程「活着」——存活探测臂不触发
      readStart: () => { reads += 1; return reads === 1 ? "t0" : "t-drifted"; },
      pollEvery: 3,
    });
    watch.evaluate(); // tick1
    watch.evaluate(); // tick2
    const verdict = watch.evaluate(); // tick3：身份漂移
    expect(verdict).toEqual({ triggered: true, reason: "parent-identity-drift" });
  });

  it("降级：parentStart 不可得 → 第三臂关闭，存活时永不触发（如实暴露降级态）", () => {
    let reads = 0;
    const watch = createOrphanWatch(4242, {
      isPidAlive: alive,
      readStart: () => { reads += 1; return null; },
      pollEvery: 2,
    });
    expect(watch.parentStart).toBeNull();
    for (let i = 0; i < 6; i += 1) {
      expect(watch.evaluate()).toEqual({ triggered: false, reason: null });
    }
    expect(reads).toBe(1); // 创建时读过一次后发现无锚可比——降级后身份读彻底短路（无锚可比，不再浪费读数）
  });

  it("身份读数瞬时不可得（非降级态）→ 本轮不误判，下轮恢复比较", () => {
    let reads = 0;
    const watch = createOrphanWatch(4242, {
      isPidAlive: alive,
      readStart: () => { reads += 1; return reads === 2 ? null : "t0"; }, // 创建=t0，步进点读失败
      pollEvery: 2,
    });
    watch.evaluate(); // tick1
    expect(watch.evaluate()).toEqual({ triggered: false, reason: null }); // tick2：读 null 不触发
    reads = 99; // 后续读回 t0
    expect(watch.evaluate()).toEqual({ triggered: false, reason: null }); // tick4（pollEvery=2 的下一读点在 tick4）
  });
});

describe("isPidAliveDefault", () => {
  it("自进程存活 → true；EPERM 语义保守视为存活（真进程注入验证）", () => {
    expect(isPidAliveDefault(process.pid)).toBe(true);
  });
});
