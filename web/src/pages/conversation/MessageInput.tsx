import { useState, useRef, useEffect, type ReactNode } from 'react'
import { ArrowUp, Paperclip, X, FileText } from 'lucide-react'
import type { LocalOtter as Otter } from '../../lib/mappers'
import { OTTER_GRADIENT } from '../../lib/otter-colors'
import { resolveOtterVisual } from '../../lib/otter-visual'
import { useDraftCache } from '../../hooks/use-draft-cache'
import { MAX_IMAGES_PER_SEND, MAX_FILES_PER_UPLOAD, fmtBytes } from '../../lib/attachments'
import type { StagedAttachment, UploadErrorInfo } from './hooks/useAttachmentStaging'
import { MagicWordHelp } from './MagicWordHelp'
import { withIdentity } from '../../api/identity'

interface MessageInputProps {
  onSend: (text: string, mentionOtterIds?: string[], attachments?: StagedAttachment[], mode?: 'steer' | 'followUp') => void
  disabled: boolean
  placeholder?: string
  otters: Otter[]
  conversationId: string | null
  /** 玻璃框固定高度（px）——由 ChatView 分割条状态驱动，与输入内容无关
   *  （搭档拍板：固定边界，绝不做输入内容驱动高度）。textarea 占满玻璃框内部滚动 */
  inputHeight: number
  /** 多模态：附件中转区状态与操作（提升到 ChatView 层以随发送流转） */
  staged: StagedAttachment[]
  onRemoveAttachment: (id: string) => void
  onPickFiles: (files: File[]) => void
  uploadError?: UploadErrorInfo | null
  onDismissUploadError?: () => void
  /** 输入框玻璃条内附加工具按钮（渲染在 MagicWordHelp 左侧，不新增外层高度） */
  toolbarExtra?: ReactNode
}

export function MessageInput({ onSend, disabled, placeholder = '输入消息... Enter 发送, @ 提及小獭', otters, conversationId, inputHeight, staged, onRemoveAttachment, onPickFiles, uploadError, onDismissUploadError, toolbarExtra }: MessageInputProps) {
  const { draft, saveDraft, clearDraft } = useDraftCache(conversationId)
  const [mentionQuery, setMentionQuery] = useState<string | null>(null)
  /** 弹层选中过的獭 ID（Slack 模式——选中即绑定身份，不再从文本反解析）。
   *  文本被编辑导致 @名字 被删除时，发送前按残留文本自动清理。 */
  const [pickedMentions, setPickedMentions] = useState<Map<string, string>>(new Map())
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  /** 会话切换时清空 file input 的选择状态（受控组件不受 React 管理的部分） */
  useEffect(() => {
    if (fileInputRef.current) fileInputRef.current.value = ''
  }, [conversationId])

  /** 附件携带时允许空文本发送（纯图/纯文件消息），与纯文本发送互斥条件分开判定 */
  const canSend = !disabled && !staged.some(s => s.uploading) && (draft.trim().length > 0 || staged.length > 0)

  /** 输入框固定边界（搭档拍板：微信式固定隔离边界）：玻璃框高度由
   *  inputHeight（分割条拖动状态）决定，与输入内容无关——内容超出时 textarea 内部滚动
   * （overflow-y-auto 独立滚动，消息框/输入框两框各自滚动）。旧方案（的
   *  field-sizing: content + min-h/max-h 自适应撑高）按搭档拍板废弃：越复杂越容易出错。 */

  function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const val = e.target.value
    saveDraft(val)

    // Detect @mention
    const cp = e.target.selectionStart
    const before = val.substring(0, cp)
    const match = before.match(/@(\w*)$/)
    if (match) {
      setMentionQuery(match[1].toLowerCase())
    } else {
      setMentionQuery(null)
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  /** 从文本提取所有 @提及（支持末尾、标点、多 @） */
  function extractMentions(text: string): string[] {
    const mentions: string[] = []
    /** 匹配 @名字：名字 = 非空白且非中文标点的连续字符，后接空白/中文标点/字符串结尾 */
    const regex = /(?:^|[\s，。！？、；：''（）【】《》\u3000])@([^\s，。！？、；：''（）【】《》\u3000]+)(?=[\s，。！？、；：''（）【】《》\u3000]|$)/g
    let match
    while ((match = regex.exec(text)) !== null) {
      mentions.push(match[1]!)
    }
    return mentions
  }

  function handleSend(mode: 'steer' | 'followUp' = 'steer') {
    if (!canSend) return

    // 弹层选中过的獭优先走显式 ID 通道（选中时身份已绑定，不再反解析）；
    // @名字 已被删掉的选中项自动失效（防止幽灵目标）。
    const mentionIds: string[] = []
    for (const [name, id] of pickedMentions) {
      if (draft.includes('@' + name)) mentionIds.push(id)
    }
    // 手打未走弹层的 @名字 落入文本解析降级通道（Twitter 词边界规则，与服务端同口径）
    const mentionNames = extractMentions(draft)
    for (const name of mentionNames) {
      if (pickedMentions.has(name)) continue
      const id = otters.find(o => o.name === name)?.id
      if (id && !mentionIds.includes(id)) mentionIds.push(id)
    }

    const readyAttachments = staged.filter(s => !s.uploading)
    onSend(draft, mentionIds.length > 0 ? mentionIds : undefined, readyAttachments.length > 0 ? readyAttachments : undefined, mode)
    clearDraft()
    setMentionQuery(null)
    setPickedMentions(new Map())
    // 发送后不再重置 style.height（textarea 高度由 CSS 控制，无 JS 写入可重置）
  }

  function insertMention(otter: Otter) {
    const cp = textareaRef.current?.selectionStart ?? draft.length
    const before = draft.substring(0, cp)
    const after = draft.substring(cp)
    const match = before.match(/@(\w*)$/)
    if (match) {
      const newVal = before.substring(0, match.index) + '@' + otter.name + ' ' + after
      saveDraft(newVal)
      setPickedMentions(prev => new Map(prev).set(otter.name, otter.id))
      const newPos = (match.index ?? 0) + otter.name.length + 2
      requestAnimationFrame(() => {
        textareaRef.current?.focus()
        textareaRef.current?.setSelectionRange(newPos, newPos)
      })
    }
    setMentionQuery(null)
  }

  /** 多模态：剪贴板粘贴文件（微信式体验）——从 paste 事件提取文件走同一上传管线。
   *  仅拦截含文件的粘贴；纯文本粘贴（含截图工具自动写入的文本 URL）走原生行为不打断。 */
  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData?.files ?? [])
    if (disabled || files.length === 0) return // 纯文本粘贴：原生行为
    e.preventDefault()
    onPickFiles(files)
  }

  /** 多模态：拖拽文件进输入框（与粘贴同管线）。拖文本/链接走原生 */
  function handleDrop(e: React.DragEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (disabled || files.length === 0) return
    e.preventDefault()
    onPickFiles(files)
  }

  /** 按 ID 去重，避免同名 otter 重复显示 */
  const seen = new Set<string>()
  const uniqueOtters = otters.filter(o => { if (seen.has(o.id)) return false; seen.add(o.id); return true })
  const filteredOtters = mentionQuery !== null
    ? uniqueOtters.filter(o => o.name.toLowerCase().includes(mentionQuery))
    : []
  const stagedImageCount = staged.filter(s => s.kind === 'image').length

  return (
    <div className="px-1 pb-5 pt-2 flex-shrink-0">
      <div className="mx-auto relative">
        {/* Mention autocomplete */}
        {mentionQuery !== null && filteredOtters.length > 0 && (
          <div className="absolute bottom-16 left-1/2 -translate-x-1/2 glass-overlay rounded-2xl p-1 z-50 min-w-[180px]">
            {filteredOtters.map(o => {
              // mention 候选自带身份（LocalOtter.type/color）
              const { color } = resolveOtterVisual(o.id, { type: o.type, color: o.color })
              return (
                <div
                  key={o.id}
                  onClick={() => insertMention(o)}
                  className="px-2.5 py-1.5 rounded-xl text-xs cursor-pointer hover:bg-white/40 flex items-center gap-2"
                >
                  <div
                    className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold text-white"
                    style={{ background: color.gradient }}
                  >
                    {o.name.charAt(0)}
                  </div>
                  <span className="text-stone-600">{o.name}</span>
                </div>
              )
            })}
          </div>
        )}

        {/* 附件中转区：缩略图/文件卡 + 移除按钮；上传中半透明+loading 态 */}
        {/* 附件暂存行堆在玻璃框上方但在固定高容器外（覆盖层自然长高，
            消息列表衬垫随 overlay 实高动态兜住，的溢出遮挡问题一并
            根治）；固定高容器内的玻璃框不受附件挤压，textarea 可用空间恒定 */}
        {(staged.length > 0 || uploadError) && (
          <div className="mb-2 flex flex-wrap gap-2 px-1">
            {staged.map(s => (
              <div key={s.stagingId} className={`relative group rounded-xl glass-card p-1.5 flex items-center gap-2 ${s.uploading ? 'opacity-60' : ''}`}>
                {s.kind === 'image' ? (
                  <img
                    src={s.localPreviewUrl || withIdentity(`/api/attachments/${s.id}`)}
                    alt={s.originalName}
                    className="w-12 h-12 rounded-lg object-cover"
                  />
                ) : (
                  <div className="w-12 h-12 rounded-lg bg-white/60 flex items-center justify-center">
                    <FileText className="w-5 h-5 text-stone-400" />
                  </div>
                )}
                <div className="max-w-[140px]">
                  <div className="text-[11px] text-stone-600 truncate">{s.originalName}</div>
                  <div className="text-[10px] text-stone-400">{s.uploading ? '上传中...' : fmtBytes(s.sizeBytes)}</div>
                </div>
                <button
                  onClick={() => onRemoveAttachment(s.stagingId)}
                  className="w-4 h-4 rounded-full bg-stone-400/80 text-white flex items-center justify-center absolute -top-1.5 -right-1.5 opacity-0 group-hover:opacity-100 transition"
                  aria-label={`移除 ${s.originalName}`}
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>
            ))}
            {uploadError && (
              <div className="flex items-center gap-2 rounded-xl bg-red-50/80 border border-red-200/60 px-3 py-1.5 text-[11px] text-red-600 max-w-full" title={uploadError.message}>
                {uploadError.status !== null && <span className="flex-shrink-0 font-mono text-[10px] text-red-400">{uploadError.status}</span>}
                <span className="truncate">{uploadError.message}</span>
                {onDismissUploadError && (
                  <button onClick={onDismissUploadError} className="flex-shrink-0 font-medium hover:text-red-700">
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <div className="flex flex-col" style={{ height: inputHeight }}>
        <div className="flex-1 min-h-0 flex items-end gap-2 glass-input rounded-3xl px-2 py-2.5 transition sm:px-4">
          {/* 多模态：附件选择入口。图片数已达上限仍允许选（可选中文档），后端注入前还会硬校验 */}
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || staged.length >= MAX_FILES_PER_UPLOAD}
            className="w-8 h-8 rounded-2xl flex items-center justify-center text-stone-400 hover:text-stone-600 hover:bg-white/40 transition flex-shrink-0 disabled:opacity-40 disabled:cursor-not-allowed mb-0.5"
            aria-label="添加附件"
            title={`附件（图片≤${MAX_IMAGES_PER_SEND}张/轮，单次≤${MAX_FILES_PER_UPLOAD}个）`}
          >
            <Paperclip className="w-4 h-4" />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              if (files.length > 0) onPickFiles(files)
              e.target.value = '' // 允许重复选择同一文件
            }}
          />
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onDrop={handleDrop}
            onDragOver={(e) => {
              // 拖文件时允许 drop（阻止浏览器默认打开文件）；纯文本拖拽不影响
              if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
            }}
            disabled={disabled}
            placeholder={placeholder}
            className="min-w-0 flex-1 bg-transparent text-base sm:text-sm text-stone-700 placeholder-stone-400 resize-none outline-none h-full leading-relaxed disabled:opacity-50 overflow-y-auto"
          />
          {toolbarExtra}
          <MagicWordHelp />
          {/* 双发送模式——主=steer（打断插话，默认）/ 副=followUp（排队等这轮
              说完再接，不打断）。mode 经 onSend 透传 sendMessage 请求体，signal-router
              running 分支按 injectionMode 选择注入方式 */}
          <button
            onClick={() => handleSend('followUp')}
            disabled={!canSend}
            className="h-9 px-2.5 rounded-2xl glass-card text-stone-500 text-[11px] font-medium flex items-center justify-center gap-1 transition flex-shrink-0 disabled:opacity-50 hover:bg-white/50 hover:text-otter-500"
            title="followUp 发送：目标獭正在行动时不打断——消息排队，等它这轮说完再接（主按钮=steer 插话，立即打断当前生成注入）"
          >
            排队
          </button>
          <button
            onClick={() => handleSend('steer')}
            disabled={!canSend}
            className="w-9 h-9 rounded-2xl text-white flex items-center justify-center shadow-glow transition flex-shrink-0 disabled:opacity-50"
            style={{ background: OTTER_GRADIENT }}
            aria-label="发送消息"
            title="发送（steer 插话）：目标獭正在行动时立即打断当前生成，注入你的消息"
          >
            <ArrowUp className="w-4 h-4" />
          </button>
        </div>
        <p className="hidden text-[10px] text-stone-400 text-center mt-1.5 sm:block">
          Enter 发送（steer 插话） · 排队按钮 = followUp · Shift+Enter 换行 · @ 提及小獭{stagedImageCount > 0 ? ` · 已选图片 ${stagedImageCount}/${MAX_IMAGES_PER_SEND}` : ''}
        </p>
        </div>
      </div>
    </div>
  )
}
