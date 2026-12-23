/**
 * 每日健康检查模板纪律锁
 *
 * 9:00 任务的 prompt 真相源在 prompts/scheduled/daily-health-check.md（git 模板，
 * /确立），DB body 是运行时副本（update-scheduled-task-body.mjs 同步）。
 * 本测试锁定 加的两条数据核查纪律不被后续模板编辑误删：
 * 1. 直查系统库纪律——一律走只读查库入口（服务自报路径），不手写 sqlite3 猜路径
 *    （现场：错查孤儿库 otter.db 得「零事件」，实际在用库 245 条；
 *    纪律机制后升级为入口自报——比「先确认路径」更强，且裸 curl 设置接口已随收权失效）
 * 2. 关键数字双源验证——单源数字标注「未交叉验证」（现场：口径混排把 other:33
 *    拆散隐去，呈现失真即数据不实）
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

function readTemplate(): string {
  return readFileSync('prompts/scheduled/daily-health-check.md', 'utf8');
}

describe('每日健康检查模板纪律锁（#791 P1）', () => {
  it('直查系统库纪律存在：走只读查库入口，不手写 sqlite3 猜路径（#791 错库教训的机制升级）', () => {
    const tpl = readTemplate();
    expect(tpl).toContain('直查系统库');
    expect(tpl).toContain('query-system-db.mjs');
    expect(tpl).toContain('服务自报路径');
  });

  it('查库入口命令引号闭合（引号错位=照抄即 bash 语法错，纪律不可实操）', () => {
    const tpl = readTemplate();
    const spans = tpl.match(/`[^`\n]*query-system-db\.mjs[^`\n]*`/g) ?? [];
    expect(spans.length).toBeGreaterThanOrEqual(2);
    for (const span of spans) {
      const inner = span.slice(1, -1);
      expect((inner.match(/"/g) ?? []).length % 2).toBe(0);
    }
  });

  it('关键数字双源验证纪律存在（#791 口径混排教训）', () => {
    const tpl = readTemplate();
    expect(tpl).toContain('关键数字双源验证');
    expect(tpl).toContain('未交叉验证');
  });

  it('数据源清单完整：6 项编号齐全 + 每项含语义关键词（防误删/防改名保壳）', () => {
    const tpl = readTemplate();
    // 编号完整性：1-6 项编号齐全（防误删数据源项）
    for (const n of [1, 2, 3, 4, 5, 6]) {
      expect(tpl).toMatch(new RegExp(`^${n}\\. \\*\\*`, 'm'));
    }
    // 语义锚定（检视：只断言编号锁不住语义，条目改名换内容照样绿）
    expect(tpl).toMatch(/1\. \*\*对话历史\*\*[\s\S]*?search_memory/);
    expect(tpl).toMatch(/2\. \*\*GitHub issues \/ PRs\*\*/);
    expect(tpl).toMatch(/3\. \*\*self-healing events\*\*[\s\S]*?二维分账/);
    expect(tpl).toMatch(/4\. \*\*memory\*\*[\s\S]*?created_after/);
    expect(tpl).toMatch(/5\. \*\*RHI 健康信号\*\*[\s\S]*?api\/health\/overview/);
    expect(tpl).toMatch(/6\. \*\*signal_events\*\*[\s\S]*?query_signals/);
  });

  it('锚点抽查异体模型规则存在（#1000：同模型抽查共享盲区，P0 阈值永不触发）', () => {
    const tpl = readTemplate();
    expect(tpl).toContain('异体核对');
    expect(tpl).toContain('必须不同模型');
    expect(tpl).toContain('model_alias');
    expect(tpl).toContain('同模型抽查，置信降级');
    expect(tpl).toContain('模型对照行');
  });

  it('异体核对规则位于抽查步骤 2 上下文（防内容被移到注释区仍通过——PR #1021 检视建议）', () => {
    const tpl = readTemplate();
    // 抽查段内步骤 2 与步骤 3 之间的文本必须含核心约束
    const m = tpl.match(/2\. \*\*异体核对[\s\S]*?\n3\. \*\*/);
    expect(m).not.toBeNull();
    expect(m![0]).toContain('必须不同模型');
    expect(m![0]).toContain('model_alias');
  });

  it('观测器信噪比自监控段存在（#999：观测器自己也被观测——误报率比检出率更决定生死）', () => {
    const tpl = readTemplate();
    expect(tpl).toContain('观测器信噪比自监控');
    expect(tpl).toContain('dismiss');
    expect(tpl).toContain('不处置率');
    expect(tpl).toContain('降级');
  });

  it('关闭标准必填 + 断言豁免标注段存在（#1208：issue 生命周期契约——创建有门、关闭有环）', () => {
    const tpl = readTemplate();
    // 关闭标准：与验证断言互补，断言管「修没修好」、关闭标准管「什么时候可以关」
    expect(tpl).toContain('关闭标准必填');
    expect(tpl).toContain('关闭标准');
    // 豁免标注：无法写断言的 issue 必须显式声明，不因无断言段而静默漏检
    expect(tpl).toContain('暂不验证');
  });

  it('等你决定段存在且指令完整（F20261223mtred：搭档零操作到达 + >3 天重发决策卡）', () => {
    const tpl = readTemplate();
    // 段存在且绑定数据源（防改名换壳）
    expect(tpl).toContain('等你决定段');
    expect(tpl).toContain('list_partner_pending_matters');
    // 渲染指令：事项×天数×动作话术，按已等降序
    expect(tpl).toContain('已等');
    expect(tpl).toContain('需要你：');
    expect(tpl).toMatch(/已等天数降序/);
    // >3 天重发决策卡：PR 事项经 sourceRef 下钻重放；非 PR 事项据 payload 摘要复述不伪造按钮
    expect(tpl).toContain('>3 天的 L2 事项额外重发决策卡');
    expect(tpl).toContain('下钻原 speak 重放按钮与 submit 参数');
    expect(tpl).toContain('据 payload 摘要复述决策内容，不伪造按钮');
    // 同一 PR 多条各自独立成行（待办不做 PR 关联机制，搭档 2026-12-23 裁定）
    expect(tpl).toContain('各自独立成行');
    // 存量回退口径同算（五轮建议 1）
    expect(tpl).toContain('waitingSinceFallback=true 行同口径计算天数');
    // 空态显式（不静默省略段）
    expect(tpl).toContain('等你决定：无');
  });
});
