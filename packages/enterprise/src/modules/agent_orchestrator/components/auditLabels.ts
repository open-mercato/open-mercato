import { parseIdsParam } from '@open-mercato/shared/lib/crud/ids'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { OPTIONAL_REQUEST_INIT } from './optionalRequest'
import { shortCaseId, subjectRefOf } from './subjectRef'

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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NO_DEAL_LABELS: ReadonlyMap<string, string> = new Map()

function inputRecordOf(input: unknown): Record<string, unknown> | null {
  if (typeof input === 'string' && input.trimStart().startsWith('{')) {
    try {
      return toRecord(JSON.parse(input))
    } catch {
      return null
    }
  }
  return toRecord(input)
}

/**
 * The one case label the Caseload, the Overview "Stuck & breaching" table and
 * the agent run rows share: the deal's name (resolved, else carried inline),
 * else the deal's short id; for inputs without a deal, the generic subject
 * probe with a UUID shortened, else the short id of the fallback record.
 */
export function caseLabelOf(
  input: unknown,
  fallbackId: string | null | undefined,
  dealLabels: ReadonlyMap<string, string> = NO_DEAL_LABELS,
): string {
  const values = inputRecordOf(input)
  const deal = readDealSubject(values)
  if (deal.id) return dealLabels.get(deal.id.toLowerCase()) ?? deal.label ?? shortCaseId(deal.id)
  const ref = subjectRefOf(values)
  if (!ref) return shortCaseId(fallbackId)
  return UUID_PATTERN.test(ref) ? shortCaseId(ref) : ref
}

/** Resolves the names of the deals the given run inputs point at, in one batched lookup. */
export function loadCaseDealLabels(inputs: ReadonlyArray<unknown>): Promise<Map<string, string>> {
  return loadAuditDealLabels(inputs.map((input) => readDealSubject(inputRecordOf(input)).id))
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
