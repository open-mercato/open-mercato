import type { EntityManager } from '@mikro-orm/postgresql'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { negateMoney } from '@open-mercato/shared/lib/money'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import { CustomerCreditAccount, CustomerCreditLedgerEntry } from '../data/entities'
import {
  emitPendingCreditEvents,
  type CommerceScope,
  type CustomerCreditService,
  type CustomerCreditServiceFactory,
} from '../services/customerCreditService'
import { notifyCreditReinstatementRefused } from './creditReinstatementNotification'

type LifecycleContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

type LifecycleAction = 'deleted' | 'cancelled' | 'reinstate'

const scopeSchema = z.object({ tenantId: z.uuid(), organizationId: z.uuid() })
const payloadSchema = z.object({ orderId: z.uuid() })

async function reinstateCredit(
  tx: EntityManager,
  credit: CustomerCreditService,
  scope: CommerceScope,
  orderId: string,
  reservations: CustomerCreditLedgerEntry[],
): Promise<Set<string>> {
  const refusals = new Set<string>()
  if (!reservations.length) return refusals

  const releases = await findWithDecryption(tx, CustomerCreditLedgerEntry, {
    ...scope,
    entryType: 'release',
    relatedEntryId: { $in: reservations.map((entry) => entry.id) },
  }, undefined, scope)
  const releaseByReservation = new Map(releases.map((release) => [release.relatedEntryId, release]))

  for (const reservation of reservations) {
    const release = releaseByReservation.get(reservation.id)
    if (!release) continue

    const idempotencyKey = `reinstate:${reservation.idempotencyKey}`
    const existing = await findOneWithDecryption(tx, CustomerCreditLedgerEntry, {
      ...scope,
      idempotencyKey,
      entryType: 'reserve',
      sourceType: 'order',
      sourceId: orderId,
    }, undefined, scope)
    if (existing?.linkedOrderId === orderId) continue

    if (!existing) {
      const account = await findOneWithDecryption(tx, CustomerCreditAccount, {
        ...scope,
        id: reservation.creditAccountId,
      }, undefined, scope)
      if (!account) throw new Error('[internal] Missing credit account for linked reservation')
      const result = await credit.reserveCredit({
        scope,
        buyer: { customerId: account.customerId },
        amount: negateMoney(moneyFromColumns(release.amount)),
        sourceType: 'order',
        sourceId: orderId,
        idempotencyKey,
      })
      if (!result.reserved) {
        reportTelemetryError(new Error('[internal] Order credit reinstatement refused'), {
          module: 'customer_groups',
          code: 'customer_groups.credit_reinstatement_refused',
          attributes: { ...scope, orderId, reason: result.check.reason },
        })
        refusals.add(account.customerId)
        continue
      }
    }

    const link = await credit.linkCreditReservationToOrder({ scope, orderId, idempotencyKey })
    if (!link.entryId) throw new Error('[internal] Could not link reinstated credit to order')
  }

  return refusals
}

export async function handleOrderCreditLifecycle(
  payload: unknown,
  ctx: LifecycleContext,
  action: LifecycleAction,
): Promise<void> {
  const scopeResult = scopeSchema.safeParse(ctx)
  const payloadResult = payloadSchema.safeParse(payload)
  if (!scopeResult.success || !payloadResult.success) return

  const scope = scopeResult.data
  const { orderId } = payloadResult.data
  try {
    // Isolate persistent subscriber transaction from the shared container EntityManager.
    const em = ctx.resolve<EntityManager>('em').fork()
    const { events, refusals } = await em.transactional(async (tx) => {
      await tx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`customer_groups_credit_lifecycle:${orderId}`])
      const [order] = await tx.execute<Array<{ status: string | null }>>(
        'select status from sales_orders where id = ? and tenant_id = ? and organization_id = ? and deleted_at is null',
        [orderId, scope.tenantId, scope.organizationId],
      )
      const cancelled = isCancelledOrderStatus(order?.status)
      const applies = action === 'deleted' ? !order : order && (action === 'cancelled' ? cancelled : !cancelled)
      if (!applies) return { events: [], refusals: [] }

      const reservations = await findWithDecryption(tx, CustomerCreditLedgerEntry, {
        ...scope,
        linkedOrderId: orderId,
        entryType: 'reserve',
      }, { orderBy: { creditAccountId: 'asc', id: 'asc' } }, scope)
      if (!reservations.length) return { events: [], refusals: [] }

      const credit = ctx.resolve<CustomerCreditServiceFactory>('customerCreditServiceFactory')(tx)
      if (action === 'reinstate') {
        const refusals = await reinstateCredit(tx, credit, scope, orderId, reservations)
        return { events: credit.drainPendingEvents(), refusals }
      }

      for (const reservation of reservations) {
        await credit.releaseCredit({ scope, reserveIdempotencyKey: reservation.idempotencyKey, reason: `order_${action}` })
      }
      return { events: credit.drainPendingEvents(), refusals: [] }
    })

    await emitPendingCreditEvents(events)
    for (const customerId of refusals) {
      await notifyCreditReinstatementRefused(ctx, em, scope, orderId, customerId)
    }
  } catch (error) {
    reportTelemetryError(error, {
      module: 'customer_groups',
      code: 'customer_groups.credit_order_lifecycle_failed',
      attributes: { ...scope, orderId, action },
    })
    throw error
  }
}
