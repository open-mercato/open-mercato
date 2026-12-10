import type { AnalyticsRecordsLink } from '@open-mercato/shared/modules/analytics'

/**
 * Address of the list behind a number, as the owning module declared it. With a range the list
 * opens on the same period when the module named its date parameters.
 */
export function buildRecordsHref(
  records: AnalyticsRecordsLink | null | undefined,
  range?: { from: string; to: string },
): string | null {
  if (!records) return null
  if (!range || !records.dateFromParam || !records.dateToParam) return records.href
  const query = new URLSearchParams({ [records.dateFromParam]: range.from, [records.dateToParam]: range.to })
  return `${records.href}?${query.toString()}`
}
