/**
 * Preview addresses a chat file may carry. A transcript can be opened by other people, so its
 * previews must never make their browser contact another site: only inline raster images and
 * the attachment URLs the application builds itself are kept.
 */
export const MAX_CHAT_INLINE_PREVIEW_CHARS = 512 * 1024

const ADDRESS_FIELD_PATTERN = /(?:url|uri|src|href)$/i
const INLINE_RASTER_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/
const ATTACHMENT_PATH_PATTERN =
  /^\/api\/attachments\/(?:image|file)\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]+)?)?(?:\?[A-Za-z0-9_=&-]*)?$/

export function isAllowedChatFilePreview(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_CHAT_INLINE_PREVIEW_CHARS) return false
  return ATTACHMENT_PATH_PATTERN.test(value) || INLINE_RASTER_IMAGE_PATTERN.test(value)
}

/** Drops addresses that are not allowed and keeps the rest of the file entry. */
export function withAllowedChatFilePreviews<T extends Record<string, unknown>>(file: T): T {
  return Object.fromEntries(
    Object.entries(file).filter(([field, value]) => (
      !ADDRESS_FIELD_PATTERN.test(field) || isAllowedChatFilePreview(value)
    )),
  ) as T
}
