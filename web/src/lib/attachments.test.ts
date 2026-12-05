// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { canPreviewLocalImage, fmtBytes, MAX_ATTACHMENT_BYTES, validateFile } from './attachments'

it('accepts real File instances by size, not declaration or extension', () => {
  for (const name of ['sheet.xlsx', 'archive.zip', 'debug.log', 'README', 'shape.svg']) {
    expect(validateFile(new File(['demo'], name, { type: 'application/octet-stream' }))).toEqual([true, null])
  }
  const [ok, reason] = validateFile(new File([new ArrayBuffer(MAX_ATTACHMENT_BYTES + 1)], 'too-big.png', { type: 'image/png' }))
  expect(ok).toBe(false)
  expect(reason).toContain('20.0MB')
})

it('only previews matching raster image declarations', () => {
  expect(canPreviewLocalImage(new File(['demo'], 'a.JPG', { type: 'image/jpeg' }))).toBe(true)
  expect(canPreviewLocalImage(new File(['demo'], 'a.png', { type: 'image/svg+xml' }))).toBe(false)
  expect(canPreviewLocalImage(new File(['demo'], 'a.svg', { type: 'image/png' }))).toBe(false)
})

it('formats sizes in bytes, KiB and MiB', () => {
  expect(fmtBytes(512)).toBe('512B')
  expect(fmtBytes(1024)).toBe('1.0KB')
  expect(fmtBytes(10 * 1024 * 1024)).toBe('10.0MB')
})
