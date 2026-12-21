import type { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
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

  let awaitingClaims: MatchedClaimRow[]
  try {
    awaitingClaims = await db
      .selectFrom('warranty_claims')
      .select(['id', 'claim_number', 'status', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .where('status', '=', 'awaiting_return')
      .where('return_tracking_number', 'is not', null)
      .where(buildNormalizedTrackingMatchSql('return_tracking_number', normalizedTracking))
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(MAX_RETURN_TRACKING_MATCHES)
      .execute()
  } catch (error) {
    logger.error(`${LOG_PREFIX} failed to find matching warranty claims`, {
      err: error,
      shipmentId,
      tenantId,
      organizationId,
    })
    throw error
  }

  if (awaitingClaims.length === 1) {
    await executeAutoReceiveTransition(container, {
      claimId: awaitingClaims[0].id,
      shipmentId,
      scope,
      logPrefix: LOG_PREFIX,
    })
    return
  }

  if (awaitingClaims.length > 1) {
    const claimNumbers = awaitingClaims.map((claim) => claim.claim_number)
    logger.warn(`${LOG_PREFIX} multiple claims matched return shipment`, {
      shipmentId,
      tenantId,
      organizationId,
      claimNumbers,
      matchLimitReached: awaitingClaims.length >= MAX_RETURN_TRACKING_MATCHES,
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
    return
  }

  let preAwaitingClaims: MatchedClaimRow[]
  try {
    preAwaitingClaims = await db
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
      .limit(MAX_RETURN_TRACKING_MATCHES)
      .execute()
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
    matchLimitReached: preAwaitingClaims.length >= MAX_RETURN_TRACKING_MATCHES,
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
