// Unit tests for `ledger.postJournalEntry` — scope: balanced-vs-unbalanced
// posting, rejection in a locked fiscal
// period, and sequenceNumber correctness under concurrency. Follows
// `currencies/commands/__tests__/scope.test.ts` /
// `currencies.atomicity.test.ts`'s own conventions: `registerCommand` and
// `resolveTranslations` are mocked, the command itself is loaded via
// `jest.isolateModules` + inspecting `registerCommand.mock.calls`, and the
// command is exercised through its real `execute()` against a fake
// EntityManager (`support/fakeEntityManager.ts`) — not a reimplementation
// of its logic.
export {}

import { FiscalPeriod, LedgerAccount } from '../../data/entities'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { buildFakeCtx, buildFakeEm } from './support/fakeEntityManager'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    // Mirrors `createFallbackTranslator`'s real `{key}`/`{{key}}`
    // interpolation (packages/shared/src/lib/i18n/translate.ts) — needed
    // since M5's accountNotFound message interpolates `{ids}` into its
    // own fallback text rather than pre-baking the value via a JS
    // template literal.
    translate: (_key: string, fallback?: string, params?: Record<string, unknown>) => {
      const text = fallback ?? _key
      if (!params) return text
      return text.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (_match: string, doubleKey?: string, singleKey?: string) => {
        const paramKey = doubleKey ?? singleKey
        return paramKey && paramKey in params ? String(params[paramKey]) : _match
      })
    },
  }),
}))

const ORG = '11111111-1111-4111-8111-111111111111'
const TENANT = '22222222-2222-4222-8222-222222222222'
const CASH_ACCOUNT = '33333333-3333-4333-8333-333333333333'
const REVENUE_ACCOUNT = '44444444-4444-4444-8444-444444444444'
const CURRENCY = '55555555-5555-4555-8555-555555555555'

type PostJournalEntryHandler = {
  execute: (input: unknown, ctx: unknown) => Promise<{ journalEntryId: string; sequenceNumber: number }>
}

function loadPostJournalEntry(): PostJournalEntryHandler {
  let command: unknown
  jest.isolateModules(() => {
    require('../postJournalEntry')
    command = registerCommand.mock.calls.find(([candidate]) => candidate.id === 'ledger.postJournalEntry')?.[0]
  })
  if (!command) throw new Error('ledger.postJournalEntry was not registered')
  return command as PostJournalEntryHandler
}

function balancedInput(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    organizationId: ORG,
    tenantId: TENANT,
    operationDate: '2026-02-15',
    description: 'Unit test entry',
    currencyId: CURRENCY,
    lines: [
      { accountId: CASH_ACCOUNT, debit: '100.0000' },
      { accountId: REVENUE_ACCOUNT, credit: '100.0000' },
    ],
    ...overrides,
  }
}

function seedOpenPeriod(em: ReturnType<typeof buildFakeEm>, start: string, end: string) {
  em.seed(FiscalPeriod, {
    id: 'period-open',
    organizationId: ORG,
    tenantId: TENANT,
    startDate: new Date(start),
    endDate: new Date(end),
    isLocked: false,
    deletedAt: null,
  })
}

function seedLockedPeriod(em: ReturnType<typeof buildFakeEm>, start: string, end: string) {
  em.seed(FiscalPeriod, {
    id: 'period-locked',
    organizationId: ORG,
    tenantId: TENANT,
    startDate: new Date(start),
    endDate: new Date(end),
    isLocked: true,
    deletedAt: null,
  })
}

/**
 * Seeds the `Currency` and `LedgerAccount` rows `balancedInput()`'s ids
 * reference — required since `requireValidPostingReferences` now rejects
 * a post whose currency or
 * any line's account doesn't resolve to a real, scoped, non-deleted
 * record. Only the tests that exercise a real successful post need this;
 * the ones that reject earlier (zod validation, fiscal-period checks)
 * never reach `requireValidPostingReferences`.
 */
function seedCurrencyAndAccounts(em: ReturnType<typeof buildFakeEm>) {
  em.seed(Currency, { id: CURRENCY, organizationId: ORG, tenantId: TENANT, isBase: true, decimalPlaces: 2, deletedAt: null })
  em.seed(LedgerAccount, { id: CASH_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
  em.seed(LedgerAccount, { id: REVENUE_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
}

// A refused posting must not claim a sequence number. Other raw SQL (the
// shared base-currency lock taken first) is expected.
const sequenceCalls = (em: { execute: jest.Mock }) =>
  em.execute.mock.calls.filter(([sql]: [string]) => sql.includes('journal_entry_sequence'))

describe('ledger.postJournalEntry', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('posts a balanced entry into an open covering fiscal period', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    seedCurrencyAndAccounts(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    const result = await command.execute(balancedInput(), ctx)

    expect(result.sequenceNumber).toBe(1)
    expect(result.journalEntryId).toBeTruthy()
    expect(em.flush).toHaveBeenCalled()

    const persistedLines = em.tables.get('JournalEntryLine') ?? []
    expect(persistedLines).toHaveLength(2)
    const totalDebit = persistedLines.reduce((sum, line) => sum + Number(line.debit ?? '0'), 0)
    const totalCredit = persistedLines.reduce((sum, line) => sum + Number(line.credit ?? '0'), 0)
    expect(totalDebit).toBeCloseTo(totalCredit)
    expect(totalDebit).toBeCloseTo(100)
  })

  it('records the authenticated subject as postedBy and ignores a caller-supplied value (art. 14 ust. 4 UoR)', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    seedCurrencyAndAccounts(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await command.execute(balancedInput({ postedBy: 'someone-else' }), ctx)

    const entries = em.tables.get('JournalEntry') ?? []
    expect(entries).toHaveLength(1)
    expect(entries[0].postedBy).toBe('user-1')
  })

  it('rejects an entry whose debits and credits do not sum to the same total, before touching any fiscal period', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    // Deliberately no FiscalPeriod seeded — proves the schema-level balance
    // check runs (and rejects) before the command ever reads a period.
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(
      command.execute(
        balancedInput({
          lines: [
            { accountId: CASH_ACCOUNT, debit: '100.00' },
            { accountId: REVENUE_ACCOUNT, credit: '90.00' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/not balanced/i) })]),
    })
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('rejects a line with neither debit nor credit populated', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(
      command.execute(
        balancedInput({
          lines: [
            { accountId: CASH_ACCOUNT },
            { accountId: REVENUE_ACCOUNT, credit: '100.00' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ message: expect.stringMatching(/exactly one side/i) }),
      ]),
    })
  })

  it('rejects posting into a locked fiscal period', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedLockedPeriod(em, '2026-02-01', '2026-02-28')
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(command.execute(balancedInput(), ctx)).rejects.toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/locked/i) },
    })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects posting when no fiscal period covers the operation date', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-01-01', '2026-01-31') // covers January, not the February posting date below
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(command.execute(balancedInput(), ctx)).rejects.toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/no fiscal period/i) },
    })
  })

  // Covers the previously-missing "posting to an out-of-scope or deleted
  // account" case: these three cover currencyId, a missing accountId,
  // and a soft-deleted accountId, and confirm the sequence allocator
  // (em.execute) is never reached, matching the fix's own doc comment
  // ("a request that fails this check never burns a sequence number").
  it('rejects posting when the currency does not exist for the organization', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    em.seed(LedgerAccount, { id: CASH_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
    em.seed(LedgerAccount, { id: REVENUE_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
    // Deliberately no Currency seeded.
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(command.execute(balancedInput(), ctx)).rejects.toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/currency/i) },
    })
    expect(sequenceCalls(em)).toHaveLength(0)
  })

  it('rejects posting when a line references an account that does not exist for the organization', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    em.seed(Currency, { id: CURRENCY, organizationId: ORG, tenantId: TENANT, isBase: true, decimalPlaces: 2, deletedAt: null })
    em.seed(LedgerAccount, { id: CASH_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
    // REVENUE_ACCOUNT deliberately not seeded.
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(command.execute(balancedInput(), ctx)).rejects.toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(new RegExp(REVENUE_ACCOUNT)) },
    })
    expect(sequenceCalls(em)).toHaveLength(0)
  })

  it('rejects posting when a line references a soft-deleted account', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    em.seed(Currency, { id: CURRENCY, organizationId: ORG, tenantId: TENANT, isBase: true, decimalPlaces: 2, deletedAt: null })
    em.seed(LedgerAccount, { id: CASH_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
    // REVENUE_ACCOUNT exists, but soft-deleted — must be treated the same
    // as not existing, not silently accepted because a row is present.
    em.seed(LedgerAccount, { id: REVENUE_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: new Date('2026-01-01') })
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(command.execute(balancedInput(), ctx)).rejects.toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/account/i) },
    })
    expect(sequenceCalls(em)).toHaveLength(0)
  })

  it('translates a deferred balance-trigger violation at commit into a readable error', async () => {
    const command = loadPostJournalEntry()
    const triggerError = new Error(
      'journal_entry_line: unbalanced journal entry deadbeef (debit 100.0000 <> credit 90.0000)',
    )
    const em = buildFakeEm({ throwOnNextFlush: triggerError })
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    seedCurrencyAndAccounts(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(command.execute(balancedInput(), ctx)).rejects.toMatchObject({
      status: 500,
      body: { error: expect.stringMatching(/rejected at commit/i) },
    })
  })

  // This exercises the fake EntityManager's `Promise.all` interleaving, which
  // resolves each call synchronously in turn — it cannot reproduce real
  // Postgres MVCC contention (can't detect a race because the fake is
  // single-threaded).
  // What it DOES prove, and the reason it stays: the allocator issues one
  // atomic `INSERT ... ON CONFLICT ... RETURNING` per call rather than a
  // separate SELECT-then-UPDATE, which is the actual property real Postgres
  // needs to serialize concurrent allocations without gaps or duplicates —
  // that guarantee itself was verified against a live Postgres 17 instance
  // (embedded-postgres, ad hoc, not part of this suite) as part of the m6/m8
  // verification for this PR. A real concurrent-connections test belongs in
  // its own PR: it would need a live-Postgres test harness this suite does
  // not have today, which is a tooling decision on the same footing as M8's
  // BDD harness — worth proposing separately, not smuggling in via a nit fix.
  it('allocates strictly sequential, non-duplicate sequence numbers under concurrent posting (fake EM, not a true concurrency test — see comment above)', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    seedCurrencyAndAccounts(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    const CONCURRENT_POSTS = 5
    const results = await Promise.all(
      Array.from({ length: CONCURRENT_POSTS }, () => command.execute(balancedInput(), ctx)),
    )

    const sequenceNumbers = results.map((r) => r.sequenceNumber).sort((a, b) => a - b)
    expect(sequenceNumbers).toEqual([1, 2, 3, 4, 5])

    // Guard against a future regression to a non-atomic
    // read-then-write for the sequence counter: the allocator must issue
    // a single `INSERT ... ON CONFLICT ... RETURNING` statement, not a
    // separate SELECT followed by an UPDATE — checked across every one of
    // the concurrent calls, not just the first.
    // `claimNextSequenceNumber` calls `em.execute(...)` directly, not
    // `em.getConnection().execute(...)` — assert
    // on `em.execute` itself rather than a connection obtained via
    // `getConnection()`, which this path no longer calls.
    // Each successful post now also issues `SET CONSTRAINTS ...`
    // calls — filtered out below so this assertion still targets only the
    // sequence
    // allocator's own calls.
    const sequenceCalls = em.execute.mock.calls.filter((call) => /insert into journal_entry_sequence/i.test(call[0] as string))
    expect(sequenceCalls).toHaveLength(CONCURRENT_POSTS)
    for (const call of sequenceCalls) {
      const sql = call[0] as string
      expect(sql).toMatch(/insert into journal_entry_sequence/i)
      expect(sql).toMatch(/on conflict/i)
      expect(sql).toMatch(/returning/i)
    }
    // `runPostJournalEntry` also restores `SET CONSTRAINTS ... DEFERRED`
    // right after forcing `... IMMEDIATE`
    // (SET CONSTRAINTS is transaction-scoped, not statement-scoped — without
    // restoring it, a composed caller sharing this transaction would have
    // every later statement checked immediately too). So each successful
    // post now issues one IMMEDIATE and one DEFERRED call, not just one.
    const immediateCalls = em.execute.mock.calls.filter((call) =>
      /set constraints .* immediate/i.test(call[0] as string),
    )
    const deferredCalls = em.execute.mock.calls.filter((call) =>
      /set constraints .* deferred/i.test(call[0] as string),
    )
    expect(immediateCalls).toHaveLength(CONCURRENT_POSTS)
    expect(deferredCalls).toHaveLength(CONCURRENT_POSTS)
  })
})

describe('ledger.postJournalEntry — currency, rate and original amount on the line', () => {
  const EUR = '66666666-6666-4666-8666-666666666666'
  const USD = '77777777-7777-4777-8777-777777777777'
  const BANK_USD = '88888888-8888-4888-8888-888888888888'
  const PAYABLE = '99999999-9999-4999-8999-999999999999'

  function seedMultiCurrency(em: ReturnType<typeof buildFakeEm>) {
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    // CURRENCY is the base currency (PLN, 2 decimals).
    em.seed(Currency, { id: CURRENCY, organizationId: ORG, tenantId: TENANT, isBase: true, decimalPlaces: 2, deletedAt: null })
    em.seed(Currency, { id: EUR, organizationId: ORG, tenantId: TENANT, isBase: false, decimalPlaces: 2, deletedAt: null })
    em.seed(Currency, { id: USD, organizationId: ORG, tenantId: TENANT, isBase: false, decimalPlaces: 2, deletedAt: null })
    em.seed(LedgerAccount, { id: PAYABLE, organizationId: ORG, tenantId: TENANT, currencyId: null, deletedAt: null })
    em.seed(LedgerAccount, { id: BANK_USD, organizationId: ORG, tenantId: TENANT, currencyId: USD, deletedAt: null })
    em.seed(LedgerAccount, { id: CASH_ACCOUNT, organizationId: ORG, tenantId: TENANT, currencyId: null, deletedAt: null })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('does not roll an impossible February operation date into an open March period', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-03-01', '2026-03-31')
    seedCurrencyAndAccounts(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    await expect(command.execute(balancedInput({ operationDate: '2026-02-31' }), ctx))
      .rejects.toMatchObject({ issues: [expect.objectContaining({ path: ['operationDate'] })] })
    expect(em.tables.get('JournalEntry') ?? []).toHaveLength(0)
  })

  it('requires an exact original amount for base lines and allows conversion rounding on foreign lines', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })
    const posting = (amountCurrency: string) => balancedInput({
      lines: [
        { accountId: CASH_ACCOUNT, debit: '2', amountCurrency },
        { accountId: PAYABLE, currencyId: EUR, credit: '2', exchangeRate: '2.0049', amountCurrency: '1' },
      ],
    })
    await expect(command.execute(posting('2.0049'), ctx)).rejects.toMatchObject({ status: 422 })
    await expect(command.execute(posting('0'), ctx)).rejects.toMatchObject({ status: 422 })
    expect(em.tables.get('JournalEntry') ?? []).toHaveLength(0)
    await expect(command.execute(posting('2.0000'), ctx)).resolves.toMatchObject({ sequenceNumber: 1 })
  })

  it('stores header currency/rate on a line that omits its own, and rate 1 on a base-currency line', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    // EUR invoice: header EUR @ 4.25. Payable line in EUR (inherits header), expense line in PLN.
    await command.execute(
      balancedInput({
        currencyId: EUR,
        exchangeRate: '4.25000000',
        lines: [
          { accountId: CASH_ACCOUNT, currencyId: CURRENCY, debit: '425.00' },
          { accountId: PAYABLE, credit: '425.00', amountCurrency: '100.0000' },
        ],
      }),
      ctx,
    )

    const lines = em.tables.get('JournalEntryLine') ?? []
    const expense = lines.find((l) => l.accountId === CASH_ACCOUNT)
    const payable = lines.find((l) => l.accountId === PAYABLE)
    expect(expense).toMatchObject({ currencyId: CURRENCY, exchangeRate: '1', amountCurrency: '425.00' })
    expect(payable).toMatchObject({ currencyId: EUR, exchangeRate: '4.25000000', amountCurrency: '100.0000' })
  })

  it('posts one entry that mixes EUR and USD lines, balanced only in the base currency', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    // EUR payable settled from a USD bank account: 100 EUR @ 4.25 = 425 PLN; 109.0000 USD @ 3.9 = 425.10... use 108.9744 @ 3.9 = 425.00
    await command.execute(
      balancedInput({
        currencyId: EUR,
        exchangeRate: '4.25000000',
        lines: [
          { accountId: PAYABLE, currencyId: EUR, exchangeRate: '4.25000000', debit: '425.00', amountCurrency: '100.0000' },
          { accountId: BANK_USD, currencyId: USD, exchangeRate: '3.90000000', credit: '425.00', amountCurrency: '108.9744' },
        ],
      }),
      ctx,
    )

    const lines = em.tables.get('JournalEntryLine') ?? []
    expect(lines).toHaveLength(2)
    expect(lines.find((l) => l.accountId === BANK_USD)).toMatchObject({ currencyId: USD, exchangeRate: '3.90000000' })
  })

  it('rejects a foreign-currency line that omits amountCurrency', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(
      command.execute(
        balancedInput({
          currencyId: EUR,
          exchangeRate: '4.25000000',
          lines: [
            { accountId: PAYABLE, debit: '425.00' },
            { accountId: CASH_ACCOUNT, currencyId: CURRENCY, credit: '425.00' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: expect.stringMatching(/line 1.*amountCurrency/i) } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects a line in a currency other than the header\'s that carries no rate of its own', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(
      command.execute(
        balancedInput({
          currencyId: EUR,
          exchangeRate: '4.25000000',
          lines: [
            { accountId: PAYABLE, currencyId: USD, debit: '425.00', amountCurrency: '108.9744' },
            { accountId: CASH_ACCOUNT, currencyId: CURRENCY, credit: '425.00' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: expect.stringMatching(/line 1.*exchange rate/i) } })
  })

  it('rejects a line whose amountCurrency x rate is off the base amount by more than half a grosz', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(
      command.execute(
        balancedInput({
          currencyId: EUR,
          exchangeRate: '4.25000000',
          lines: [
            { accountId: PAYABLE, debit: '426.00', amountCurrency: '100.0000' },
            { accountId: CASH_ACCOUNT, currencyId: CURRENCY, credit: '426.00' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: expect.stringMatching(/line 1.*does not match/i) } })
  })

  it('accepts an exchange-difference line with amountCurrency 0', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await command.execute(
      balancedInput({
        currencyId: EUR,
        exchangeRate: '4.30000000',
        lines: [
          { accountId: PAYABLE, currencyId: EUR, exchangeRate: '4.25000000', debit: '425.00', amountCurrency: '100.0000' },
          { accountId: CASH_ACCOUNT, currencyId: CURRENCY, credit: '430.00' },
          { accountId: PAYABLE, currencyId: EUR, exchangeRate: '4.30000000', debit: '5.00', amountCurrency: '0' },
        ],
      }),
      ctx,
    )
    expect(em.tables.get('JournalEntryLine') ?? []).toHaveLength(3)
  })

  it('rejects a line whose currency differs from its account\'s currency', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(
      command.execute(
        balancedInput({
          lines: [
            // BANK_USD is kept in USD; this line is in PLN.
            { accountId: BANK_USD, currencyId: CURRENCY, debit: '100.00' },
            { accountId: CASH_ACCOUNT, currencyId: CURRENCY, credit: '100.00' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: expect.stringMatching(/line 1.*account/i) } })
  })

  it('rejects a line currency that does not exist for the organization', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedMultiCurrency(em)
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(
      command.execute(
        balancedInput({
          lines: [
            { accountId: CASH_ACCOUNT, currencyId: '00000000-0000-4000-8000-000000000000', exchangeRate: '2', debit: '100.00', amountCurrency: '50.0000' },
            { accountId: PAYABLE, currencyId: CURRENCY, credit: '100.00' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: expect.stringMatching(/currency/i) } })
  })

  it('rejects a post when the organization has no base currency', async () => {
    const command = loadPostJournalEntry()
    const em = buildFakeEm()
    seedOpenPeriod(em, '2026-02-01', '2026-02-28')
    em.seed(Currency, { id: CURRENCY, organizationId: ORG, tenantId: TENANT, isBase: false, decimalPlaces: 2, deletedAt: null })
    em.seed(LedgerAccount, { id: CASH_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
    em.seed(LedgerAccount, { id: REVENUE_ACCOUNT, organizationId: ORG, tenantId: TENANT, deletedAt: null })
    const { ctx } = buildFakeCtx(em, { organizationId: ORG, tenantId: TENANT })

    await expect(command.execute(balancedInput(), ctx)).rejects.toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/base currency/i) },
    })
  })
})
