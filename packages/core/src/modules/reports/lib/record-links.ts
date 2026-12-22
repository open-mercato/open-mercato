/**
 * Links from report rows to their records. A dataset may declare a
 * `recordHref` (e.g. `/backend/customers/deals/{id}`); a flat-list row that
 * carries its `id` links there, from its label column.
 */

/** The record page of a row, or null when the dataset has no record page or the row no id. */
export function recordHrefFor(template: string | null | undefined, row: Record<string, unknown>): string | null {
  if (!template || !template.includes('{id}')) return null
  const id = row.id
  if (typeof id !== 'string' && typeof id !== 'number') return null
  const value = String(id)
  if (!value) return null
  return template.replace('{id}', encodeURIComponent(value))
}

const LABEL_KINDS = new Set(['text'])

export type RecordColumnPlan = {
  /** Columns to show, in order. */
  keys: string[]
  /** Column whose cell links to the record; null when rows do not link. */
  linkKey: string | null
}

/**
 * Which columns a flat result shows and which one links to the record.
 *
 * - `hideId`: the raw `id` column is dropped from view when another column is
 *   left (the "Show records" list picks its columns itself, so a UUID column is
 *   noise; an author who selected `id` in a flat list keeps it).
 * - The link sits on the first text column (a title / name), else the first
 *   shown column.
 */
export function planRecordColumns(
  keys: readonly string[],
  options: { recordHref: string | null | undefined; hideId: boolean; kindOf: (key: string) => string | undefined },
): RecordColumnPlan {
  const shown = options.hideId && keys.some((key) => key !== 'id') ? keys.filter((key) => key !== 'id') : keys.slice()
  if (!options.recordHref || !keys.includes('id') || !shown.length) return { keys: shown, linkKey: null }
  const label = shown.find((key) => key !== 'id' && LABEL_KINDS.has(options.kindOf(key) ?? ''))
  return { keys: shown, linkKey: label ?? shown[0] }
}
