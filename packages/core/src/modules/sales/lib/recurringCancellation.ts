import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SalesInvoice, SalesOrder, SalesOrderRecurrence, SalesRecurringPeriod, SalesSettings } from '../data/entities'
import { compareIsoDates, localToday, type RecurrenceSchedule, type SalesRecurringCancelSettlement } from './recurrence'
import { recurringError } from './recurringOrderGuard'
import { planCancellation, type CancellationPlan, type LedgerPeriodState } from './recurringSettlement'
import { buildRecurringDocumentInput } from './recurringDocuments'

type Scope = { tenantId: string; organizationId: string }
type Resolver = { resolve: <T = unknown>(name: string) => T }

export type CancellationState = {
  recurrence: SalesOrderRecurrence
  schedule: RecurrenceSchedule
  ledger: LedgerPeriodState[]
}

function refId(ref: unknown): string | null {
  if (typeof ref === 'string') return ref.length ? ref : null
  if (ref && typeof ref === 'object' && typeof (ref as { id?: unknown }).id === 'string') return (ref as { id: string }).id
  return null
}

export function scheduleOfRecurrence(recurrence: SalesOrderRecurrence): RecurrenceSchedule {
  return {
    frequency: recurrence.frequency,
    startsOn: recurrence.startsOn,
    anchorDay: recurrence.anchorDay ?? null,
    periodCount: recurrence.periodCount ?? null,
  }
}

async function recurrenceNotFound(): Promise<Error> {
  const { translate } = await resolveTranslations()
  return notFound(translate('sales.recurring.errors.notFound', 'This order has no recurring schedule.'))
}

/**
 * Loads the order's live recurrence and its ledger. With `lock`, MUST run inside a transaction
 * that already holds the order row lock: it locks the recurrence row next (the shared lock order).
 */
export async function loadCancellationState(
  em: EntityManager,
  scope: Scope,
  orderId: string,
  options: { lock?: boolean } = {},
): Promise<CancellationState> {
  const recurrence = await findOneWithDecryption(
    em,
    SalesOrderRecurrence,
    { orderId, ...scope, deletedAt: null },
    options.lock ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {},
    scope,
  )
  if (!recurrence) throw await recurrenceNotFound()
  const periods = await findWithDecryption(
    em,
    SalesRecurringPeriod,
    { order: orderId, ...scope },
    { orderBy: { periodIndex: 'asc' }, ...(options.lock ? { refresh: true } : {}) },
    scope,
  )
  return {
    recurrence,
    schedule: scheduleOfRecurrence(recurrence),
    ledger: periods.map((period) => ({
      periodIndex: period.periodIndex,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      invoiceId: refId(period.invoice),
      billedFactor: String(period.billedFactor ?? '1'),
      creditMemoId: refId(period.creditMemo),
    })),
  }
}

export async function resolveDefaultCancelSettlement(em: EntityManager, scope: Scope): Promise<SalesRecurringCancelSettlement> {
  const settings = await findOneWithDecryption(em, SalesSettings, { ...scope }, { fields: ['id', 'recurringCancelSettlement'] }, scope)
  return settings?.recurringCancelSettlement ?? 'keep'
}

/** Refuses a cancellation the recurrence cannot take (R4): finished, already cancelled, or a later pending cutoff. */
export async function assertCancellable(recurrence: SalesOrderRecurrence, effectiveOn: string): Promise<void> {
  if (recurrence.status === 'cancelled') throw await recurringError('recurring_order_already_cancelled')
  if (recurrence.status === 'completed') throw await recurringError('recurring_order_finished')
  if (recurrence.status === 'cancelling' && recurrence.cancelEffectiveOn && compareIsoDates(effectiveOn, recurrence.cancelEffectiveOn) >= 0) {
    throw await recurringError('recurring_order_cancel_later')
  }
}

export function planForState(
  state: CancellationState,
  effectiveOn: string,
  settlement: SalesRecurringCancelSettlement,
): CancellationPlan {
  return planCancellation({
    schedule: state.schedule,
    nextPeriodIndex: state.recurrence.nextPeriodIndex,
    ledger: state.ledger,
    effectiveOn,
    settlement,
  })
}

export type CancellationPreview = Omit<CancellationPlan, 'credits'> & {
  creditMemos: Array<{
    invoiceId: string
    invoiceNumber: string | null
    periodIndex: number
    factor: string
    total: { amount: string; currencyCode: string }
  }>
  scheduleVersion: number
}

/**
 * What a cancellation would do, computed with the same planner and document builder the cancel
 * command uses, without locking or writing anything (H6: the dialog never computes amounts).
 */
export async function previewRecurringCancellation(params: {
  em: EntityManager
  container: Resolver
  scope: Scope
  orderId: string
  effectiveOn?: string
  settlement?: SalesRecurringCancelSettlement
}): Promise<CancellationPreview> {
  const { em, container, scope, orderId } = params
  const order = await findOneWithDecryption(em, SalesOrder, { id: orderId, ...scope, deletedAt: null }, {}, scope)
  if (!order) throw await recurrenceNotFound()
  const state = await loadCancellationState(em, scope, orderId)
  const effectiveOn = params.effectiveOn ?? localToday()
  await assertCancellable(state.recurrence, effectiveOn)
  const settlement = params.settlement ?? (await resolveDefaultCancelSettlement(em, scope))
  const plan = planForState(state, effectiveOn, settlement)
  const invoiceIds = plan.credits.map((credit) => credit.invoiceId)
  const invoices = invoiceIds.length
    ? await findWithDecryption(em, SalesInvoice, { id: { $in: invoiceIds }, ...scope }, { fields: ['id', 'invoiceNumber'] }, scope)
    : []
  const numbers = new Map(invoices.map((invoice) => [invoice.id, invoice.invoiceNumber]))
  const creditMemos: CancellationPreview['creditMemos'] = []
  for (const credit of plan.credits) {
    const document = await buildRecurringDocumentInput({ em, container, order, factor: credit.factor, documentKind: 'credit_memo' })
    creditMemos.push({
      invoiceId: credit.invoiceId,
      invoiceNumber: numbers.get(credit.invoiceId) ?? null,
      periodIndex: credit.periodIndex,
      factor: credit.factor,
      total: { amount: document.grandTotalGrossAmount, currencyCode: document.currencyCode },
    })
  }
  const { credits: _credits, ...rest } = plan
  return { ...rest, creditMemos, scheduleVersion: state.recurrence.scheduleVersion }
}
