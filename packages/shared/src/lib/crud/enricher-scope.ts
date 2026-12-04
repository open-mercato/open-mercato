import { isRecord } from '../utils'
import { mapWithConcurrency } from '../query/bounded-decrypt'
import { getEnrichersForEntity } from './enricher-registry'
import { applyResponseEnrichers } from './enricher-runner'
import type { EnricherContext, EnrichmentResult } from './response-enricher'

type RecordKey = { property: string; column: string }
const recordScopeToken = Symbol('crudEnricherScope')
export const ORGANIZATION_ENRICHER_CONCURRENCY = 4

type RecordScopeOptions = {
  id: RecordKey
  organization: RecordKey
  tenant: RecordKey
  tenantId: string | null
  organizationIds: string[] | null
  allOrganizations: boolean
}

function readKey(record: Record<string, unknown>, key: RecordKey): unknown {
  return key.column in record ? record[key.column] : record[key.property]
}

function readId(record: Record<string, unknown>, key: RecordKey): string | undefined {
  const value = readKey(record, key)
  if (typeof value === 'string' && value.length) return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
}

export function createEnricherRecordScope(options: RecordScopeOptions) {
  const organizations = new Map<string, string | undefined>()
  const organizationsByRecord = new WeakMap<Record<string, unknown>, string | undefined>()
  const allowed = new Set(options.organizationIds ?? [])

  function allowsOrganization(organizationId: string): boolean {
    return options.allOrganizations || allowed.has(organizationId)
  }

  function remember(
    index: Map<string, string | undefined>,
    id: string | undefined,
    organizationId: string | undefined,
  ): void {
    if (id === undefined) return
    const consistent = !index.has(id) || index.get(id) === organizationId
    index.set(id, consistent ? organizationId : undefined)
  }

  function organizationFor(row: unknown): string | undefined {
    if (!isRecord(row)) return undefined
    if (organizationsByRecord.has(row)) return organizationsByRecord.get(row)
    const token = (row as { [recordScopeToken]?: Record<string, unknown> })[recordScopeToken]
    if (token && organizationsByRecord.has(token)) return organizationsByRecord.get(token)
    const id = readId(row, options.id)
    return id === undefined ? undefined : organizations.get(id)
  }

  return {
    allOrganizations: options.allOrganizations,
    columns: [options.id.column, options.organization.column, options.tenant.column],
    capture(rows: readonly unknown[]): Array<string | undefined> {
      const rawOrganizations = new Map<string, string | undefined>()
      const ids = rows.map((row) => {
        if (!isRecord(row)) return undefined
        const id = readId(row, options.id)
        const value = readKey(row, options.organization)
        const organizationId = value === null ? '' : typeof value === 'string' && value.length ? value : undefined
        const authorized = options.tenantId && readKey(row, options.tenant) === options.tenantId
          && organizationId !== undefined && allowsOrganization(organizationId)
        remember(rawOrganizations, id, authorized ? organizationId : undefined)
        return id
      })
      return ids.map((id) => id === undefined ? undefined : rawOrganizations.get(id))
    },
    organizationFor,
    associate(rows: readonly unknown[], scopes: ReadonlyArray<string | null | undefined>): void {
      if (!options.tenantId) return
      rows.forEach((row, index) => {
        if (!isRecord(row)) return
        const value = scopes[index]
        const organizationId = typeof value === 'string' && allowsOrganization(value) ? value : undefined
        organizationsByRecord.set(row, organizationId)
        const id = readId(row, options.id)
        remember(organizations, id, organizationId)
        if (id === undefined && Object.isExtensible(row)) {
          const token = {}
          organizationsByRecord.set(token, organizationId)
          Object.defineProperty(row, recordScopeToken, { value: token, enumerable: true, configurable: true })
        }
      })
    },
    snapshot(rows: readonly unknown[]): Array<string | null> {
      return rows.map((row) => organizationFor(row) ?? null)
    },
  }
}

export async function applyOrganizationScopedEnrichers(
  items: Record<string, unknown>[],
  targetEntity: string,
  scope: ReturnType<typeof createEnricherRecordScope>,
  resolveContext: (organizationId: string) => Promise<EnricherContext | null>,
): Promise<EnrichmentResult<Record<string, unknown>>> {
  const batches = new Map<string, { records: Record<string, unknown>[]; positions: number[] }>()
  items.forEach((record, position) => {
    const organizationId = scope.organizationFor(record)
    if (organizationId === undefined) return
    const batch = batches.get(organizationId) ?? { records: [], positions: [] }
    batch.records.push(record)
    batch.positions.push(position)
    batches.set(organizationId, batch)
  })

  const results = await mapWithConcurrency(Array.from(batches), ORGANIZATION_ENRICHER_CONCURRENCY, async ([organizationId, batch]) => {
    const context = await resolveContext(organizationId)
    const result = context && await applyResponseEnrichers(batch.records, targetEntity, context)
    return { batch, result }
  })
  const enrichedItems = items.slice()
  const enrichedBy = new Set<string>()
  const errors = new Set<string>()
  for (const { batch, result } of results) {
    if (!result) continue
    batch.positions.forEach((position, index) => {
      enrichedItems[position] = result.items[index] ?? enrichedItems[position]
    })
    result._meta.enrichedBy.forEach((id) => enrichedBy.add(id))
    result._meta.enricherErrors?.forEach((id) => errors.add(id))
  }
  const priorityOrder = getEnrichersForEntity(targetEntity).map(({ enricher }) => enricher.id)
  return {
    items: enrichedItems,
    _meta: {
      enrichedBy: priorityOrder.filter((id) => enrichedBy.has(id)),
      ...(errors.size > 0 ? { enricherErrors: priorityOrder.filter((id) => errors.has(id)) } : {}),
    },
  }
}
