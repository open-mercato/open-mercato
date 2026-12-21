import type { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  COMPETING_RETURN_CLAIM_STATUSES,
  MAX_RETURN_TRACKING_MATCHES,
  RETURN_DELIVERY_AMBIGUOUS_ACTION,
  buildNormalizedTrackingMatchSql,
  executeAutoReceiveTransition,
  isMissingReferenceTableError,
  normalizeReturnTrackingNumber,
  readString,
  recordReturnDeliveryEvent,
  resolveContainer,
  toRecord,
  type ReturnTrackingDb,
  type SubscriberContext,
} from '../lib/returnTracking'

const logger = createLogger('warranty_claims')
const LOG_PREFIX = '[warranty_claims:return-awaiting-reconciliation]'

export const metadata = {
  event: 'warranty_claims.claim.status_changed',
  persistent: true,
  id: 'warranty_claims:return-awaiting-reconciliation',
}

type ClaimRow = {
  id: string
  claim_number: string
  status: string
  return_tracking_number: string | null
}

type CompetingClaimRow = {
  id: string
  claim_number: string
  status: string
}

async function queryCompetingClaims(
  db: Kysely<ReturnTrackingDb>,
  tenantId: string,
  organizationId: string,
  normalizedTracking: string,
): Promise<{ rows: CompetingClaimRow[]; matchLimitReached: boolean }> {
  const raw = await db
    .selectFrom('warranty_claims')
    .select(['id', 'claim_number', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .where('status', 'in', [...COMPETING_RETURN_CLAIM_STATUSES])
    .where('return_tracking_number', 'is not', null)
    .where(buildNormalizedTrackingMatchSql('return_tracking_number', normalizedTracking))
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(MAX_RETURN_TRACKING_MATCHES + 1)
    .execute()
  return {
    rows: raw.slice(0, MAX_RETURN_TRACKING_MATCHES),
    matchLimitReached: raw.length > MAX_RETURN_TRACKING_MATCHES,
  }
}

async function recordAmbiguousForClaims(
  container: ReturnType<typeof resolveContainer>,
  scope: { tenantId: string; organizationId: string },
  claim: ClaimRow,
  shipment: { id: string; tracking_number: string | null },
  shipmentTrackingNumber: string,
  competingClaims: CompetingClaimRow[],
  matchLimitReached: boolean,
): Promise<void> {
  const otherClaims = competingClaims.filter((candidate) => candidate.id !== claim.id)
  const allNumbers = Array.from(
    new Set([claim.claim_number, ...competingClaims.map((candidate) => candidate.claim_number)]),
  )
  logger.warn(`${LOG_PREFIX} delivered return shipment matched multiple warranty claims`, {
    claimId: claim.id,
    shipmentId: shipment.id,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    claimNumbers: allNumbers,
    otherStatuses: otherClaims.map((candidate) => candidate.status),
    matchLimitReached,
  })
  await recordReturnDeliveryEvent(container, {
    claimId: claim.id,
    scope,
    action: RETURN_DELIVERY_AMBIGUOUS_ACTION,
    shipmentId: shipment.id,
    trackingNumber: shipmentTrackingNumber,
    claimNumbers: allNumbers,
    logPrefix: LOG_PREFIX,
  })
  for (const other of otherClaims) {
    if (other.status === 'awaiting_return') {
      await recordReturnDeliveryEvent(container, {
        claimId: other.id,
        scope,
        action: RETURN_DELIVERY_AMBIGUOUS_ACTION,
        shipmentId: shipment.id,
        trackingNumber: shipmentTrackingNumber,
        claimNumbers: allNumbers,
        logPrefix: LOG_PREFIX,
      })
    }
  }
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  const record = toRecord(payload)
  const toStatus = readString(record, 'toStatus') ?? readString(record, 'status')
  if (toStatus !== 'awaiting_return') {
    return
  }

  const claimId = readString(record, 'claimId') ?? readString(record, 'id')
  const tenantId = ctx.tenantId ?? null
  const organizationId = ctx.organizationId ?? null
  if (!claimId || !tenantId || !organizationId) {
    logger.debug(`${LOG_PREFIX} skipped incomplete status-changed payload`, {
      hasClaimId: Boolean(claimId),
      hasTrustedTenantId: Boolean(tenantId),
      hasTrustedOrganizationId: Boolean(organizationId),
    })
    return
  }

  const scope = { tenantId, organizationId }
  const container = resolveContainer(ctx)
  let db: Kysely<ReturnTrackingDb>
  try {
    const em = container.resolve<EntityManager>('em').fork()
    db = em.getKysely<ReturnTrackingDb>()
  } catch (error) {
    logger.error(`${LOG_PREFIX} failed to initialize persistence`, {
      err: error,
      claimId,
      tenantId,
      organizationId,
    })
    throw error
  }

  let claim: ClaimRow | undefined
  try {
    claim = await db
      .selectFrom('warranty_claims')
      .select(['id', 'claim_number', 'status', 'return_tracking_number'])
      .where('id', '=', claimId)
      .where('tenant_id', '=', tenantId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
  } catch (error) {
    logger.error(`${LOG_PREFIX} failed to load warranty claim`, {
      err: error,
      claimId,
      tenantId,
      organizationId,
    })
    throw error
  }

  const claimTrackingNumber = readString(toRecord(claim), 'return_tracking_number')
  const normalizedTracking = normalizeReturnTrackingNumber(claimTrackingNumber)
  if (!claim || claim.status !== 'awaiting_return' || !claimTrackingNumber || !normalizedTracking) {
    return
  }

  let shipment: { id: string; tracking_number: string | null } | undefined
  try {
    shipment = await db
      .selectFrom('carrier_shipments')
      .select(['id', 'tracking_number'])
      .where('tenant_id', '=', tenantId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .where('unified_status', '=', 'delivered')
      .where('tracking_number', 'is not', null)
      .where(buildNormalizedTrackingMatchSql('tracking_number', normalizedTracking))
      .orderBy('last_webhook_at', (ob) => ob.desc().nullsLast())
      .orderBy('updated_at', (ob) => ob.desc().nullsLast())
      .orderBy('created_at', (ob) => ob.desc().nullsLast())
      .limit(1)
      .executeTakeFirst()
  } catch (error) {
    if (isMissingReferenceTableError(error)) {
      logger.debug(`${LOG_PREFIX} carrier shipment table unavailable`, {
        claimId,
        tenantId,
        organizationId,
      })
      return
    }
    logger.error(`${LOG_PREFIX} failed to look up delivered return shipment`, {
      err: error,
      claimId,
      tenantId,
      organizationId,
    })
    throw error
  }

  const shipmentTrackingNumber = readString(toRecord(shipment), 'tracking_number')
  if (!shipment || !shipmentTrackingNumber) {
    return
  }

  let competingClaims: CompetingClaimRow[]
  let matchLimitReached: boolean
  try {
    const result = await queryCompetingClaims(db, tenantId, organizationId, normalizedTracking)
    competingClaims = result.rows
    matchLimitReached = result.matchLimitReached
  } catch (error) {
    logger.error(`${LOG_PREFIX} failed to check competing warranty claims`, {
      err: error,
      claimId,
      shipmentId: shipment.id,
      tenantId,
      organizationId,
    })
    throw error
  }

  const otherClaims = competingClaims.filter((candidate) => candidate.id !== claim.id)
  if (otherClaims.length > 0) {
    await recordAmbiguousForClaims(
      container,
      scope,
      claim,
      shipment,
      shipmentTrackingNumber,
      competingClaims,
      matchLimitReached,
    )
    return
  }

  const transition = await executeAutoReceiveTransition(container, {
    claimId: claim.id,
    shipmentId: shipment.id,
    scope,
    logPrefix: LOG_PREFIX,
  })
  if (transition.ambiguous) {
    const refreshed = await queryCompetingClaims(db, tenantId, organizationId, normalizedTracking)
    await recordAmbiguousForClaims(
      container,
      scope,
      claim,
      shipment,
      shipmentTrackingNumber,
      refreshed.rows.length > 0 ? refreshed.rows : competingClaims,
      refreshed.matchLimitReached,
    )
  }
}
