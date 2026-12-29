import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFiscalPeriodSchema, postJournalEntrySchema, reverseJournalEntrySchema } from '../validators'

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const line = (side: 'debit' | 'credit', amount: string) => ({ accountId: uuid(3), [side]: amount })

const baseEntry = {
  organizationId: uuid(1),
  tenantId: uuid(2),
  operationDate: '2026-01-15',
  description: 'Test entry',
  currencyId: uuid(4),
}

function issueKeys(input: unknown): string[] {
  const result = postJournalEntrySchema.safeParse(input)
  if (result.success) return []
  return result.error.issues
    .map((issue) => (issue as { params?: { i18nKey?: string } }).params?.i18nKey)
    .filter((key): key is string => typeof key === 'string')
}

describe('postJournalEntrySchema messages', () => {
  it.each(['debit', 'credit', 'amountCurrency'])('reports invalid %s before running balance arithmetic', (field) => {
    const result = postJournalEntrySchema.safeParse({
      ...baseEntry,
      lines: [{ ...line('debit', '10'), [field]: 'foo' }, line('credit', '10')],
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues).toMatchObject([
        { path: ['lines', 0, field], params: { i18nKey: 'ledger.errors.amountInvalidFormat' } },
      ])
    }
  })

  it('accepts an entry with two balanced lines', () => {
    const result = postJournalEntrySchema.safeParse({
      ...baseEntry,
      lines: [line('debit', '10.00'), line('credit', '10.00')],
    })
    expect(result.success).toBe(true)
  })

  it('rejects an entry with fewer than two lines and carries an i18n key', () => {
    expect(issueKeys({ ...baseEntry, lines: [line('debit', '10.00')] })).toContain(
      'ledger.errors.journalEntryTooFewLines',
    )
  })

  it('still reports an unbalanced entry with its own i18n key', () => {
    expect(issueKeys({ ...baseEntry, lines: [line('debit', '10.00'), line('credit', '9.99')] })).toContain(
      'ledger.errors.journalEntryNotBalanced',
    )
  })
})

describe('accounting dates', () => {
  const entry = { ...baseEntry, lines: [line('debit', '10'), line('credit', '10')] }
  const reversal = { ...baseEntry, journalEntryId: uuid(5) }

  it.each([null, undefined, false, '2026-02-29', '2026-02-31T00:00:00Z'])('rejects invalid required date %p', (date) => {
    expect(postJournalEntrySchema.safeParse({ ...entry, operationDate: date }).success).toBe(false)
    expect(reverseJournalEntrySchema.safeParse({ ...reversal, operationDate: date }).success).toBe(false)
    expect(createFiscalPeriodSchema.safeParse({ ...baseEntry, startDate: date, endDate: '2026-03-31' }).success).toBe(false)
    expect(createFiscalPeriodSchema.safeParse({ ...baseEntry, startDate: '2026-01-01', endDate: date }).success).toBe(false)
  })

  it('accepts leap days, Date instances and nullable document dates, but rejects impossible document days', () => {
    const leapDay = new Date('2024-02-29')
    expect(postJournalEntrySchema.parse({ ...entry, operationDate: '2024-02-29', documentDate: null }).operationDate).toEqual(leapDay)
    expect(reverseJournalEntrySchema.parse({ ...reversal, operationDate: leapDay }).operationDate).toEqual(leapDay)
    expect(postJournalEntrySchema.safeParse({ ...entry, documentDate: '2026-02-31' }).success).toBe(false)
    expect(reverseJournalEntrySchema.safeParse({ ...reversal, documentDate: '2026-02-31' }).success).toBe(false)
  })
})

describe('validator i18n keys', () => {
  const moduleRoot = join(__dirname, '..', '..')
  const source = readFileSync(join(moduleRoot, 'data', 'validators.ts'), 'utf8')
  const keys = Array.from(source.matchAll(/i18nKey:\s*'([^']+)'/g)).map((match) => match[1])

  it('uses at least one i18n key', () => {
    expect(keys.length).toBeGreaterThan(0)
  })

  it.each(['en', 'pl'])('has every key in %s.json', (locale) => {
    const messages = JSON.parse(readFileSync(join(moduleRoot, 'i18n', `${locale}.json`), 'utf8')) as Record<string, string>
    const missing = keys.filter((key) => typeof messages[key] !== 'string' || messages[key].length === 0)
    expect(missing).toEqual([])
  })
})
