import {
  addLine,
  buildManualJournalEntryPayload,
  createEmptyLine,
  createInitialFormState,
  parseFormAmount,
  removeLine,
  summarizeJournalEntryForm,
  todayIsoDate,
  unitsToDecimalString,
  updateHeader,
  updateLine,
  type JournalEntryFormState,
} from '../journalEntryForm'
import { manualJournalEntryRequestSchema } from '../../../data/validators'

const CASH = '00000000-0000-4000-8000-000000000003'
const REVENUE = '00000000-0000-4000-8000-000000000004'
const VAT = '00000000-0000-4000-8000-000000000005'

function form(lines: Array<{ accountId?: string | null; debit?: string; credit?: string }>, header: Partial<JournalEntryFormState['header']> = {}): JournalEntryFormState {
  return {
    header: { operationDate: '2026-11-30', documentDate: '', documentType: '', documentNumber: '', description: 'Manual entry', ...header },
    lines: lines.map((line, index) => ({ key: `l${index}`, accountId: line.accountId ?? null, debit: line.debit ?? '', credit: line.credit ?? '' })),
  }
}

describe('parseFormAmount', () => {
  it('parses to minor units (grosze) with a comma or a dot and grouping spaces', () => {
    expect(parseFormAmount('1 234,56')).toEqual({ ok: true, units: 123456n })
    expect(parseFormAmount('1 234.5')).toEqual({ ok: true, units: 123450n })
    expect(parseFormAmount('7')).toEqual({ ok: true, units: 700n })
    expect(parseFormAmount('')).toEqual({ ok: true, units: 0n })
  })

  it('stays exact past double precision', () => {
    expect(parseFormAmount('999999999999999,99')).toEqual({ ok: true, units: 99999999999999999n })
  })

  it('rejects more decimals than the currency has, bad formats, negatives and too many digits', () => {
    expect(parseFormAmount('1,001')).toEqual({ ok: false, problem: 'precision' })
    expect(parseFormAmount('1,001', 3)).toEqual({ ok: true, units: 1001n })
    expect(parseFormAmount('-5')).toEqual({ ok: false, problem: 'format' })
    expect(parseFormAmount('1e3')).toEqual({ ok: false, problem: 'format' })
    expect(parseFormAmount('1,2,3')).toEqual({ ok: false, problem: 'format' })
    expect(parseFormAmount('1234567890123456')).toEqual({ ok: false, problem: 'tooLarge' })
  })

  it('caps the precision at the 4 decimals the server stores', () => {
    expect(parseFormAmount('1.00001', 8)).toEqual({ ok: false, problem: 'precision' })
  })
})

describe('unitsToDecimalString', () => {
  it('formats minor units as the API decimal string', () => {
    expect(unitsToDecimalString(123456n)).toBe('1234.56')
    expect(unitsToDecimalString(5n)).toBe('0.05')
    expect(unitsToDecimalString(-5n)).toBe('-0.05')
    expect(unitsToDecimalString(42n, 0)).toBe('42')
  })
})

describe('summarizeJournalEntryForm', () => {
  it('sums both sides exactly and enables posting for a balanced entry', () => {
    const summary = summarizeJournalEntryForm(form([
      { accountId: CASH, debit: '123,00' },
      { accountId: REVENUE, credit: '100' },
      { accountId: VAT, credit: '23' },
    ]))
    expect(summary.totalDebitUnits).toBe(12300n)
    expect(summary.totalCreditUnits).toBe(12300n)
    expect(summary.differenceUnits).toBe(0n)
    expect(summary.balanced).toBe(true)
    expect(summary.canPost).toBe(true)
    expect(summary.problems).toEqual([])
  })

  it('blocks an unbalanced entry and reports the difference (screen 26 state)', () => {
    const summary = summarizeJournalEntryForm(form([
      { accountId: CASH, debit: '100,00' },
      { accountId: REVENUE, credit: '99,99' },
    ]))
    expect(summary.balanced).toBe(false)
    expect(summary.differenceUnits).toBe(1n)
    expect(summary.problems).toContain('notBalanced')
    expect(summary.canPost).toBe(false)
  })

  it('does not count blank lines and requires two filled lines', () => {
    const summary = summarizeJournalEntryForm(form([{ accountId: CASH, debit: '10' }, {}, {}]))
    expect(summary.filledLineCount).toBe(1)
    expect(summary.problems).toEqual(expect.arrayContaining(['tooFewLines', 'notBalanced']))
  })

  it('treats an all-zero entry as not balanced', () => {
    const summary = summarizeJournalEntryForm(form([{ accountId: CASH, debit: '0' }, { accountId: REVENUE, credit: '0' }]))
    expect(summary.balanced).toBe(false)
    expect(summary.lineProblems).toEqual({ l0: ['amountMissing'], l1: ['amountMissing'] })
  })

  it('flags per-line problems: missing account, both sides, invalid amount', () => {
    const summary = summarizeJournalEntryForm(form([
      { debit: '10' },
      { accountId: REVENUE, debit: '5', credit: '5' },
      { accountId: VAT, credit: '1,234' },
    ]))
    expect(summary.lineProblems).toEqual({
      l0: ['accountMissing'],
      l1: ['bothSides'],
      l2: ['creditInvalid'],
    })
    expect(summary.problems).toContain('linesInvalid')
  })

  it('checks the header: operation date, document date, description and lengths', () => {
    const lines = [{ accountId: CASH, debit: '1' }, { accountId: REVENUE, credit: '1' }]
    expect(summarizeJournalEntryForm(form(lines, { operationDate: '' })).problems).toContain('operationDateMissing')
    expect(summarizeJournalEntryForm(form(lines, { operationDate: '2026-02-30' })).problems).toContain('operationDateInvalid')
    expect(summarizeJournalEntryForm(form(lines, { documentDate: '30.11.2026' })).problems).toContain('documentDateInvalid')
    expect(summarizeJournalEntryForm(form(lines, { description: '  ' })).problems).toContain('descriptionMissing')
    expect(summarizeJournalEntryForm(form(lines, { description: 'x'.repeat(1001) })).problems).toContain('descriptionTooLong')
    expect(summarizeJournalEntryForm(form(lines, { documentType: 'x'.repeat(101) })).problems).toContain('documentTypeTooLong')
    expect(summarizeJournalEntryForm(form(lines, { documentNumber: 'x'.repeat(201) })).problems).toContain('documentNumberTooLong')
  })

  it('uses the currency decimal places for precision', () => {
    const lines = [{ accountId: CASH, debit: '1,5' }, { accountId: REVENUE, credit: '1,5' }]
    expect(summarizeJournalEntryForm(form(lines), { decimalPlaces: 0 }).lineProblems).toEqual({ l0: ['debitInvalid'], l1: ['creditInvalid'] })
    expect(summarizeJournalEntryForm(form(lines), { decimalPlaces: 2 }).canPost).toBe(true)
  })
})

describe('buildManualJournalEntryPayload', () => {
  it('builds a body the server schema accepts, one side per line, blank lines and empty fields left out', () => {
    const state = form(
      [{ accountId: CASH, debit: '1 234,5' }, {}, { accountId: REVENUE, credit: '1234.50' }],
      { documentType: ' PK ', documentNumber: '', documentDate: '2026-11-29', description: ' Opis ' },
    )
    const payload = buildManualJournalEntryPayload(state)
    expect(payload).toEqual({
      operationDate: '2026-11-30',
      documentDate: '2026-11-29',
      documentType: 'PK',
      description: 'Opis',
      lines: [
        { accountId: CASH, debit: '1234.50' },
        { accountId: REVENUE, credit: '1234.50' },
      ],
    })
    expect(manualJournalEntryRequestSchema.safeParse(payload).success).toBe(true)
  })

  it('returns null while the form has problems', () => {
    expect(buildManualJournalEntryPayload(form([{ accountId: CASH, debit: '1' }, { accountId: REVENUE, credit: '2' }]))).toBeNull()
  })
})

describe('form state helpers', () => {
  it('starts with two empty lines and edits immutably', () => {
    const initial = createInitialFormState('2026-11-30')
    expect(initial.lines).toHaveLength(2)
    const withLine = addLine(initial, createEmptyLine('extra'))
    expect(withLine.lines.map((line) => line.key)).toContain('extra')
    const edited = updateLine(withLine, 'extra', { accountId: CASH, debit: '5' })
    expect(edited.lines.find((line) => line.key === 'extra')).toEqual({ key: 'extra', accountId: CASH, debit: '5', credit: '' })
    expect(withLine.lines.find((line) => line.key === 'extra')?.debit).toBe('')
    expect(removeLine(edited, 'extra').lines).toHaveLength(2)
    expect(updateHeader(initial, { description: 'x' }).header.description).toBe('x')
    expect(initial.header.description).toBe('')
  })

  it('gives today as a calendar date in the requested time zone', () => {
    const lateEvening = new Date('2026-11-30T23:30:00.000Z')
    expect(todayIsoDate(lateEvening, 'UTC')).toBe('2026-11-30')
    expect(todayIsoDate(lateEvening, 'Europe/Warsaw')).toBe('2026-12-01')
  })
})
