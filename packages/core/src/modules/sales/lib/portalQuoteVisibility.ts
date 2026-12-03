import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import type { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import type { CustomerReferenceReader } from '@open-mercato/core/modules/customers/services/customerReferenceReader'
import type { SalesQuote } from '../data/entities'

export type PortalQuoteViewer = {
  tenantId: string
  orgId: string
  customerUserId: string
  personEntityId: string | null
  customerEntityId: string | null
  email: string | null
  displayName: string | null
}

type CustomerUserLookup = Pick<CustomerUserService, 'findById'>

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

export async function resolvePortalQuoteViewer(
  container: AwilixContainer,
  auth: CustomerAuthContext,
): Promise<PortalQuoteViewer> {
  const service = tryResolve<CustomerUserLookup>(container, 'customerUserService')
  const user = service && typeof service.findById === 'function'
    ? await service.findById(auth.sub, auth.tenantId, auth.orgId)
    : null
  return {
    tenantId: auth.tenantId,
    orgId: auth.orgId,
    customerUserId: auth.sub,
    personEntityId: auth.personEntityId ?? null,
    customerEntityId: auth.customerEntityId ?? null,
    email: nonEmpty(user?.email),
    displayName: nonEmpty(user?.displayName),
  }
}

async function resolveContactProfileId(
  em: EntityManager,
  viewer: PortalQuoteViewer,
  container: AwilixContainer,
): Promise<string | null> {
  if (!viewer.personEntityId) return null
  const reader = tryResolve<CustomerReferenceReader>(container, 'customerReferenceReader')
  if (!reader || typeof reader.resolvePersonProfileIdForEntity !== 'function') return null
  return reader.resolvePersonProfileIdForEntity(
    em,
    { tenantId: viewer.tenantId, organizationId: viewer.orgId },
    viewer.personEntityId,
  )
}

/**
 * The quotes a portal user may see: those addressed to them. Returns `null` when no
 * branch applies, so callers answer an empty list or 404.
 */
export async function buildPortalQuoteFilter(
  em: EntityManager,
  viewer: PortalQuoteViewer,
  container: AwilixContainer,
): Promise<FilterQuery<SalesQuote> | null> {
  const branches: FilterQuery<SalesQuote>[] = []
  if (viewer.personEntityId) {
    branches.push({ customerEntityId: viewer.personEntityId })
  }
  if (viewer.customerEntityId) {
    const contactProfileId = await resolveContactProfileId(em, viewer, container)
    if (contactProfileId) {
      branches.push({ customerEntityId: viewer.customerEntityId, customerContactId: contactProfileId })
    }
    if (viewer.email) {
      branches.push({
        customerEntityId: viewer.customerEntityId,
        sentToEmailHash: { $in: lookupHashCandidates(viewer.email) },
      })
    }
  }
  if (!branches.length) return null
  return {
    tenantId: viewer.tenantId,
    organizationId: viewer.orgId,
    $or: branches,
  }
}
