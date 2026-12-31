import type { EntityManager } from '@mikro-orm/postgresql'
import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerDeal } from '../data/entities'

export type DealTitleReference = { dealId: string; organizationId: string | null }

export type DealTitleLookup = (reference: DealTitleReference) => string | null

/**
 * Loads deal titles for records the caller already reads. With a selected company only its deals are read.
 * Without one, each record resolves a deal of its own company, so the lookup never runs unscoped: a missing
 * tenant or an unknown record company is rejected with 400.
 */
export async function loadDealTitles(
  em: EntityManager,
  scope: { tenantId: string | null | undefined; organizationId: string | null | undefined },
  references: readonly DealTitleReference[],
): Promise<DealTitleLookup> {
  if (references.length === 0) return () => null
  const { tenantId, organizationId } = scope
  const recordOrganizationIds = Array.from(new Set(references.map((reference) => reference.organizationId)))
  if (!tenantId || (!organizationId && recordOrganizationIds.some((id) => !id))) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate('customers.errors.tenant_required', 'Tenant context is required'),
    })
  }
  const deals = await findWithDecryption(
    em,
    CustomerDeal,
    {
      id: { $in: Array.from(new Set(references.map((reference) => reference.dealId))) },
      tenantId,
      organizationId: organizationId ? organizationId : { $in: recordOrganizationIds as string[] },
    },
    undefined,
    { tenantId, organizationId: organizationId ? organizationId : null },
  )
  const dealsById = new Map(deals.map((deal) => [deal.id, deal]))
  return (reference) => {
    const deal = dealsById.get(reference.dealId)
    if (!deal || (!organizationId && deal.organizationId !== reference.organizationId)) return null
    return deal.title ?? null
  }
}

/** Applies the caller's deal field rules to already loaded titles, keyed by deal id. */
export async function projectReadableDealTitles(
  em: EntityManager,
  recordAccess: RecordReadGuard,
  tenantId: string,
  titles: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, string | null>> {
  if (titles.size === 0 || !recordAccess.isActive || !recordAccess.access.fieldHook) return titles
  const deals = await em.find(CustomerDeal, { id: { $in: [...titles.keys()] }, tenantId }, { fields: ['id', 'organizationId'] })
  const projected = await recordAccess.projectRows('customers:customer_deal', deals.map((deal) => ({
    id: deal.id,
    organizationId: deal.organizationId,
    title: titles.get(deal.id) ?? null,
  })))
  return new Map(projected.map((deal) => [deal.id, deal.title ?? null]))
}
