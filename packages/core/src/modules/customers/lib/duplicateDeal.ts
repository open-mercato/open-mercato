export function formatDealDuplicateTitle(title: string, formatTitle: (title: string) => string): string {
  const formatted = formatTitle(title)
  const excess = formatted.length - 200
  if (excess <= 0) return formatted
  let shortened = title.slice(0, Math.max(0, title.length - excess)).trimEnd()
  if (/[\uD800-\uDBFF]$/.test(shortened)) shortened = shortened.slice(0, -1)
  return formatTitle(shortened)
}

export type DealDuplicateSource = {
  dealType?: string | null
  pipelineId?: string | null
  pipelineStageId?: string | null
  valueAmount?: number | string | null
  valueCurrency?: string | null
  probability?: number | null
  expectedCloseAt?: string | null
  ownerUserId?: string | null
}

/**
 * Builds the `POST /api/customers/deals` body that creates a copy of an existing deal.
 *
 * Shared by the deals list row actions and the kanban card menu so both "Duplicate"
 * entry points copy the same fields. The copy always starts `open`; the unassigned kanban
 * lane sentinel is never forwarded as a stage id. `title` is supplied by the caller because
 * the page owns translation of the "(copy)" suffix.
 */
export function buildDealDuplicatePayload(
  source: DealDuplicateSource,
  title: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { title, status: 'open' }
  if (source.dealType?.trim()) payload.dealType = source.dealType
  if (source.pipelineId) payload.pipelineId = source.pipelineId
  if (source.pipelineStageId && source.pipelineStageId !== '__unassigned') {
    payload.pipelineStageId = source.pipelineStageId
  }
  if (typeof source.valueAmount === 'number' || source.valueAmount?.trim()) payload.valueAmount = source.valueAmount
  if (source.valueCurrency) payload.valueCurrency = source.valueCurrency
  if (typeof source.probability === 'number') payload.probability = source.probability
  if (source.expectedCloseAt) payload.expectedCloseAt = source.expectedCloseAt
  if (source.ownerUserId) payload.ownerUserId = source.ownerUserId
  return payload
}
