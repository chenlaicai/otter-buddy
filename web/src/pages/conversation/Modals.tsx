import { useState, useEffect } from 'react'
import { Check, Copy, ChevronDown, ChevronRight, Dices } from 'lucide-react'
import { Modal, ModalButton } from '../../components/Modal'
import { OtterAvatar } from '../../components/OtterAvatar'
import { HelpIcon } from '../../components/HelpIcon'
import { fetchOtterProfile, getSettings, listMatters, type MatterDTO } from '../../api/client'
import type { OtterProfileDTO, ModelInfoDTO } from '@contract/api'
import type { LocalOtter as Otter, LocalOtterSession as OtterSession } from '../../lib/mappers'
import { sortSessionChain } from '../../lib/session-chain'
import { SMALL_OTTER_POOL, smallOtterAvatarUrl } from '../../lib/otter-avatars'
import { buildOtterSystemPrompt } from '../../lib/build-otter-prompt'

/** 九款池意象名标注（与 otter-avatars.ts 池顺序对应，仅展示用） */
const AVATAR_IMAGERY: Record<string, string> = {
  'otter-01-yu': '獭祭鱼',
  'otter-02-zhuli': '竹笠',
  'otter-03-zhujie': '朱结',
  'otter-04-mianyue': '眠月',
  'otter-05-baobei': '抱贝',
  'otter-06-xianzhu': '衔竹',
  'otter-07-mohen': '墨痕',
  'otter-08-lianye': '莲叶',
  'otter-09-hulu': '葫芦',
}

/** 创建小獭表单提交对象（替代三个散参数）。
 *  avatarName 仅用于前端 localStorage override 写入，不进 POST body */
export interface CreateOtterFormValue {
  name: string
  roleName: string
  responsibilities: string[]
  /** 选中的模型 alias；空串 = 默认模型 */
  modelAlias: string
  /** 选中的头像资源名；null = 随机（hash 池） */
  avatarName: string | null
  /** 最终提交的 systemPrompt（引导生成或高级编辑产物） */
  systemPrompt: string
}

export type ModalState =
  | { type: 'none' }
  | { type: 'new-conv' }
  | { type: 'archive'; cid: string }
  | { type: 'create-otter' }
  | { type: 'dissolve'; otterId: string }
  | { type: 'restart'; otterId: string }
  | { type: 'otter-detail'; otterId: string }

interface ModalsProps {
  modal: ModalState
  otters: Otter[]
  sessions: Record<string, OtterSession[]>
  onClose: () => void
  onConfirmNewConv: (title: string, modelAlias?: string) => void
  onConfirmArchive: (cid: string) => void
  onConfirmCreateOtter: (form: CreateOtterFormValue) => void
  onConfirmDissolve: (summary: string) => void
  onConfirmRestart: (summary: string, modelAlias?: string, synthesizePast?: boolean) => void
  onOpenRestart: (otterId: string) => void
  onOpenDissolve: (otterId: string) => void
}

export function ConversationModals(props: ModalsProps) {
  const { modal } = props

  return (
    <>
      {modal.type === 'new-conv' && <NewConvModal {...props} />}
      {modal.type === 'archive' && <ArchiveModal {...props} />}
      {modal.type === 'create-otter' && <CreateOtterModal {...props} />}
      {modal.type === 'dissolve' && <DissolveModal {...props} />}
      {/* 确认即转后台交接——RestartModal 只负责表单收集，
           submitting 交接收尾（防连点→API 返回后关弹窗）由 index.confirmRestart 落地：
           await 期间 Modal 锁死全屏 5-15s（合成前世档案）= 搭档实证「啥也干不了」。
           新语义：onConfirmRestart 触发即关弹窗 + 即时 toast，重活留在后台。 */}
      {modal.type === 'restart' && <RestartModal {...props} />}
      {modal.type === 'otter-detail' && modal.otterId && <OtterDetailModal key={modal.otterId} {...props} />}
    </>
  )
}

function NewConvModal(props: ModalsProps) {
  const [title, setTitle] = useState('')
  /** 模型下拉数据源 GET /api/settings；默认选中 = 配置文件默认模型（s.defaultModelAlias）。
   *  空串 = 默认模型（不下发字段）；加载失败降级为仅文本展示「大獭（默认）」，不阻断创建 */
  const [models, setModels] = useState<ModelInfoDTO[]>([])
  const [defaultAlias, setDefaultAlias] = useState('')
  const [selectedModel, setSelectedModel] = useState('')

  useEffect(() => {
    getSettings()
      .then((s: import('@contract/api').SettingsDTO) => {
        setModels(s.models)
        setDefaultAlias(s.defaultModelAlias)
        setSelectedModel(s.defaultModelAlias)
      })
      .catch(() => console.warn('[NewConvModal] Failed to load models for dropdown'))
  }, [])

  function submit() {
    if (!title.trim()) return
    props.onConfirmNewConv(title, selectedModel || undefined)
    setTitle('')
  }

  return (
    <Modal
      isOpen
      onClose={props.onClose}
      title="新建对话"
      footer={
        <>
          <ModalButton onClick={props.onClose}>取消</ModalButton>
          <ModalButton variant="primary" onClick={submit} disabled={!title.trim()}>创建</ModalButton>
        </>
      }
    >
      <label className="block text-xs font-medium text-stone-600 mb-1.5">对话标题</label>
      <input
        value={title}
        onChange={e => setTitle(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && title.trim()) submit() }}
        className="form-input w-full"
        placeholder="输入对话标题"
        autoFocus
      />
      <div className="mt-3">
        <span className="text-xs font-medium text-stone-600">参与 Otter</span>
        <div className="flex items-center gap-2 mt-1">
          <OtterAvatar otterId="big-otter" name="大獭" type="big" size={28} />
          <span className="text-sm text-stone-500">大獭</span>
        </div>
        {models.length > 0 ? (
          <>
            <label className="block text-xs font-medium text-stone-600 mt-3 mb-1.5">大獭模型</label>
            <select value={selectedModel} onChange={e => setSelectedModel(e.target.value)} className="form-input w-full">
              {models.map(m => (
                <option key={m.alias} value={m.alias}>
                  {m.alias === defaultAlias ? `${m.alias}（默认）` : m.alias}{m.description ? ` — ${m.description}` : ''}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-stone-400 mt-1">默认取配置文件；某家配额耗尽时可在此换模型</p>
          </>
        ) : (
          <div className="text-sm text-stone-500 mt-1">大獭 (默认)</div>
        )}
      </div>
    </Modal>
  )
}

/** 归档清板提示（#2310）：存续态全集与 ListMatters.openByConversation 口径对齐；纯前端提示不阻断归档 */
const ARCHIVE_RESIDUAL_STATES = new Set(['OPEN', 'WAITING_OTTER', 'WAITING_PARTNER', 'DONE_PENDING_CONFIRM'])
/** 弹窗内最多列出的残余 matter 条数，防长清单撑爆确认弹窗 */
const ARCHIVE_RESIDUAL_DISPLAY_LIMIT = 8

const ARCHIVE_MATTER_STATE_LABEL: Record<string, string> = {
  OPEN: '待认领',
  WAITING_OTTER: '獭办理中',
  WAITING_PARTNER: '等你决定',
  DONE_PENDING_CONFIRM: '待确认收尾',
}

function ArchiveModal(props: ModalsProps) {
  // delta：modal.type === 'archive' 时 cid 恒存在（ConversationModals 路由保证）
  const cid = props.modal.type === 'archive' ? props.modal.cid : ''
  /** 结果与 cid 绑定存储：切换归档对象时旧响应即使迟到也不会串到新弹窗 */
  const [residual, setResidual] = useState<{ cid: string; items: MatterDTO[] } | null>(null)

  useEffect(() => {
    if (!cid) return
    let cancelled = false
    listMatters(cid)
      .then(items => {
        if (cancelled) return
        setResidual({ cid, items: items.filter(m => ARCHIVE_RESIDUAL_STATES.has(m.state)) })
      })
      .catch(() => {
        // 只读预检失败静默降级为原确认弹窗——绝不因提示加载失败阻断归档
      })
    return () => { cancelled = true }
  }, [cid])

  const residualItems = residual && residual.cid === cid ? residual.items : []
  const shownItems = residualItems.slice(0, ARCHIVE_RESIDUAL_DISPLAY_LIMIT)
  const overflowCount = residualItems.length - shownItems.length

  return (
    <Modal
      isOpen
      onClose={props.onClose}
      title="归档对话"
      width="400px"
      footer={
        <>
          <ModalButton onClick={props.onClose}>取消</ModalButton>
          <ModalButton variant="primary" onClick={() => props.onConfirmArchive(cid)}>
            {residualItems.length > 0 ? `确认归档（留债 ${residualItems.length} 件）` : '确认归档'}
          </ModalButton>
        </>
      }
    >
      <p className="text-sm text-stone-600">归档后对话可检索但不活跃。输入框将被禁用。</p>
      {residualItems.length > 0 && (
        <div
          data-testid="archive-residual-matters"
          className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900"
        >
          <p className="font-semibold">
            待办板上还有 {residualItems.length} 件未闭环事项，归档后可能变成无人跟进的留债：
          </p>
          <ul className="mt-1.5 space-y-1.5" data-testid="archive-residual-list">
            {shownItems.map(m => (
              <li key={m.id} className="leading-snug">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-mono text-[11px] text-amber-800">M-{m.id.slice(0, 8)}</span>
                  <span className="rounded bg-amber-100 px-1 py-0.5 text-[10px] text-amber-800">
                    {ARCHIVE_MATTER_STATE_LABEL[m.state] ?? m.state}
                  </span>
                  {!m.carrierKind && (
                    <span className="rounded bg-red-100 px-1 py-0.5 text-[10px] text-red-700">无载体</span>
                  )}
                </div>
                <div className="truncate text-stone-800" title={m.title}>{m.title}</div>
                {m.waitingFor && (
                  <div className="truncate text-[11px] text-stone-500" title={m.waitingFor}>在等：{m.waitingFor}</div>
                )}
              </li>
            ))}
          </ul>
          {overflowCount > 0 && (
            <p className="mt-1 text-[11px] text-stone-600">…另有 {overflowCount} 件未在此展开</p>
          )}
          <p className="mt-2 text-[11px] leading-relaxed text-stone-700">
            建议先让负责獭处置：① 补定时任务或 issue 载体；② 转为 issue 继续跟进；③ 明确标为不做（ABANDONED）。也可以直接归档留债。
          </p>
        </div>
      )}
    </Modal>
  )
}

function CreateOtterModal(props: ModalsProps) {
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [resp, setResp] = useState('')
  /** 头像：null = 随机（hash 池），否则池内资源名 */
  const [avatar, setAvatar] = useState<string | null>(null)
  /** 模型：空串 = 默认模型；下拉数据源 GET /api/settings */
  const [models, setModels] = useState<ModelInfoDTO[]>([])
  const [defaultAlias, setDefaultAlias] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  /** prompt 双档：引导生成（默认）/高级编辑（审视定义：
   *  开高级预填当前生成；关高级编辑保留 state 不生效；引导档始终展示最新生成） */
  const [advanced, setAdvanced] = useState(false)
  const [manualPrompt, setManualPrompt] = useState('')
  const [showGenerated, setShowGenerated] = useState(false)

  const responsibilities = resp ? resp.split('\n').map(s => s.trim()).filter(Boolean) : []
  const generatedPrompt = name.trim()
    ? buildOtterSystemPrompt({ name, roleName: role, responsibilities })
    : ''
  const finalPrompt = advanced ? manualPrompt : generatedPrompt

  useEffect(() => {
    // 下拉数据加载失败时降级为只有默认项（不阻断创建流程）
    getSettings()
      .then((s: import('@contract/api').SettingsDTO) => {
        setModels(s.models)
        setDefaultAlias(s.defaultModelAlias)
        setSelectedModel(s.defaultModelAlias)
      })
      .catch(() => console.warn('[CreateOtterModal] Failed to load models for dropdown'))
  }, [])

  function toggleAdvanced() {
    if (!advanced) {
      // 开启：预填当前生成内容（所见即所得起点）
      setManualPrompt(generatedPrompt)
    }
    // 关闭：manualPrompt 保留在 state 不丢弃，但不生效；引导档始终用最新生成
    setAdvanced(!advanced)
  }

  function submit() {
    if (!name.trim() || !finalPrompt.trim()) return
    props.onConfirmCreateOtter({
      name: name.trim(),
      roleName: role.trim(),
      responsibilities,
      modelAlias: selectedModel,
      avatarName: avatar,
      systemPrompt: finalPrompt,
    })
    // 重置（manualPrompt 也清——下次开高级重新预填，避免串到下一只獭）
    setName(''); setRole(''); setResp(''); setAvatar(null)
    setSelectedModel(defaultAlias); setAdvanced(false); setManualPrompt(''); setShowGenerated(false)
  }

  return (
    <Modal
      isOpen
      onClose={props.onClose}
      title="创建小獭"
      width="560px"
      footer={
        <>
          <ModalButton onClick={props.onClose}>取消</ModalButton>
          <ModalButton variant="primary" onClick={submit} disabled={!name.trim() || !finalPrompt.trim()}>创建</ModalButton>
        </>
      }
    >
      <div className="space-y-3">
        <div>
          <label className="block text-xs font-medium text-stone-600 mb-1.5">小獭名称</label>
          <input value={name} onChange={e => setName(e.target.value)} className="form-input w-full" placeholder="如：分析獭" autoFocus />
        </div>
        <div>
          <label className="block text-xs font-medium text-stone-600 mb-1.5">角色名称</label>
          <input value={role} onChange={e => setRole(e.target.value)} className="form-input w-full" placeholder="如：审查獭" />
        </div>
        <div>
          <label className="block text-xs font-medium text-stone-600 mb-1.5">头像</label>
          <label className={`flex items-center gap-2 p-2 rounded-lg border cursor-pointer mb-2 text-xs ${avatar === null ? 'border-teal-500 bg-teal-400/10' : 'border-stone-200'}`}>
            <input type="radio" name="otter-avatar" className="accent-teal-600" checked={avatar === null} onChange={() => setAvatar(null)} />
            <Dices size={14} className="text-stone-500" />
            <span className="text-stone-600">随机（按 otterId 命中九款池，创建后固定）</span>
          </label>
          <div className="grid grid-cols-3 gap-2">
            {SMALL_OTTER_POOL.map(a => (
              <button
                key={a}
                type="button"
                onClick={() => setAvatar(a)}
                className={`flex flex-col items-center gap-1 p-2 rounded-lg border transition-all ${avatar === a ? 'border-teal-500 bg-teal-400/10 scale-105' : 'border-stone-200 hover:border-stone-300'}`}
                title={AVATAR_IMAGERY[a] ?? a}
              >
                <img src={smallOtterAvatarUrl(a)} alt={AVATAR_IMAGERY[a] ?? a} className={`rounded-lg ${avatar === a ? 'w-14 h-14' : 'w-10 h-10'}`} />
                <span className="text-[10px] text-stone-500">{AVATAR_IMAGERY[a] ?? a}</span>
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="block text-xs font-medium text-stone-600 mb-1.5">模型</label>
          <select value={selectedModel} onChange={e => setSelectedModel(e.target.value)} className="form-input w-full">
            {models.length === 0 && <option value="">（默认模型）</option>}
            {models.map(m => (
              <option key={m.alias} value={m.alias}>
                {m.alias === defaultAlias ? `${m.alias}（默认）` : m.alias}{m.description ? ` — ${m.description}` : ''}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-stone-600 mb-1.5">职责（每行一条）</label>
          <textarea value={resp} onChange={e => setResp(e.target.value)} className="form-input w-full resize-none min-h-[60px]" placeholder="从用户体验角度分析&#10;关注易用性" />
        </div>
        <div>
          <div className="flex items-center justify-between mb-1.5">
            <label className="block text-xs font-medium text-stone-600">系统提示词</label>
            <div className="flex items-center gap-3">
              {!advanced && generatedPrompt && (
                <button type="button" className="text-[11px] text-teal-600 hover:underline" onClick={() => setShowGenerated(v => !v)}>
                  {showGenerated ? '收起' : '预览生成结果'}
                </button>
              )}
              <label className="flex items-center gap-1.5 text-xs cursor-pointer text-stone-600">
                <input type="checkbox" className="rounded" checked={advanced} onChange={toggleAdvanced} />
                高级编辑
              </label>
            </div>
          </div>
          {advanced ? (
            <textarea value={manualPrompt} onChange={e => setManualPrompt(e.target.value)} className="form-input w-full resize-none min-h-[120px] font-mono text-xs" placeholder="自由编辑完整 systemPrompt" />
          ) : showGenerated ? (
            <pre className="glass-card rounded-xl p-2.5 text-[11px] whitespace-pre-wrap text-stone-600 max-h-40 overflow-y-auto">{generatedPrompt || '（填写名称后自动生成）'}</pre>
          ) : (
            <p className="text-[11px] text-stone-400">由名称+角色+职责自动组装三段式提示词（身份/职责/协作约定），可展开预览</p>
          )}
        </div>
      </div>
    </Modal>
  )
}

function DissolveModal(props: ModalsProps) {
  const { modal } = props
  const otter = modal.type === 'dissolve' ? props.otters.find(o => o.id === modal.otterId) : null
  const [summary, setSummary] = useState('')

  return (
    <Modal
      isOpen
      onClose={props.onClose}
      title="解散小獭"
      width="420px"
      footer={
        <>
          <ModalButton onClick={props.onClose}>取消</ModalButton>
          <ModalButton variant="danger" onClick={() => { if (summary.trim()) { props.onConfirmDissolve(summary); setSummary('') } }}>确认解散</ModalButton>
        </>
      }
    >
      <p className="text-sm text-stone-600">
        解散小獭 <strong className="text-otter-500">{otter?.name}</strong>？Session 将归档到大獭历史记忆，已加载能力将回收。
      </p>
      <div className="mt-3">
        <label className="block text-xs font-medium text-stone-600 mb-1.5">归档摘要（可编辑）</label>
        <textarea
          value={summary}
          onChange={e => setSummary(e.target.value)}
          placeholder="简要记录小獭的工作成果和关键结论"
          className="form-input w-full resize-none min-h-[60px]"
        />
      </div>
    </Modal>
  )
}

function RestartModal(props: ModalsProps) {
  const { modal } = props
  const otter = modal.type === 'restart' ? props.otters.find(o => o.id === modal.otterId) : null
  const [summary, setSummary] = useState('')
  /** restart 切模型——模型下拉数据源 GET /api/settings；
   *  空串 = 不换模型（沿用当前生效模型），与后端 modelAlias 可选语义对齐 */
  const [models, setModels] = useState<ModelInfoDTO[]>([])
  const [selectedModel, setSelectedModel] = useState('')
  /** 生成前世总结勾选（默认勾）；交接态（正在封装前世档案…）+ 防连点 */
  const [synthesizePast, setSynthesizePast] = useState(true)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    getSettings()
      .then((s: import('@contract/api').SettingsDTO) => {
        setModels(s.models)
        setSelectedModel('')
      })
      .catch(() => console.warn('[RestartModal] Failed to load models for dropdown'))
  }, [])

  return (
    <Modal
      isOpen
      onClose={props.onClose}
      title="重启獭生"
      width="420px"
      footer={
        <>
          <ModalButton onClick={props.onClose} disabled={submitting}>取消</ModalButton>
          {/* 交接态反馈 + 防连点：合成期间按钮锁死，文案告知正在封装前世档案
              只保留「点击即锁」的防连点窗口（同步清 summary），
              持久 submitting 态已删——index.confirmRestart 确认即关弹窗转后台，
              原 await 期间弹窗锁死全屏 = 搭档实证「啥也干不了」 */}
          <ModalButton
            variant="danger"
            disabled={submitting}
            onClick={() => {
              if (submitting) return
              setSubmitting(true)
              props.onConfirmRestart(summary, selectedModel || undefined, synthesizePast)
              setSummary('')
            }}
          >
            确认重启
          </ModalButton>
        </>
      }
    >
      <p className="text-sm text-stone-600">
        重启 <strong className="text-otter-500">{otter?.name}</strong> 的獭生将封存当前 Session（前世），以全新上下文开启新一世。前世记录可在详情的 Session Chain 中查看。
      </p>
      <div className="mt-3">
        <label className="block text-xs font-medium text-stone-600 mb-1.5">模型</label>
        <select value={selectedModel} onChange={e => setSelectedModel(e.target.value)} className="form-input w-full">
          <option value="">不换模型{otter?.modelAlias ? `（当前：${otter.modelAlias}）` : ''}</option>
          {models.map(m => (
            <option key={m.alias} value={m.alias}>
              {m.alias}{m.description ? ` — ${m.description}` : ''}
            </option>
          ))}
        </select>
        <p className="text-[11px] text-stone-400 mt-1">模型配额耗尽时可在此应急换武器，新一世以新模型启动</p>
      </div>
      <div className="mt-3">
        <label className="block text-xs font-medium text-stone-600 mb-1.5">前情摘要（可选）</label>
        <textarea
          value={summary}
          onChange={e => setSummary(e.target.value)}
          disabled={submitting}
          placeholder="填写则作为「交接意图书」独立层注入新世（原话保留不转述）；留空仅靠引擎叙事档案"
          className="form-input w-full resize-none min-h-[60px]"
        />
      </div>
      {/* 生成前世总结勾选（默认勾）——取消勾选则新世档案 = 自总结 + 机械供料，零合成秒级换世 */}
      <label className="flex items-center gap-2 mt-3 cursor-pointer select-none" data-testid="synthesize-past-toggle">
        <input
          type="checkbox"
          checked={synthesizePast}
          onChange={e => setSynthesizePast(e.target.checked)}
          disabled={submitting}
          className="accent-otter-500"
        />
        <span className="text-xs text-stone-600">生成前世总结（引擎叙事合成，预计 5-15s）</span>
      </label>
      <p className="text-[11px] text-stone-400 mt-1.5">
        勾选：新世起始档案 = 引擎叙事摘要{summary.trim() ? ' + 你写的意图书' : ''} + 机械供料（近期对话/状态盘点/谱系）；
        不勾：跳过合成秒级换世，档案 = {summary.trim() ? '你写的意图书 + ' : ''}机械供料。前世记录完整保留（Session Chain 可审计）。
      </p>
    </Modal>
  )
}

/** 非安全上下文（局域网 IP 访问 dev server 等）无 clipboard API 时的降级复制 */
function legacyCopy(text: string): boolean {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  let ok = false
  try { ok = document.execCommand('copy') } catch { /* 降级也失败则静默，title 仍展示全量 id */ }
  document.body.removeChild(ta)
  return ok
}

/** 属性说明文案常量（.1）
 *  与映射表同源维护——改映射必须同步改此处。 */
const HELP_TEXT = {
  level: '等级 = 世数：海獭每次重启獭生（session 封存重开）+1。资历指标，非游戏升级。',
  badge: '称号由规则自动派生：族群长老=大獭；N世轮回=世数≥3；高产=产出≥10；无满足则不显示。',
  type: '大獭=族群长老（持久型，负责统筹和派活）；小獭=任务专员（临时型，完成任务后解散）。',
  sessionChain: '转世履历记录海獭的每次 session 生命周期。重启獭生 = 封存当前 session + 开启新 session。',
  weapon: '驱动这只海獭的底层模型，来自创建时的 modelAlias 配置，未指定时用默认模型。',
  skills: '从 .pi/skills 目录发现的流程能力，当前全族群共享同一套；个体差异在武器与心法。',
  tools: '运行时注册的工具全集；部分工具按獭类型/大獭身份门控（注册全量≠都能用）。',
  systemPrompt: '海獭级系统提示词（任务书）。实际生效 prompt 为三层叠加：平台 base + 本心法 + 身份注入；本槽只展示中间层。',
  stats: '发言=消息段数（一段 speak 计 1）；产出=名下链接资源数；对话=参与过的对话数。',
  exp: '经验 = 发言段数 ×1 + 产物数 ×10。纯活跃度参考，不触发任何升级；权重为展示层常量。',
}

/** 装备槽组件（PR-2） */
function EquipmentSlot({ icon, label, helpText, extra, children }: {
  icon: string; label: string; helpText: string; extra?: React.ReactNode; children: React.ReactNode
}) {
  return (
    <div className="glass-card rounded-xl p-3">
      <div className="flex items-center gap-1.5 mb-1.5">
        <span className="text-sm">{icon}</span>
        <span className="text-[10px] font-semibold uppercase tracking-wider text-stone-500">{label}</span>
        <HelpIcon text={helpText} />
        {extra && <span className="ml-auto">{extra}</span>}
      </div>
      {children}
    </div>
  )
}

function OtterDetailModal(props: ModalsProps) {
  const { modal } = props
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [profile, setProfile] = useState<OtterProfileDTO | null>(null)
  const [profileLoading, setProfileLoading] = useState(false)
  const [toolsExpanded, setToolsExpanded] = useState(false)
  const [promptExpanded, setPromptExpanded] = useState(false)
  /** 历史世前情摘要展开态（受控，默认全折叠，不持久化）。
   * Why: 多世海獭的长交接词全文渲染会把弹窗内容撑爆（能滚但找不到重点），
   * 折叠后一屏能扫完世数链，需要细看时逐世展开 */
  const [expandedSummaries, setExpandedSummaries] = useState<Record<string, boolean>>({})
  const otter = modal.type === 'otter-detail' ? props.otters.find(o => o.id === modal.otterId) : null
  const otterId = otter?.id

  useEffect(() => {
    if (!otterId) return
    setProfileLoading(true)
    fetchOtterProfile(otterId)
      .then(setProfile)
      .catch(() => setProfile(null))
      .finally(() => setProfileLoading(false))
  }, [otterId])

  if (!otter) return null

  const isBig = otter.type === 'big'
  const sessions: OtterSession[] = props.sessions[otter.id] || []
  const chain: OtterSession[] = sortSessionChain(sessions)
  const activeSession = chain.find(s => s.status === 'active')
  const activeGen = activeSession ? chain.indexOf(activeSession) + 1 : 0

  // 称号徽章：规则化派生，PR-2 启用"高产"
  const badges: string[] = []
  if (isBig) badges.push('族群长老')
  if (activeGen >= 3) badges.push(`${activeGen}世轮回`)
  if (profile && profile.stats.artifactCount >= 10) badges.push('高产')
  if (otter.role?.name) badges.push(otter.role.name)

  const statusEmoji = activeSession ? '🟢' : '💤'
  const statusText = activeSession ? '活跃' : '休眠'

  const copySessionId = (id: string) => {
    const done = () => {
      setCopiedId(id)
      setTimeout(() => setCopiedId(cur => (cur === id ? null : cur)), 1500)
    }
    if (navigator.clipboard) {
      navigator.clipboard.writeText(id).then(done).catch(() => { if (legacyCopy(id)) done() })
    } else if (legacyCopy(id)) {
      done()
    }
  }

  return (
    <Modal
      isOpen
      onClose={props.onClose}
      title="海獭面板"
      width="min(580px, 92vw)"
      fullScreenOnMobile
      footer={
        <>
          <ModalButton onClick={props.onClose}>关闭</ModalButton>
          {/* 重启獭生对小獭开放（与 agent 侧 restart_otter 对齐）；小獭保留解散双入口 */}
          <ModalButton variant="danger" onClick={() => { props.onClose(); props.onOpenRestart(otter.id) }}>
            重启獭生
          </ModalButton>
          {!isBig && (
            <ModalButton variant="danger" onClick={() => { props.onClose(); props.onOpenDissolve(otter.id) }}>
              解散小獭
            </ModalButton>
          )}
        </>
      }
    >
      {/* ═══ 形象区：头像 + 名称 + 称号徽章 ═══ */}
      <div className="flex items-center gap-4 mb-5">
        <OtterAvatar otterId={otter.id} name={otter.name} size={48} type={otter.type} />
        <div className="flex-1 min-w-0">
          <div className="text-lg font-semibold text-stone-800">{otter.name}</div>
          {badges.length > 0 && (
            <div className="flex gap-1.5 mt-1 flex-wrap">
              {badges.slice(0, 3).map(b => (
                <span key={b} className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-otter-400/15 text-otter-600">
                  {b}
                </span>
              ))}
              {badges.length > 3 && (
                <span className="text-[10px] text-stone-400">+{badges.length - 3}</span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ═══ 内容双栏（布局改版）：左=身份信息，右=世代交接 ═══
       * Why sm: —— 与 Modal fullScreenOnMobile 的 639px 断点严格互补：
       *  <640px 全屏抽屉必然单列堆叠（世代交接在身份信息下方）；
       *  ≥640px modal 580px 定宽，内容区 540px，两栏各 ~260px。
       *  比 lg: 稳——640~1024px 的分屏/小平板窗口也能享受两栏，且不存在
       *  「全屏抽屉却分栏 / 定宽弹窗却单列」的矛盾中间态。 */}
      <div data-testid="detail-columns" className="grid grid-cols-1 sm:grid-cols-2 gap-5 items-start">
        {/* ── 左栏：身份信息（属性 + 装备 + 战绩） ── */}
        <div data-testid="detail-column-identity" className="space-y-5">
          {/* 属性区 + 状态区 */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2.5">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500 flex items-center">
                  类型 <HelpIcon text={HELP_TEXT.type} />
                </div>
                <div className="text-sm mt-0.5 text-stone-800">{isBig ? '族群长老' : '任务专员'}</div>
              </div>
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500 flex items-center">
                  等级 <HelpIcon text={HELP_TEXT.level} />
                </div>
                <div className="text-sm mt-0.5 text-stone-800">Lv.{activeGen}</div>
                {profile && !profileLoading && (() => {
                  const exp = profile.stats.messageCount * 1 + profile.stats.artifactCount * 10
                  if (exp === 0) return null
                  const pct = Math.min(exp, 100)
                  return (
                    <div className="mt-1">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500 flex items-center mb-0.5">
                        EXP <HelpIcon text={HELP_TEXT.exp} />
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-1.5 rounded-full bg-stone-200/60 overflow-hidden">
                          {/* Why: scaleX + CSS animation —— transform 不触发 layout，GPU 加速；
                           *  每次弹窗打开（profile 重新拉取）组件重新挂载，动画自然重播 */}
                          <div
                            className="h-full rounded-full bg-otter-400 exp-fill"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className="text-[10px] text-stone-400 tabular-nums">{exp}{exp > 100 ? '（满格）' : ''}</span>
                      </div>
                    </div>
                  )
                })()}
              </div>
              {otter.role?.name && (
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500">角色</div>
                  <div className="text-sm mt-0.5 text-stone-800">{otter.role.name}</div>
                </div>
              )}
              {otter.modelAlias && (
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500">模型</div>
                  <div className="text-sm mt-0.5 text-stone-800">{otter.modelAlias}</div>
                </div>
              )}
            </div>
            <div className="space-y-2.5">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500">在线状态</div>
                <div className="text-sm mt-0.5 text-stone-800">{statusEmoji} {statusText}</div>
              </div>
              {activeSession && (
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500">本世启程</div>
                  <div className="text-sm mt-0.5 text-stone-800">
                    第{activeGen}世 · {activeSession.startedAt}
                  </div>
                </div>
              )}
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500">创建时间</div>
                <div className="text-sm mt-0.5 text-stone-800">{otter.createdAt}</div>
              </div>
            </div>
          </div>

          {/* 装备区（PR-2） */}
          {profileLoading ? (
            <div className="space-y-2">
              <div className="h-8 bg-white/20 rounded-xl animate-pulse" />
              <div className="h-8 bg-white/20 rounded-xl animate-pulse" />
            </div>
          ) : profile && (
            <div className="space-y-3">
              {/* ⚔️ 武器：模型描述 + 强项。始终渲染（有效模型恒非空） */}
              <EquipmentSlot
                icon="⚔️"
                label="武器"
                helpText={HELP_TEXT.weapon}
              >
                <div className="text-sm font-medium text-stone-800">{profile.modelAlias}{profile.modelIsDefault && <span className="text-stone-400">（默认）</span>}</div>
                  {profile.modelDescriptor?.description && (
                    <div className="text-xs text-stone-500 mt-0.5">{profile.modelDescriptor.description}</div>
                  )}
                  {profile.modelDescriptor?.strengths && profile.modelDescriptor.strengths.length > 0 && (
                    <div className="flex gap-1 mt-1 flex-wrap">
                      {profile.modelDescriptor.strengths.map(s => (
                        <span key={s} className="text-[9px] px-1.5 py-0.5 rounded-full bg-teal-400/15 text-teal-600">{s}</span>
                      ))}
                    </div>
                  )}
                </EquipmentSlot>
              {/* ✨ 技能槽：skills chips 云 */}
              {profile.skills.length > 0 && (
                <EquipmentSlot
                  icon="✨"
                  label="技能槽"
                  helpText={HELP_TEXT.skills}
                  extra={<span className="text-[9px] text-stone-400">族群共享心法库</span>}
                >
                  <div className="flex gap-1 flex-wrap">
                    {profile.skills.map(s => (
                      <span key={s.name} className="text-[10px] px-2 py-0.5 rounded-full bg-skeleton text-stone-600" title={s.description}>
                        {s.name}
                      </span>
                    ))}
                  </div>
                </EquipmentSlot>
              )}

              {/* 🎒 工具袋：分组折叠 */}
              <EquipmentSlot
                icon="🎒"
                label="工具袋"
                helpText={HELP_TEXT.tools}
                extra={<span className="text-[9px] text-stone-400">{profile.tools.length} 件</span>}
              >
                <button
                  onClick={() => setToolsExpanded(!toolsExpanded)}
                  className="text-xs text-otter-500 hover:text-otter-600 flex items-center gap-0.5"
                >
                  {toolsExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                  {toolsExpanded ? '收起' : '展开'}
                </button>
                {toolsExpanded && (
                  <div className="mt-1.5 space-y-1.5">
                    {Object.entries(
                      profile.tools.reduce((acc, t) => {
                        const g = t.group || '其他'
                        ;(acc[g] ??= []).push(t)
                        return acc
                      }, {} as Record<string, typeof profile.tools>)
                    ).map(([group, tools]) => (
                      <div key={group}>
                        <div className="text-[9px] font-semibold text-stone-400 uppercase">{group}</div>
                        <div className="flex gap-1 flex-wrap mt-0.5">
                          {tools.map(t => (
                            <span key={t.name} className="text-[9px] px-1.5 py-0.5 rounded bg-skeleton text-stone-500" title={t.description}>
                              {t.name}
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </EquipmentSlot>

              {/* 📜 心法：systemPrompt 折叠 */}
              {profile.systemPrompt && (
                <EquipmentSlot
                  icon="📜"
                  label="心法"
                  helpText={HELP_TEXT.systemPrompt}
                  extra={<span className="text-[9px] text-stone-400">约 {profile.systemPrompt.length} 字</span>}
                >
                  <button
                    onClick={() => setPromptExpanded(!promptExpanded)}
                    className="text-xs text-otter-500 hover:text-otter-600 flex items-center gap-0.5"
                  >
                    {promptExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                    {promptExpanded ? '收起' : '展开'}
                  </button>
                  {promptExpanded && (
                    <pre className="mt-1.5 text-xs text-stone-600 bg-stone-50 rounded-lg p-2 max-h-[var(--section-scroll-max-h)] overflow-y-auto whitespace-pre-wrap font-mono leading-relaxed">
                      {profile.systemPrompt}
                    </pre>
                  )}
                </EquipmentSlot>
              )}
            </div>
          )}

          {/* ═══ 战绩统计行 ═══ */}
          {profile && !profileLoading && (
            <div className="flex items-center gap-3 text-[11px] text-stone-500 flex-wrap">
              <span className="font-semibold uppercase tracking-wider text-[10px] text-stone-400 flex items-center">
                战绩 <HelpIcon text={HELP_TEXT.stats} />
              </span>
              <span>发言 <strong className="text-stone-700">{profile.stats.messageCount}</strong> 段</span>
              <span>产出 <strong className="text-stone-700">{profile.stats.artifactCount}</strong> 件</span>
              <span>对话 <strong className="text-stone-700">{profile.stats.conversationCount}</strong> 场</span>
            </div>
          )}
        </div>

        {/* ═══ 历练区：转世履历（右栏） ═══ */}
        <div data-testid="detail-column-generations">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-stone-500 mb-1.5 flex items-center">
            转世履历 <HelpIcon text={HELP_TEXT.sessionChain} />
          </div>
          {chain.length === 0 ? (
            <div className="text-xs text-stone-500">暂无 session 记录</div>
          ) : (
            <div className="space-y-2">
              {chain.map((s, i) => (
                <div
                  key={s.id}
                  className={`rounded-xl border px-3 py-2 ${
                    s.status === 'active'
                      ? 'border-otter-400/50 bg-otter-400/10'
                      : 'border-stone-300/50 bg-white/40'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-stone-800">第{i + 1}世</span>
                    <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
                      s.status === 'active' ? 'bg-otter-400/20 text-otter-500' : 'bg-stone-400/15 text-stone-500'
                    }`}>
                      {s.status === 'active' ? '当前' : s.status === 'restarted' ? '已重启' : '已归档'}
                    </span>
                    <button
                      onClick={() => copySessionId(s.id)}
                      title={`${s.id}\n点击复制`}
                      className="ml-auto flex items-center gap-1 text-[11px] font-mono text-stone-500 hover:text-stone-700 transition"
                    >
                      {copiedId === s.id ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                      {s.id.length > 12 ? `${s.id.slice(0, 8)}…` : s.id}
                    </button>
                  </div>
                  <div className="text-[11px] text-stone-500 mt-1">
                    开始 {s.startedAt}{s.archivedAt ? ` · 归档 ${s.archivedAt}` : ''}
                  </div>
                  {/* 转世履历每世行显示武器（session 快照的 modelAlias） */}
                  {s.modelAlias && (
                    <div className="text-[11px] text-stone-500 mt-0.5">
                      ⚔️ {s.modelAlias}
                    </div>
                  )}
                  {s.archiveReason && (
                    <div className="text-xs text-stone-600 mt-1">归档原因：{s.archiveReason}</div>
                  )}
                  {s.summary && s.status === 'active' && (
                    <div data-testid="session-summary" className="text-xs text-stone-700 mt-1.5 leading-relaxed">
                      {`前情：${s.summary}`}
                    </div>
                  )}
                  {s.summary && s.status !== 'active' && (
                    <div className="mt-1.5">
                      <div
                        data-testid="session-summary"
                        className={`text-xs text-stone-700 leading-relaxed ${expandedSummaries[s.id] ? '' : 'line-clamp-3'}`}
                      >
                        {s.summary}
                      </div>
                      {/* 展开切换：风格同心法区（Chevron + 展开/收起）。
                          短摘要不足 3 行时按钮无视觉变化，保留统一交互不搞溢出检测（jsdom 无真实布局，保持简单） */}
                      <button
                        onClick={() => setExpandedSummaries(cur => ({ ...cur, [s.id]: !cur[s.id] }))}
                        className="mt-0.5 text-xs text-otter-500 hover:text-otter-600 flex items-center gap-0.5"
                      >
                        {expandedSummaries[s.id] ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                        {expandedSummaries[s.id] ? '收起' : '展开'}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

/* LinkResourceModal 随关键资源 tab 退役移除（入口与调用方均已删） */
