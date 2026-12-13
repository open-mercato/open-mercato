import type { EntityManager } from '@mikro-orm/postgresql'

export type DealsMapContactKind = 'company' | 'person'

export type DealsMapLocationScope = {
  tenantId: string
  organizationIds: string[] | null
}

const linkSources: ReadonlyArray<{ kind: DealsMapContactKind; table: string; contactColumn: string }> = [
  { kind: 'company', table: 'customer_deal_companies', contactColumn: 'company_entity_id' },
  { kind: 'person', table: 'customer_deal_people', contactColumn: 'person_entity_id' },
]

function sqlPlaceholders(values: string[]): string {
  return values.map(() => '?').join(', ')
}

function locatedAddressPredicate(scope: DealsMapLocationScope): { conditions: string[]; values: string[] } {
  const conditions = ['address.latitude IS NOT NULL', 'address.longitude IS NOT NULL', 'address.tenant_id = ?']
  const values = [scope.tenantId]
  if (scope.organizationIds) {
    conditions.push(`address.organization_id IN (${sqlPlaceholders(scope.organizationIds)})`)
    values.push(...scope.organizationIds)
  }
  return { conditions, values }
}

export async function fetchLocatedContactIds(
  em: EntityManager,
  scope: DealsMapLocationScope,
  contactIds: string[],
): Promise<string[]> {
  if (!contactIds.length || scope.organizationIds?.length === 0) return []
  const { conditions, values } = locatedAddressPredicate(scope)
  const rows = await em.getConnection().execute<Array<{ entity_id: string }>>(
    `SELECT DISTINCT address.entity_id FROM customer_addresses AS address
      WHERE ${conditions.join(' AND ')} AND address.entity_id IN (${sqlPlaceholders(contactIds)})`,
    [...values, ...contactIds],
  )
  return rows.map((row) => row.entity_id)
}

export async function fetchLocatedDealIds(
  em: EntityManager,
  scope: DealsMapLocationScope,
  contactIds?: Record<DealsMapContactKind, string[]>,
): Promise<string[]> {
  if (scope.organizationIds?.length === 0) return []
  const values: string[] = []
  const statements = linkSources
    .filter(({ kind }) => !contactIds || contactIds[kind].length > 0)
    .map(({ kind, table, contactColumn }) => {
      const predicate = locatedAddressPredicate(scope)
      values.push(...predicate.values)
      if (contactIds) {
        predicate.conditions.push(`link.${contactColumn} IN (${sqlPlaceholders(contactIds[kind])})`)
        values.push(...contactIds[kind])
      }
      return `SELECT link.deal_id FROM ${table} AS link
        INNER JOIN customer_addresses AS address ON address.entity_id = link.${contactColumn}
        WHERE ${predicate.conditions.join(' AND ')}`
    })
  if (!statements.length) return []
  const rows = await em.getConnection().execute<Array<{ deal_id: string }>>(statements.join(' UNION '), values)
  return Array.from(new Set(rows.map((row) => row.deal_id)))
}
