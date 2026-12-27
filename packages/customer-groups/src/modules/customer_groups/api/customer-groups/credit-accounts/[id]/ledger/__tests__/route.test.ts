const reportErrorMock = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportErrorMock(...args) }),
}))
const getAuthFromRequestMock = jest.fn()
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))
const em = { fork: () => em }
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (name: string) => (name === 'em' ? em : undefined) }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
const resolveOrganizationScopeMock = jest.fn()
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...args),
}))
const findOneWithDecryptionMock = jest.fn()
const findAndCountWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findAndCountWithDecryption: (...args: unknown[]) => findAndCountWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { CustomerCreditAccount, CustomerCreditLedgerEntry } from '../../../../../../data/entities'
import { GET, metadata } from '../route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333'
const ENTRY_ID = '44444444-4444-4444-8444-444444444444'

function columns(amount: string): MoneyColumns {
  return Object.assign(new MoneyColumns(), { amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })
}

function account(): CustomerCreditAccount {
  return Object.assign(new CustomerCreditAccount(), {
    id: ACCOUNT_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    currencyCode: 'EUR',
    creditLimit: columns('1000'),
  })
}

function entry(overrides: Partial<CustomerCreditLedgerEntry> = {}): CustomerCreditLedgerEntry {
  return Object.assign(new CustomerCreditLedgerEntry(), {
    id: ENTRY_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    creditAccountId: ACCOUNT_ID,
    entryType: 'adjust',
    amount: columns('-25.50'),
    balanceAfter: columns('74.50'),
    sourceType: 'manual',
    sourceId: null,
    relatedEntryId: null,
    linkedOrderId: null,
    idempotencyKey: 'adjust:auto:1',
    createdByActorType: 'staff_user',
    createdByUserId: null,
    note: 'Goodwill credit',
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  })
}

function request(query = '') {
  return new Request(`http://localhost/api/customer_groups/customer-groups/credit-accounts/${ACCOUNT_ID}/ledger${query}`)
}

beforeEach(() => {
  jest.clearAllMocks()
  findWithDecryptionMock.mockResolvedValue([])
  getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID })
  resolveOrganizationScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID })
})

describe('GET credit-accounts/:id/ledger', () => {
  it('requires the credit.view feature', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['customer_groups.credit.view'] })
  })

  it('answers MoneyInput rows newest first with the decrypted note', async () => {
    findOneWithDecryptionMock.mockResolvedValue(account())
    findAndCountWithDecryptionMock.mockResolvedValue([[entry()], 41])

    const response = await GET(request('?page=2&pageSize=20'), { params: { id: ACCOUNT_ID } })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ total: 41, page: 2, pageSize: 20, totalPages: 3 })
    expect(body.items[0]).toMatchObject({
      id: ENTRY_ID,
      amount: { amount: '-25.5', currencyCode: 'EUR' },
      balanceAfter: { amount: '74.5', currencyCode: 'EUR' },
      note: 'Goodwill credit',
      orderId: null,
    })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()

    const [, entity, where, options, scope] = findAndCountWithDecryptionMock.mock.calls[0]
    expect(entity).toBe(CustomerCreditLedgerEntry)
    expect(where).toEqual({ creditAccountId: ACCOUNT_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(options).toEqual({ orderBy: { createdAt: 'desc', id: 'desc' }, limit: 20, offset: 20 })
    expect(scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('resolves the account inside the caller organization scope', async () => {
    findOneWithDecryptionMock.mockResolvedValue(account())
    findAndCountWithDecryptionMock.mockResolvedValue([[], 0])
    await GET(request(), { params: { id: ACCOUNT_ID } })
    expect(findOneWithDecryptionMock.mock.calls[0][2]).toEqual({
      id: ACCOUNT_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
      organizationId: { $in: [ORG_ID] },
    })
  })

  it('answers 404 with the unknown-id body for a foreign or unknown account', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)
    const foreign = await GET(request(), { params: { id: ACCOUNT_ID } })
    expect(foreign.status).toBe(404)
    const malformed = await GET(request(), { params: { id: 'not-a-uuid' } })
    expect(malformed.status).toBe(404)
    expect(await foreign.json()).toEqual(await malformed.json())
    expect(findAndCountWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('refuses a page size above 100', async () => {
    const response = await GET(request('?pageSize=101'), { params: { id: ACCOUNT_ID } })
    expect(response.status).toBe(400)
  })

  it('answers 401 without a session', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)
    const response = await GET(request(), { params: { id: ACCOUNT_ID } })
    expect(response.status).toBe(401)
  })

  it('reports an unexpected failure and answers 500', async () => {
    findOneWithDecryptionMock.mockRejectedValue(new Error('db down'))
    const response = await GET(request(), { params: { id: ACCOUNT_ID } })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Failed to load the credit ledger.' })
    expect(reportErrorMock).toHaveBeenCalledTimes(1)
  })
})


it('rejects explicit empty scope even when the caller has a home organization', async () => {
  resolveOrganizationScopeMock.mockResolvedValue({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID })
  findOneWithDecryptionMock.mockResolvedValue(account())
  const response = await GET(request(), { params: { id: ACCOUNT_ID } })
  expect(response.status).toBe(404)
  expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  expect(findAndCountWithDecryptionMock).not.toHaveBeenCalled()
})

describe('GET credit-accounts/:id/ledger orderId', () => {
  const ORDER_ID = '55555555-5555-4555-8555-555555555555'
  const SOURCE_ORDER_ID = '66666666-6666-4666-8666-666666666666'
  const RESERVE_ID = '77777777-7777-4777-8777-777777777777'
  const RELEASE_ID = '88888888-8888-4888-8888-888888888888'
  const CHECKOUT_ID = '99999999-9999-4999-8999-999999999999'

  async function itemsFor(entries: CustomerCreditLedgerEntry[]) {
    findOneWithDecryptionMock.mockResolvedValue(account())
    findAndCountWithDecryptionMock.mockResolvedValue([entries, entries.length])
    const response = await GET(request(), { params: { id: ACCOUNT_ID } })
    expect(response.status).toBe(200)
    const body = await response.json()
    return body.items as Array<{ id: string; orderId: string | null }>
  }

  it('uses the entry linkedOrderId', async () => {
    const items = await itemsFor([entry({ entryType: 'reserve', sourceType: 'checkout', linkedOrderId: ORDER_ID })])
    expect(items[0].orderId).toBe(ORDER_ID)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('uses the sourceId of an order-sourced entry', async () => {
    const items = await itemsFor([entry({ entryType: 'reserve', sourceType: 'order', sourceId: SOURCE_ORDER_ID })])
    expect(items[0].orderId).toBe(SOURCE_ORDER_ID)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('uses the linkedOrderId of the reservation a release names, read inside the account scope', async () => {
    findWithDecryptionMock.mockResolvedValue([
      entry({ id: RESERVE_ID, entryType: 'reserve', sourceType: 'checkout', sourceId: CHECKOUT_ID, linkedOrderId: ORDER_ID }),
    ])
    const items = await itemsFor([
      entry({ id: RELEASE_ID, entryType: 'release', sourceType: 'checkout', sourceId: CHECKOUT_ID, relatedEntryId: RESERVE_ID, note: 'order_cancelled' }),
    ])
    expect(items[0].orderId).toBe(ORDER_ID)
    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
    const [, entity, where, , scope] = findWithDecryptionMock.mock.calls[0]
    expect(entity).toBe(CustomerCreditLedgerEntry)
    expect(where).toEqual({
      id: { $in: [RESERVE_ID] },
      entryType: 'reserve',
      creditAccountId: ACCOUNT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('reads the related reservations of a page in one query', async () => {
    const otherRelease = '12121212-1212-4212-8212-121212121212'
    await itemsFor([
      entry({ id: RELEASE_ID, entryType: 'release', sourceType: 'checkout', relatedEntryId: RESERVE_ID }),
      entry({ id: otherRelease, entryType: 'release', sourceType: 'checkout', relatedEntryId: RESERVE_ID }),
    ])
    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
    expect(findWithDecryptionMock.mock.calls[0][2].id).toEqual({ $in: [RESERVE_ID] })
  })

  it('answers null when nothing links the entry to an order', async () => {
    const items = await itemsFor([
      entry(),
      entry({ id: RELEASE_ID, entryType: 'release', sourceType: 'checkout', relatedEntryId: RESERVE_ID }),
    ])
    expect(items.map((item) => item.orderId)).toEqual([null, null])
  })
})
