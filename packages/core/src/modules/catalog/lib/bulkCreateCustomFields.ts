import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'

export type BulkCreateRowCustomFields = { customFields?: Record<string, unknown> }

/**
 * The bulk-create row schemas strip keys they do not declare, which includes the
 * custom-field forms (`cf_<key>`, `cf:<key>`, `customFields`, `customValues`).
 * Re-attaches each row's custom-field values from the raw request body so the
 * create command, which splits them again with `parseWithCustomFields`, writes
 * them the same way the single-row create route does.
 */
export function withRowCustomFields<TRow extends object>(
  rows: TRow[],
  body: unknown,
): Array<TRow & BulkCreateRowCustomFields> {
  const rawItems =
    body && typeof body === 'object' && Array.isArray((body as { items?: unknown }).items)
      ? ((body as { items: unknown[] }).items)
      : []
  return rows.map((row, index) => {
    const { custom } = splitCustomFieldPayload(rawItems[index])
    return Object.keys(custom).length > 0 ? { ...row, customFields: custom } : row
  })
}
