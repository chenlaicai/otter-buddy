import { useState, useCallback, useLayoutEffect, useRef } from 'react'
import { ApiError, uploadAttachments } from '../../../api/client'
import type { LocalAttachment } from '../../../lib/mappers'
import { canPreviewLocalImage, MAX_FILES_PER_UPLOAD, validateFile } from '../../../lib/attachments'

export interface StagedAttachment extends LocalAttachment {
  /** Local row identity may differ even when content-addressed upload returns the same server ID. */
  stagingId: string
  localPreviewUrl?: string
  uploading: boolean
}

export interface UploadErrorInfo {
  message: string
  status: number | null
}

export function useAttachmentStaging(conversationId: string | null) {
  const [staged, setStaged] = useState<StagedAttachment[]>([])
  const [uploadError, setUploadError] = useState<UploadErrorInfo | null>(null)
  const rows = useRef<StagedAttachment[]>([])
  const nextId = useRef(0)
  const activeConversation = useRef<string | null>(null)

  useLayoutEffect(() => {
    activeConversation.current = conversationId
    setStaged(rows.current)
    setUploadError(null)
    return () => {
      activeConversation.current = null
      for (const row of rows.current) if (row.localPreviewUrl) URL.revokeObjectURL(row.localPreviewUrl)
      rows.current = []
    }
  }, [conversationId])

  const addFiles = useCallback(async (files: File[]) => {
    if (!conversationId || activeConversation.current !== conversationId || files.length === 0) return
    setUploadError(null)
    const jobs: { file: File; row: StagedAttachment }[] = []
    const errors: string[] = []
    for (const file of files) {
      const [valid, reason] = validateFile(file)
      if (!valid) { errors.push(`${file.name}：${reason}`); continue }
      if (rows.current.length + jobs.length >= MAX_FILES_PER_UPLOAD) {
        errors.push(`每条消息最多携带 ${MAX_FILES_PER_UPLOAD} 个文件`)
        break
      }
      const preview = canPreviewLocalImage(file)
      const stagingId = `staged-${nextId.current++}`
      jobs.push({ file, row: {
        stagingId, id: stagingId, kind: preview ? 'image' : 'document', originalName: file.name,
        mimeType: file.type || 'application/octet-stream', sizeBytes: file.size, uploading: true,
        localPreviewUrl: preview ? URL.createObjectURL(file) : undefined,
      } })
    }
    if (errors.length) setUploadError({ message: errors.join('；'), status: null })
    rows.current = [...rows.current, ...jobs.map(job => job.row)]
    setStaged(rows.current)
    // A response settles just one row, even after overlapping requests or a conversation switch.
    await Promise.all(jobs.map(async ({ file, row }) => {
      let replacement: StagedAttachment | undefined
      let error: UploadErrorInfo | undefined
      try {
        const { attachments } = await uploadAttachments(conversationId, [file])
        if (attachments.length !== 1) throw new Error('上传未返回附件')
        replacement = { ...attachments[0], stagingId: row.stagingId, uploading: false }
      } catch (err) {
        error = { message: `${file.name}：${err instanceof Error ? err.message : '上传失败'}`, status: err instanceof ApiError ? err.status : null }
      }
      const index = rows.current.indexOf(row)
      if (index === -1) return
      if (row.localPreviewUrl) URL.revokeObjectURL(row.localPreviewUrl)
      const next = rows.current.slice()
      next.splice(index, 1, ...(replacement ? [replacement] : []))
      rows.current = next
      setStaged(next)
      if (error) setUploadError(prev => prev ? { message: `${prev.message}；${error.message}`, status: error.status } : error)
    }))
  }, [conversationId])

  const removeSent = useCallback((stagingIds: string[]) => {
    rows.current = rows.current.filter(row => {
      if (!stagingIds.includes(row.stagingId)) return true
      if (row.localPreviewUrl) URL.revokeObjectURL(row.localPreviewUrl)
      return false
    })
    setStaged(rows.current)
  }, [])
  const remove = useCallback((stagingId: string) => removeSent([stagingId]), [removeSent])
  return { staged, uploadError, addFiles, remove, removeSent, setUploadError }
}
