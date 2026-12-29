const mockBumpReportRevision = jest.fn()
jest.mock('../scopeState', () => ({ bumpReportRevision: (...args: unknown[]) => mockBumpReportRevision(...args) }))

import { enforcePostingBaseCurrency, ledgerPostingsBaseCurrencyGuard, resolveReportBaseCurrency } from '../baseCurrencyFence'

const scope = { tenantId: 't-1', organizationId: 'o-1' }
const translate = (_key: string, fallback: string) => fallback

function fakeEm(state: { fenced: string | null; posted: boolean; live?: string[] }) {
  return {
    execute: jest.fn(async (sql: string) => {
      if (sql.includes('from currencies')) return (state.live ?? []).map((id) => ({ id }))
      if (sql.trimStart().startsWith('select s.posting_base_currency_id')) return [{ fenced: state.fenced, posted: state.posted }]
      return []
    }),
  }
}

beforeEach(() => mockBumpReportRevision.mockReset())

describe('ledgerPostingsBaseCurrencyGuard', () => {
  const change = { ...scope, operation: 'update' as const, before: ['a'], after: ['b'] }

  it('protects the same base id after a posting, even when only the code or precision changes', async () => {
    const em = fakeEm({ fenced: 'a', posted: true })
    const result = await ledgerPostingsBaseCurrencyGuard.checkReference!(em as never, { ...scope, id: 'a', isBase: true })
    expect(result).toMatchObject({ status: 409, code: 'base_currency_locked' })
    expect(mockBumpReportRevision).toHaveBeenCalledWith(em, scope)
  })

  it.each([true, false])('checks scoped references to non-base currency (referenced = %s)', async (referenced) => {
    const em = { execute: jest.fn(async () => [{ referenced }]) }
    const result = await ledgerPostingsBaseCurrencyGuard.checkReference!(em as never, { ...scope, id: 'b', isBase: false })
    expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('journal_entry_lines'), [
      't-1', 'o-1', 'b', 't-1', 'o-1', 'b', 't-1', 'o-1', 'b',
    ])
    if (referenced) expect(result).toMatchObject({ status: 409, code: 'currency_in_use' })
    else expect(result).toBeNull()
  })

  it('allows a base change in a scope without postings or a fenced base', async () => {
    expect(await ledgerPostingsBaseCurrencyGuard.check(fakeEm({ fenced: null, posted: false }) as never, change)).toBeNull()
    expect(mockBumpReportRevision).not.toHaveBeenCalled()
  })

  it.each([
    ['postings exist', { fenced: null, posted: true }],
    ['a base is fenced', { fenced: 'a', posted: false }],
  ])('refuses with 409 base_currency_locked when %s, after invalidating report tokens', async (_label, state) => {
    const em = fakeEm(state)
    const refusal = await ledgerPostingsBaseCurrencyGuard.check(em as never, change)
    expect(refusal).toMatchObject({ status: 409, code: 'base_currency_locked', messageKey: 'ledger.errors.baseCurrencyLocked' })
    expect(mockBumpReportRevision).toHaveBeenCalledWith(em, scope)
  })
})

describe('enforcePostingBaseCurrency', () => {
  it('records the base of the first posting', async () => {
    const em = fakeEm({ fenced: null, posted: false })
    await enforcePostingBaseCurrency(em as never, scope, 'a', translate)
    const insert = em.execute.mock.calls.find(([sql]) => sql.includes('insert into ledger_scope_states'))
    expect(insert?.[1]).toEqual(['t-1', 'o-1', 'a'])
  })

  it('accepts a later posting in the fenced base without writing', async () => {
    const em = fakeEm({ fenced: 'a', posted: true })
    await enforcePostingBaseCurrency(em as never, scope, 'a', translate)
    expect(em.execute).toHaveBeenCalledTimes(1)
  })

  it('refuses a posting whose base differs from the fenced one', async () => {
    await expect(enforcePostingBaseCurrency(fakeEm({ fenced: 'a', posted: true }) as never, scope, 'b', translate)).rejects.toMatchObject({
      status: 422,
      body: { code: 'base_currency_changed' },
    })
  })

  it('leaves history that predates the fence unattested', async () => {
    const em = fakeEm({ fenced: null, posted: true })
    await enforcePostingBaseCurrency(em as never, scope, 'a', translate)
    expect(em.execute).toHaveBeenCalledTimes(1)
  })
})

describe('resolveReportBaseCurrency', () => {
  it.each([
    ['one base, no postings', { fenced: null, posted: false, live: ['a'] }, 'a'],
    ['one base equal to the fenced base', { fenced: 'a', posted: true, live: ['a'] }, 'a'],
    ['no base', { fenced: null, posted: false, live: [] }, null],
    ['two bases', { fenced: 'a', posted: true, live: ['a', 'b'] }, null],
    ['postings without an attested base', { fenced: null, posted: true, live: ['a'] }, null],
    ['a base changed past the fence', { fenced: 'a', posted: true, live: ['b'] }, null],
  ])('%s → %s', async (_label, state, expected) => {
    expect(await resolveReportBaseCurrency(fakeEm(state) as never, scope)).toBe(expected)
  })
})
