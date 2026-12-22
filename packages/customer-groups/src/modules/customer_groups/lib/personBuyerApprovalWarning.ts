import type { EntityManager } from '@mikro-orm/postgresql'

export type PersonBuyerMembershipCountInput = {
  em: EntityManager
  tenantId: string
  groupId: string
  // null means unrestricted; [] means the caller cannot see any organizations.
  organizationIds: string[] | null
}

/**
 * Counts current, non-deleted person memberships that cannot be submitted for
 * purchase approval because the person has no live primary company in scope.
 *
 * The primary company mirror on customer_people is intentional: storefront
 * buyer resolution and purchase-approval identity checks use that same link.
 * This is a read-only warning count, not a membership or save-time validator.
 */
export async function countPersonMembersWithoutCompany({
  em,
  tenantId,
  groupId,
  organizationIds,
}: PersonBuyerMembershipCountInput): Promise<number> {
  const visibleOrganizationIds = organizationIds === null
    ? null
    : Array.from(new Set(organizationIds))

  if (visibleOrganizationIds?.length === 0) return 0

  // customer_groups can run without the optional customers module installed.
  const tableRows = await em.execute<Array<{
    customer_entities_present?: boolean
    customer_people_present?: boolean
  }>>(
    `select
       to_regclass('customer_entities') is not null as customer_entities_present,
       to_regclass('customer_people') is not null as customer_people_present`,
    [],
  )

  const tables = tableRows[0]

  if (
    tables?.customer_entities_present !== true ||
    tables?.customer_people_present !== true
  ) {
    return 0
  }

  const params: unknown[] = [tenantId, groupId];
  let organizationFilter = '';

  if (visibleOrganizationIds !== null) {
    organizationFilter = `and person.organization_id in (${visibleOrganizationIds.map(() => '?').join(', ')})`;
    params.push(...visibleOrganizationIds);
  }

  const rows = await em.execute<Array<{ total: string | number }>>(
    `select count(distinct membership.customer_id) as total
       from customer_group_memberships membership
       inner join customer_entities person
         on person.id = membership.customer_id
        and person.tenant_id = membership.tenant_id
       left join customer_people profile
         on profile.entity_id = person.id
        and profile.tenant_id = person.tenant_id
        and profile.organization_id = person.organization_id
       left join customer_entities company
         on company.id = profile.company_entity_id
        and company.tenant_id = person.tenant_id
        and company.organization_id = person.organization_id
        and company.kind = 'company'
        and company.deleted_at is null
      where membership.tenant_id = ?
        and membership.group_id = ?
        and membership.deleted_at is null
        and (membership.valid_from is null or membership.valid_from <= current_timestamp)
        and (membership.valid_until is null or membership.valid_until >= current_timestamp)
        and person.deleted_at is null
        and person.kind = 'person'
        and company.id is null
        ${organizationFilter}`,
    params,
  );

  const total = Number(rows[0]?.total ?? 0);

  return Number.isSafeInteger(total) && total > 0 ? total : 0;
}
