import { decimalToString, maxDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import {
  anniversary,
  compareIsoDates,
  daysBetween,
  periodBounds,
  prorationFactor,
  type PeriodBounds,
  type RecurrenceSchedule,
  type SalesRecurringCancelSettlement,
} from './recurrence'

/**
 * What a cancellation does to one period (R4). `effectiveOn` is the first day no longer served.
 * - an issued period starting on or after it is credited in full (`credit`, its billed factor);
 * - an issued final period (starts before it, ends on or after it) is credited by the settlement:
 *   `prorate` the unused share, `credit_full` everything billed, `keep` nothing;
 * - a final period not yet issued is issued prorated (`issue` with the used share), skipped
 *   (`skip`: ledger row, no invoice) or issued in full;
 * - a period not yet issued that starts on or after it is never billed (`cut`).
 * Factors are shares of a whole period, so a credit never exceeds what was billed.
 */
export type PeriodSettlement =
  | { kind: 'none' }
  | { kind: 'credit'; factor: string }
  | { kind: 'issue'; factor: string }
  | { kind: 'skip' }
  | { kind: 'cut' }

export function settlementFor(
  period: PeriodBounds,
  effectiveOn: string,
  settlement: SalesRecurringCancelSettlement,
  issued: { billedFactor: string } | null,
): PeriodSettlement {
  const startsOnOrAfterCutoff = compareIsoDates(period.start, effectiveOn) >= 0
  const servedInFull = compareIsoDates(effectiveOn, period.end) > 0
  if (servedInFull) return issued ? { kind: 'none' } : { kind: 'issue', factor: '1' }
  if (startsOnOrAfterCutoff) {
    if (!issued) return { kind: 'cut' }
    return positiveCredit(issued.billedFactor)
  }
  const used = prorationFactor(effectiveOn, period)
  if (issued) {
    if (settlement === 'keep') return { kind: 'none' }
    if (settlement === 'credit_full') return positiveCredit(issued.billedFactor)
    return positiveCredit(decimalToString(maxDecimal(toDecimal(issued.billedFactor).minus(used), 0)))
  }
  if (settlement === 'credit_full') return { kind: 'skip' }
  if (settlement === 'prorate') return { kind: 'issue', factor: used }
  return { kind: 'issue', factor: '1' }
}

function positiveCredit(factor: string): PeriodSettlement {
  return toDecimal(factor).gt(0) ? { kind: 'credit', factor: decimalToString(toDecimal(factor)) } : { kind: 'none' }
}

export type LedgerPeriodState = {
  periodIndex: number
  periodStart: string
  periodEnd: string
  invoiceId: string | null
  billedFactor: string
  creditMemoId: string | null
}

export type CancellationPlan = {
  effectiveOn: string
  settlement: SalesRecurringCancelSettlement
  finalPeriod: {
    periodIndex: number
    periodStart: string
    periodEnd: string
    daysUsed: number
    daysInPeriod: number
    factor: string
  } | null
  credits: Array<{ periodIndex: number; invoiceId: string; factor: string }>
  prorateNextInvoice: { periodIndex: number; factor: string } | null
  skipPeriods: number[]
  resultingStatus: 'cancelling' | 'cancelled'
}

function isWithinTerm(schedule: RecurrenceSchedule, index: number): boolean {
  return schedule.periodCount === null || schedule.periodCount === undefined || index < schedule.periodCount
}

/** The period that contains `effectiveOn` and starts before it, if the schedule reaches it. */
export function findFinalPeriodIndex(schedule: RecurrenceSchedule, effectiveOn: string): number | null {
  if (compareIsoDates(schedule.startsOn, effectiveOn) >= 0) return null
  let index = 0
  while (isWithinTerm(schedule, index)) {
    const bounds = periodBounds(schedule, index)
    if (compareIsoDates(effectiveOn, bounds.end) <= 0) {
      return compareIsoDates(bounds.start, effectiveOn) < 0 ? index : null
    }
    index += 1
  }
  return null
}

/**
 * Plans a cancellation without touching anything: which issued periods get credited and by how
 * much, what happens to a final period not issued yet, and whether billing continues until the
 * cutoff (`cancelling`) or has ended (`cancelled`). The cancel command executes this plan; the
 * preview returns it.
 */
export function planCancellation(input: {
  schedule: RecurrenceSchedule
  nextPeriodIndex: number
  ledger: LedgerPeriodState[]
  effectiveOn: string
  settlement: SalesRecurringCancelSettlement
}): CancellationPlan {
  const { schedule, nextPeriodIndex, ledger, effectiveOn, settlement } = input
  const credits: CancellationPlan['credits'] = []
  for (const period of [...ledger].sort((left, right) => left.periodIndex - right.periodIndex)) {
    if (!period.invoiceId || period.creditMemoId) continue
    const outcome = settlementFor(
      { start: period.periodStart, end: period.periodEnd },
      effectiveOn,
      settlement,
      { billedFactor: period.billedFactor },
    )
    if (outcome.kind === 'credit') credits.push({ periodIndex: period.periodIndex, invoiceId: period.invoiceId, factor: outcome.factor })
  }

  const finalIndex = findFinalPeriodIndex(schedule, effectiveOn)
  let finalPeriod: CancellationPlan['finalPeriod'] = null
  let prorateNextInvoice: CancellationPlan['prorateNextInvoice'] = null
  const skipPeriods: number[] = []
  if (finalIndex !== null) {
    const bounds = periodBounds(schedule, finalIndex)
    const factor = prorationFactor(effectiveOn, bounds)
    finalPeriod = {
      periodIndex: finalIndex,
      periodStart: bounds.start,
      periodEnd: bounds.end,
      daysUsed: daysBetween(bounds.start, effectiveOn),
      daysInPeriod: daysBetween(bounds.start, bounds.end) + 1,
      factor,
    }
    const issued = ledger.some((period) => period.periodIndex === finalIndex)
    if (!issued && finalIndex >= nextPeriodIndex) {
      const outcome = settlementFor(bounds, effectiveOn, settlement, null)
      if (outcome.kind === 'skip') skipPeriods.push(finalIndex)
      if (outcome.kind === 'issue' && !toDecimal(outcome.factor).eq(1)) {
        prorateNextInvoice = { periodIndex: finalIndex, factor: outcome.factor }
      }
    }
  }

  const remainingBilling =
    isWithinTerm(schedule, nextPeriodIndex) && compareIsoDates(anniversary(schedule, nextPeriodIndex), effectiveOn) < 0
  return {
    effectiveOn,
    settlement,
    finalPeriod,
    credits,
    prorateNextInvoice,
    skipPeriods,
    resultingStatus: remainingBilling ? 'cancelling' : 'cancelled',
  }
}
