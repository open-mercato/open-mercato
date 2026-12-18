import { createHmac, randomBytes } from 'node:crypto'

export const TRANSLATION_EDITOR_VERSION_HEADER = 'x-om-translation-editor-version'

const FALLBACK_SECRET_KEY = Symbol.for('@open-mercato/core.translations.editorVersionFallbackSecret')

function resolveEditorVersionSecret(): string {
  const configured =
    process.env.TRANSLATION_EDITOR_VERSION_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    process.env.AUTH_SECRET?.trim()
  if (configured) return configured
  const globals = globalThis as typeof globalThis & { [FALLBACK_SECRET_KEY]?: string }
  if (!globals[FALLBACK_SECRET_KEY]) {
    globals[FALLBACK_SECRET_KEY] = randomBytes(32).toString('hex')
  }
  return globals[FALLBACK_SECRET_KEY]
}

export function translationEditorVersion(row: {
  id: string
  updated_at?: Date | string
  translations: unknown
} | undefined): string {
  if (!row) return 'absent'
  const updatedAt = row.updated_at instanceof Date
    ? (Number.isNaN(row.updated_at.getTime()) ? null : row.updated_at.toISOString())
    : row.updated_at
  return createHmac('sha256', resolveEditorVersionSecret())
    .update(JSON.stringify([row.id, updatedAt, row.translations]))
    .digest('hex')
}
