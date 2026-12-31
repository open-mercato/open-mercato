import { sql } from 'kysely'
import {
  checkFreshCollisionGuard,
  checkNonEmptyGuard,
  countByColumnValues,
  countScopedRows,
  selectRowsByIds,
  type GuardResult,
  type PerfSeedDb,
  type SeedScope,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { FIRST_WAREHOUSE_CODE, firstWarehouseId } from './generator'
import { WMS_UOM_ENTRIES, type WmsPerfProfile } from './profile'
import { WMS_SEED_TABLES, type WmsManifestCounts } from './types'

export const WMS_UNIT_DICTIONARY_KEYS = ['unit', 'units', 'measurement_units'] as const

function normalizeDictionaryValue(value: string): string {
  return value.trim().toLowerCase()
}

export async function validateOrganizationScope(
  db: PerfSeedDb,
  scope: SeedScope,
): Promise<string | null> {
  const result = await sql<{ id: string }>`
    select id
    from organizations
    where id = ${scope.organizationId}
      and tenant_id = ${scope.tenantId}
      and is_active = true
      and deleted_at is null
    limit 1
  `.execute(db)

  if (result.rows.length === 0) {
    return 'The organization must be active and belong to the selected tenant.'
  }
  return null
}

const OWNER_IN_CHUNK = 5_000

export async function resolveValidatedOwners(
  db: PerfSeedDb,
  scope: SeedScope,
  providedOwners: readonly string[] | null,
): Promise<{ ok: true; owners: string[] } | { ok: false; message: string }> {
  if (providedOwners && providedOwners.length > 0) {
    const uniqueOwners = Array.from(new Set(providedOwners.map((id) => id.toLowerCase())))
    const foundIds: string[] = []
    for (let offset = 0; offset < uniqueOwners.length; offset += OWNER_IN_CHUNK) {
      const chunk = uniqueOwners.slice(offset, offset + OWNER_IN_CHUNK)
      const result = await sql<{ id: string }>`
        select id
        from users
        where id in (${sql.join(chunk)})
          and tenant_id = ${scope.tenantId}
          and deleted_at is null
          and anonymized_at is null
        order by id asc
      `.execute(db)
      for (const row of result.rows) foundIds.push(row.id.toLowerCase())
    }

    if (foundIds.length !== uniqueOwners.length) {
      return {
        ok: false,
        message: 'Every owner in --owners-file must be an active, non-anonymized user of the selected tenant.',
      }
    }
    foundIds.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    return { ok: true, owners: foundIds }
  }

  // Default human user resolution: prefer organization_id = scope.organizationId OR organization_id IS NULL
  const orgScoped = await sql<{ id: string }>`
    select id
    from users
    where tenant_id = ${scope.tenantId}
      and deleted_at is null
      and anonymized_at is null
      and is_confirmed = true
      and kind = 'human'
      and (organization_id = ${scope.organizationId} or organization_id is null)
    order by id asc
    limit 100
  `.execute(db)

  if (orgScoped.rows.length > 0) {
    return { ok: true, owners: orgScoped.rows.map((row) => row.id.toLowerCase()) }
  }

  const tenantScoped = await sql<{ id: string }>`
    select id
    from users
    where tenant_id = ${scope.tenantId}
      and deleted_at is null
      and anonymized_at is null
      and is_confirmed = true
      and kind = 'human'
    order by id asc
    limit 100
  `.execute(db)

  if (tenantScoped.rows.length > 0) {
    return { ok: true, owners: tenantScoped.rows.map((row) => row.id.toLowerCase()) }
  }

  return {
    ok: false,
    message: 'No confirmed, non-anonymized human users exist in the selected tenant. Create a user or pass --owners-file.',
  }
}

export async function hasExistingPrimaryWarehouse(
  db: PerfSeedDb,
  scope: SeedScope,
): Promise<boolean> {
  // Matches exact wms_warehouses_org_primary_unique_idx predicate (regardless of is_active)
  const result = await sql<{ id: string }>`
    select id
    from wms_warehouses
    where organization_id = ${scope.organizationId}
      and tenant_id = ${scope.tenantId}
      and deleted_at is null
      and is_primary = true
    limit 1
  `.execute(db)
  return result.rows.length > 0
}

export async function captureWmsTableCounts(
  db: PerfSeedDb,
  scope: SeedScope,
  schema?: TableSchemaInfo | null,
): Promise<WmsManifestCounts> {
  const counts = {} as WmsManifestCounts
  for (const table of WMS_SEED_TABLES) {
    counts[table] = await countScopedRows(db, table, scope, {
      schema,
      hasDeletedAt: true,
    })
  }
  return counts
}

export function totalWmsRowCount(counts: WmsManifestCounts): number {
  let total = 0
  for (const table of WMS_SEED_TABLES) {
    total += counts[table]
  }
  return total
}

export async function checkWmsScopeAndCollisionGuards(input: {
  db: PerfSeedDb
  scope: SeedScope
  profile: WmsPerfProfile
  seed: number
  decisionKind: 'fresh' | 'resume'
  allowNonEmpty: boolean
  baseline: WmsManifestCounts
  plannedWarehouseCount?: number
  schema?: TableSchemaInfo | null
}): Promise<GuardResult> {
  const existingTotal = totalWmsRowCount(input.baseline)
  const nonEmptyGuard = checkNonEmptyGuard({
    decisionKind: input.decisionKind,
    existingCount: existingTotal,
    allowNonEmpty: input.allowNonEmpty,
    tableLabel: 'WMS rows',
  })
  if (!nonEmptyGuard.ok) return nonEmptyGuard

  if (input.decisionKind === 'fresh') {
    // Always check deterministic PK including soft-deleted rows because primary keys are non-partial.
    const firstId = firstWarehouseId({
      profile: input.profile,
      seed: input.seed,
      scope: input.scope,
    })
    const existingById = await selectRowsByIds(input.db, 'wms_warehouses', input.scope, [firstId], {
      schema: input.schema,
      includeDeleted: true,
    })
    const idCollision = checkFreshCollisionGuard({
      decisionKind: 'fresh',
      existingRowCount: existingById.length,
      conflictingKeys: [firstId],
      detail: 'This WMS profile and seed already have rows (including soft-deleted) in the selected scope',
    })
    if (!idCollision.ok) return idCollision

    if (input.baseline.wms_warehouses > 0) {
      const codeCount = Math.max(1, input.plannedWarehouseCount ?? 1)
      const plannedCodes = Array.from(
        { length: codeCount },
        (_, idx) => `WH-PERF-${String(idx + 1).padStart(3, '0')}`,
      )
      const existingCodeCount = await countByColumnValues(
        input.db,
        'wms_warehouses',
        'code',
        input.scope,
        plannedCodes,
        { schema: input.schema, hasDeletedAt: true },
      )
      const codeCollision = checkFreshCollisionGuard({
        decisionKind: 'fresh',
        existingRowCount: existingCodeCount,
        conflictingKeys: plannedCodes.slice(0, 4),
        detail: `Warehouse code collision (${FIRST_WAREHOUSE_CODE}..${plannedCodes[plannedCodes.length - 1]}) in the selected scope`,
      })
      if (!codeCollision.ok) return codeCollision
    }
  }

  return { ok: true }
}

/**
 * Resolves the oldest active non-deleted Dictionary in scope matching
 * key IN ('unit', 'units', 'measurement_units') ordered by created_at ASC.
 * If none is active, reactivates an existing soft-deleted/inactive key = 'unit'
 * dictionary if present, otherwise creates key = 'unit'. Idempotently ensures
 * canonical REFERENCE_UNIT_CODES (pc, kg, l, m, m2, m3) + packaging (box, pallet).
 */
export async function ensureWmsUnitDictionary(
  db: PerfSeedDb,
  scope: SeedScope,
  now: Date,
): Promise<{ dictionaryId: string; key: string; createdEntries: number }> {
  const activeResult = await sql<{ id: string; key: string }>`
    select id, key
    from dictionaries
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
      and key in (${sql.join([...WMS_UNIT_DICTIONARY_KEYS])})
      and deleted_at is null
      and is_active = true
    order by created_at asc
    limit 1
  `.execute(db)

  let dictionaryId: string
  let dictionaryKey: string

  if (activeResult.rows.length > 0) {
    dictionaryId = activeResult.rows[0].id
    dictionaryKey = activeResult.rows[0].key
  } else {
    const existingUnitResult = await sql<{ id: string; key: string }>`
      select id, key
      from dictionaries
      where tenant_id = ${scope.tenantId}
        and organization_id = ${scope.organizationId}
        and key = 'unit'
      limit 1
    `.execute(db)

    if (existingUnitResult.rows.length > 0) {
      dictionaryId = existingUnitResult.rows[0].id
      dictionaryKey = existingUnitResult.rows[0].key
      await sql`
        update dictionaries
        set deleted_at = null, is_active = true, updated_at = ${now}
        where id = ${dictionaryId}
          and tenant_id = ${scope.tenantId}
          and organization_id = ${scope.organizationId}
      `.execute(db)
    } else {
      const inserted = await sql<{ id: string }>`
        insert into dictionaries (
          organization_id,
          tenant_id,
          key,
          name,
          description,
          is_system,
          is_active,
          manager_visibility,
          entry_sort_mode,
          created_at,
          updated_at
        )
        values (
          ${scope.organizationId},
          ${scope.tenantId},
          'unit',
          'Units of measure',
          'Reusable units for catalog and warehouse inventory.',
          true,
          true,
          'default',
          'label_asc',
          ${now},
          ${now}
        )
        returning id
      `.execute(db)
      dictionaryId = inserted.rows[0].id
      dictionaryKey = 'unit'
    }
  }

  const existingEntriesResult = await sql<{ value: string; normalized_value: string | null }>`
    select value, normalized_value
    from dictionary_entries
    where dictionary_id = ${dictionaryId}
      and tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
  `.execute(db)

  const existingNormalized = new Set<string>()
  for (const row of existingEntriesResult.rows) {
    if (row.normalized_value) existingNormalized.add(row.normalized_value.trim().toLowerCase())
    if (row.value) existingNormalized.add(normalizeDictionaryValue(row.value))
  }

  let createdEntries = 0
  for (let position = 0; position < WMS_UOM_ENTRIES.length; position += 1) {
    const unit = WMS_UOM_ENTRIES[position]
    const normalizedValue = normalizeDictionaryValue(unit.value)
    if (existingNormalized.has(normalizedValue)) continue

    await sql`
      insert into dictionary_entries (
        dictionary_id,
        organization_id,
        tenant_id,
        value,
        normalized_value,
        label,
        color,
        icon,
        position,
        is_default,
        created_at,
        updated_at
      )
      values (
        ${dictionaryId},
        ${scope.organizationId},
        ${scope.tenantId},
        ${unit.value},
        ${normalizedValue},
        ${unit.label},
        null,
        null,
        ${position},
        ${unit.value === 'pc'},
        ${now},
        ${now}
      )
      on conflict (dictionary_id, organization_id, tenant_id, normalized_value) do nothing
    `.execute(db)
    existingNormalized.add(normalizedValue)
    createdEntries += 1
  }

  return { dictionaryId, key: dictionaryKey, createdEntries }
}
