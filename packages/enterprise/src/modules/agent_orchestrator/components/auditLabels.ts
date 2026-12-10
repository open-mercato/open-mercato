import { parseIdsParam } from '@open-mercato/shared/lib/crud/ids'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { OPTIONAL_REQUEST_INIT } from './optionalRequest'

type LabelRow = { id?: unknown; title?: unknown; name?: unknown; email?: unknown }

function toRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function readDealSubject(input: unknown): { id: string | null; label: string | null } {
  const values = toRecord(input)
  const nested = toRecord(values?.deal)
  const explicitId = textOf(values?.dealId) ?? textOf(values?.deal_id)
  const nestedId = textOf(nested?.id)
  const id = explicitId ?? nestedId
  return {
    id,
    label: nestedId && id === nestedId ? textOf(nested?.title) ?? textOf(nested?.name) : null,
  }
}

async function loadLabels(
  endpoint: string,
  ids: ReadonlyArray<string | null | undefined>,
  getLabel: (item: LabelRow) => string | null,
): Promise<Map<string, string>> {
  const requested = [...new Set(ids.flatMap((id) => typeof id === 'string' ? parseIdsParam(id) : []))]
  if (requested.length === 0) return new Map()
  const labels = new Map<string, string>()
  const batchSize = 100
  for (let offset = 0; offset < requested.length; offset += batchSize) {
    const batch = requested.slice(offset, offset + batchSize)
    const query = new URLSearchParams({ ids: batch.join(','), pageSize: String(batch.length) })
    try {
      const call = await apiCall<{ items?: LabelRow[] }>(`${endpoint}?${query}`, OPTIONAL_REQUEST_INIT)
      if (!call.ok || !Array.isArray(call.result?.items)) continue
      for (const item of call.result.items) {
        const label = getLabel(item)
        if (typeof item.id === 'string' && batch.includes(item.id) && label) labels.set(item.id, label)
      }
    } catch {
      continue
    }
  }
  return labels
}

export function loadAuditUserLabels(ids: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
  return loadLabels('/api/auth/users', ids, (item) => textOf(item.name) ?? textOf(item.email))
}

export function loadAuditDealLabels(ids: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
  return loadLabels('/api/customers/deals', ids, (item) => textOf(item.title))
}
