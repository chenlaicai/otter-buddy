/**
 * Matter 工具（list_matters / transition_matter；register_matter；
 * matter_sweep 跨对话停滞扫描——未闭环扫描升格的确定性数据源）。
 *
 * 通道 A 代执行：搭档对话直复裁决后，被唤醒獭用本工具代执行板上迁移——
 * `on_behalf_of='partner'` 声明代搭档执行（resolution 必填「代搭档执行：<原话>」留痕），
 * 非 owner 獭代 owner 执行同理（`on_behalf_of=<ownerId>`）。不声明 = 獭以自己身份。
 * 空窗期裁决仍走对话直复（通道 A），板上按钮（通道 B）在 
 *
 * 权限模型：守卫在 TransitionMatter usecase（矩阵 + 触发者身份 + 宣告权三层），
 * 工具层透传代执行声明，不做身份判定。
 */

import type { ToolContext, AgentTool } from "@usecases/ports/agent-tools";
import { textResponse, errorResponse } from "@usecases/ports/agent-tools";
import type { MatterRepository } from "@usecases/matter/matter-repository";
import { ListMatters } from "@usecases/matter/list-matters";
import { TransitionMatter, type TransitionMatterInput } from "@usecases/matter/transition-matter";
import { RegisterMatter, matterShortAnchor } from "@usecases/matter/register-matter";
import { MatterSweep, ZOMBIE_STALL_THRESHOLD_HOURS, type MatterSweepStall, type MatterSweepStalledRow, type MatterTerminalEvidenceReader, type MatterTerminalReconciliationOptions, type MatterTerminalReconciliationResult, type MatterTerminalReconciliationItem } from "@usecases/matter/matter-sweep";
import type { MatterCarrierKind, MatterMergeTarget, MatterState } from "@entities/matter/matter";
import { GhPullRequestEvidenceReader } from "@frameworks/github/gh-pull-request-evidence";

const VALID_STATES: readonly string[] = [
  'OPEN', 'WAITING_OTTER', 'WAITING_PARTNER', 'DONE_PENDING_CONFIRM',
  'CLOSED', 'SUPERSEDED', 'ABANDONED',
];

/** 短 ID 解析：M-xxx 前缀或 UUID 前 8 位 → 本对话完整 ID（query 回显用短锚） */
async function resolveMatterId(
  ctx: ToolContext,
  matterRepo: MatterRepository,
  idOrAnchor: string,
): Promise<{ id: string } | { error: string }> {
  const raw = idOrAnchor.trim();
  // 完整 UUID 直用（幂等——findById 校验存在性）
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return { id: raw };
  }
  const prefix = raw.replace(/^M-/i, '');
  if (!/^[0-9a-f]{8}$/i.test(prefix)) {
    return { error: `ID「${raw}」不是合法 matter 锚（M-xxxxxxxx 或完整 UUID）。用 list_matters 查清单拿锚。` };
  }
  const candidates = await matterRepo.findByConversation(ctx.conversationId, undefined, 200);
  const hit = candidates.filter(m => m.id.startsWith(prefix));
  if (hit.length === 0) {
    return { error: `锚「${raw}」在本对话 matters 中无匹配。用 list_matters 确认。` };
  }
  if (hit.length > 1) {
    return { error: `锚「${raw}」命中 ${hit.length} 条，请用完整 UUID。` };
  }
  return { id: hit[0].id };
}

/** list_matters：本对话待办清单（open 列表；只读呈现给獭查板） */
export function createListMattersTool(ctx: ToolContext, matterRepo: MatterRepository): AgentTool {
  const exec = async (_id: string, params: Record<string, unknown>): Promise<ReturnType<typeof textResponse>> => {
    const listMatters = new ListMatters(matterRepo);
    const includeClosed = params.include_closed === true;
    const rawLimit = params.limit === undefined ? 50 : Number(params.limit);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.trunc(rawLimit)) : 50;
    const rows = includeClosed
      ? await listMatters.byConversation(ctx.conversationId, undefined, limit + 1)
      : await listMatters.openByConversation(ctx.conversationId, limit + 1);
    const truncated = rows.length > limit;
    const matters = rows.slice(0, limit);
    if (matters.length === 0) {
      return textResponse(includeClosed ? "（本对话无 matters 记录）" : "（本对话待办板为空——无未闭环事项）");
    }
    const lines = matters.map(m =>
      `[${matterShortAnchor(m.id)}] ${m.title}\n` +
      `  状态: ${m.state}${m.level ? ` · ${m.level}` : ''}${m.closureKind ? ` · ${m.closureKind}` : ''}${m.ownerOtterId ? ` · owner=${m.ownerOtterId.slice(0, 8)}` : ''}\n` +
      (m.carrierKind ? `  载体: ${formatCarrier(m.carrierKind, m.carrierRef)}\n` : '') +
      (m.mergeTarget ? `  合入目标: https://github.com/${m.mergeTarget.repository}/pull/${m.mergeTarget.number} · sourceRef=${m.mergeTarget.sourceRef}\n` : '') +
      (m.waitingOn ? `  等待: ${m.waitingOn}${m.waitingFor ? `（${m.waitingFor}）` : ''}\n` : '') +
      (m.resolution ? `  结果: ${m.resolution.length > 100 ? m.resolution.slice(0, 100) + '…' : m.resolution}` : ''),
    );
    return textResponse(`matters（${matters.length} 件${includeClosed ? '，含已闭环' : '，未闭环'}）：\n${lines.join('\n')}`
      + (truncated ? `\n（已达 ${limit} 件上限，清单截断；禁止据此判定无关联，请提高 limit 复扫。）` : ''));
  };
  return {
    name: "list_matters",
    description: "查询本对话的待办清单（matters 表——未闭环事情台账）. When: 獭查板/接班时了解本对话未闭环事项；通道 A 对话直复裁决前确认搭档回复对应哪件 matter；搭档问「我有什么待办/把待办列清楚」时的本对话呈报面（跨对话等搭档动作件搭配 list_partner_pending_matters，勿用 matter_sweep 充数）. Not for: 迁移状态（用 transition_matter）/ 跨对话查询（matters 按对话隔离）. Output: open 事项列表（短锚 M-xxx/标题/状态/等待方）；达到 limit 会显式标清单截断，截断时禁止据此判定无关联，须提高 limit 复扫.",
    parameters: {
      type: "object",
      properties: {
        include_closed: { type: "boolean", description: "true 时含已闭环事项（翻案查看用）；缺省 false 只列未闭环" },
        limit: { type: "number", description: "返回条数上限（默认 50）" },
      },
    },
    execute: exec,
  };
}

/** closure_kind 参数校验（影响宣告权分流，非法值显式报错不静默吞） */
function validateClosureKindParam(params: Record<string, unknown>): string | null {
  if (params.closure_kind === undefined) return null;
  const kind = (params.closure_kind as string | undefined)?.trim();
  if (kind !== 'fact' && kind !== 'decision') {
    return `[错误] closure_kind 只能是 'fact'（事实型——owner 可携机器证据直关 L2）或 'decision'（判断型——搭档确认闸），不传=不改存量值。`;
  }
  return null;
}

/** transition 的载体参数校验（拆出控 validateTransitionParams 复杂度）：ref 单传不搭配 kind 报错防误 */
function validateCarrierParams(params: Record<string, unknown>): string | null {
  const carrierKind = (params.carrier_kind as string | undefined)?.trim();
  const carrierRef = (params.carrier_ref as string | undefined)?.trim();
  if (carrierRef && !carrierKind) {
    return "[错误] carrier_ref 必须搭配 carrier_kind 一起传——载体补救是「种类+引用」成对声明。";
  }
  return null;
}

/** transition 的载体 patch 解析（拆出控 buildTransitionInput 复杂度）：kind 传入才生效（usecase 校验形态） */
function parseCarrierPatch(params: Record<string, unknown>): { carrierKind?: MatterCarrierKind; carrierRef?: string | null } {
  if (params.carrier_kind === undefined) return {};
  const carrierKind = (params.carrier_kind as string).trim() as MatterCarrierKind;
  const carrierRef = params.carrier_ref !== undefined ? ((params.carrier_ref as string).trim() || null) : undefined;
  return { carrierKind, carrierRef };
}

/** transition_matter 参数校验（拆出控 exec 复杂度） */
function validateTransitionParams(params: Record<string, unknown>): string | null {
  const to = params.to as string | undefined;
  if (!to || !VALID_STATES.includes(to)) {
    return `[错误] to 必须是合法状态：${VALID_STATES.join(' / ')}。`;
  }
  const kindError = validateClosureKindParam(params);
  if (kindError) return kindError;
  const carrierError = validateCarrierParams(params);
  if (carrierError) return carrierError;
  const resolution = (params.resolution as string | undefined)?.trim();
  if (to === 'SUPERSEDED' && !resolution) {
    return "[错误] 迁移到 SUPERSEDED 必须填 resolution（被哪件新 matter 取代——写新 matter 的短锚或标题）。";
  }
  if ((to === 'CLOSED' || to === 'ABANDONED' || to === 'DONE_PENDING_CONFIRM') && !resolution) {
    return "[错误] 闭环类迁移（CLOSED/ABANDONED/DONE_PENDING_CONFIRM）必须填 resolution——结果/理由留痕是宣告权分权的审计面。";
  }
  return null;
}

/** transition 成功回执文本（拆出控 exec 复杂度） */
function buildTransitionEcho(m: { id: string; title: string; state: string; resolution: string | null; waitingOn: string | null; waitingFor: string | null }): string {
  return `[matter] ${matterShortAnchor(m.id)}「${m.title}」→ ${m.state}` +
    (m.resolution ? `\n  结果: ${m.resolution}` : '') +
    (m.waitingOn ? `\n  等待: ${m.waitingOn}${m.waitingFor ? `（${m.waitingFor}）` : ''}` : '');
}

/** closure_kind 参数解析（合法值透传，非法值已在上层报错） */
function parseClosureKindParam(params: Record<string, unknown>): TransitionMatterInput['closureKind'] {
  if (params.closure_kind === undefined) return undefined;
  const kind = (params.closure_kind as string | undefined)?.trim();
  return kind === 'fact' || kind === 'decision' ? kind : undefined;
}

function parseMergeTargetParam(raw: unknown): MatterMergeTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw as MatterMergeTarget;
  const candidate = raw as Record<string, unknown>;
  return {
    host: candidate.host,
    repository: candidate.repository,
    number: candidate.number,
    sourceRef: candidate.source_ref ?? candidate.sourceRef,
  } as MatterMergeTarget;
}

function applyTransitionOptionalFields(input: TransitionMatterInput, params: Record<string, unknown>): void {
  if (params.resolution !== undefined) input.resolution = (params.resolution as string).trim() || null;
  if (params.waiting_for !== undefined) input.waitingFor = (params.waiting_for as string).trim() || null;
  if (params.merge_target !== undefined) input.mergeTarget = parseMergeTargetParam(params.merge_target);
  if (params.waiting_on !== undefined) input.waitingOn = (params.waiting_on as string).trim() || null;
  if (params.payload !== undefined) input.payload = (params.payload as string).trim() || null;
  if (params.on_behalf_of !== undefined) input.onBehalfOf = (params.on_behalf_of as string).trim() || undefined;
}

/** tool 参数 → usecase 输入（未传字段不给值——null 在 usecase 语义 = 显式清空） */
function buildTransitionInput(ctx: ToolContext, params: Record<string, unknown>, matterId: string): TransitionMatterInput {
  const input: TransitionMatterInput = {
    matterId,
    conversationId: ctx.conversationId,
    to: params.to as MatterState,
    actor: ctx.otterId,
    closureKind: parseClosureKindParam(params),
  };
  applyTransitionOptionalFields(input, params);
  Object.assign(input, parseCarrierPatch(params));
  return input;
}

/** 代执行声明校验：on_behalf_of 非空即强制 resolution 留痕（——宣告权分权的审计面） */
function validateProxyParams(params: Record<string, unknown>): string | null {
  const onBehalf = (params.on_behalf_of as string | undefined)?.trim();
  if (!onBehalf) return null;
  const resolution = (params.resolution as string | undefined)?.trim();
  if (!resolution) {
    return `[错误] 代执行迁移（on_behalf_of=${onBehalf}）必须填 resolution——` +
      `代${onBehalf === 'partner' ? '搭档' : '执行'}留痕是宣告权分权的审计面。`;
  }
  return null;
}

/** transition_matter：状态迁移单入口的执行载体（守卫在 usecase 三层） */
export function createTransitionMatterTool(ctx: ToolContext, matterRepo: MatterRepository): AgentTool {
  const exec = async (_id: string, params: Record<string, unknown>): Promise<ReturnType<typeof textResponse>> => {
    const matterId = params.matter_id as string | undefined;
    if (!matterId?.trim()) {
      return errorResponse("[错误] matter_id 必填——用 list_matters 查清单拿短锚（M-xxxxxxxx）。");
    }
    const paramError = validateTransitionParams(params) ?? validateProxyParams(params);
    if (paramError) return errorResponse(paramError);

    const resolved = await resolveMatterId(ctx, matterRepo, matterId);
    if ('error' in resolved) return errorResponse(`[错误] ${resolved.error}`);

    const transition = new TransitionMatter(matterRepo);
    try {
      const updated = await transition.execute(buildTransitionInput(ctx, params, resolved.id));
      return textResponse(buildTransitionEcho(updated));
    } catch (err) {
      return errorResponse(`[错误] ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return {
    name: "transition_matter",
    description: "迁移本对话一件待办的状态（matters 表——状态迁移走 usecase 单入口）. When: 通道 A 对话直复——搭档回复了某件 open matter 的裁决，獭代执行板上迁移并复述确认（on_behalf_of='partner'）；或獭认领 OPEN 事项（→WAITING_OTTER）、宣称完成（→DONE_PENDING_CONFIRM）. Not for: 查清单（用 list_matters）/ 跨对话迁移（守卫拒绝）. Output: 迁移确认（新状态 + 结果/等待方回显）. GOTCHA: ①迁移矩阵守卫（非法组合拒绝）；②触发者守卫——partner 专属迁移（裁决/翻案/不做）须 on_behalf_of='partner' 代执行声明，owner 专属迁移（干完呈拍板/宣称完成）须 owner 自己或 on_behalf_of=<ownerId>；③宣告权（闭环口径分流）——L2 闭环（DONE_PENDING_CONFIRM 或 WAITING_PARTNER →CLOSED）：未补标 decision 型（含未标注的存量件）必须搭档确认，代执行声明 on_behalf_of='partner' 也算（resolution 必填「代搭档执行：<原话>」）；fact 型（closure_kind='fact'，可迁移时补标）owner 可直关，但 resolution 必带机器证据（#PR号 / commit sha；mergedAt 关键词不单独算），缺证据照拒；WAITING_PARTNER 直关的 decision 型拒绝文案附两步路径；④闭环类迁移必须填 resolution；⑤代执行（on_behalf_of 非空）任何迁移都必须填 resolution——写明「代搭档执行：<原话>」留痕.",
    parameters: {
      type: "object",
      properties: {
        matter_id: { type: "string", description: "matter 短锚（M-xxxxxxxx）或完整 UUID" },
        to: { type: "string", enum: [...VALID_STATES], description: "目标状态" },
        resolution: { type: "string", description: "裁决/闭环结果（闭环类迁移必填；代搭档执行写明「代搭档执行：<原话>」；fact 型直关必带机器证据：#PR号或 commit sha）" },
        closure_kind: { type: "string", enum: ["fact", "decision"], description: "补标闭环口径（可选）：fact=机器可验证事实（PR MERGED/issue CLOSED——owner 可携机器证据直关 L2）；decision=判断型（保留搭档确认闸）；不传=不改存量值（存量未标注视同 decision）" },
        carrier_kind: { type: "string", enum: ["scheduled_task", "issue", "partner_board"], description: "载体补救（可选——给无载体祖父件补登记载体）：传时 partner_board 自动清空 ref，scheduled_task/issue 必须携 carrier_ref；不传=不改存量载体" },
        carrier_ref: { type: "string", description: "载体引用（与 carrier_kind 搭配）：scheduled_task=任务 UUID/短锚；issue=#号；partner_board 不填" },
        merge_target: {
          type: "object",
          description: "同会话同态人工补证（to 必须等于当前非终态状态）：唯一合入 PR 及原始证据。source_ref 可填本对话原始 speak（唯一 canonical PR + 固定脚本/按钮 otterCard.submit 字面量，summary/data.pr 同号），或 html-card-reply 用户回执条目（按浏览器口径联合编号 html-card/html-card-play，回查原 speak、卡序号、PR 与 pr）。回执不能走 RegisterMatter 自动绑定；只能 owner/搭档人工核对点击真伪后显式 transition_matter，系统只校验引用一致性。不可夹带 closure_kind/resolution 等字段，不可清空旧关联或改写闭环留痕。",
          properties: {
            host: { type: "string", enum: ["github.com"] },
            repository: { type: "string", description: "owner/name" },
            number: { type: "number", description: "PR 正整数编号" },
            source_ref: { type: "string", description: "本对话原始证据条目 entries.id" },
          },
          required: ["host", "repository", "number", "source_ref"],
        },
        waiting_on: { type: "string", description: "迁移后的等待方（otter:<id> / partner / none）" },
        waiting_for: { type: "string", description: "在等什么动作（一句话）" },
        payload: { type: "string", description: "决策请求挂点（L2 简报三层结构 JSON——呈拍板时附）" },
        on_behalf_of: { type: "string", description: "§3.5 代执行声明：'partner'（代搭档执行裁决）或 ownerOtterId（代 owner 执行）——不填=以自己身份" },
      },
      required: ["matter_id", "to"],
    },
    execute: exec,
  };
}

/** register 的 closure_kind 解析（非法值当未标注——登记失败比错标代价高，安全方向保守） */
function parseRegisterClosureKind(params: Record<string, unknown>): 'fact' | 'decision' | null {
  const kind = (params.closure_kind as string | undefined)?.trim();
  return kind === 'fact' || kind === 'decision' ? kind : null;
}

/** 载体行格式化（list_matters/sweep 共用——「这件事靠谁/什么触发」一眼可见） */
function formatCarrier(kind: MatterCarrierKind, ref: string | null): string {
  if (kind === 'partner_board') return 'partner_board（搭档看板）';
  return `${kind}${ref ? `:${ref}` : ''}`;
}

/** register 的载体参数解析（拆出控 buildRegisterParams 复杂度）：非法枚举值当未传——让 usecase 闸统一报「三选一」 */
function parseRegisterCarrier(params: Record<string, unknown>): { carrierKind: MatterCarrierKind | undefined; carrierRef: string | null; origin: string | null } {
  const kind = (params.carrier_kind as string | undefined)?.trim();
  const carrierKind = kind === 'scheduled_task' || kind === 'issue' || kind === 'partner_board' ? kind : undefined;
  return {
    carrierKind,
    carrierRef: (params.carrier_ref as string | undefined)?.trim() || null,
    origin: (params.origin as string | undefined)?.trim() || null,
  };
}

/** 无载体 OPEN 节输出（拆出控 sweep exec 语句数——语义强于停滞「提醒」：点名要求当场三选一处置） */
function formatCarrierlessSection(carrierless: MatterSweepStall[]): string[] {
  if (carrierless.length === 0) {
    return ["无载体 OPEN 待处置：无"];
  }
  const lines = [`无载体 OPEN 待处置（${carrierless.length} 件——登记时没写载体的祖父债，要求当场三选一处置）：`];
  for (const m of carrierless) {
    lines.push(formatStallLine(m));
  }
  lines.push("处置口径：①补定时任务载体（transition_matter 携 carrier_kind=scheduled_task+carrier_ref=任务ID）；②转正式 issue（补 carrier_kind=issue+carrier_ref=#号）；③不值得做→transition 到 ABANDONED 写明理由。跨对话 matter 你不可代处置——点名让 owner/搭档当场处置。");
  return lines;
}

/** register_matter 参数解析（拆出控 exec 复杂度） */
function buildRegisterParams(ctx: ToolContext, params: Record<string, unknown>) {
  return {
    conversationId: ctx.conversationId,
    title: (params.title as string | undefined)?.trim() || '',
    ownerOtterId: (params.owner_otter_id as string | undefined)?.trim() || ctx.otterId,
    level: (params.level as 'L1' | 'L2' | undefined) ?? null,
    closureKind: parseRegisterClosureKind(params),
    waitingFor: (params.waiting_for as string | undefined)?.trim() || null,
    ...parseRegisterCarrier(params),
  };
}

/**
 * register_matter（——通道 B 「+」登记入口的执行载体）。
 *
 * 板上「登记一件事」按钮合成 html-matter-action register 回执（准入路径 2：搭档
 * 手动登记，initialState=OPEN），由被唤醒獭用本工具登记到待办板。这补齐了
 * 只把 RegisterMatter 接在 yield 打标路径（准入路径 1）上的缺口——
 * 回执让獭去登记，但工具面没注册登记工具 = 登记必丢（严重1死链）。
 *
 * 准入纪律：登记即 OPEN（搭档手动，非 yield 打标）。title 必填；owner 缺省=
 * 登记獭自己（认领这件事）；level 缺省不标。
 *
 * 防泛滥边界（如实声明，审视 delta 建议①修正）：RegisterMatter usecase **不做**
 * 调用方权限校验（它注释明言「调用方权限不在本层」）；本工具只是物理载体。
 * 防泛滥靠**纪律约束**（identity「待办裁决纪律」——登记仅限搭档板上「+」入口或
 * 搭档明确说「回头再说」），不做代码层校验。若实战出现獭滥用登记，再收紧准入——
 * 本期不过度工程。
 */
export function createRegisterMatterTool(ctx: ToolContext, matterRepo: MatterRepository): AgentTool {
  const exec = async (_id: string, params: Record<string, unknown>): Promise<ReturnType<typeof textResponse>> => {
    const parsed = buildRegisterParams(ctx, params);
    if (!parsed.title) {
      return errorResponse("[错误] title 必填——一句话说清这件事（如「回头再看的重构项」）。");
    }
    const register = new RegisterMatter(matterRepo);
    try {
      const created = await register.execute({
        ...parsed,
        initialState: 'OPEN',
        waitingOn: null,
      });
      return textResponse(
        `[matter] 已登记 ${matterShortAnchor(created.id)}「${created.title}」（状态 OPEN，owner=${(created.ownerOtterId ?? '').slice(0, 8) || '未指派'}，载体=${formatCarrier(created.carrierKind!, created.carrierRef)}）`,
      );
    } catch (err) {
      return errorResponse(`[错误] ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return {
    name: "register_matter",
    description: "登记本对话一件待办（matters 表——准入路径 2）。When: 獭在对话里识别搭档说「回头再说/记下这件事」时主动登记（initialState=OPEN）. Not for: L2 决策拍板项（那走 yield 打标自动登记，准入路径 1）/ 迁移状态（用 transition_matter）. Output: 登记确认（新 matter 短锚 + 状态 OPEN + 载体）. GOTCHA: ①登记即 OPEN（非 WAITING_PARTNER——那是 yield 打标路径的态）；②owner 缺省=登记獭自己（认领）；③载体三选一必填——scheduled_task（携 carrier_ref=任务 ID）/issue（携 carrier_ref=issue 编号）/partner_board（搭档看板，无 ref，须携 origin=partner-manual——面板入口已随定位重排移除（2026-12-22）：搭档登记走对话区让獭代登，本分支保留仅兼容既有回执处理，新登记强制 scheduled_task/issue）；④不值得做的事别登记（或登记后 transition 到 ABANDONED 写明理由）——无载体登记会被拒；⑤closure_kind 可选标注闭环口径：fact=事实型（交付物机器可验证——PR MERGED 等，owner 后续可携证据直关 L2）/decision=判断型（默认，需搭档确认闭环）；⑥待办不做 PR 关联的等待机制（搭档 2026-12-23 裁定）：mergeTarget 仅为登记元数据，不做同 PR 检测/提醒/去重——同一 PR 多条待决策点是正常的多条独立待办",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "一句话事情名（必填）" },
        owner_otter_id: { type: "string", description: "负责獭（缺省=登记獭自己认领）" },
        level: { type: "string", enum: ["L1", "L2"], description: "决策分级（缺省不标；L0 不产生 matter——准入白名单产生不了）" },
        closure_kind: { type: "string", enum: ["fact", "decision"], description: "闭环口径（可选）：fact=事实型（交付物机器可验证——PR MERGED/issue CLOSED，L2 闭环 owner 可携证据直关）/decision=判断型（保留搭档确认闸）；缺省不标（视同 decision）" },
        waiting_for: { type: "string", description: "在等什么动作（一句话，可选）" },
        carrier_kind: { type: "string", enum: ["scheduled_task", "issue", "partner_board"], description: "载体（必填，三选一）：scheduled_task=定时任务承载（携 carrier_ref=任务 UUID/短锚）；issue=正式 issue 承载（携 carrier_ref=issue 编号）；partner_board=搭档看板承载（仅限搭档手动登记回执——须携 origin=partner-manual，无 ref）" },
        carrier_ref: { type: "string", description: "载体引用：scheduled_task=任务 UUID 或 8 位短锚；issue=井号加 issue 编号；partner_board 不填" },
        origin: { type: "string", description: "登记来源（可选）：'partner-manual'=搭档手动登记回执（板上「+」）——partner_board 载体的合法前提；獭主动登记不传" },
      },
      required: ["title", "carrier_kind"],
    },
    execute: exec,
  };
}

function formatTerminalItemLine(item: MatterTerminalReconciliationItem): string {
  const { matter } = item;
  const owner = matter.ownerOtterId ? `owner=${matter.ownerOtterId}` : 'owner=未登记';
  const action = item.status === 'merged'
    ? '回原对话由 owner 核实残余义务后按既有 fact/裁决路径处置；跨对话不可代签'
    : item.status === 'open'
      ? 'PR 尚未合入，继续等待，不按已履行关账'
      : item.status === 'closed_unmerged'
        ? 'PR 未合入即关闭，回原对话人工分流'
        : '人工核验或修复取证后复扫；未知不计通过';
  return `[${matterShortAnchor(matter.id)}] ${matter.title}\n`
    + `  原对话: ${matter.conversationId} · 当前: ${matter.state} · 等待: ${matter.waitingOn ?? 'none'}${matter.waitingFor ? `（${matter.waitingFor}）` : ''}\n`
    + `  下一步: ${owner} / 搭档——${action}`;
}

function countTerminalStatuses(items: MatterTerminalReconciliationItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  return counts;
}

function groupTerminalItems(items: MatterTerminalReconciliationItem[]): Map<string, MatterTerminalReconciliationItem[]> {
  const groups = new Map<string, MatterTerminalReconciliationItem[]>();
  for (const item of items) {
    const target = item.matter.mergeTarget;
    const key = target ? `${target.host}/${target.repository}/${target.number}` : 'unbound';
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return groups;
}

function formatTerminalGroup(key: string, items: MatterTerminalReconciliationItem[]): string[] {
  const first = items[0]!;
  const target = first.matter.mergeTarget;
  const header = target
    ? `PR ${key} · ${first.evidence?.url ?? target.repository + '/pull/' + target.number}`
    : '未绑定 merge_target（不从标题或裸号猜测）';
  const lines = [header];
  if (first.evidence?.mergedAt) lines.push(`  合入证据: mergedAt=${first.evidence.mergedAt} · mergeCommit=${first.evidence.mergeCommit}`);
  if (first.reason) lines.push(`  取证状态: ${first.reason}`);
  for (const item of items) lines.push(formatTerminalItemLine(item));
  return lines;
}

function formatResumeCursor(result: MatterTerminalReconciliationResult): string {
  const cursor = result.nextCursor
    ? JSON.stringify({ updated_at: result.nextCursor.updatedAt, id: result.nextCursor.id })
    : '从页首重扫';
  return `未扫页未计通过；续扫游标: ${cursor}`;
}

/** 全集与续扫尾段分开标记，避免尾段被当成清零证明。 */
function terminalCoverageLabel(result: MatterTerminalReconciliationResult): string {
  return result.fullCoverage ? '全集扫描完整' : result.complete ? '续扫尾段完整（非全集）' : '扫描中断';
}

/** 按 PR 聚合展示，但每个 Matter 独立成行；重复未处置不会被“已读”状态隐藏。 */

function formatTerminalReconciliationSection(result: MatterTerminalReconciliationResult): string[] {
  const counts = countTerminalStatuses(result.items);
  const merged = counts.get('merged') ?? 0;
  const coverage = terminalCoverageLabel(result);
  const lines = [
    `终态对账：本次覆盖 ${result.scannedCount} 件 WAITING_PARTNER · ${result.pageCount} 页 · ${coverage}`,
    `状态计数：MERGED=${merged} · OPEN=${counts.get('open') ?? 0} · CLOSED未合入=${counts.get('closed_unmerged') ?? 0} · 未知=${counts.get('unknown') ?? 0} · 未绑定=${counts.get('unbound') ?? 0}`,
    `MERGED 且仍 WAITING_PARTNER = ${merged}（>0 表示问题还在；以下仅是证据与处置路由，不是自动关账）`,
  ];
  for (const [key, items] of groupTerminalItems(result.items)) lines.push(...formatTerminalGroup(key, items));
  if (result.error) lines.push(`中断原因: ${result.error}`);
  if (!result.complete) lines.push(formatResumeCursor(result));
  if (result.complete && !result.fullCoverage) lines.push('本次仅覆盖续扫尾段，不得据此清零；请从页首完整重扫后再作全集判断。');
  return lines;
}

function buildMatterSweepReport(
  result: Awaited<ReturnType<MatterSweep['execute']>>,
  yieldLookbackDays: number,
): string {
  // 呈报面禁线横幅（维护视图被直呈搭档事故实证）——常驻输出首行，消费獭每次读结果都先看到边界
  const lines: string[] = ['⚠️ 獭侧维护视图（跨对话全量，含他对话与超龄僵尸件）——禁止呈报搭档（含改写转述）。', '搭档问「把待办列清楚/我有什么待办」的呈报通路：list_matters（本对话板）+ list_partner_pending_matters（跨对话等搭档动作的活件）——本输出不在呈报面。', '', ...formatCarrierlessSection(result.carrierlessOpen)];
  if (result.truncated.carrierlessOpen) lines.push('（已达 200 件上限——清单截断，尚有未显示的无载体件；请优先处置最早登记者）');
  lines.push('');
  if (result.stalled.length > 0) {
    lines.push(`停滞 matter（${result.stalled.length} 件）：`);
    for (const matter of result.stalled) lines.push(formatStallLine(matter));
    if (result.truncated.stalled) lines.push('（已达 200 件上限——清单截断，尚有未显示的停滞件）');
    if (result.stalled.some(m => m.stalledHours > ZOMBIE_STALL_THRESHOLD_HOURS)) {
      // 僵尸债归口引导：超 14 天件不进对话呈报面，走维护通道处置
      lines.push('僵尸件归口：存在超 14 天停滞件——处置走维护通道（owner 转 issue / 日报段跟进 / 明确 ABANDONED），不在任何对话呈报面呈给搭档（含改写转述）。');
    }
  } else {
    lines.push('停滞 matter：无');
  }
  lines.push('');
  if (result.unregisteredYields.length > 0) {
    lines.push(`候选漏登记 yield（${result.unregisteredYields.length} 条，近 ${yieldLookbackDays} 天，已排除已登记 matter）：`);
    for (const entry of result.unregisteredYields) lines.push(formatYieldLine(entry));
    lines.push('（这些是近窗口内未找到同一 originMessageId 对应待办的交回搭档记录。是否需要搭档行动未知，不等于正式待办；不要从交棒正文猜测意图。按 originMessageId 去重。）');
  } else {
    lines.push(`候选漏登记 yield：本次未返回候选（近 ${yieldLookbackDays} 天）；不能据此断定没有漏登记。`);
  }
  lines.push('', ...formatTerminalReconciliationSection(result.terminalReconciliation));
  return lines.join('\n');
}

/**
 * matter_sweep（——未闭环扫描升格的确定性数据源）。
 *
 * 跨对话停滞扫描：OPEN 无人认领 / WAITING_PARTNER 积压——跨日未收尾（24h 基准）。
 * 只读；调用方（三省吾身大獭）负责提醒，不做自动处置。
 *
 * 权限模型：仅大獭型注册（session-helpers getOtterToolNamesForType 白名单控制），
 * small 型不持有——跨对话查询权与编排权对齐（定案：扫描跑在三省吾身对话，
 * matter 工具按对话隔离，跨对话查询需要大獭专属工具）。
 */
export function createMatterSweepTool(
  ctx: ToolContext,
  matterRepo: MatterRepository,
  evidenceReader: MatterTerminalEvidenceReader = new GhPullRequestEvidenceReader(),
): AgentTool {
  const exec = async (_id: string, params: Record<string, unknown>): Promise<ReturnType<typeof textResponse>> => {
    const sweep = new MatterSweep(matterRepo);
    const now = params.now ? new Date(params.now as string) : new Date();
    if (isNaN(now.getTime())) {
      return errorResponse("[错误] now 参数不是合法时间戳（ISO 8601）。");
    }
    const terminalOptions: MatterTerminalReconciliationOptions = {
      reader: evidenceReader,
      batchSize: params.terminal_batch_size as number | undefined,
    };
    if (params.terminal_after !== undefined) {
      const raw = params.terminal_after as Record<string, unknown> | null;
      const updatedAt = raw?.updated_at;
      const id = raw?.id;
      if (typeof updatedAt !== 'string' || typeof id !== 'string' || !updatedAt || !id) {
        return errorResponse('[错误] terminal_after 必须含非空 updated_at 与 id（取上次中断返回的续扫游标）。');
      }
      terminalOptions.after = { updatedAt, id };
    }
    const lookbackDays = (params.yield_lookback_days as number) ?? 7;
    const result = await sweep.execute(now, lookbackDays, terminalOptions);
    return textResponse(buildMatterSweepReport(result, lookbackDays));
  };
  return {
    name: "matter_sweep",
    description: "跨对话停滞扫描（未闭环扫描升格——确定性数据源）. When: 三省吾身每日 7:30 扫描，或獭主动排查跨对话未闭环事项. Not for: 本对话 matters 清单（用 list_matters）/ 迁移状态（用 transition_matter）/ 搭档呈报面（本输出禁止呈给搭档——呈报面/认知面错位事故实证）/ 扫描结果是提醒素材不是处置指令——边界条款「只提醒不处置」（跨对话 transition 物理不可达）. Output: 无载体 OPEN 待处置清单（登记时没写载体的祖父债——要求当场三选一处置）+ 停滞 matter 列表 + 候选漏登记 yield 列表 + 终态对账（本次覆盖/页数/fullCoverage/五态与游标；只有从零游标读到表尾才是全集，续扫尾段不得清零）. GOTCHA: ①无载体节语义强于停滞节——那是登记闸的漏网债，点名要求 owner/搭档当场补载体/转 issue/放弃，不是「有空看看」；②停滞定义 = OPEN 无人认领 / WAITING_PARTNER 积压 / WAITING_OTTER 接单未落位，均须超过 24h；③提醒语义 = 让等待有声（含短锚+等待时长+等谁的什么动作），不是催办不是自动处置；④跨对话查询权仅大獭型持有（small 型白名单不含本工具）；⑤yield 兜底半径 = 近 7 天超阈未登记 matter 的 yield 条目，去重键 = originMessageId；⑥呈报面禁线——输出首行自带「獭侧维护视图」横幅，禁止原样呈报搭档；搭档问「把待办列清楚」的呈报通路 = list_matters（本对话板）+ list_partner_pending_matters（跨对话等搭档动作的活件），本工具不在其中。",
    parameters: {
      type: "object",
      properties: {
        now: { type: "string", description: "扫描基准时间（ISO 8601，缺省=当前时间——测试可注入）" },
        yield_lookback_days: { type: "number", description: "yield 兜底回看天数（默认 7 天）" },
        terminal_batch_size: { type: "number", description: "终态对账每页条数（默认 100，最大 500）" },
        terminal_after: {
          type: "object",
          description: "上次中断返回的续扫游标；只读，不持久化。",
          properties: { updated_at: { type: "string" }, id: { type: "string" } },
          required: ["updated_at", "id"],
        },
      },
    },
    execute: exec,
  };
}

/** 停滞 matter 单行格式化（短锚+标题+状态+等待方+等待时长） */
function formatStallLine(m: MatterSweepStall): string {
  const anchor = matterShortAnchor(m.id);
  const stateLabel = ({ OPEN: 'OPEN（无人认领）', WAITING_PARTNER: 'WAITING_PARTNER（等搭档）', WAITING_OTTER: 'WAITING_OTTER（等协作獭）' } as Record<string, string>)[m.state] ?? m.state;
  const waitDesc = m.waitingOn ? `等待 ${m.waitingOn}${m.waitingFor ? `（${m.waitingFor}）` : ''}` : '无明确等待方';
  return `[${anchor}] ${m.title}\n  状态: ${stateLabel} · ${m.stalledHours}h 未动 · ${waitDesc}`;
}

/** 漏登记 yield 单行格式化（yield 条目锚点+去重键+来源+时间） */
function formatYieldLine(y: MatterSweepStalledRow): string {
  const shortId = y.id.slice(0, 8);
  const bodyPreview = y.body ? (y.body.length > 60 ? y.body.slice(0, 60) + '…' : y.body) : '';
  return `[yield:${shortId}] ${y.senderName || y.senderId || '未知獭'} · ${y.createdAt}\n  originMessageId=${y.originMessageId}\n  ${bodyPreview}`;
}
