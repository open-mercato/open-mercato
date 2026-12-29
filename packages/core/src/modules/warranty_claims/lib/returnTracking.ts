import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { appendClaimEvent, loadScopedClaim, type WarrantyClaimScope } from '../commands/shared'
import type { TransitionClaimInput } from '../data/validators'

const logger = createLogger('warranty_claims')

export const AUTO_RECEIVED_SYSTEM_NOTE = 'warranty_claims.timeline.autoReceivedFromTracking'
export const RETURN_DELIVERY_AMBIGUOUS_ACTION = 'return_delivery_ambiguous'
export const RETURN_DELIVERY_NOT_APPLIED_ACTION = 'return_delivery_not_applied'
export const RETURN_TRACKING_AMBIGUOUS_ERROR_CODE = 'RETURN_TRACKING_AMBIGUOUS'
export const MAX_RETURN_TRACKING_MATCHES = 100

export const PRE_AWAITING_RETURN_STATUSES = [
  'draft',
  'submitted',
  'in_review',
  'info_requested',
  'approved',
] as const

export const RECEIVED_OR_LATER_STATUSES = [
  'received',
  'inspecting',
  'resolved',
  'closed',
] as const

export const COMPETING_RETURN_CLAIM_STATUSES = [
  'awaiting_return',
  ...RECEIVED_OR_LATER_STATUSES,
] as const

export type ResolverContainer = {
  resolve: <T = unknown>(name: string) => T
}

export type SubscriberContext = ResolverContainer & {
  container?: ResolverContainer
  tenantId?: string | null
  organizationId?: string | null
}

export type ReturnTrackingDb = {
  carrier_shipments: {
    id: string
    tracking_number: string | null
    unified_status: string | null
    last_webhook_at: Date | null
    created_at: Date | null
    updated_at: Date | null
    tenant_id: string | null
    organization_id: string | null
    deleted_at: Date | null
  }
  warranty_claims: {
    id: string
    claim_number: string
    updated_at: Date | null
    created_at: Date | null
    status: string
    return_tracking_number: string | null
    tenant_id: string
    organization_id: string
    deleted_at: Date | null
  }
  warranty_claim_events: {
    id: string
    claim_id: string
    kind: string
    payload: Record<string, unknown> | null
    tenant_id: string
    organization_id: string
  }
}

export function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

export function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function resolveContainer(ctx: SubscriberContext): ResolverContainer {
  return ctx.container ?? { resolve: ctx.resolve }
}

/**
 * Normalizes a carrier or claim return tracking number for matching by removing
 * whitespace characters and uppercasing. Stored display values stay intact.
 *
 * Uses `\s+` on both JS and PostgreSQL sides (ASCII whitespace everywhere;
 * Unicode whitespace follows the runtime JS/PG locale rules).
 */
export function normalizeReturnTrackingNumber(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/\s+/g, '').toUpperCase()
  return normalized.length > 0 ? normalized : null
}

export function buildReturnTrackingLockKey(scope: WarrantyClaimScope, normalizedTracking: string): string {
  return `warranty_claims:return_tracking:${scope.tenantId}:${scope.organizationId}:${normalizedTracking}`
}

/**
 * Matches a normalized tracking number in SQL using `upper(regexp_replace(...))`.
 *
 * Note: wrapping the column in `upper(regexp_replace(...))` cannot use the raw
 * B-tree index on `warranty_claims.return_tracking_number` (and
 * `carrier_shipments.tracking_number` is currently unindexed). Callers should
 * keep `IS NOT NULL` and `deleted_at IS NULL` predicates to stay compatible
 * with partial expression indexes if added in a future migration.
 */
export function buildNormalizedTrackingMatchSql(
  columnName: 'return_tracking_number' | 'tracking_number',
  normalizedTracking: string,
): RawBuilder<boolean> {
  return sql<boolean>`upper(regexp_replace(${sql.ref(columnName)}, '\\s+', '', 'g')) = ${normalizedTracking}`
}

export function isMissingReferenceTableError(error: unknown): boolean {
  const candidate = toRecord(error)
  return candidate.code === '42P01'
    || (typeof candidate.message === 'string' && /relation "[^"]*" does not exist/.test(candidate.message))
}

export function isInvalidTransitionError(error: unknown): boolean {
  if (isCrudHttpError(error)) {
    return error.status === 400 && error.body.error === 'warranty_claims.errors.invalidTransition'
  }
  const candidate = toRecord(error)
  const body = toRecord(candidate.body)
  return candidate.status === 400 && body.error === 'warranty_claims.errors.invalidTransition'
}

export function isAmbiguousReturnTrackingError(error: unknown): boolean {
  if (isCrudHttpError(error)) {
    return error.status === 409 && error.body.code === RETURN_TRACKING_AMBIGUOUS_ERROR_CODE
  }
  const candidate = toRecord(error)
  const body = toRecord(candidate.body)
  return candidate.status === 409 && body.code === RETURN_TRACKING_AMBIGUOUS_ERROR_CODE
}

export type CompetingClaimRow = {
  id: string
  claim_number: string
  status: string
  updated_at: Date | null
}

export async function queryCompetingClaims(
  db: Kysely<ReturnTrackingDb>,
  scope: WarrantyClaimScope,
  normalizedTracking: string,
): Promise<{ rows: CompetingClaimRow[]; matchLimitReached: boolean }> {
  const raw = await db
    .selectFrom('warranty_claims')
    .select(['id', 'claim_number', 'status', 'updated_at'])
    .where('tenant_id', '=', scope.tenantId)
    .where('organization_id', '=', scope.organizationId)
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

export type ReturnDeliveryEventAction =
  | typeof RETURN_DELIVERY_AMBIGUOUS_ACTION
  | typeof RETURN_DELIVERY_NOT_APPLIED_ACTION

export async function recordReturnDeliveryEvent(
  container: ResolverContainer,
  input: {
    claimId: string
    scope: WarrantyClaimScope
    action: ReturnDeliveryEventAction
    shipmentId: string
    trackingNumber: string
    claimNumbers?: string[]
    claimStatus?: string
    logPrefix: string
  },
): Promise<boolean> {
  const em = container.resolve<EntityManager>('em').fork()
  const { claimId, scope, action, shipmentId, trackingNumber, claimNumbers, claimStatus, logPrefix } = input

  return em.transactional(async (tx) => {
    const claim = await loadScopedClaim(tx, claimId, scope, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
    })
    if (!claim) {
      logger.debug(`${logPrefix} skipped delivery timeline note for missing claim`, {
        claimId,
        shipmentId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      return false
    }

    const txDb = tx.getKysely<ReturnTrackingDb>()
    const existing = await txDb
      .selectFrom('warranty_claim_events')
      .select('id')
      .where('claim_id', '=', claim.id)
      .where('tenant_id', '=', scope.tenantId)
      .where('organization_id', '=', scope.organizationId)
      .where('kind', '=', 'system')
      .where(sql<boolean>`payload->>'action' = ${action}`)
      .where(sql<boolean>`payload->>'shipmentId' = ${shipmentId}`)
      .limit(1)
      .executeTakeFirst()

    if (existing) {
      return false
    }

    appendClaimEvent(tx, claim, 'system', {
      visibility: 'internal',
      payload: {
        action,
        shipmentId,
        trackingNumber,
        ...(claimNumbers ? { claimNumbers } : {}),
        ...(claimStatus ? { claimStatus } : {}),
      },
      actorUserId: null,
    })
    return true
  })
}

export type AutoReceiveResult = {
  transitioned: boolean
  ambiguous: boolean
}

export async function executeAutoReceiveTransition(
  container: ResolverContainer,
  input: {
    claimId: string
    shipmentId: string
    normalizedTracking: string
    scope: WarrantyClaimScope
    logPrefix: string
  },
): Promise<AutoReceiveResult> {
  const { claimId, shipmentId, normalizedTracking, scope, logPrefix } = input
  const commandCtx: CommandRuntimeContext = {
    container: container as unknown as AwilixContainer,
    auth: null,
    organizationScope: {
      selectedId: scope.organizationId,
      filterIds: null,
      allowedIds: null,
      tenantId: scope.tenantId,
    },
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    systemActor: true,
  }
  const commandInput: TransitionClaimInput = {
    id: claimId,
    toStatus: 'received',
    systemNote: AUTO_RECEIVED_SYSTEM_NOTE,
    expectedReturnTrackingNumber: normalizedTracking,
  }

  try {
    const commandBus = container.resolve<CommandBus>('commandBus')
    await commandBus.execute<TransitionClaimInput, { claimId: string }>(
      'warranty_claims.claim.transition',
      { input: commandInput, ctx: commandCtx },
    )
    return { transitioned: true, ambiguous: false }
  } catch (error) {
    if (isAmbiguousReturnTrackingError(error)) {
      logger.warn(`${logPrefix} auto-receive aborted due to competing claim detected under lock`, {
        claimId,
        shipmentId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      return { transitioned: false, ambiguous: true }
    }
    if (isInvalidTransitionError(error)) {
      logger.debug(`${logPrefix} claim no longer accepts received transition`, {
        claimId,
        shipmentId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      return { transitioned: false, ambiguous: false }
    }
    logger.error(`${logPrefix} failed to transition matching warranty claim`, {
      err: error,
      claimId,
      shipmentId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    throw error
  }
}
