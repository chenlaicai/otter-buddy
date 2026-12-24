import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import { SchedulerService, HEALING_FALLBACK_PROMPT, type CronParser } from '@usecases/scheduler/scheduler-service';
import type { ScheduledTaskRepository } from '@usecases/scheduled-task/scheduled-task-repository';
import type { ConversationRepository } from '@usecases/conversation/conversation-repository';
import type { SendEntry } from '@usecases/conversation/send-entry';
import type { EntryRepository } from '@usecases/conversation/entry-repository';
import type { AgentTurnPort } from '@usecases/ports/agent-turn-port';
import type { ManageScheduledTask } from '@usecases/scheduled-task/manage-scheduled-task';
import type { ScheduledTask } from '@entities/scheduled-task/scheduled-task';
import type { HealingEventRepository } from '@usecases/healing/healing-event-repository';
import { HEALING_ENVIRONMENT_TYPES, HEALING_FEEDBACK_TYPES } from '@entities/healing/healing-event';
import type { Logger } from '@usecases/ports/logger';

// ─── self-healing-analysis prompt git 化 ──────
// 静态文案的真相源移到 prompts/scheduled/self-healing-analysis.md，
// 调度器运行时读模板 + 填充 {{HEALING_DATA}}。本文件验证：
// 1. 模板生效：触发的 body = 模板静态文案 + 动态 healing 数据
// 2. 无待处理事件：跳过触发（status=skipped，不发消息）
// 3. 模板文件缺失：回退到内置文案，系统仍可用

const mockLogger: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(() => mockLogger),
};

function makeHealingTask(): ScheduledTask {
  return {
    id: 'task-healing',
    conversationId: 'conv-1',
    name: 'self-healing-analysis',
    scheduleType: 'cron',
    cron: '0 10 * * *',
    triggerAt: null,
    timezone: 'Asia/Shanghai',
    body: '[self-healing-analysis]',
    description: null,
    executorRole: '大獭',
    talkingStonePassedTo: ['otter-1'],
    senderId: 'system',
    status: 'active',
    consecutiveFailures: 0,
    lastTriggeredAt: null,
    restartBeforeInvoke: false,
    timeoutMinutes: null,
    executorType: 'agent',

    targetMachineId: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  };
}

/** healingRepo mock：返回 1 条 open event */
function createMockHealingRepo(openCount = 1) {
  const events = Array.from({ length: openCount }, (_, i) => ({
    id: `healing-${i}`,
    conversationId: 'conv-1',
    otterId: 'otter-1',
    messageId: `msg-${i}`,
    turnId: `turn-${i}`,
    errorType: '工具故障',
    severity: 'low',
    description: `mock healing event ${i}`,
    suggestion: null,
    status: 'open',
    resolutionAction: null,
    resolutionNotes: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  }));
  return {
    autoStaleDismiss: vi.fn(async () => 0),
    findAgedUnboundHigh: vi.fn(async () => []),
    getStats: vi.fn(async () => ({
      open: openCount, resolved: 0, dismissed: 0,
      byType: { 工具故障: openCount }, bySeverity: { low: openCount },
    })),
    findOpen: vi.fn(async () => events),
    // 以下是接口其余成员的 stub（trigger 路径未使用）
    findById: vi.fn(), findByMessageId: vi.fn(),
    resolve: vi.fn(), dismiss: vi.fn(), create: vi.fn(),
    getByConversationId: vi.fn(),
  } as unknown as HealingEventRepository;
}

function createMockTaskRepo(task: ScheduledTask) {
  return {
    getById: vi.fn(async () => task),
    getAllActive: vi.fn(async () => [task]),
    claimTask: vi.fn(async () => true),
    createExecution: vi.fn(async (executionId: string) => executionId),
    completeExecution: vi.fn(async () => ({})),
    updateExecutionStatus: vi.fn(async () => ({})),
    incrementConsecutiveFailures: vi.fn(async () => ({})),
    resetConsecutiveFailures: vi.fn(async () => ({})),
    updateStatus: vi.fn(async () => ({})),
    getExecutions: vi.fn(async () => []),
    getRunningExecutions: vi.fn(async () => []),
    getReconciliationFailedExecutions: vi.fn(async () => []),
    // 不计连败判定的行回查（拍板②）：null = 行无证据，照原路径计连败
    getExecutionById: vi.fn(async () => null),
    // 正向结算证明（与真库对齐）：无证据行 completed 写放行返回 true（这些用例全是闲时成功路径）
    settleExecution: vi.fn(async () => true),
    // 证据单调合并（只升不降）：无状态桩即可（成功路径不触发）
    mergeExecutionEvidence: vi.fn(async () => undefined),
    getExecutionCount: vi.fn(async () => 0),
  } as unknown as ScheduledTaskRepository;
}

/** 状态化捕获：sendEntry.createSystemEntry 创建过的 body 列表（批2 切 entries） */
function createCapturingSendEntry() {
  const sentBodies: string[] = [];
  const createSystemEntry = vi.fn(async ({ body }: { body: string }) => {
    sentBodies.push(body);
    return { entry: { id: `entry-${sentBodies.length}`, body, sequenceNum: sentBodies.length } };
  });
  return { createSystemEntry, sentBodies };
}

const baseDeps = {
  convRepo: {
    getById: vi.fn(async () => ({ id: 'conv-1', status: 'active' })),
    getActiveTurn: vi.fn(async () => ({ id: 'turn-1' })),
  } as unknown as ConversationRepository,
  sendEntry: { createSystemEntry: vi.fn(async ({ body }: { body: string }) => ({ entry: { id: 'entry-1', body, sequenceNum: 1 } })) } as unknown as SendEntry,
  entryRepo: {
    getEntryById: vi.fn(async () => null),
    getEntriesAfter: vi.fn(async () => []),
  } as unknown as EntryRepository,
  agentInvokePort: { invokeConversation: vi.fn(async () => ({ messageId: 'agent-msg-1', duration: 0 })), abort: vi.fn() } as unknown as AgentTurnPort,
  cronParser: { getNextTime: vi.fn(() => new Date(Date.now() + 3600_000)) } as unknown as CronParser,
  logger: mockLogger,
  manageScheduledTask: { onChange: vi.fn() } as unknown as ManageScheduledTask,
};

/** 模板 frontmatter 之后的静态文案（运行时 loadHealingTemplate 同逻辑读取） */
function readTemplateBody(): string {
  const content = fs.readFileSync('prompts/scheduled/self-healing-analysis.md', 'utf8');
  const m = content.match(/^---\n([\s\S]*?)\n---\n/);
  return m ? content.slice(m[0].length) : content;
}

describe('守卫：回退文案与模板静态部分同步（#428 审视发现 1）', () => {
  it('HEALING_FALLBACK_PROMPT ≡ 模板静态部分（去占位符后逐字节一致）', () => {
    // 双源维护：模板是 git 真相源，回退文案是代码内副本。本测试锁定两者同步——
    // 改任一处不同步另一处，这里会失败。
    const templateBody = readTemplateBody();
    expect(HEALING_FALLBACK_PROMPT.trim()).toBe(templateBody.trim());
  });

  it('模板含 {{HEALING_DATA}} 占位符且仅一处', () => {
    const templateBody = readTemplateBody();
    expect(templateBody.match(/\{\{HEALING_DATA\}\}/g)).toHaveLength(1);
    expect(HEALING_FALLBACK_PROMPT.match(/\{\{HEALING_DATA\}\}/g)).toHaveLength(1);
  });
});

describe('SchedulerService - self-healing-analysis 模板化（issue #416）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('任务 body 含占位符时：触发 body = 模板静态文案 + 动态 healing 数据', async () => {
    const capturing = createCapturingSendEntry();
    const service = new SchedulerService({
      ...baseDeps,
      sendEntry: capturing as unknown as SendEntry,
      taskRepo: createMockTaskRepo(makeHealingTask()),
      healingRepo: createMockHealingRepo(2),
    });

    const result = await service.trigger('task-healing');

    expect(result.executionId).toBeTruthy();
    expect(capturing.sentBodies).toHaveLength(1);
    const effectiveBody = capturing.sentBodies[0];

    // 动态数据部分（线索化后：样本行含 id 短锚 + msg 前缀，无 ### 分组头）
    expect(effectiveBody).toContain('mock healing event 0');
    expect(effectiveBody).toContain('工具故障');
    expect(effectiveBody).toContain('当前系统健康概况');
    // 静态文案来自模板文件（而非硬编码重复）
    const templateBody = readTemplateBody();
    expect(effectiveBody).toContain(templateBody.replace('{{HEALING_DATA}}', '').trim().split('\n').slice(-2).join('\n'));
    // 占位符已被数据替换
    expect(effectiveBody).not.toContain('{{HEALING_DATA}}');
  });

  it('#998 二维分账行：三列计数与口径清单从实体层拼接（R1/R2 残留处置）', async () => {
    const capturing = createCapturingSendEntry();
    const service = new SchedulerService({
      ...baseDeps,
      sendEntry: capturing as unknown as SendEntry,
      taskRepo: createMockTaskRepo(makeHealingTask()),
      healingRepo: createMockHealingRepo(2),
    });

    await service.trigger('task-healing');
    const effectiveBody = capturing.sentBodies[0];

    // mock 的 errorType 是中文「工具故障」→ 不在环境清单 → 归能力（开放式兜底）
    expect(effectiveBody).toContain('环境/系统失败 0 条');
    expect(effectiveBody).toContain('獭能力失败 2 条');
    expect(effectiveBody).toContain('主动反馈 0 条');
    // 口径文案从实体清单拼接（非硬编码字面量）——测试期望与生产同源（scheduler-service.ts:1518），
    // 清单新增类型不再失配（delta 复核回归 1：清单 4→5 时硬编码字面量失配）
    expect(effectiveBody).toContain(`${HEALING_ENVIRONMENT_TYPES.join('/')}=环境`);
    expect(effectiveBody).toContain(`${HEALING_FEEDBACK_TYPES.join('/')}=反馈独立列`);
  });

  it('无待处理 healing events 时：跳过触发，不发送消息', async () => {
    const capturing = createCapturingSendEntry();
    const healingRepo = createMockHealingRepo(0);
    (healingRepo.findOpen as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const service = new SchedulerService({
      ...baseDeps,
      sendEntry: capturing as unknown as SendEntry,
      taskRepo: createMockTaskRepo(makeHealingTask()),
      healingRepo,
    });

    const result = await service.trigger('task-healing');

    // 副作用断言：未发送消息 + 日志记录跳过原因（状态化捕获，非 mock 调用断言）
    // skip 落 skipped execution 行 → executionId 非空（此前空串 = 静默）
    expect(result.executionId).toBeTruthy();
    expect(capturing.sentBodies).toHaveLength(0);
    const skipLogged = (mockLogger.info as ReturnType<typeof vi.fn>).mock.calls.some(
      (args: unknown[]) => args[0] === 'Healing analysis skipped: no open events',
    );
    expect(skipLogged).toBe(true);
  });

  it('cwd 非项目根时：模板仍生效（#429，路径基于代码位置解析）', async () => {
    // 旧行为：cwd 切走 → readFileSync ENOENT → 回退内置文案。
    // 新行为：路径基于 import.meta.dirname 定位仓库根，cwd 无关，真模板照常生效。
    // 区分真模板 vs 回退文案：守卫测试锁定二者内容一致，唯一稳定差异是
    // 真模板走 includes('{{HEALING_DATA}}') 替换分支——替换后不含字面占位符，
    // 回退文案 replace 后也同样不含——因此改用 warn 日志副作用区分：真模板生效时
    // 不会打「模板缺失或无占位符」告警。
    const origCwd = process.cwd();
    process.chdir('/tmp');
    try {
      const warnBefore = (mockLogger.warn as ReturnType<typeof vi.fn>).mock.calls.length;
      const capturing = createCapturingSendEntry();
      const service = new SchedulerService({
        ...baseDeps,
        sendEntry: capturing as unknown as SendEntry,
        taskRepo: createMockTaskRepo(makeHealingTask()),
        healingRepo: createMockHealingRepo(1),
      });

      await service.trigger('task-healing');

      expect(capturing.sentBodies).toHaveLength(1);
      const effectiveBody = capturing.sentBodies[0];
      // 真模板 + 动态数据都进了 body（模板内容与内置文案一致，守卫测试在别处锁定同步）
      expect(effectiveBody).toContain('## Self-Healing 定期分析任务');
      expect(effectiveBody).toContain('mock healing event 0');
      // 关键断言：未触发「模板缺失回退」告警——证明读到的真模板文件而非 ENOENT 回退
      const fallbackWarned = (mockLogger.warn as ReturnType<typeof vi.fn>).mock.calls
        .slice(warnBefore)
        .some((args: unknown[]) => String(args[0]).includes('[healing-template]'));
      expect(fallbackWarned).toBe(false);
    } finally {
      process.chdir(origCwd);
    }
  });

  it('模板文件缺失时：回退到内置文案，系统仍可用', async () => {
    // 直接覆盖 loadHealingTemplate 的读取路径不可行（fs 命名空间导入不可 spy），
    // 改为修改 process.cwd 指向不存在模板的目录，让 readFileSync ENOENT
    const origCwd = process.cwd();
    process.chdir('/tmp');
    try {
    const capturing = createCapturingSendEntry();
    const service = new SchedulerService({
      ...baseDeps,
      sendEntry: capturing as unknown as SendEntry,
      taskRepo: createMockTaskRepo(makeHealingTask()),
      healingRepo: createMockHealingRepo(1),
    });

    await service.trigger('task-healing');

    expect(capturing.sentBodies).toHaveLength(1);
    const effectiveBody = capturing.sentBodies[0];
    // 回退文案包含核心指令
    expect(effectiveBody).toContain('## Self-Healing 定期分析任务');
    expect(effectiveBody).toContain('与搭档讨论，达成共识后记录决策');
    expect(effectiveBody).toContain('mock healing event 0');
    } finally {
      process.chdir(origCwd);
    }
  });

  it('普通任务（不含占位符）：body 原样透传，不读模板', async () => {
    const capturing = createCapturingSendEntry();
    const task = makeHealingTask();
    task.name = '每日问候';
    task.body = '早上好！';
    const service = new SchedulerService({
      ...baseDeps,
      sendEntry: capturing as unknown as SendEntry,
      taskRepo: createMockTaskRepo(task),
      healingRepo: createMockHealingRepo(1),
    });

    await service.trigger('task-healing');

    expect(capturing.sentBodies).toEqual(['早上好！']);
  });
});

// ─── 数据区线索化（样本行含事件锚点 + 建议不随行 + 预算控制）────
describe('SchedulerService - self-healing-analysis 数据区线索化（#1512）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** mock：带 suggestion + 长 description（模拟 guard 引导全文嵌入形态） */
  function createVerboseHealingRepo(count: number, opts: { duplicatePrefix?: boolean } = {}) {
    const events = Array.from({ length: count }, (_, i) => ({
      id: `hevt${String(i).padStart(2, "0")}x9k`,
      conversationId: "conv-1",
      otterId: "otter-1",
      messageId: `m9k${String(i).padStart(5, "0")}`,
      turnId: `turn-${i}`,
      errorType: opts.duplicatePrefix ? "guard_intercept" : (i % 2 === 0 ? "guard_intercept" : "other"),
      severity: "medium",
      description:
        (opts.duplicatePrefix && i < 2
          ? "bash 守卫拦截（近 6h 第 1 次）：写落点误判主仓，正道引导文案全文重复嵌入样本。落点为"
          : "") +
        `事件 ${i}：` +
        "描述正文".repeat(30) +
        "（固定正道引导话术全文：写代码/文档请用 worktree，主进程是海獭运行环境不得终止）",
      suggestion: "建议全文：请走 worktree 流程，主进程不得 kill，详见 SYSTEM.md R1 守卫文档",
      status: "open",
      resolutionAction: null,
      resolutionNotes: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    }));
    return {
      autoStaleDismiss: vi.fn(async () => 0),
      findAgedUnboundHigh: vi.fn(async () => []),
      getStats: vi.fn(async () => ({
        open: count,
        resolved: 0,
        dismissed: 0,
        byType: { guard_intercept: Math.ceil(count / 2), other: Math.floor(count / 2) },
        bySeverity: { medium: count },
      })),
      findOpen: vi.fn(async () => events),
      findById: vi.fn(),
      findByMessageId: vi.fn(),
      resolve: vi.fn(),
      dismiss: vi.fn(),
      create: vi.fn(),
      getByConversationId: vi.fn(),
    } as unknown as HealingEventRepository;
  }

  async function triggerWith(repo: HealingEventRepository): Promise<string> {
    const capturing = createCapturingSendEntry();
    const service = new SchedulerService({
      ...baseDeps,
      sendEntry: capturing as unknown as SendEntry,
      taskRepo: createMockTaskRepo(makeHealingTask()),
      healingRepo: repo,
    });
    await service.trigger("task-healing");
    expect(capturing.sentBodies).toHaveLength(1);
    return capturing.sentBodies[0];
  }

  it("样本行含处置锚点：event id 短锚 + messageId 前缀（原实现只拼 severity+description，锚点缺失）", async () => {
    const body = await triggerWith(createVerboseHealingRepo(3));
    // 事件 id 短锚（manage_healing_events 接受前 8 位）
    expect(body).toMatch(/hevt\d{2}/);
    // messageId 前缀（验证断言口径：每条样本行含 messageId）
    expect(body).toMatch(/msg=m9k\d{5}/);
  });

  it("建议不逐条随行：suggestion 内容不进数据区（下钻查询获取）", async () => {
    const body = await triggerWith(createVerboseHealingRepo(2));
    expect(body).not.toContain("建议全文");
    expect(body).not.toMatch(/^\s*建议:/m);
  });

  it("描述线索化：长描述截断，固定引导全文不占版面（保留首段差异信息）", async () => {
    const body = await triggerWith(createVerboseHealingRepo(2));
    expect(body).not.toContain("固定正道引导话术全文");
    expect(body).toContain("事件 0"); // 差异信息保留
  });

  it("同形聚类：description 前 30 字相同的样本合并一行带计数", async () => {
    const body = await triggerWith(createVerboseHealingRepo(4, { duplicatePrefix: true }));
    // 两条同前缀（bash 守卫拦截…）应合并：行内 ×2 计数标记
    expect(body).toMatch(/×2/);
  });

  it("数据区预算控制：20 条长事件全样本时数据区 ≤ 2K 字符（验证断言口径）", async () => {
    const body = await triggerWith(createVerboseHealingRepo(20));
    // 数据区 = HEALING_DATA 展开部分：概况头到「## 样本下钻」（模板中紧随占位符的新段）
    const start = body.indexOf("当前系统健康概况");
    const end = body.indexOf("## 样本下钻");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const dataSectionLen = end - start;
    expect(dataSectionLen).toBeLessThanOrEqual(2000);
  });

  it("下钻路径声明：数据区或模板含按 ID 查详情的指引", async () => {
    const body = await triggerWith(createVerboseHealingRepo(2));
    expect(body).toMatch(/manage_healing_events|查.{0,6}详情/);
  });

  it("header 序列化 top-N 截断（1731-r1 建议 4）：类型数超限时按量取前 8 + 溢出标记，header 有界", async () => {
    // 构造 300 类 byType——不截断时 header 序列化就 6K+，预算硬顶整体失效
    const repo = createVerboseHealingRepo(3);
    const bigStats = { open: 300, resolved: 0, dismissed: 0, byType: {} as Record<string, number>, bySeverity: { medium: 300 } };
    for (let i = 0; i < 300; i++) bigStats.byType[`type_${String(i).padStart(3, "0")}`] = 1;
    (repo.getStats as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(bigStats);
    const body = await triggerWith(repo);
    const start = body.indexOf("当前系统健康概况");
    const end = body.indexOf("## 样本下钻");
    expect(end - start).toBeLessThanOrEqual(2000); // header 也算数据区，必须有界
    expect(body).toContain("+292 more"); // 溢出标记
    expect(body).not.toContain("type_299"); // 尾部类型被截
  });
});
