import type { EntityManager } from '@mikro-orm/postgresql'
import { LedgerAccount } from '@open-mercato/ledger/modules/ledger/data/entities'
import { listSettingsAccountOptions, SETTINGS_ACCOUNT_OPTIONS_LIMIT } from '../settingsAccounts'

type AccountRow = {
  id: string
  tenantId: string
  organizationId: string
  number: string
  description: string | null
  deletedAt: Date | null
}

const accounts: AccountRow[] = []
const mockFind = jest.fn()

function matchesText(value: string | null, pattern: string): boolean {
  const needle = pattern.replace(/^%|%$/g, '').toLowerCase()
  return (value ?? '').toLowerCase().includes(needle)
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async (...args: unknown[]) => {
    mockFind(...args)
    const [, entity, where] = args as [unknown, unknown, Record<string, any>]
    if (entity !== LedgerAccount) return []
    return accounts
      .filter(
        (row) =>
          row.tenantId === where.tenantId &&
          row.organizationId === where.organizationId &&
          row.deletedAt === null &&
          (!where.$or ||
            (where.$or as Array<Record<string, { $ilike: string }>>).some((clause) =>
              Object.entries(clause).some(([field, condition]) =>
                matchesText((row as Record<string, unknown>)[field] as string | null, condition.$ilike),
              ),
            )),
      )
      .sort((left, right) => left.number.localeCompare(right.number))
  },
}))

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PARENT_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHILD_ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER_TENANT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const em = {} as EntityManager

beforeEach(() => {
  mockFind.mockClear()
  accounts.length = 0
  accounts.push(
    { id: '11111111-1111-4111-8111-111111111111', tenantId: TENANT, organizationId: PARENT_ORG, number: '200', description: 'Rozrachunki z odbiorcami', deletedAt: null },
    { id: '22222222-2222-4222-8222-222222222222', tenantId: TENANT, organizationId: PARENT_ORG, number: '221', description: 'VAT należny', deletedAt: null },
    { id: '33333333-3333-4333-8333-333333333333', tenantId: TENANT, organizationId: CHILD_ORG, number: '201', description: 'Child receivables', deletedAt: null },
    { id: '44444444-4444-4444-8444-444444444444', tenantId: TENANT, organizationId: PARENT_ORG, number: '202', description: 'Deleted', deletedAt: new Date('2026-11-01T00:00:00Z') },
    { id: '55555555-5555-4555-8555-555555555555', tenantId: OTHER_TENANT, organizationId: PARENT_ORG, number: '203', description: 'Other tenant', deletedAt: null },
  )
})

describe('listSettingsAccountOptions', () => {
  it('lists only active accounts of exactly the selected organization and tenant, not of a child organization', async () => {
    const options = await listSettingsAccountOptions(em, { tenantId: TENANT, organizationId: PARENT_ORG })
    expect(options).toEqual([
      { id: '11111111-1111-4111-8111-111111111111', number: '200', description: 'Rozrachunki z odbiorcami' },
      { id: '22222222-2222-4222-8222-222222222222', number: '221', description: 'VAT należny' },
    ])
    const [, , where, options2, scope] = mockFind.mock.calls[0] as [unknown, unknown, Record<string, unknown>, Record<string, unknown>, unknown]
    expect(where).toEqual({ tenantId: TENANT, organizationId: PARENT_ORG, deletedAt: null })
    expect(options2).toEqual({ orderBy: { number: 'ASC' }, limit: SETTINGS_ACCOUNT_OPTIONS_LIMIT })
    expect(scope).toEqual({ tenantId: TENANT, organizationId: PARENT_ORG })
  })

  it('searches the number and the description with an escaped pattern', async () => {
    const options = await listSettingsAccountOptions(em, { tenantId: TENANT, organizationId: PARENT_ORG }, '  vat ')
    expect(options.map((option) => option.number)).toEqual(['221'])
    const [, , where] = mockFind.mock.calls[0] as [unknown, unknown, Record<string, unknown>]
    expect(where.$or).toEqual([{ number: { $ilike: '%vat%' } }, { description: { $ilike: '%vat%' } }])
    await listSettingsAccountOptions(em, { tenantId: TENANT, organizationId: PARENT_ORG }, '50%_')
    const [, , escaped] = mockFind.mock.calls[1] as [unknown, unknown, Record<string, unknown>]
    expect(escaped.$or).toEqual([{ number: { $ilike: '%50\\%\\_%' } }, { description: { $ilike: '%50\\%\\_%' } }])
  })
})
