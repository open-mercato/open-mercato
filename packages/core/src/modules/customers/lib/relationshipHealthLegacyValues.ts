import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { RELATIONSHIP_HEALTH_LEGACY_CF_KEY } from './relationshipHealthConstants'

export type LegacyRelationshipHealthValue = {
  id: string
  entityId: string
  recordId: string
  organizationId: string | null
  valueText: string | null
  valueMultiline: string | null
  valueInt: number | null
  valueFloat: number | null
  valueBool: boolean | null
}

export type LegacyRelationshipHealthReplacement = { value: LegacyRelationshipHealthValue; sealed: string }

export type LegacyRelationshipHealthValueQuery = {
  tenantId: string
  entityIds: string[]
  limit: number
  afterId?: string | null
  ids?: string[]
}

function idFilter({ afterId, ids }: LegacyRelationshipHealthValueQuery) {
  if (ids) return { id: { $in: ids } }
  return afterId ? { id: { $gt: afterId } } : {}
}

export async function readLegacyRelationshipHealthValues(
  em: EntityManager,
  query: LegacyRelationshipHealthValueQuery,
): Promise<LegacyRelationshipHealthValue[]> {
  const rows: CustomFieldValue[] = await em.find(CustomFieldValue, {
    tenantId: query.tenantId,
    fieldKey: RELATIONSHIP_HEALTH_LEGACY_CF_KEY,
    entityId: { $in: query.entityIds },
    deletedAt: null,
    $or: [
      { valueText: { $ne: null } },
      { valueMultiline: { $ne: null } },
      { valueInt: { $ne: null } },
      { valueFloat: { $ne: null } },
      { valueBool: { $ne: null } },
    ],
    ...idFilter(query),
  }, { orderBy: { id: 'asc' }, limit: query.limit, disableIdentityMap: true })
  return rows.map((row) => ({
    id: row.id,
    entityId: row.entityId,
    recordId: row.recordId,
    organizationId: row.organizationId ?? null,
    valueText: row.valueText ?? null,
    valueMultiline: row.valueMultiline ?? null,
    valueInt: row.valueInt ?? null,
    valueFloat: row.valueFloat ?? null,
    valueBool: row.valueBool ?? null,
  }))
}

export async function replaceLegacyRelationshipHealthValues(
  em: EntityManager,
  tenantId: string,
  replacements: LegacyRelationshipHealthReplacement[],
): Promise<Set<string>> {
  if (!replacements.length) return new Set()
  const values = replacements.map(({ value }) => value)
  const { rows } = await sql<{ id: string }>`
    update custom_field_values as stored
    set value_text = incoming.sealed,
      value_multiline = null,
      value_int = null,
      value_float = null,
      value_bool = null
    from unnest(
      ${values.map(({ id }) => id)}::uuid[],
      ${replacements.map(({ sealed }) => sealed)}::text[],
      ${values.map(({ valueText }) => valueText)}::text[],
      ${values.map(({ valueMultiline }) => valueMultiline)}::text[],
      ${values.map(({ valueInt }) => valueInt)}::integer[],
      ${values.map(({ valueFloat }) => valueFloat)}::real[],
      ${values.map(({ valueBool }) => valueBool)}::boolean[]
    ) as incoming(id, sealed, value_text, value_multiline, value_int, value_float, value_bool)
    where stored.id = incoming.id
      and stored.tenant_id = ${tenantId}
      and stored.field_key = ${RELATIONSHIP_HEALTH_LEGACY_CF_KEY}
      and stored.deleted_at is null
      and stored.value_text is not distinct from incoming.value_text
      and stored.value_multiline is not distinct from incoming.value_multiline
      and stored.value_int is not distinct from incoming.value_int
      and stored.value_float is not distinct from incoming.value_float
      and stored.value_bool is not distinct from incoming.value_bool
    returning stored.id
  `.execute(em.getKysely())
  return new Set(rows.map(({ id }) => id))
}
