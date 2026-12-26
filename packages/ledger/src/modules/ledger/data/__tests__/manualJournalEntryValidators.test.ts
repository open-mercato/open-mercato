import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { manualJournalEntryRequestSchema } from '../validators'

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const debit = (amount: string, account = 3) => ({ accountId: uuid(account), debit: amount })
const credit = (amount: string, account = 4) => ({ accountId: uuid(account), credit: amount })

const entry = (overrides: Record<string, unknown> = {}) => ({
  operationDate: '2026-11-30',
  description: 'Manual entry',
  lines: [debit('100.00'), credit('100.00')],
  ...overrides,
})

function issues(input: unknown) {
  const result = manualJournalEntryRequestSchema.safeParse(input)
  return result.success ? [] : result.error.issues
}

function issueKeys(input: unknown): string[] {
  return issues(input)
    .map((issue) => (issue as { params?: { i18nKey?: string } }).params?.i18nKey)
    .filter((key): key is string => typeof key === 'string')
}

describe('manualJournalEntryRequestSchema', () => {
  it('accepts a balanced two-line entry with only the form fields', () => {
    expect(manualJournalEntryRequestSchema.safeParse(entry()).success).toBe(true)
  })

  it('accepts optional document fields and a document date', () => {
    const result = manualJournalEntryRequestSchema.safeParse(
      entry({ documentDate: '2026-11-29', documentType: 'PK', documentNumber: 'PK/11/2026/1' }),
    )
    expect(result.success).toBe(true)
  })

  it('rejects an unbalanced entry with the shared balance key', () => {
    expect(issueKeys(entry({ lines: [debit('100.00'), credit('99.99')] }))).toContain('ledger.errors.journalEntryNotBalanced')
  })

  it('compares totals exactly, beyond double precision', () => {
    const lines = [debit('9999999999999.0001'), credit('9999999999999.0000'), credit('0.0001', 5)]
    expect(manualJournalEntryRequestSchema.safeParse(entry({ lines })).success).toBe(true)
    const unbalanced = [debit('9999999999999.0001'), credit('9999999999999.0000')]
    expect(issueKeys(entry({ lines: unbalanced }))).toContain('ledger.errors.journalEntryNotBalanced')
  })

  it('requires at least two lines', () => {
    expect(issueKeys(entry({ lines: [debit('10.00')] }))).toContain('ledger.errors.journalEntryTooFewLines')
  })

  it('rejects a line with both sides or with neither side', () => {
    expect(issueKeys(entry({ lines: [{ accountId: uuid(3), debit: '1.00', credit: '1.00' }, credit('0.00')] }))).toContain(
      'ledger.errors.journalEntryLineNotOneSided',
    )
    expect(issueKeys(entry({ lines: [{ accountId: uuid(3) }, credit('1.00')] }))).toContain('ledger.errors.journalEntryLineNotOneSided')
  })

  it('rejects a missing account with a translatable message', () => {
    expect(issueKeys(entry({ lines: [{ accountId: '', debit: '1.00' }, credit('1.00')] }))).toContain(
      'ledger.errors.manualEntryAccountRequired',
    )
  })

  it('rejects malformed, negative and too large amounts', () => {
    expect(issueKeys(entry({ lines: [debit('1,00'), credit('1.00')] }))).toContain('ledger.errors.amountInvalidFormat')
    expect(issueKeys(entry({ lines: [debit('-1.00'), credit('1.00')] }))).toContain('ledger.errors.amountInvalidFormat')
    expect(issueKeys(entry({ lines: [debit('1234567890123456.00'), credit('1234567890123456.00')] }))).toContain(
      'ledger.errors.manualEntryAmountTooLarge',
    )
  })

  it('rejects a date that is not a real calendar day', () => {
    expect(issueKeys(entry({ operationDate: '2026-02-30' }))).toContain('ledger.errors.manualEntryDateInvalid')
    expect(issueKeys(entry({ operationDate: '2026-11-30T10:00:00Z' }))).toContain('ledger.errors.manualEntryDateInvalid')
    expect(issueKeys(entry({ documentDate: '30.11.2026' }))).toContain('ledger.errors.manualEntryDateInvalid')
  })

  it('requires a non-blank description and bounds the text fields', () => {
    expect(issueKeys(entry({ description: '   ' }))).toContain('ledger.errors.manualEntryDescriptionRequired')
    expect(issueKeys(entry({ description: 'x'.repeat(1001) }))).toContain('ledger.errors.manualEntryDescriptionTooLong')
    expect(issueKeys(entry({ documentType: 'x'.repeat(101) }))).toContain('ledger.errors.manualEntryDocumentTypeTooLong')
    expect(issueKeys(entry({ documentNumber: 'x'.repeat(201) }))).toContain('ledger.errors.manualEntryDocumentNumberTooLong')
  })

  it.each([
    ['currencyId', uuid(9)],
    ['exchangeRate', '4.3'],
    ['type', 'CLOSING'],
    ['referenceType', 'journal_entry'],
    ['referenceId', uuid(9)],
    ['organizationId', uuid(9)],
    ['tenantId', uuid(9)],
    ['postedBy', 'someone-else'],
  ])('refuses the server-owned field %s', (field, value) => {
    const found = issues(entry({ [field]: value }))
    expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unrecognized_keys', keys: [field] })]))
  })

  it.each([['currencyId'], ['exchangeRate'], ['amountCurrency'], ['contractorSnapshot']])(
    'refuses the line field %s (a manual line is always in the base currency)',
    (field) => {
      const lines = [{ ...debit('1.00'), [field]: field === 'contractorSnapshot' ? {} : '1' }, credit('1.00')]
      const found = issues(entry({ lines }))
      expect(found).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unrecognized_keys', keys: [field] })]))
    },
  )
})

describe('manual entry i18n keys', () => {
  const moduleRoot = join(__dirname, '..', '..')
  const sources = ['data/validators.ts', 'lib/manualJournalEntryHttp.ts'].map((file) => readFileSync(join(moduleRoot, file), 'utf8'))
  const keys = Array.from(
    new Set(sources.flatMap((source) => Array.from(source.matchAll(/'(ledger\.errors\.(?:manualEntry\w+|journalEntry\w+|amount\w+|baseCurrencyNotConfigured|unauthorized|internal))'/g)).map((match) => match[1]))),
  )

  it('finds the manual entry keys', () => {
    expect(keys).toEqual(expect.arrayContaining(['ledger.errors.manualEntryInvalid', 'ledger.errors.manualEntryRequiresSingleOrganization']))
  })

  it.each(['en', 'pl', 'de', 'es', 'ko'])('has every key in %s.json', (locale) => {
    const messages = JSON.parse(readFileSync(join(moduleRoot, 'i18n', `${locale}.json`), 'utf8')) as Record<string, string>
    expect(keys.filter((key) => typeof messages[key] !== 'string' || messages[key].length === 0)).toEqual([])
  })
})
