import type { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  COMPETING_RETURN_CLAIM_STATUSES,
  MAX_RETURN_TRACKING_MATCHES,
  PRE_AWAITING_RETURN_STATUSES,
  RETURN_DELIVERY_AMBIGUOUS_ACTION,
  RETURN_DELIVERY_NOT_APPLIED_ACTION,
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
const LOG_PREFIX = '[warranty_claims:return-shipment-tracking]'

export const metadata = {
  event: 'shipping_carriers.shipment.delivered',
  persistent: true,
  id: 'warranty_claims:return-shipment-tracking',
}

type MatchedClaimRow = {
  id: string
  claim_number: string
  status: string
  updated_at: Date | null
}

async function queryCompetingClaims(
  db: Kysely<ReturnTrackingDb>,
  tenantId: string,
  organizationId: string,
  normalizedTracking: string,
): Promise<{ rows: MatchedClaimRow[]; matchLimitReached: boolean }> {
  const raw = await db
    .selectFrom('warranty_claims')
    .select(['id', 'claim_number', 'status', 'updated_at'])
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

async function recordAmbiguousForAwaiting(
  container: ReturnType<typeof resolveContainer>,
  scope: { tenantId: string; organizationId: string },
  shipmentId: string,
  trackingNumber: string,
  competingClaims: MatchedClaimRow[],
  matchLimitReached: boolean,
): Promise<void> {
  const awaitingClaims = competingClaims.filter((claim) => claim.status === 'awaiting_return')
  const claimNumbers = Array.from(new Set(competingClaims.map((claim) => claim.claim_number)))
  const otherStatuses = competingClaims
    .filter((claim) => claim.status !== 'awaiting_return')
    .map((claim) => claim.status)
  logger.warn(`${LOG_PREFIX} multiple claims matched return shipment`, {
    shipmentId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    claimNumbers,
    ...(otherStatuses.length > 0 ? { otherStatuses } : {}),
    matchLimitReached,
  })
  for (const claim of awaitingClaims) {
    await recordReturnDeliveryEvent(container, {
      claimId: claim.id,
      scope,
      action: RETURN_DELIVERY_AMBIGUOUS_ACTION,
      shipmentId,
      trackingNumber,
      claimNumbers,
      logPrefix: LOG_PREFIX,
    })
  }
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  const record = toRecord(payload)
  const shipmentId = readString(record, 'shipmentId') ?? readString(record, 'shipment_id')
  const tenantId = ctx.tenantId ?? null
  const organizationId = ctx.organizationId ?? null

  if (!shipmentId || !tenantId || !organizationId) {
    logger.debug(`${LOG_PREFIX} skipped incomplete delivered payload`, {
      hasShipmentId: Boolean(shipmentId),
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
      shipmentId,
      tenantId,
      organizationId,
    })
    throw error
  }

  let shipment: { tracking_number: string | null } | undefined
  try {
    shipment = await db
      .selectFrom('carrier_shipments')
      .select('tracking_number')
      .where('id', '=', shipmentId)
      .where('tenant_id', '=', tenantId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
  } catch (error) {
    if (isMissingReferenceTableError(error)) {
      logger.debug(`${LOG_PREFIX} carrier shipment table unavailable`, {
        shipmentId,
        tenantId,
        organizationId,
      })
      return
    }
    logger.error(`${LOG_PREFIX} failed to load carrier shipment`, {
      err: error,
      shipmentId,
      tenantId,
      organizationId,
    })
    throw error
  }

  const trackingNumber = readString(toRecord(shipment), 'tracking_number')
  const normalizedTracking = normalizeReturnTrackingNumber(trackingNumber)
  if (!shipment || !trackingNumber || !normalizedTracking) {
    logger.debug(`${LOG_PREFIX} shipment or tracking number not found`, {
      shipmentId,
      tenantId,
      organizationId,
    })
    return
  }

  let competingClaims: MatchedClaimRow[]
  let matchLimitReached: boolean
  try {
    const result = await queryCompetingClaims(db, tenantId, organizationId, normalizedTracking)
    competingClaims = result.rows
    matchLimitReached = result.matchLimitReached
  } catch (error) {
    logger.error(`${LOG_PREFIX} failed to find matching warranty claims`, {
      err: error,
      shipmentId,
      tenantId,
      organizationId,
    })
    throw error
  }

  const awaitingClaims = competingClaims.filter((claim) => claim.status === 'awaiting_return')
  const otherClaims = competingClaims.filter((claim) => claim.status !== 'awaiting_return')

  if (awaitingClaims.length === 1 && otherClaims.length === 0) {
    const transition = await executeAutoReceiveTransition(container, {
      claimId: awaitingClaims[0].id,
      shipmentId,
      scope,
      logPrefix: LOG_PREFIX,
    })
    if (transition.ambiguous) {
      const refreshed = await queryCompetingClaims(db, tenantId, organizationId, normalizedTracking)
      await recordAmbiguousForAwaiting(
        container,
        scope,
        shipmentId,
        trackingNumber,
        refreshed.rows.length > 0 ? refreshed.rows : awaitingClaims,
        refreshed.matchLimitReached,
      )
    }
    return
  }

  if (awaitingClaims.length > 0) {
    await recordAmbiguousForAwaiting(
      container,
      scope,
      shipmentId,
      trackingNumber,
      competingClaims,
      matchLimitReached,
    )
    return
  }

  let preAwaitingClaims: MatchedClaimRow[]
  let preAwaitingLimitReached: boolean
  try {
    const raw = await db
      .selectFrom('warranty_claims')
      .select(['id', 'claim_number', 'status', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .where('status', 'in', [...PRE_AWAITING_RETURN_STATUSES])
      .where('return_tracking_number', 'is not', null)
      .where(buildNormalizedTrackingMatchSql('return_tracking_number', normalizedTracking))
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(MAX_RETURN_TRACKING_MATCHES + 1)
      .execute()
    preAwaitingClaims = raw.slice(0, MAX_RETURN_TRACKING_MATCHES)
    preAwaitingLimitReached = raw.length > MAX_RETURN_TRACKING_MATCHES
  } catch (error) {
    logger.error(`${LOG_PREFIX} failed to find pre-awaiting warranty claims`, {
      err: error,
      shipmentId,
      tenantId,
      organizationId,
    })
    throw error
  }

  if (preAwaitingClaims.length === 0) {
    logger.debug(`${LOG_PREFIX} no awaiting-return claim matched shipment`, {
      shipmentId,
      tenantId,
      organizationId,
    })
    return
  }

  logger.info(`${LOG_PREFIX} delivered return shipment matched claim not yet awaiting return`, {
    shipmentId,
    tenantId,
    organizationId,
    claimNumbers: preAwaitingClaims.map((claim) => claim.claim_number),
    matchLimitReached: preAwaitingLimitReached,
  })
  for (const claim of preAwaitingClaims) {
    await recordReturnDeliveryEvent(container, {
      claimId: claim.id,
      scope,
      action: RETURN_DELIVERY_NOT_APPLIED_ACTION,
      shipmentId,
      trackingNumber,
      claimStatus: claim.status,
      logPrefix: LOG_PREFIX,
    })
  }
}
