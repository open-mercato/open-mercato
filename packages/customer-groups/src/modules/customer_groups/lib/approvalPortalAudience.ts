import type { EntityManager } from '@mikro-orm/postgresql'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CUSTOMER_USERS_TABLE, resolveCustomerUserCompanyId } from './creditIdentity'

// The portal SSE audience of every `customer_groups.approval.*` event (spec §10.1, D-R5-6):
// the requester when they are a customer user of the approval's company, plus the company's
// users that hold the portal decide feature. Every emitter uses this one helper. The list is
// never empty: without a recipient it holds the sentinel, so the portal stream never falls
// back to delivering to the whole organization. A failed lookup is reported and leaves the
// audience smaller, which still fails closed.
export const NO_PORTAL_RECIPIENT_ID = '00000000-0000-0000-0000-000000000000'
export const PORTAL_APPROVAL_DECIDE_FEATURE = 'customer_groups.portal.approvals.decide'
export const MAX_PORTAL_APPROVAL_RECIPIENTS = 100

const logger = createLogger('customer_groups').child({ component: 'approval-portal-audience' })

export type PortalApprovalRbac = Pick<CustomerRbacService, 'userHasAllFeatures'>

export type ApprovalAudienceFacts = {
  tenantId: string
  organizationId: string
  customerId: string
  requestedByActorType: string
  requestedByActorId: string
}

function reportAudienceFailure(error: unknown, code: string, facts: ApprovalAudienceFacts): void {
  logger.warn('Approval portal audience lookup failed; continuing with a smaller audience', {
    code,
    tenantId: facts.tenantId,
    organizationId: facts.organizationId,
    err: error,
  })
  getTelemetryRuntime()?.reportError(error, { module: 'customer_groups', code })
}

async function listCompanyCustomerUserIds(em: EntityManager, facts: ApprovalAudienceFacts): Promise<string[]> {
  const rows = await em.execute<Array<{ id?: unknown }>>(
    `select id from ${CUSTOMER_USERS_TABLE}
      where tenant_id = ? and organization_id = ? and customer_entity_id = ? and deleted_at is null
      order by id
      limit ${MAX_PORTAL_APPROVAL_RECIPIENTS}`,
    [facts.tenantId, facts.organizationId, facts.customerId],
  )
  return rows
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
}

// Within one batch run (the hourly expiry tick) many events share a company, so the
// company's deciders are resolved once per `(tenant, organization, customer)` and reused.
// Only a lookup that fully succeeded is cached; a failed one is retried by the next event.
export type ApprovalAudienceCache = Map<string, string[]>

export function createApprovalAudienceCache(): ApprovalAudienceCache {
  return new Map()
}

function audienceCacheKey(facts: ApprovalAudienceFacts): string {
  return `${facts.tenantId}:${facts.organizationId}:${facts.customerId}`
}

async function resolveCompanyDeciderIds(
  em: EntityManager,
  rbac: PortalApprovalRbac,
  approval: ApprovalAudienceFacts,
  cache: ApprovalAudienceCache | null,
): Promise<string[]> {
  const cacheKey = audienceCacheKey(approval)
  const cached = cache?.get(cacheKey)
  if (cached) return cached

  const scope = { tenantId: approval.tenantId, organizationId: approval.organizationId }
  let complete = true
  let companyUserIds: string[] = []
  try {
    companyUserIds = await listCompanyCustomerUserIds(em, approval)
  } catch (error) {
    complete = false
    reportAudienceFailure(error, 'customer_groups.approval_audience.company_users_failed', approval)
  }
  const deciderIds: string[] = []
  for (const userId of companyUserIds) {
    try {
      if (await rbac.userHasAllFeatures(userId, [PORTAL_APPROVAL_DECIDE_FEATURE], scope)) deciderIds.push(userId)
    } catch (error) {
      complete = false
      reportAudienceFailure(error, 'customer_groups.approval_audience.rbac_failed', approval)
    }
  }
  if (complete) cache?.set(cacheKey, deciderIds)
  return deciderIds
}

export async function resolveApprovalPortalRecipientIds(input: {
  em: EntityManager
  rbac: PortalApprovalRbac | null
  approval: ApprovalAudienceFacts
  cache?: ApprovalAudienceCache | null
}): Promise<string[]> {
  const { em, rbac, approval } = input
  const recipients = new Set<string>()
  const scope = { tenantId: approval.tenantId, organizationId: approval.organizationId }

  if (approval.requestedByActorType === 'customer_user' && approval.requestedByActorId) {
    try {
      const companyId = await resolveCustomerUserCompanyId(em, approval.requestedByActorId, scope)
      if (companyId === approval.customerId) recipients.add(approval.requestedByActorId)
    } catch (error) {
      reportAudienceFailure(error, 'customer_groups.approval_audience.requester_failed', approval)
    }
  }

  if (rbac) {
    for (const userId of await resolveCompanyDeciderIds(em, rbac, approval, input.cache ?? null)) recipients.add(userId)
  }

  return recipients.size > 0 ? Array.from(recipients) : [NO_PORTAL_RECIPIENT_ID]
}
