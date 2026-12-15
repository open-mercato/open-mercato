import { createHash } from 'node:crypto'

export const TRANSLATION_EDITOR_VERSION_HEADER = 'x-om-translation-editor-version'

export function translationEditorVersion(row: {
  id: string
  updated_at?: Date | string
  translations: unknown
} | undefined): string {
  if (!row) return 'absent'
  return createHash('sha256')
    .update(JSON.stringify([row.id, row.updated_at, row.translations]))
    .digest('hex')
}
