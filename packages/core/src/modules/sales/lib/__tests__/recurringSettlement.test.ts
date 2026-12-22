import { findFinalPeriodIndex, planCancellation, settlementFor, type LedgerPeriodState } from '../recurringSettlement'
import type { RecurrenceSchedule } from '../recurrence'

const monthly: RecurrenceSchedule = { frequency: 'monthly', startsOn: '2027-01-01' }
const march = { start: '2027-03-01', end: '2027-03-31' }

function ledgerRow(periodIndex: number, start: string, end: string, overrides: Partial<LedgerPeriodState> = {}): LedgerPeriodState {
  return {
    periodIndex,
    periodStart: start,
    periodEnd: end,
    invoiceId: `inv-${periodIndex}`,
    billedFactor: '1',
    creditMemoId: null,
    ...overrides,
  }
}

const firstQuarter: LedgerPeriodState[] = [
  ledgerRow(0, '2027-01-01', '2027-01-31'),
  ledgerRow(1, '2027-02-01', '2027-02-28'),
  ledgerRow(2, '2027-03-01', '2027-03-31'),
]

describe('settlementFor', () => {
  it('leaves an issued period served in full alone', () => {
    expect(settlementFor(march, '2027-04-01', 'prorate', { billedFactor: '1' })).toEqual({ kind: 'none' })
  })

  it('credits an issued period that starts on or after the cutoff by what was billed', () => {
    expect(settlementFor(march, '2027-03-01', 'keep', { billedFactor: '1' })).toEqual({ kind: 'credit', factor: '1' })
    expect(settlementFor(march, '2027-02-15', 'keep', { billedFactor: '0.5' })).toEqual({ kind: 'credit', factor: '0.5' })
  })

  it('settles an issued final period by the chosen settlement', () => {
    expect(settlementFor(march, '2027-03-16', 'prorate', { billedFactor: '1' })).toEqual({ kind: 'credit', factor: '0.5161' })
    expect(settlementFor(march, '2027-03-16', 'credit_full', { billedFactor: '1' })).toEqual({ kind: 'credit', factor: '1' })
    expect(settlementFor(march, '2027-03-16', 'keep', { billedFactor: '1' })).toEqual({ kind: 'none' })
  })

  it('never credits more than a prorated invoice billed', () => {
    expect(settlementFor(march, '2027-03-16', 'prorate', { billedFactor: '0.4839' })).toEqual({ kind: 'none' })
    expect(settlementFor(march, '2027-03-16', 'credit_full', { billedFactor: '0.4839' })).toEqual({ kind: 'credit', factor: '0.4839' })
  })

  it('decides how a final period not yet issued is billed', () => {
    expect(settlementFor(march, '2027-03-16', 'prorate', null)).toEqual({ kind: 'issue', factor: '0.4839' })
    expect(settlementFor(march, '2027-03-16', 'credit_full', null)).toEqual({ kind: 'skip' })
    expect(settlementFor(march, '2027-03-16', 'keep', null)).toEqual({ kind: 'issue', factor: '1' })
  })

  it('cuts a period not yet issued that starts on or after the cutoff, and bills one served in full', () => {
    expect(settlementFor(march, '2027-03-01', 'keep', null)).toEqual({ kind: 'cut' })
    expect(settlementFor(march, '2027-04-01', 'keep', null)).toEqual({ kind: 'issue', factor: '1' })
  })
})

describe('findFinalPeriodIndex', () => {
  it('finds the period containing the effective date that starts before it', () => {
    expect(findFinalPeriodIndex(monthly, '2027-03-16')).toBe(2)
  })

  it('has no final period on a period boundary or before the start', () => {
    expect(findFinalPeriodIndex(monthly, '2027-04-01')).toBeNull()
    expect(findFinalPeriodIndex(monthly, '2026-12-01')).toBeNull()
    expect(findFinalPeriodIndex(monthly, '2027-01-01')).toBeNull()
  })

  it('stops at the end of a finite term', () => {
    expect(findFinalPeriodIndex({ ...monthly, periodCount: 3 }, '2027-05-16')).toBeNull()
  })
})

describe('planCancellation', () => {
  it('credits the unused remainder of the current period when cancelling today with prorate', () => {
    const plan = planCancellation({ schedule: monthly, nextPeriodIndex: 3, ledger: firstQuarter, effectiveOn: '2027-03-16', settlement: 'prorate' })
    expect(plan.credits).toEqual([{ periodIndex: 2, invoiceId: 'inv-2', factor: '0.5161' }])
    expect(plan.finalPeriod).toMatchObject({ periodIndex: 2, daysUsed: 15, daysInPeriod: 31, factor: '0.4839' })
    expect(plan.resultingStatus).toBe('cancelled')
  })

  it('credits every issued period from a past effective date in full', () => {
    const plan = planCancellation({ schedule: monthly, nextPeriodIndex: 3, ledger: firstQuarter, effectiveOn: '2027-02-01', settlement: 'keep' })
    expect(plan.credits).toEqual([
      { periodIndex: 1, invoiceId: 'inv-1', factor: '1' },
      { periodIndex: 2, invoiceId: 'inv-2', factor: '1' },
    ])
    expect(plan.finalPeriod).toBeNull()
    expect(plan.resultingStatus).toBe('cancelled')
  })

  it('keeps billing until a future cutoff and prorates the final period when it comes due', () => {
    const plan = planCancellation({ schedule: monthly, nextPeriodIndex: 3, ledger: firstQuarter, effectiveOn: '2027-05-16', settlement: 'prorate' })
    expect(plan.credits).toEqual([])
    expect(plan.prorateNextInvoice).toEqual({ periodIndex: 4, factor: '0.4839' })
    expect(plan.skipPeriods).toEqual([])
    expect(plan.resultingStatus).toBe('cancelling')
  })

  it('skips a future final period with credit_full', () => {
    const plan = planCancellation({ schedule: monthly, nextPeriodIndex: 3, ledger: firstQuarter, effectiveOn: '2027-05-16', settlement: 'credit_full' })
    expect(plan.skipPeriods).toEqual([4])
    expect(plan.prorateNextInvoice).toBeNull()
    expect(plan.resultingStatus).toBe('cancelling')
  })

  it('settles nothing when the effective date is a period start, even with keep', () => {
    const plan = planCancellation({ schedule: monthly, nextPeriodIndex: 3, ledger: firstQuarter, effectiveOn: '2027-04-01', settlement: 'keep' })
    expect(plan.credits).toEqual([])
    expect(plan.finalPeriod).toBeNull()
    expect(plan.prorateNextInvoice).toBeNull()
    expect(plan.resultingStatus).toBe('cancelled')
  })

  it('credits the period starting on the effective date in full and leaves the one before it alone', () => {
    const plan = planCancellation({ schedule: monthly, nextPeriodIndex: 3, ledger: firstQuarter, effectiveOn: '2027-03-01', settlement: 'keep' })
    expect(plan.credits).toEqual([{ periodIndex: 2, invoiceId: 'inv-2', factor: '1' }])
  })

  it('stays cancelling while whole periods remain before a future boundary cutoff', () => {
    const plan = planCancellation({ schedule: monthly, nextPeriodIndex: 3, ledger: firstQuarter, effectiveOn: '2027-06-01', settlement: 'keep' })
    expect(plan.finalPeriod).toBeNull()
    expect(plan.resultingStatus).toBe('cancelling')
  })

  it('ignores periods already credited and skipped ones', () => {
    const ledger = [
      ...firstQuarter.slice(0, 2),
      ledgerRow(2, '2027-03-01', '2027-03-31', { creditMemoId: 'cm-2' }),
      ledgerRow(3, '2027-04-01', '2027-04-30', { invoiceId: null, billedFactor: '0' }),
    ]
    const plan = planCancellation({ schedule: monthly, nextPeriodIndex: 4, ledger, effectiveOn: '2027-02-01', settlement: 'keep' })
    expect(plan.credits).toEqual([{ periodIndex: 1, invoiceId: 'inv-1', factor: '1' }])
  })

  it('ends a finite schedule whose term is already billed', () => {
    const plan = planCancellation({
      schedule: { ...monthly, periodCount: 3 },
      nextPeriodIndex: 3,
      ledger: firstQuarter,
      effectiveOn: '2027-05-16',
      settlement: 'prorate',
    })
    expect(plan.credits).toEqual([])
    expect(plan.finalPeriod).toBeNull()
    expect(plan.resultingStatus).toBe('cancelled')
  })
})
