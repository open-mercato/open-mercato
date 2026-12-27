import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CheckoutLink, CheckoutTransaction } from '../data/entities'
import { transactionCreateSchema, transactionUpdateStatusSchema } from '../data/validators'
import { emitCheckoutEvent } from '../events'
import {
  isTerminalCheckoutStatus,
  mapGatewayStatusToCheckoutStatus,
  parseCheckoutInput,
  toMoneyString,
} from '../lib/utils'
import { checkoutStatusAfterRefund, isRefundStatus, readGatewaySettlement } from '../lib/gateway-settlement'
import { assertValidCheckoutStatusTransition } from '../lib/transaction-status-machine'
import { decimalToString, roundDecimal } from '@open-mercato/shared/lib/decimal'
import { resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import { DEFAULT_CHECKOUT_DECIMAL_PLACES } from '../lib/amountPrecision'

function resolveTransactionScope(input: { tenantId?: string | null; organizationId?: string | null }) {
  if (!input.organizationId || !input.tenantId) {
    throw new CrudHttpError(400, { error: 'Transaction scope is required' })
  }
  return {
    organizationId: input.organizationId,
    tenantId: input.tenantId,
  }
}

type CheckoutTerminalEventPayload = {
  transactionId: string
  linkId: string
  templateId: string | null
  slug: string
  status: CheckoutTransaction['status']
  paymentStatus: string | null
  amount: number
  amountExact?: string | null
  currency: string
  gatewayProvider: string | null
  gatewayTransactionId: string | null
  occurredAt: string
  tenantId: string
  organizationId: string
}

const createTransactionCommand: CommandHandler<Record<string, unknown>, { id: string }> = {
  id: 'checkout.transaction.create',
  async execute(rawInput, ctx) {
    const { parsed } = parseCheckoutInput(rawInput, transactionCreateSchema.parse)
    const scope = resolveTransactionScope(parsed)
    const em = ctx.container.resolve('em') as EntityManager
    const currencyDecimalPlaces =
      (await resolveCurrencyDecimalPlaces(ctx.container, {
        code: parsed.currencyCode,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })) ?? DEFAULT_CHECKOUT_DECIMAL_PLACES
    const chargedAmount = roundDecimal(parsed.amountExact ?? parsed.amount, currencyDecimalPlaces)
    let lockedLinkId: string | null = null
    let lockedLinkSlug: string | null = null
    let lockedLinkTemplateId: string | null = null
    let lockedLinkGatewayProvider: string | null = null
    let shouldEmitLockedEvent = false
    const transaction = await em.transactional(async (tx) => {
      const currentLink = await tx.findOne(CheckoutLink, {
        id: parsed.linkId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      if (!currentLink) {
        throw new CrudHttpError(404, { error: 'Payment link not found' })
      }
      if (currentLink.status !== 'active') {
        throw new CrudHttpError(422, { error: 'This payment link is not currently accepting payments' })
      }
      const transaction = tx.create(CheckoutTransaction, {
        ...parsed,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        amount: decimalToString(chargedAmount),
        status: 'processing',
      })
      tx.persist(transaction)
      await tx.flush()
      const reserved = await tx.execute<Array<{ active_reservation_count: number }>>(
        `
          UPDATE checkout_links
          SET active_reservation_count = active_reservation_count + 1,
              is_locked = true,
              updated_at = clock_timestamp()
          WHERE id = ?
            AND organization_id = ?
            AND tenant_id = ?
            AND deleted_at IS NULL
            AND status = 'active'
            AND (
              max_completions IS NULL
              OR completion_count + active_reservation_count < max_completions
            )
          RETURNING active_reservation_count
        `,
        [parsed.linkId, scope.organizationId, scope.tenantId],
      )
      if (!reserved[0]) {
        throw new CrudHttpError(422, { error: 'This payment link is no longer available' })
      }
      lockedLinkId = currentLink.id
      lockedLinkSlug = currentLink.slug
      lockedLinkTemplateId = currentLink.templateId ?? null
      lockedLinkGatewayProvider = currentLink.gatewayProviderKey ?? null
      shouldEmitLockedEvent = Number(reserved[0].active_reservation_count) === 1
      return transaction
    })
    if (shouldEmitLockedEvent && lockedLinkId && lockedLinkSlug) {
      await emitCheckoutEvent('checkout.link.locked', {
        id: lockedLinkId,
        slug: lockedLinkSlug,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }).catch(() => undefined)
    }
    await emitCheckoutEvent('checkout.transaction.created', {
      transactionId: transaction.id,
      linkId: transaction.linkId,
      status: transaction.status,
      amount: Number(transaction.amount),
      amountExact: toMoneyString(transaction.amount),
      currency: transaction.currencyCode,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }).catch(() => undefined)
    await emitCheckoutEvent('checkout.transaction.customerDataCaptured', {
      transactionId: transaction.id,
      linkId: transaction.linkId,
      templateId: lockedLinkTemplateId,
      slug: lockedLinkSlug,
      status: transaction.status,
      paymentStatus: transaction.paymentStatus ?? null,
      amount: Number(transaction.amount),
      amountExact: toMoneyString(transaction.amount),
      currency: transaction.currencyCode,
      gatewayProvider: lockedLinkGatewayProvider,
      gatewayTransactionId: transaction.gatewayTransactionId ?? null,
      occurredAt: new Date().toISOString(),
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      customerDataCaptured: true,
    }).catch(() => undefined)
    return { id: transaction.id }
  },
}

const updateTransactionStatusCommand: CommandHandler<Record<string, unknown>, { ok: true }> = {
  id: 'checkout.transaction.updateStatus',
  async execute(rawInput, ctx) {
    const { parsed } = parseCheckoutInput(rawInput, transactionUpdateStatusSchema.parse)
    const scope = resolveTransactionScope(parsed)
    const em = ctx.container.resolve('em') as EntityManager
    let terminalEventPayload: CheckoutTerminalEventPayload | null = null
    let terminalStatus: CheckoutTransaction['status'] = parsed.status
    let emitUsageLimitReached = false
    let usageLimitReachedLinkId: string | null = null
    let usageLimitReachedLinkSlug: string | null = null
    await em.transactional(async (tx) => {
      const transaction = await tx.findOne(CheckoutTransaction, {
        id: parsed.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
      if (!transaction) throw new CrudHttpError(404, { error: 'Transaction not found', code: 'checkout_transaction_not_found' })
      const link = await tx.findOne(CheckoutLink, {
        id: transaction.linkId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      if (!link) throw new CrudHttpError(404, { error: 'Payment link not found' })

      const previousStatus = transaction.status
      const newGatewayTransactionId = parsed.gatewayTransactionId ?? transaction.gatewayTransactionId ?? null
      if (transaction.gatewayTransactionId && transaction.gatewayTransactionId !== newGatewayTransactionId) return
      let nextStatus = parsed.status
      let newPaymentStatus = parsed.paymentStatus ?? transaction.paymentStatus ?? null
      if (newGatewayTransactionId && (nextStatus === 'completed' || isRefundStatus(newPaymentStatus))) {
        const settlement = await readGatewaySettlement(ctx.container, tx, newGatewayTransactionId, transaction, scope, true)
        if (!settlement) return
        if (isRefundStatus(settlement)) {
          newPaymentStatus = settlement
          nextStatus = checkoutStatusAfterRefund(previousStatus, settlement)
        } else if (isRefundStatus(newPaymentStatus) || (settlement !== 'captured' && settlement !== 'authorized')) {
          return
        } else {
          newPaymentStatus = settlement
        }
      }
      if (isRefundStatus(transaction.paymentStatus) && !isRefundStatus(newPaymentStatus)) return
      if (transaction.paymentStatus === 'refunded' && newPaymentStatus === 'partially_refunded') return
      const previousTerminal = isTerminalCheckoutStatus(previousStatus)
      const nextTerminal = isTerminalCheckoutStatus(nextStatus)

      // State-machine guard: reject any transition not permitted by the
      // VALID_CHECKOUT_TRANSITIONS map (e.g. completed → processing).
      // This runs inside the DB transaction so the check and the write share
      // the same serialisable snapshot.
      assertValidCheckoutStatusTransition(previousStatus, nextStatus)

      // Atomic compare-and-swap: the WHERE clause pins the current status so
      // a concurrent writer that already advanced the status to a terminal
      // state will cause this update to match 0 rows — eliminating the TOCTOU
      // window between the findOne above and this write.
      const affected = await tx.nativeUpdate(
        CheckoutTransaction,
        {
          id: parsed.id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          status: previousStatus,
          paymentStatus: transaction.paymentStatus ?? null,
          gatewayTransactionId: transaction.gatewayTransactionId ?? null,
        },
        {
          status: nextStatus,
          paymentStatus: newPaymentStatus,
          gatewayTransactionId: newGatewayTransactionId,
          updatedAt: new Date(),
        },
      )

      if (affected === 0) {
        // A concurrent writer already advanced the status. Force a DB round-trip
        // (refresh: true bypasses the MikroORM identity map) so the reported
        // currentStatus reflects the winning writer's value, not the stale snapshot.
        const actualTx = await tx.findOne(
          CheckoutTransaction,
          { id: parsed.id, organizationId: scope.organizationId, tenantId: scope.tenantId },
          { fields: ['status'], refresh: true },
        )
        throw new CrudHttpError(409, {
          error: `[internal] Transaction status was already updated by a concurrent process (expected "${previousStatus}", actual "${actualTx?.status ?? 'unknown'}")`,
          code: 'concurrent_status_update',
          expectedStatus: previousStatus,
          currentStatus: actualTx?.status ?? 'unknown',
          requestedStatus: nextStatus,
        })
      }

      // Sync the entity state in the unit of work by refreshing it.
      // This loads the updated values (status, paymentStatus, gatewayTransactionId)
      // from the DB and marks the entity as clean, avoiding a redundant second write
      // during the subsequent tx.flush().
      await tx.refresh(transaction)

      // Only apply terminal link state and emit the terminal event when the
      // status actually changes — prevents double-notification on idempotent
      // redeliveries (e.g. authorized → captured, both mapping to 'completed').
      if (!previousTerminal && nextTerminal) {
        const released = await tx.execute<Array<{ completion_count: number; max_completions: number | null }>>(
          `
            UPDATE checkout_links
            SET active_reservation_count = GREATEST(active_reservation_count - 1, 0),
                completion_count = completion_count + ?,
                is_locked = GREATEST(active_reservation_count - 1, 0) > 0,
                updated_at = clock_timestamp()
            WHERE id = ?
              AND organization_id = ?
              AND tenant_id = ?
              AND deleted_at IS NULL
            RETURNING completion_count, max_completions
          `,
          [nextStatus === 'completed' ? 1 : 0, link.id, scope.organizationId, scope.tenantId],
        )
        if (!released[0]) {
          const { translate } = await resolveTranslations()
          throw new CrudHttpError(404, {
            error: translate('checkout.errors.links.notFound', 'Payment link not found'),
          })
        }
        const maxCompletions = released[0].max_completions
        if (
          nextStatus === 'completed'
          && maxCompletions != null
          && Number(released[0].completion_count) === Number(maxCompletions)
        ) {
          emitUsageLimitReached = true
          usageLimitReachedLinkId = link.id
          usageLimitReachedLinkSlug = link.slug
        }
      }
      if (nextTerminal && previousStatus !== nextStatus) {
        terminalStatus = nextStatus
        terminalEventPayload = {
          transactionId: transaction.id,
          linkId: transaction.linkId,
          templateId: link.templateId ?? null,
          slug: link.slug,
          status: transaction.status,
          paymentStatus: transaction.paymentStatus ?? null,
          amount: Number(transaction.amount),
          amountExact: toMoneyString(transaction.amount),
          currency: transaction.currencyCode,
          gatewayProvider: link.gatewayProviderKey ?? null,
          gatewayTransactionId: transaction.gatewayTransactionId ?? null,
          occurredAt: new Date().toISOString(),
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        }
      }
    })
    if (terminalEventPayload !== null) {
      if (terminalStatus === 'completed') {
        await emitCheckoutEvent('checkout.transaction.completed', terminalEventPayload).catch(() => undefined)
      } else if (terminalStatus === 'failed') {
        await emitCheckoutEvent('checkout.transaction.failed', terminalEventPayload).catch(() => undefined)
<<<<<<< HEAD
      } else if (parsed.status === 'cancelled') {
        await emitCheckoutEvent('checkout.transaction.cancelled', terminalEventPayload).catch(() => undefined)
      } else if (parsed.status === 'expired') {
        await emitCheckoutEvent('checkout.transaction.expired', terminalEventPayload).catch(() => undefined)
=======
      } else if (terminalStatus === 'cancelled') {
        await emitCheckoutEvent('checkout.transaction.cancelled', terminalEventPayload, organizationEventScope(scope)).catch(() => undefined)
      } else if (terminalStatus === 'expired') {
        await emitCheckoutEvent('checkout.transaction.expired', terminalEventPayload, organizationEventScope(scope)).catch(() => undefined)
>>>>>>> a1aec6dbbb (fix(finance): preserve posted amounts, payment settlement and warehouse reservations (#14395) (#14396))
      }
    }
    if (emitUsageLimitReached && usageLimitReachedLinkId && usageLimitReachedLinkSlug) {
      await emitCheckoutEvent('checkout.link.usageLimitReached', {
        id: usageLimitReachedLinkId,
        slug: usageLimitReachedLinkSlug,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }).catch(() => undefined)
    }
    return { ok: true }
  },
}

registerCommand(createTransactionCommand)
registerCommand(updateTransactionStatusCommand)

export function mapGatewayStatusForCommand(status: string | null | undefined) {
  return mapGatewayStatusToCheckoutStatus(status)
}
