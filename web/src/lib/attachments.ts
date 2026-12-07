export const MAX_IMAGES_PER_SEND = 2
export const MAX_FILES_PER_UPLOAD = 5
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

export function canPreviewLocalImage(file: File): boolean {
  const ext = file.name.toLowerCase().match(/\.(png|jpe?g|webp|gif)$/)?.[1]
  return ext !== undefined && file.type === `image/${ext === 'jpg' ? 'jpeg' : ext}`
}

export function validateFile(file: File): [boolean, string | null] {
  // Only the server knows what type the bytes identify, so enforce the global limit here.
  return file.size > MAX_ATTACHMENT_BYTES
    ? [false, `文件超过大小限制（${fmtBytes(MAX_ATTACHMENT_BYTES)}）`]
    : [true, null]
}

/** 字节数人性化（展示用） */
export function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}
