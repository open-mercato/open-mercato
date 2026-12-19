import type { EntityManager } from '@mikro-orm/postgresql'
import { readAuthUserDeletedPayload } from '@open-mercato/shared/lib/auth/userDeletedEvent'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { AssistedSellingThread } from '../data/entities'
import { emitAssistedSellingEvent } from '../events'
import {
  anonymizeAssistedSellingRepParticipants,
  eraseAssistedSellingThread,
  type AssistedSellingThreadScope,
} from './retention'

const logger = createLogger('assisted_selling').child({ component: 'erasure-subscribers' })

export type AssistedSellingErasureSubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

type Trigger = 'cart-purged-erasure' | 'customer-user-deleted-erasure' | 'auth-user-deleted-erasure'

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function readContextValue(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/**
 * Spec §5.1 subscriber scope rule (C3): scope comes from the trusted subscriber context. The
 * payload scope is only a cross-check: present and different means the event is ignored, absent
 * is not a reason to ignore it.
 */
function resolveTrustedScope(
  trigger: Trigger,
  record: Record<string, unknown>,
  ctx: AssistedSellingErasureSubscriberContext,
  withOrganization: boolean,
): { tenantId: string; organizationId: string | null } | null {
  const tenantId = readContextValue(ctx.tenantId)
  const organizationId = readContextValue(ctx.organizationId)
  if (!tenantId || (withOrganization && !organizationId)) {
    logger.debug(`[assisted_selling:${trigger}] ignored an event without trusted scope`, {
      hasTenantId: Boolean(tenantId),
      hasOrganizationId: Boolean(organizationId),
    })
    return null
  }
  const payloadTenantId = readString(record, 'tenantId')
  const payloadOrganizationId = readString(record, 'organizationId')
  const tenantMismatch = payloadTenantId !== null && payloadTenantId !== tenantId
  const organizationMismatch = withOrganization && payloadOrganizationId !== null && payloadOrganizationId !== organizationId
  if (tenantMismatch || organizationMismatch) {
    logger.warn(`[assisted_selling:${trigger}] ignored an event whose payload scope differs from the trusted scope`, {
      tenantId,
      organizationId,
    })
    return null
  }
  return { tenantId, organizationId }
}

function forkEm(ctx: AssistedSellingErasureSubscriberContext): EntityManager {
  return ctx.resolve<EntityManager>('em').fork()
}

async function emitErasedClose(scope: AssistedSellingThreadScope, threadId: string): Promise<void> {
  try {
    await emitAssistedSellingEvent(
      'assisted_selling.thread.closed',
      { threadId, tenantId: scope.tenantId, organizationId: scope.organizationId, reason: 'erased' },
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
  } catch (error) {
    logger.warn('[assisted_selling] failed to emit thread.closed after erasure', { threadId, err: error })
    reportTelemetryError(error, { module: 'assisted_selling', code: 'assisted_selling.erased_thread_closed_emit_failed' })
  }
}

async function eraseMatchingThreads(
  em: EntityManager,
  scope: AssistedSellingThreadScope,
  match: { buyerCartId: string } | { customerUserId: string },
): Promise<number> {
  const threads = await findWithDecryption(
    em,
    AssistedSellingThread,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null, ...match },
    { fields: ['id'], orderBy: { id: 'asc' } },
    scope,
  )
  let erased = 0
  for (const thread of threads) {
    const result = await eraseAssistedSellingThread(em, scope, thread.id)
    if (result.erased) erased += 1
    if (result.closedOpenThread) await emitErasedClose(scope, thread.id)
  }
  return erased
}

function reportAndRethrow(trigger: Trigger, error: unknown, details: Record<string, unknown>): never {
  logger.error(`[assisted_selling:${trigger}] erasure failed`, { ...details, err: error })
  reportTelemetryError(error, { module: 'assisted_selling', code: `assisted_selling.${trigger.replace(/-/g, '_')}_failed` })
  throw error
}

/** `cart.cart.purged`: every thread on a purged basket, open or closed, is erased (§5.10, I6). */
export async function handleCartPurgedErasure(payload: unknown, ctx: AssistedSellingErasureSubscriberContext): Promise<void> {
  const record = toRecord(payload)
  if (readString(record, 'kind') !== 'basket') return
  const cartId = readString(record, 'cartId')
  if (!cartId) return
  const scope = resolveTrustedScope('cart-purged-erasure', record, ctx, true)
  if (!scope?.organizationId) return
  const threadScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  try {
    await eraseMatchingThreads(forkEm(ctx), threadScope, { buyerCartId: cartId })
  } catch (error) {
    reportAndRethrow('cart-purged-erasure', error, { cartId, ...threadScope })
  }
}

/** `customer_accounts.user.deleted`: every thread of the buyer in the organization is erased (§5.10). */
export async function handleCustomerAccountsUserDeletedErasure(
  payload: unknown,
  ctx: AssistedSellingErasureSubscriberContext,
): Promise<void> {
  const record = toRecord(payload)
  const customerUserId = readString(record, 'id')
  if (!customerUserId) return
  const scope = resolveTrustedScope('customer-user-deleted-erasure', record, ctx, true)
  if (!scope?.organizationId) return
  const threadScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  try {
    await eraseMatchingThreads(forkEm(ctx), threadScope, { customerUserId })
  } catch (error) {
    reportAndRethrow('customer-user-deleted-erasure', error, { customerUserId, ...threadScope })
  }
}

/**
 * `auth.user.deleted` carries `{ id, organizationId, tenantId }`: the departed rep's names are cleared
 * across every organization of the tenant (§5.10); the rows and threads stay.
 */
export async function handleAuthUserDeletedErasure(payload: unknown, ctx: AssistedSellingErasureSubscriberContext): Promise<void> {
  const record = toRecord(payload)
  const scope = resolveTrustedScope('auth-user-deleted-erasure', record, ctx, false)
  if (!scope) return
  const parsed = readAuthUserDeletedPayload({ ...record, tenantId: scope.tenantId })
  if (!parsed) return
  try {
    await anonymizeAssistedSellingRepParticipants(forkEm(ctx), { tenantId: scope.tenantId }, parsed.id)
  } catch (error) {
    reportAndRethrow('auth-user-deleted-erasure', error, { userId: parsed.id, tenantId: scope.tenantId })
  }
}
