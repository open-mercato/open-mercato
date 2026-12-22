import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandBus, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithContainerWritePin } from '@open-mercato/shared/lib/encryption/writeKeyPin'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { SalesOrder } from '../data/entities'
import { recurringOrderCancelSchema, type RecurringOrderCancelInput } from '../data/validators'
import { emitSalesEvent } from '../events'
import { localToday, type SalesOrderRecurrenceStatus, type SalesRecurringCancelSettlement } from '../lib/recurrence'
import {
  assertCancellable,
  loadCancellationState,
  planForState,
  resolveDefaultCancelSettlement,
} from '../lib/recurringCancellation'
import { buildRecurringDocumentInput } from '../lib/recurringDocuments'
import { recurringError } from '../lib/recurringOrderGuard'
import { ensureOrganizationScope, ensureTenantScope, lockSalesDocumentRow } from './shared'

const logger = createLogger('sales').child({ component: 'recurring-cancel' })

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type RecurringOrderCancelResult = {
  orderId: string
  status: SalesOrderRecurrenceStatus
  cancelEffectiveOn: string
  settlement: SalesRecurringCancelSettlement
  creditMemoIds: string[]
  scheduleVersion: number
  replayed: boolean
}

type RecurringPeriodsCreditDatabase = {
  sales_recurring_periods: {
    id: string
    order_id: string
    period_index: number
    tenant_id: string
    organization_id: string
    credit_memo_id: string | null
    credited_factor: string | null
    updated_at: Date
  }
}

/**
 * `sales.orders.recurrence.cancel` (R4, R14). Locks the order row, then the recurrence, checks
 * the idempotency key and the schedule version against the locked row, plans the cancellation
 * and creates the settlement credit memos with `sales.credit_memos.create` on this transaction
 * (ambient mode). Not undoable: corrections go through credit memos or a new recurring order.
 */
const cancelRecurringOrderCommand: CommandHandler<RecurringOrderCancelInput, RecurringOrderCancelResult> = {
  id: 'sales.orders.recurrence.cancel',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = recurringOrderCancelSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const effectiveOn = input.effectiveOn ?? localToday()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    let result!: RecurringOrderCancelResult
    await runWithContainerWritePin(ctx.container, input.tenantId, () =>
      withAtomicFlush(
        em,
        [
          async () => {
            const { translate } = await resolveTranslations()
            if (!(await lockSalesDocumentRow(em, 'sales_orders', input.orderId, scope))) {
              throw notFound(translate('sales.documents.detail.notFound', 'Document not found.'))
            }
            const state = await loadCancellationState(em, scope, input.orderId, { lock: true })
            const { recurrence } = state
            if (recurrence.cancelIdempotencyKey && recurrence.cancelIdempotencyKey === input.idempotencyKey) {
              result = {
                orderId: input.orderId,
                status: recurrence.status,
                cancelEffectiveOn: recurrence.cancelEffectiveOn ?? effectiveOn,
                settlement: recurrence.cancelSettlement ?? 'keep',
                creditMemoIds: recurrence.cancelResult?.creditMemoIds ?? [],
                scheduleVersion: recurrence.scheduleVersion,
                replayed: true,
              }
              return
            }
            if (recurrence.scheduleVersion !== input.scheduleVersion) throw await recurringError('recurring_order_stale')
            await assertCancellable(recurrence, effectiveOn)
            const settlement = input.settlement ?? (await resolveDefaultCancelSettlement(em, scope))
            const plan = planForState(state, effectiveOn, settlement)
            const creditMemoIds = [...(recurrence.cancelResult?.creditMemoIds ?? [])]
            if (plan.credits.length) {
              const order = await findOneWithDecryption(em, SalesOrder, { id: input.orderId, ...scope, deletedAt: null }, { refresh: true }, scope)
              if (!order) throw notFound(translate('sales.documents.detail.notFound', 'Document not found.'))
              const transactionLifetime = getTransactionLifetime(em)
              if (!transactionLifetime) throw new Error('[internal] Recurring cancellation requires its transaction lifetime')
              const reason = translate('sales.recurring.cancel.creditReason', 'Recurring order cancelled from {{date}}', { date: effectiveOn })
              for (const credit of plan.credits) {
                const document = await buildRecurringDocumentInput({
                  em,
                  container: ctx.container,
                  order,
                  factor: credit.factor,
                  documentKind: 'credit_memo',
                })
                const created = await commandBus.execute<Record<string, unknown>, { creditMemoId: string }>('sales.credit_memos.create', {
                  input: {
                    ...scope,
                    orderId: order.id,
                    invoiceId: credit.invoiceId,
                    reason,
                    issueDate: localToday(),
                    currencyCode: document.currencyCode,
                    lines: document.lines,
                    subtotalNetAmount: document.subtotalNetAmount,
                    subtotalGrossAmount: document.subtotalGrossAmount,
                    taxTotalAmount: document.taxTotalAmount,
                    grandTotalNetAmount: document.grandTotalNetAmount,
                    grandTotalGrossAmount: document.grandTotalGrossAmount,
                    metadata: {
                      recurringPeriod: { index: credit.periodIndex },
                      recurringCancellation: { effectiveOn, settlement, factor: credit.factor },
                    },
                  },
                  ctx: { ...ctx, transactionalEm: em, transactionLifetime },
                })
                await em
                  .getKysely<RecurringPeriodsCreditDatabase>()
                  .updateTable('sales_recurring_periods')
                  .set({ credit_memo_id: created.result.creditMemoId, credited_factor: credit.factor, updated_at: new Date() })
                  .where('order_id', '=', order.id)
                  .where('period_index', '=', credit.periodIndex)
                  .where('tenant_id', '=', scope.tenantId)
                  .where('organization_id', '=', scope.organizationId)
                  .execute()
                creditMemoIds.push(created.result.creditMemoId)
              }
            }
            const userId = ctx.auth?.sub && UUID_PATTERN.test(ctx.auth.sub) ? ctx.auth.sub : null
            recurrence.cancelRequestedAt = new Date()
            recurrence.cancelEffectiveOn = effectiveOn
            recurrence.cancelSettlement = settlement
            recurrence.cancelledByUserId = userId
            recurrence.cancelIdempotencyKey = input.idempotencyKey
            recurrence.cancelResult = { creditMemoIds }
            recurrence.status = plan.resultingStatus
            recurrence.scheduleVersion = recurrence.scheduleVersion + 1
            result = {
              orderId: input.orderId,
              status: plan.resultingStatus,
              cancelEffectiveOn: effectiveOn,
              settlement,
              creditMemoIds,
              scheduleVersion: recurrence.scheduleVersion,
              replayed: false,
            }
          },
        ],
        { transaction: true, label: 'sales.orders.recurrence.cancel' },
      ),
    )
    if (!result.replayed) {
      try {
        await emitSalesEvent(
          'sales.recurring_order.cancelled',
          {
            orderId: result.orderId,
            effectiveOn: result.cancelEffectiveOn,
            settlement: result.settlement,
            creditMemoIds: result.creditMemoIds,
            final: result.status === 'cancelled',
            ...scope,
          },
          { persistent: true, ...scope },
        )
      } catch (err) {
        logger.warn('Recurring order cancelled event emit failed', { orderId: result.orderId, err })
        reportTelemetryError(err, { module: 'sales', code: 'sales.recurring_event_emit_failed' })
      }
      await invalidateCrudCache(ctx.container, 'sales.order', { id: result.orderId, ...scope }, ctx.auth?.tenantId ?? null, 'updated')
    }
    return result
  },
  buildLog: async ({ input, result }) => {
    if (result.replayed) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('sales.audit.recurring.cancel', 'Cancel recurring order'),
      resourceKind: 'sales.order',
      resourceId: result.orderId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      snapshotAfter: {
        status: result.status,
        cancelEffectiveOn: result.cancelEffectiveOn,
        settlement: result.settlement,
        creditMemoIds: result.creditMemoIds,
        scheduleVersion: result.scheduleVersion,
      },
    }
  },
}

registerCommand(cancelRecurringOrderCommand)
