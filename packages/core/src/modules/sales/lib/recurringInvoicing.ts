import { randomUUID } from 'crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithContainerWritePin } from '@open-mercato/shared/lib/encryption/writeKeyPin'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { SalesOrder, SalesOrderRecurrence, SalesRecurringPeriod } from '../data/entities'
import { emitSalesEvent } from '../events'
import { lockSalesDocumentRow } from '../commands/shared'
import { recomputeOrderPaymentTotals } from '../commands/payments'
import {
  addDays,
  anniversary,
  compareIsoDates,
  localToday,
  periodBounds,
  type RecurrenceSchedule,
  type SalesRecurringCancelSettlement,
} from './recurrence'
import { buildRecurringDocumentInput } from './recurringDocuments'
import { settlementFor, type PeriodSettlement } from './recurringSettlement'

const logger = createLogger('sales').child({ component: 'recurring-invoicing' })

export const RECURRING_INVOICING_QUEUE = 'sales-recurring-invoicing'
export const RECURRING_INVOICING_WORKER_ID = 'sales:recurring-invoicing'
export const RECURRING_INVOICING_DEFAULT_LIMIT = 500
const UNFINISHED_STATUSES = ['scheduled', 'active', 'cancelling'] as const

export type RecurringContainer = Pick<AwilixContainer, 'resolve' | 'createScope'>

type Scope = { tenantId: string; organizationId: string }

/** Runs `callback` with a container bound to `scope`'s tenant (the database runtime's tenant context). */
export type RecurringTenantRunner = <T>(scope: Scope, callback: (container: RecurringContainer) => Promise<T>) => Promise<T>

export type RecurringInvoicingResult = {
  issued: number
  skipped: number
  completed: number
  cancelled: number
  reemitted: number
  failed: number
  limitReached: boolean
}

type DueRecurrence = { id: string; orderId: string; tenantId: string; organizationId: string }

type PeriodOutcome =
  | { kind: 'idle' }
  | { kind: 'issued'; ledgerId: string; invoiceId: string; periodIndex: number; periodStart: string; periodEnd: string; cancelled: CancelledEvent | null }
  | { kind: 'skipped'; cancelled: CancelledEvent | null }
  | { kind: 'completed' }
  | { kind: 'cancelled'; cancelled: CancelledEvent }

type CancelledEvent = { effectiveOn: string; settlement: SalesRecurringCancelSettlement; creditMemoIds: string[] }

type RecurringPeriodsDatabase = {
  sales_recurring_periods: {
    id: string
    organization_id: string
    tenant_id: string
    order_id: string
    period_index: number
    period_start: string
    period_end: string
    invoice_id: string | null
    billed_factor: string
    created_at: Date
    updated_at: Date
  }
}

function scheduleOf(recurrence: SalesOrderRecurrence): RecurrenceSchedule {
  return {
    frequency: recurrence.frequency,
    startsOn: recurrence.startsOn,
    anchorDay: recurrence.anchorDay ?? null,
    periodCount: recurrence.periodCount ?? null,
  }
}

function isWithinTerm(schedule: RecurrenceSchedule, index: number): boolean {
  return schedule.periodCount === null || schedule.periodCount === undefined || index < schedule.periodCount
}

/** First day after the last period, or the next anniversary for an open or unfinished schedule. */
function nextInvoiceDate(recurrence: SalesOrderRecurrence, schedule: RecurrenceSchedule, nextIndex: number): string {
  if (isWithinTerm(schedule, nextIndex)) return anniversary(schedule, nextIndex)
  return addDays(recurrence.endsOn ?? addDays(anniversary(schedule, nextIndex), -1), 1)
}

function cancelledEventOf(recurrence: SalesOrderRecurrence): CancelledEvent {
  return {
    effectiveOn: recurrence.cancelEffectiveOn ?? localToday(),
    settlement: recurrence.cancelSettlement ?? 'keep',
    creditMemoIds: recurrence.cancelResult?.creditMemoIds ?? [],
  }
}

/** Whether billing stops after `nextIndex`: the cutoff of a pending cancellation is reached. */
function reachesCutoff(recurrence: SalesOrderRecurrence, schedule: RecurrenceSchedule, nextIndex: number): boolean {
  if (!recurrence.cancelEffectiveOn) return false
  if (!isWithinTerm(schedule, nextIndex)) return true
  return compareIsoDates(anniversary(schedule, nextIndex), recurrence.cancelEffectiveOn) >= 0
}

export function buildSystemCommandContext(container: RecurringContainer, scope: Scope): CommandRuntimeContext {
  return {
    container: container as CommandRuntimeContext['container'],
    auth: null,
    systemActor: true,
    tenantId: scope.tenantId,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
}

async function insertLedgerRow(
  em: EntityManager,
  row: Omit<RecurringPeriodsDatabase['sales_recurring_periods'], 'id' | 'created_at' | 'updated_at'>,
): Promise<string | null> {
  const now = new Date()
  const inserted = await em
    .getKysely<RecurringPeriodsDatabase>()
    .insertInto('sales_recurring_periods')
    .values({ id: randomUUID(), ...row, created_at: now, updated_at: now })
    .onConflict((conflict) => conflict.columns(['order_id', 'period_index']).doNothing())
    .returning('id')
    .executeTakeFirst()
  return inserted?.id ?? null
}

/**
 * Issues the next due period of one recurrence in a single transaction (R2): order row lock,
 * then the recurrence lock, re-reading the cutoff; the ledger row and `sales.invoices.create`
 * (ambient mode, on this transaction) commit together. Returns what happened so the caller can
 * emit events after the commit.
 */
async function processDuePeriod(container: RecurringContainer, due: DueRecurrence, today: string): Promise<PeriodOutcome> {
  const scope = { tenantId: due.tenantId, organizationId: due.organizationId }
  const em = (container.resolve('em') as EntityManager).fork()
  const commandBus = container.resolve('commandBus') as CommandBus
  let outcome: PeriodOutcome = { kind: 'idle' }
  await runWithContainerWritePin(container, due.tenantId, () =>
    withAtomicFlush(
      em,
      [
        async () => {
          if (!(await lockSalesDocumentRow(em, 'sales_orders', due.orderId, scope))) return
          const recurrence = await findOneWithDecryption(
            em,
            SalesOrderRecurrence,
            { id: due.id, ...scope },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          )
          if (!recurrence || recurrence.deletedAt) return
          if (!UNFINISHED_STATUSES.includes(recurrence.status as (typeof UNFINISHED_STATUSES)[number])) return
          if (compareIsoDates(recurrence.nextInvoiceOn, today) > 0) return
          const schedule = scheduleOf(recurrence)
          const index = recurrence.nextPeriodIndex
          if (!isWithinTerm(schedule, index)) {
            if (recurrence.cancelEffectiveOn) {
              recurrence.status = 'cancelled'
              outcome = { kind: 'cancelled', cancelled: cancelledEventOf(recurrence) }
            } else {
              recurrence.status = 'completed'
              outcome = { kind: 'completed' }
            }
            return
          }
          const bounds = periodBounds(schedule, index)
          const decision: PeriodSettlement = recurrence.cancelEffectiveOn
            ? settlementFor(bounds, recurrence.cancelEffectiveOn, recurrence.cancelSettlement ?? 'keep', null)
            : { kind: 'issue', factor: '1' }
          if (decision.kind === 'cut' || decision.kind === 'none' || decision.kind === 'credit') {
            recurrence.status = 'cancelled'
            outcome = { kind: 'cancelled', cancelled: cancelledEventOf(recurrence) }
            return
          }
          const ledgerId = await insertLedgerRow(em, {
            organization_id: due.organizationId,
            tenant_id: due.tenantId,
            order_id: due.orderId,
            period_index: index,
            period_start: bounds.start,
            period_end: bounds.end,
            invoice_id: null,
            billed_factor: decision.kind === 'skip' ? '0' : decision.factor,
          })
          const nextIndex = index + 1
          const advance = () => {
            recurrence.nextPeriodIndex = nextIndex
            recurrence.nextInvoiceOn = nextInvoiceDate(recurrence, schedule, nextIndex)
            if (recurrence.status === 'scheduled') recurrence.status = 'active'
            if (reachesCutoff(recurrence, schedule, nextIndex)) {
              recurrence.status = 'cancelled'
              return cancelledEventOf(recurrence)
            }
            return null
          }
          if (!ledgerId || decision.kind === 'skip') {
            outcome = { kind: 'skipped', cancelled: advance() }
            return
          }
          const order = await findOneWithDecryption(em, SalesOrder, { id: due.orderId, ...scope, deletedAt: null }, { refresh: true }, scope)
          if (!order) throw new Error('[internal] Locked recurring order disappeared')
          const document = await buildRecurringDocumentInput({ em, container, order, factor: decision.factor, documentKind: 'invoice' })
          const transactionLifetime = getTransactionLifetime(em)
          if (!transactionLifetime) throw new Error('[internal] Recurring invoicing requires its transaction lifetime')
          const { result } = await commandBus.execute<Record<string, unknown>, { invoiceId: string }>('sales.invoices.create', {
            input: {
              ...scope,
              orderId: order.id,
              issueDate: today,
              currencyCode: document.currencyCode,
              lines: document.lines,
              subtotalNetAmount: document.subtotalNetAmount,
              subtotalGrossAmount: document.subtotalGrossAmount,
              discountTotalAmount: document.discountTotalAmount,
              taxTotalAmount: document.taxTotalAmount,
              grandTotalNetAmount: document.grandTotalNetAmount,
              grandTotalGrossAmount: document.grandTotalGrossAmount,
              paidTotalAmount: '0',
              outstandingAmount: document.grandTotalGrossAmount,
              metadata: { recurringPeriod: { index, start: bounds.start, end: bounds.end, billedFactor: decision.factor } },
            },
            ctx: { ...buildSystemCommandContext(container, scope), transactionalEm: em, transactionLifetime },
          })
          await em
            .getKysely<RecurringPeriodsDatabase>()
            .updateTable('sales_recurring_periods')
            .set({ invoice_id: result.invoiceId, updated_at: new Date() })
            .where('id', '=', ledgerId)
            .execute()
          await recomputeOrderPaymentTotals(em, order)
          outcome = {
            kind: 'issued',
            ledgerId,
            invoiceId: result.invoiceId,
            periodIndex: index,
            periodStart: bounds.start,
            periodEnd: bounds.end,
            cancelled: advance(),
          }
        },
      ],
      { transaction: true, label: 'sales.recurring_invoicing.period' },
    ),
  )
  return outcome
}

async function emitOrThrow(
  eventId: 'sales.recurring_order.invoice_issued' | 'sales.recurring_order.cancelled' | 'sales.recurring_order.completed',
  payload: Record<string, unknown>,
  scope: Scope,
): Promise<void> {
  await emitSalesEvent(eventId, { ...payload, ...scope }, { persistent: true, ...scope })
}

async function emitSafely(
  eventId: 'sales.recurring_order.cancelled' | 'sales.recurring_order.completed',
  payload: Record<string, unknown>,
  scope: Scope,
): Promise<void> {
  try {
    await emitOrThrow(eventId, payload, scope)
  } catch (err) {
    logger.warn('Recurring order event emit failed', { eventId, err })
    reportTelemetryError(err, { module: 'sales', code: 'sales.recurring_event_emit_failed', attributes: { eventId } })
  }
}

/** Enqueue then stamp: the stamp is written only after the persistent event was accepted. */
async function emitInvoiceIssued(
  container: RecurringContainer,
  row: { ledgerId: string; orderId: string; invoiceId: string; periodIndex: number; periodStart: string; periodEnd: string },
  scope: Scope,
): Promise<boolean> {
  try {
    await emitOrThrow(
      'sales.recurring_order.invoice_issued',
      {
        orderId: row.orderId,
        invoiceId: row.invoiceId,
        periodIndex: row.periodIndex,
        periodStart: row.periodStart,
        periodEnd: row.periodEnd,
      },
      scope,
    )
  } catch (err) {
    logger.warn('Recurring invoice event emit failed; it is re-emitted on the next run', { orderId: row.orderId, err })
    reportTelemetryError(err, { module: 'sales', code: 'sales.recurring_invoice_event_emit_failed' })
    return false
  }
  const em = (container.resolve('em') as EntityManager).fork()
  await em.nativeUpdate(
    SalesRecurringPeriod,
    { id: row.ledgerId, ...scope, eventsEmittedAt: null },
    { eventsEmittedAt: new Date() },
  )
  return true
}

async function emitOutcome(container: RecurringContainer, due: DueRecurrence, outcome: PeriodOutcome): Promise<void> {
  const scope = { tenantId: due.tenantId, organizationId: due.organizationId }
  if (outcome.kind === 'issued') {
    await emitInvoiceIssued(container, { ...outcome, orderId: due.orderId }, scope)
  }
  if (outcome.kind === 'completed') {
    await emitSafely('sales.recurring_order.completed', { orderId: due.orderId }, scope)
  }
  const cancelled = outcome.kind === 'cancelled' ? outcome.cancelled : outcome.kind === 'issued' || outcome.kind === 'skipped' ? outcome.cancelled : null
  if (cancelled) {
    await emitSafely('sales.recurring_order.cancelled', { orderId: due.orderId, ...cancelled, final: true }, scope)
  }
}

async function reemitPendingInvoiceEvents(
  container: RecurringContainer,
  runTenant: RecurringTenantRunner,
  filter: { organizationId?: string; tenantId?: string; orderId?: string },
  limit: number,
): Promise<number> {
  const em = (container.resolve('em') as EntityManager).fork()
  const pending = await findWithDecryption(
    em,
    SalesRecurringPeriod,
    {
      invoice: { $ne: null },
      eventsEmittedAt: null,
      ...(filter.organizationId ? { organizationId: filter.organizationId } : {}),
      ...(filter.tenantId ? { tenantId: filter.tenantId } : {}),
      ...(filter.orderId ? { order: filter.orderId } : {}),
    },
    { orderBy: { createdAt: 'asc' }, limit, fields: ['id', 'order', 'invoice', 'periodIndex', 'periodStart', 'periodEnd', 'tenantId', 'organizationId'] },
  )
  let reemitted = 0
  for (const row of pending) {
    const scope = { tenantId: row.tenantId, organizationId: row.organizationId }
    const orderId = row.order?.id
    const invoiceId = row.invoice?.id
    if (!orderId || !invoiceId) continue
    const emitted = await runTenant(scope, (tenantContainer) =>
      emitInvoiceIssued(
        tenantContainer,
        { ledgerId: row.id, orderId, invoiceId, periodIndex: row.periodIndex, periodStart: row.periodStart, periodEnd: row.periodEnd },
        scope,
      ),
    )
    if (emitted) reemitted += 1
  }
  return reemitted
}

const runInSameContainer = (container: RecurringContainer): RecurringTenantRunner =>
  async (_scope, callback) => callback(container)

/**
 * Issues every due period across organizations, oldest first (R2), up to `limit` periods.
 * The scan runs on `container` (the maintenance context); each recurrence runs in its own
 * tenant context through `runTenant`. Missed runs catch up: each invoice is issued today and
 * carries the period it covers. Ledger rows whose `invoice_issued` was not emitted are re-emitted.
 */
export async function runRecurringInvoicing(params: {
  container: RecurringContainer
  runTenant?: RecurringTenantRunner
  organizationId?: string
  tenantId?: string
  orderId?: string
  limit?: number
  today?: string
}): Promise<RecurringInvoicingResult> {
  const today = params.today ?? localToday()
  const limit = Math.max(1, params.limit ?? RECURRING_INVOICING_DEFAULT_LIMIT)
  const runTenant = params.runTenant ?? runInSameContainer(params.container)
  const filter = { organizationId: params.organizationId, tenantId: params.tenantId, orderId: params.orderId }
  const result: RecurringInvoicingResult = { issued: 0, skipped: 0, completed: 0, cancelled: 0, reemitted: 0, failed: 0, limitReached: false }
  result.reemitted = await reemitPendingInvoiceEvents(params.container, runTenant, filter, limit)

  const em = (params.container.resolve('em') as EntityManager).fork()
  const due = await findWithDecryption(
    em,
    SalesOrderRecurrence,
    {
      deletedAt: null,
      status: { $in: [...UNFINISHED_STATUSES] },
      nextInvoiceOn: { $lte: today },
      ...(filter.organizationId ? { organizationId: filter.organizationId } : {}),
      ...(filter.tenantId ? { tenantId: filter.tenantId } : {}),
      ...(filter.orderId ? { orderId: filter.orderId } : {}),
    },
    { orderBy: { nextInvoiceOn: 'asc', id: 'asc' }, limit: limit + 1, fields: ['id', 'orderId', 'tenantId', 'organizationId'] },
  )
  let budget = limit
  for (const recurrence of due.slice(0, limit)) {
    if (budget <= 0) break
    const entry: DueRecurrence = {
      id: recurrence.id,
      orderId: recurrence.orderId,
      tenantId: recurrence.tenantId,
      organizationId: recurrence.organizationId,
    }
    try {
      budget = await runTenant(entry, async (tenantContainer) => {
        let remaining = budget
        while (remaining > 0) {
          const outcome = await processDuePeriod(tenantContainer, entry, today)
          if (outcome.kind === 'idle') break
          await emitOutcome(tenantContainer, entry, outcome)
          if (outcome.kind === 'issued') {
            result.issued += 1
            remaining -= 1
          } else if (outcome.kind === 'skipped') {
            result.skipped += 1
            remaining -= 1
          } else if (outcome.kind === 'completed') {
            result.completed += 1
          } else {
            result.cancelled += 1
          }
          if (outcome.kind === 'completed' || outcome.kind === 'cancelled') break
          if ((outcome.kind === 'issued' || outcome.kind === 'skipped') && outcome.cancelled) {
            result.cancelled += 1
            break
          }
        }
        return remaining
      })
    } catch (err) {
      result.failed += 1
      logger.error('Recurring invoicing failed for an order', { orderId: entry.orderId, err })
      reportTelemetryError(err, { module: 'sales', code: 'sales.recurring_invoicing_failed', attributes: { orderId: entry.orderId } })
    }
  }
  result.limitReached = budget <= 0 || due.length > limit
  return result
}
