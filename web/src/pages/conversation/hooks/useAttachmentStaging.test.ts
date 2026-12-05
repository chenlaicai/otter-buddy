// @vitest-environment jsdom
/**
 * 多模态：前端附件：useAttachmentStaging hook 行为测试。
 * 锁定占位及错误状态，包含交错请求和会话切换。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useAttachmentStaging } from './useAttachmentStaging'
import type { AttachmentDTO } from '@contract/api'

// Why: vi.mock 模块级拦截（而非 spyOn）——hook 内部 import * as api 拿到的是模块命名空间，
// spyOn 拦截不到 hook 闭包内的调用（5 个通过用例恰是未走到 upload 调用路径的）
vi.mock('../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/client')>()
  return { ...actual, uploadAttachments: vi.fn() }
})
import * as api from '../../../api/client'
const uploadMock = vi.mocked(api.uploadAttachments)

function dto(id: string, name: string, kind: 'image' | 'document' = 'image'): AttachmentDTO {
  return { id, kind, originalName: name, mimeType: kind === 'image' ? 'image/png' : 'text/plain', sizeBytes: 1234, width: 100, height: 100 }
}

beforeEach(() => {
  uploadMock.mockReset()
})

function pngFile(name = 'a.png'): File {
  return new File([new ArrayBuffer(10)], name, { type: 'image/png' })
}

describe('useAttachmentStaging', () => {
  it('addFiles：占位（uploading）→ 上传完成替换为服务端 DTO', async () => {
    uploadMock.mockResolvedValue({ attachments: [dto('srv-1', 'a.png')] })
    const { result } = renderHook(() => useAttachmentStaging('conv-1'))

    await act(async () => { await result.current.addFiles([pngFile()]) })

    expect(result.current.staged).toHaveLength(1)
    expect(result.current.staged[0].id).toBe('srv-1')
    expect(result.current.staged[0].uploading).toBe(false)
    expect(result.current.staged[0].localPreviewUrl).toBeUndefined()
  })

  it('上传成功后本地预览 URL 被释放（不留 blob 引用）', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview-1')
    uploadMock.mockResolvedValue({ attachments: [dto('srv-1', 'a.png')] })
    const { result } = renderHook(() => useAttachmentStaging('conv-1'))

    await act(async () => { await result.current.addFiles([pngFile()]) })

    expect(createSpy).toHaveBeenCalled()
    expect(revokeSpy).toHaveBeenCalledWith('blob:preview-1')
    revokeSpy.mockRestore()
    createSpy.mockRestore()
  })

  it('上传失败：占位全部移除 + 错误信息可见', async () => {
    uploadMock.mockRejectedValue(new Error('上传失败'))
    const { result } = renderHook(() => useAttachmentStaging('conv-1'))

    await act(async () => { await result.current.addFiles([pngFile()]) })

    expect(result.current.staged).toHaveLength(0)
    expect(result.current.uploadError?.message).toContain('上传失败')
  })

  it('交错上传只结算各自占位；移除和切换会话后旧响应不修改新列表', async () => {
    const pending = new Map<string, { resolve: (value: { attachments: AttachmentDTO[] }) => void; reject: (err: Error) => void }>()
    uploadMock.mockImplementation((_conversation, [file]) => new Promise((resolve, reject) => {
      pending.set(file.name, { resolve, reject })
    }))
    const { result, rerender } = renderHook(({ id }) => useAttachmentStaging(id), { initialProps: { id: 'a' } })
    const generic = (name: string) => new File(['demo'], name, { type: 'application/octet-stream' })
    act(() => {
      void result.current.addFiles([generic('sheet.xlsx'), generic('build.log')])
      void result.current.addFiles([generic('archive.zip'), generic('removed')])
    })
    const removed = result.current.staged.find(row => row.originalName === 'removed')!
    act(() => result.current.remove(removed.stagingId))
    await act(async () => {
      pending.get('archive.zip')!.resolve({ attachments: [dto('zip-id', 'archive.zip', 'document')] })
      pending.get('sheet.xlsx')!.reject(new Error('offline'))
      pending.get('removed')!.reject(new Error('ignore me'))
    })
    expect(result.current.staged.map(row => [row.originalName, row.uploading])).toEqual([['build.log', true], ['archive.zip', false]])
    expect(result.current.staged[1].id).toBe('zip-id')
    expect(result.current.uploadError?.message).toBe('sheet.xlsx：offline')
    rerender({ id: 'b' })
    act(() => { void result.current.addFiles([generic('new')]) })
    await act(async () => {
      pending.get('build.log')!.reject(new Error('old conversation'))
      pending.get('new')!.resolve({ attachments: [dto('new-id', 'new', 'document')] })
    })
    expect(result.current.staged.map(row => row.id)).toEqual(['new-id'])
    expect(result.current.uploadError).toBeNull()
  })

  it('SVG and mismatched raster declarations have no blob preview while uploading', () => {
    uploadMock.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useAttachmentStaging('conv-1'))
    act(() => {
      void result.current.addFiles([
        new File(['<svg/>'], 'shape.svg', { type: 'image/svg+xml' }),
        new File(['demo'], 'mislabel.png', { type: 'image/svg+xml' }),
      ])
    })
    expect(result.current.staged.map(row => [row.kind, row.localPreviewUrl])).toEqual([['document', undefined], ['document', undefined]])
  })

  // 发现 1（严重）回归：原实现 clearAll 是死代码——生产链路（ChatView 无 key 不重挂载）
  // 从不触发。必须用同实例 rerender 换 conversationId 断言自动清空（而非只测 clearAll 函数本身）。
  it('会话切换自动清空：同实例 rerender 换 conversationId 后中转区清空（生产链路行为）', async () => {
    uploadMock.mockResolvedValue({ attachments: [dto('srv-1', 'a.png')] })
    const { result, rerender } = renderHook(
      ({ convId }: { convId: string }) => useAttachmentStaging(convId),
      { initialProps: { convId: 'conv-A' } }
    )
    await act(async () => { await result.current.addFiles([pngFile()]) })
    expect(result.current.staged).toHaveLength(1)
    expect(result.current.staged[0].id).toBe('srv-1')

    // 切到会话 B：同实例 rerender（模拟 ChatView 不重挂载的真实路径）
    rerender({ convId: 'conv-B' })

    expect(result.current.staged).toHaveLength(0)
    expect(result.current.uploadError).toBeNull()
  })

  it('会话切换自动清空：上传中的占位（带 blob 预览）被清空且 blob URL 释放', async () => {
    // 不 resolve 的 promise：占位停在上传中状态
    uploadMock.mockReturnValue(new Promise(() => {}) as never)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pending-1')
    const { result, rerender } = renderHook(
      ({ convId }: { convId: string }) => useAttachmentStaging(convId),
      { initialProps: { convId: 'conv-A' } }
    )
    await act(async () => { void result.current.addFiles([pngFile()]) })
    expect(result.current.staged).toHaveLength(1)
    expect(result.current.staged[0].uploading).toBe(true)

    rerender({ convId: 'conv-B' })

    expect(result.current.staged).toHaveLength(0)
    expect(revokeSpy).toHaveBeenCalledWith('blob:pending-1')
    revokeSpy.mockRestore()
    createSpy.mockRestore()
  })

  it('挂载时不误清空：首次 render 无 conversationId 变化，同 id rerender 保留既有 staged（ref 比较防误触）', async () => {
    uploadMock.mockResolvedValue({ attachments: [dto('srv-1', 'a.png')] })
    const { result, rerender } = renderHook(
      ({ convId }: { convId: string }) => useAttachmentStaging(convId),
      { initialProps: { convId: 'conv-1' } }
    )
    await act(async () => { await result.current.addFiles([pngFile()]) })

    rerender({ convId: 'conv-1' }) // 同 id rerender

    expect(result.current.staged).toHaveLength(1)
  })

  it('上传失败：uploadError 结构化携带 HTTP status（ApiError 语义保留，发现 3）', async () => {
    const { ApiError } = await import('../../../api/client')
    uploadMock.mockRejectedValue(new ApiError('文件过大', 413))
    const { result } = renderHook(() => useAttachmentStaging('conv-1'))

    await act(async () => { await result.current.addFiles([pngFile()]) })

    expect(result.current.staged).toHaveLength(0)
    expect(result.current.uploadError?.message).toContain('文件过大')
    expect(result.current.uploadError?.status).toBe(413)
  })

  it('上传失败：网络/未知错误 status 为 null（非 ApiError 不伪造 HTTP 语义）', async () => {
    uploadMock.mockRejectedValue(new Error('network down'))
    const { result } = renderHook(() => useAttachmentStaging('conv-1'))

    await act(async () => { await result.current.addFiles([pngFile()]) })

    expect(result.current.uploadError?.message).toContain('network down')
    expect(result.current.uploadError?.status).toBeNull()
  })
})
