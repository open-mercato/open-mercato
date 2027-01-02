import { buildChartRows, countAccounts, formatBalance, ofOrganization, sumBalances, type ChartAccount, type ChartAccountType } from '../chartOfAccountsTree'

const account = (id: string, number: string, accountTypeId: string, description: string | null = null): ChartAccount => ({
  id, number, accountTypeId, description, organizationId: 'o', tenantId: 't', updatedAt: null,
})

const types: ChartAccountType[] = [
  { id: 't-cap', number: '801', name: 'Kapitał', normalBalance: 'CREDIT', accountGroupId: 'g8' },
  { id: 't-cash', number: '101', name: 'Kasa', normalBalance: 'DEBIT', accountGroupId: 'g1' },
]
const groups = [{ id: 'g1', code: '1', name: 'Środki pieniężne' }, { id: 'g8', code: '8', name: 'Kapitały' }]
const accounts = [
  account('a2', '101-10', 't-cash', 'Kasa EUR'),
  account('a1', '101-2', 't-cash', 'Kasa PLN'),
  account('a3', '801-1', 't-cap', 'Kapitał podstawowy'),
]
const all = { segment: 'all' as const, search: '' }

describe('buildChartRows', () => {
  it('groups accounts under their account type, both ordered by number', () => {
    const rows = buildChartRows(accounts, types, groups, {}, all)
    expect(rows.map((row) => row.number)).toEqual(['101', '801'])
    expect(rows[0].subRows.map((row) => row.number)).toEqual(['101-2', '101-10'])
    expect(rows[0]).toMatchObject({ kind: 'type', name: 'Kasa', accountCount: 2 })
    expect(rows[0].subRows[0]).toMatchObject({ groupName: 'Środki pieniężne', normalBalance: 'DEBIT', typeName: '101 Kasa' })
    expect(countAccounts(rows)).toBe(3)
  })

  it('sums group balances exactly, and only when every account balance is known', () => {
    const rows = buildChartRows(accounts, types, groups, { a1: '100.1234', a2: '0.0001', a3: '50.0000' }, all)
    expect(rows[0].balance).toBe('100.1235')
    expect(rows[1].balance).toBe('50.0000')
    expect(buildChartRows(accounts, types, groups, { a1: '1.0000' }, all)[0].balance).toBeUndefined()
    expect(buildChartRows(accounts, types, groups, { a1: '1.0000', a2: null }, all)[0].balance).toBeNull()
  })

  it('filters by side, search, account type and account group, dropping empty groups', () => {
    expect(buildChartRows(accounts, types, groups, {}, { segment: 'debit', search: '' }).map((row) => row.number)).toEqual(['101'])
    expect(buildChartRows(accounts, types, groups, {}, { segment: 'credit', search: '' }).map((row) => row.number)).toEqual(['801'])
    expect(buildChartRows(accounts, types, groups, {}, { segment: 'all', search: 'eur' })[0].subRows.map((row) => row.id)).toEqual(['a2'])
    expect(buildChartRows(accounts, types, groups, {}, { segment: 'all', search: 'kapitał' }).map((row) => row.number)).toEqual(['801'])
    expect(buildChartRows(accounts, types, groups, {}, { ...all, accountTypeId: 't-cap' }).map((row) => row.number)).toEqual(['801'])
    expect(buildChartRows(accounts, types, groups, {}, { ...all, accountGroupId: 'g1' }).map((row) => row.number)).toEqual(['101'])
    expect(buildChartRows(accounts, types, groups, {}, { segment: 'all', search: 'nothing' })).toEqual([])
  })
})

describe('sumBalances and formatBalance', () => {
  it('keeps exact digits and signs', () => {
    expect(sumBalances(['999999999999999.9999', '0.0001'])).toBe('1000000000000000.0000')
    expect(sumBalances(['-5.0000', '2.5000'])).toBe('-2.5000')
    expect(sumBalances([])).toBe('0.0000')
  })

  it('formats with locale grouping and 2–4 decimals', () => {
    expect(formatBalance('18450.0000', 'en-US')).toBe('18,450.00')
    expect(formatBalance('1.2345', 'en-US')).toBe('1.2345')
  })
})

describe('ofOrganization', () => {
  const rows = [
    { id: 'a', organizationId: 'parent' },
    { id: 'b', organizationId: 'child' },
    { id: 'c', organizationId: 'parent' },
  ]

  it('keeps the rows of the selected organization only', () => {
    expect(ofOrganization(rows, 'parent').map((row) => row.id)).toEqual(['a', 'c'])
    expect(ofOrganization(rows, 'child').map((row) => row.id)).toEqual(['b'])
  })

  it('keeps every row when no single organization is selected', () => {
    expect(ofOrganization(rows, null)).toBe(rows)
  })
})
