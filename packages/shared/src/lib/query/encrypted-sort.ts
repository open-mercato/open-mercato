import { isTenantDataEncryptionEnabled } from '../encryption/toggles'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { SortDir, type Sort } from './types'

export type QueryEncryptionService = {
  getEncryptedFieldNames?: (
    entityId: EntityId,
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean },
  ) => Promise<readonly string[]>
  isEnabled?: () => boolean
}

const toSnakeCase = (value: string): string =>
  value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()

const toCamelCase = (value: string): string =>
  value.replace(/_([a-z])/g, (_, c) => c.toUpperCase())

export function fieldNameCandidates(field: string): string[] {
  const raw = String(field || '').trim()
  if (!raw) return []
  const candidates = [raw, toSnakeCase(raw), toCamelCase(raw)]
  if (raw.startsWith('cf:')) {
    const sanitized = raw.replace(/[^a-zA-Z0-9_]/g, '_')
    // The ORM query engine's plaintext-sort candidate scan projects a `cf:`
    // sort key only under its dedicated `<alias>__sort` projection alias, never
    // the plain jsonb-aggregate alias — so the in-memory sort needs that exact
    // name to find the value on the phase-1 candidate rows (#5674 review).
    candidates.push(sanitized, `${sanitized}__sort`)
  }
  return Array.from(new Set(candidates))
}

/**
 * Opt-in cap on how many candidate rows the plaintext-sort path may fetch
 * for sort-column decryption. Unset or invalid input means uncapped — the
 * default must stay byte-identical to the pre-cap behavior.
 */
export function resolveEncryptedSortMaxRows(): number | null {
  const raw = process.env.OM_ENCRYPTED_SORT_MAX_ROWS
  if (raw === undefined || raw === '') return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return Math.floor(parsed)
}

/**
 * Reads the entity's encryption map once so a query can answer both "which sort fields are
 * encrypted" and "must the projection carry `tenant_id` into the decrypt decision" without paying
 * for two lookups.
 *
 * `null` means the map is unavailable — no service, or one that cannot report field names. A query
 * that reads `null` keeps today's behaviour for sorting (no plaintext-sort path) but must assume a
 * decrypt attempt may still follow. An empty array means the entity genuinely encrypts nothing.
 */
export async function resolveEncryptedFieldNames(
  service: QueryEncryptionService | null | undefined,
  entity: EntityId,
  tenantId?: string | null,
  organizationId?: string | null,
): Promise<readonly string[] | null> {
  if (!isTenantDataEncryptionEnabled()) return []
  if (!service?.getEncryptedFieldNames) return null
  return await service.getEncryptedFieldNames(entity, tenantId ?? null, organizationId ?? null, { ignoreRuntimeHealth: true })
}

export function matchEncryptedSortFields(
  encryptedFieldNames: readonly string[] | null,
  sortFields: readonly string[],
): Set<string> {
  const result = new Set<string>()
  if (!encryptedFieldNames || encryptedFieldNames.length === 0) return result
  const encryptedCandidates = new Set<string>()
  for (const field of encryptedFieldNames) {
    for (const candidate of fieldNameCandidates(field)) encryptedCandidates.add(candidate)
  }
  for (const field of sortFields) {
    if (field.startsWith('cf:')) continue
    const matches = fieldNameCandidates(field).some((candidate) => encryptedCandidates.has(candidate))
    if (matches) result.add(field)
  }
  return result
}

export async function resolveEncryptedSortFields(
  service: QueryEncryptionService | null | undefined,
  entity: EntityId,
  sortFields: readonly string[],
  tenantId?: string | null,
  organizationId?: string | null,
): Promise<Set<string>> {
  const encryptedFieldNames = await resolveEncryptedFieldNames(service, entity, tenantId, organizationId)
  return matchEncryptedSortFields(encryptedFieldNames, sortFields)
}

function readField(row: Record<string, unknown>, candidates: readonly string[]): unknown {
  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(row, candidate)) return row[candidate]
  }
  return undefined
}

function readSortValue(
  row: Record<string, unknown>,
  [primaryCandidates, ...fallbackCandidates]: readonly (readonly string[])[],
): unknown {
  const primary = readField(row, primaryCandidates)
  if (primary != null) return primary
  for (const candidates of fallbackCandidates) {
    const fallback = readField(row, candidates)
    if (fallback != null) return fallback
  }
  return primary
}

function compareValues(left: unknown, right: unknown, collator: Intl.Collator): number {
  const leftMissing = left === null || left === undefined
  const rightMissing = right === null || right === undefined
  if (leftMissing && rightMissing) return 0
  if (leftMissing) return 1
  if (rightMissing) return -1
  if (left instanceof Date && right instanceof Date) return left.getTime() - right.getTime()
  if (typeof left === 'number' && typeof right === 'number') return left - right
  if (typeof left === 'boolean' && typeof right === 'boolean') return Number(left) - Number(right)
  return collator.compare(String(left), String(right))
}

export function sortRowsInMemory<T extends Record<string, unknown>>(
  rows: readonly T[],
  sorts: readonly Sort[],
): T[] {
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  const sortCandidates = sorts.map((sort) =>
    [sort.field, ...(sort.fallbackFields ?? [])].map(fieldNameCandidates),
  )
  const directions = sorts.map((sort) => (sort.dir === SortDir.Desc ? -1 : 1))
  const idCandidates = fieldNameCandidates('id')
  const decorated = rows.map((row) => ({
    row,
    values: sortCandidates.map((candidates) => readSortValue(row, candidates)),
    id: readField(row, idCandidates),
  }))
  decorated.sort((left, right) => {
    for (let index = 0; index < directions.length; index += 1) {
      const compared = compareValues(left.values[index], right.values[index], collator)
      if (compared !== 0) return compared * directions[index]
    }
    return compareValues(left.id, right.id, collator)
  })
  return decorated.map((entry) => entry.row)
}
