/** @jest-environment node */
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { GET } from '../route'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { DefaultCatalogPricingService } from '@open-mercato/core/modules/catalog/services/catalogPricingService'
import { DefaultCatalogBuyerPricingService } from '@open-mercato/core/modules/catalog/services/catalogBuyerPricingService'
import { customerReferenceReader, type CustomerReferenceReader } from '@open-mercato/core/modules/customers/services/customerReferenceReader'

const uuid = (digit: number) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`
const tenantId = uuid(1)
const organizationId = uuid(2)
const product = uuid(3)
const variant = uuid(4)
const siblingVariant = uuid(5)
const acme = uuid(6)
const dana = uuid(7)
const walkIn = uuid(8)
const webChannel = uuid(9)
const otherOrganizationCustomer = 'aaaaaaaa-1111-4111-8111-111111111111'

const listKind = { id: 'kind-list', code: 'regular', displayMode: 'excluding-tax', isPromotion: false }
const tierKind = { ...listKind, id: 'kind-tier', code: 'tier' }
const wholesaleKind = { ...listKind, id: 'kind-wholesale', code: 'wholesale' }
const price = (id: string, unitPriceNet: string | null, extra: Record<string, unknown> = {}) => ({
  id, unitPriceNet, unitPriceGross: null, taxRate: null, currencyCode: 'USD', minQuantity: 1, maxQuantity: null,
  product, variant: null, offer: null, priceKind: listKind, tenantId, organizationId, ...extra,
})
// Selection scores by hand (catalog/AGENTS.md): list 2, volume 3+1=4, contract 2+4=6,
// contract from 50 pieces 2+4+1=7, contract on the web channel 2+4+5=11.
const basePrices = [
  price('list', '100.00'),
  price('volume', '92.00', { minQuantity: 10, priceKind: tierKind }),
  price('contract', '85.50', { customerId: acme }),
  price('contract-50', '79.00', { customerId: acme, minQuantity: 50 }),
  price('contract-web', '70.00', { customerId: acme, channelId: webChannel }),
  price('contract-eur', '60.00', { customerId: acme, currencyCode: 'EUR' }),
  price('another-customer', '50.00', { customerId: uuid(0) }),
  price('sibling-variant', '40.00', { variant: siblingVariant }),
  price('another-organization', '30.00', { customerId: acme, organizationId: uuid(0) }),
]

let mockPrices: Array<Record<string, unknown>> = []
let mockCustomers: Array<Record<string, unknown>> = []
let mockServices: Record<string, unknown> = {}
const mockPermissions = new Set<string>()
const inScope = (where: Record<string, unknown>) => (row: Record<string, unknown>) =>
  row.tenantId === where.tenantId && row.organizationId === where.organizationId

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
    mockPrices.filter(inScope(where)),
  findOneWithDecryption: async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
    mockCustomers.filter(inScope(where)).find((row) => row.id === where.id && !row.deletedAt) ?? null,
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (key: string) => mockServices[key] }),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(),
}))

const request = async (query: Record<string, string> = {}) => {
  const params = new URLSearchParams({
    kind: 'quote', customerId: acme, currencyCode: 'USD', productId: product, variantId: variant, quantity: '1', ...query,
  })
  const response = await GET(new Request(`http://localhost/api/sales/buyer-price?${params}`))
  return { status: response.status, body: await response.json() }
}
const resolvedPriceId = async (query: Record<string, string> = {}) => (await request(query)).body.price?.priceId ?? null

beforeEach(() => {
  mockPermissions.clear()
  mockPermissions.add('sales.quotes.manage')
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user', tenantId, orgId: organizationId })
  jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockResolvedValue(organizationId)
  mockPrices = basePrices
  mockCustomers = [
    { id: acme, kind: 'company', tenantId, organizationId },
    { id: dana, kind: 'person', tenantId, organizationId, personProfile: { company: { id: acme } } },
    { id: walkIn, kind: 'person', tenantId, organizationId, personProfile: { company: null } },
    { id: otherOrganizationCustomer, kind: 'company', tenantId, organizationId: uuid(0) },
  ]
  mockServices = {
    em: {},
    customerReferenceReader,
    catalogBuyerPricingService: new DefaultCatalogBuyerPricingService(new DefaultCatalogPricingService(null)),
    rbacService: { userHasAllFeatures: async (_user: string, features: string[]) => features.every((feature) => mockPermissions.has(feature)) },
  }
})

it.each([
  ['a contract price over the list price', { quantity: '1' }, 'contract'],
  ['a contract price over a generic volume tier', { quantity: '10' }, 'contract'],
  ['the contract price just below its tier', { quantity: '49' }, 'contract'],
  ['the contract tier at its first quantity', { quantity: '50' }, 'contract-50'],
  ['the contract price of the document channel', { channelId: webChannel }, 'contract-web'],
  ['the contract price in the document currency', { currencyCode: 'EUR' }, 'contract-eur'],
  ['the company contract for a person of that company', { customerId: dana }, 'contract'],
  ['the list price for a customer without a contract', { customerId: walkIn }, 'list'],
  ['the generic tier for a customer without a contract', { customerId: walkIn, quantity: '10' }, 'volume'],
])('resolves %s', async (_case, query, expected) => {
  expect(await resolvedPriceId(query)).toBe(expected)
})

it.each([
  ['currency', { currencyCode: 'GBP' }],
  ['product quantity', { customerId: walkIn, quantity: '0.5' }],
  ['customer in this organization', { customerId: otherOrganizationCustomer }],
])('returns no price without a matching %s', async (_case, query) => {
  expect(await request(query)).toEqual({ status: 200, body: { price: null } })
})

it('returns no suggestion for a registered legacy customer reader', async () => {
  const legacyReader: CustomerReferenceReader = { ...customerReferenceReader }
  delete legacyReader.resolveBuyerCustomerIds
  mockServices.customerReferenceReader = legacyReader
  expect(await request()).toEqual({ status: 200, body: { price: null } })
})

it('ignores a company that is no longer live', async () => {
  mockCustomers = mockCustomers.map((row) => (row.id === acme ? { ...row, deletedAt: new Date() } : row))
  expect(await resolvedPriceId({ customerId: dana })).toBe('list')
})

it('applies the customer groups and the price kind of their terms', async () => {
  const resolveGroups = jest.fn(async () => ({ groupIds: ['wholesale'] }))
  const resolveTerms = jest.fn(async () => ({ priceKindId: wholesaleKind.id }))
  mockServices.customerGroupsService = { resolveGroups, resolveTerms }
  expect(await resolvedPriceId({ customerId: dana })).toBeNull()
  expect(resolveGroups).toHaveBeenCalledWith(expect.objectContaining({ customerId: dana, customerIds: [dana, acme], tenantId }))
  expect(resolveTerms).toHaveBeenCalledWith(expect.objectContaining({
    customerId: dana,
    customerIds: [dana, acme],
    tenantId,
    groupIds: ['wholesale'],
    organizationId,
  }))

  mockPrices = [...basePrices, price('wholesale', '88.00', { priceKind: wholesaleKind, customerGroupId: 'wholesale' })]
  expect(await resolvedPriceId({ customerId: dana })).toBe('wholesale')
})

it('returns null when catalogBuyerPricingService is not registered', async () => {
  delete mockServices.catalogBuyerPricingService
  expect(await request()).toEqual({ status: 200, body: { price: null } })
})

it('enforces organization scope errors and forwards cookie-clearing headers', async () => {
  jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockResolvedValueOnce(null)
  expect((await request()).status).toBe(400)

  jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockRejectedValueOnce(
    new CrudHttpError(422, { error: 'Organization unavailable' }, {
      headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0' },
    }),
  )
  const params = new URLSearchParams({
    kind: 'quote', customerId: acme, currencyCode: 'USD', productId: product, quantity: '1',
  })
  const response = await GET(new Request(`http://localhost/api/sales/buyer-price?${params}`))
  expect(response.status).toBe(422)
  expect(response.headers.get('set-cookie')).toContain('om_selected_org=')
})

it('names the side the row carries, and skips a zero price', async () => {
  expect((await request()).body.price).toEqual({ priceId: 'contract', priceMode: 'net' })
  mockPrices = [price('gross-only', null, { unitPriceGross: '105.17' })]
  expect((await request()).body.price).toEqual({ priceId: 'gross-only', priceMode: 'gross' })
  mockPrices = [price('free', '0')]
  expect((await request()).body.price).toBeNull()
})

it.each([
  ['customerId', dana],
  ['productId', uuid(0)],
  ['quantity', '2'],
])('rejects repeated %s values', async (key, value) => {
  const params = new URLSearchParams({
    kind: 'quote', customerId: acme, currencyCode: 'USD', productId: product, quantity: '1',
  })
  params.append(key, value)
  const response = await GET(new Request(`http://localhost/api/sales/buyer-price?${params}`))
  expect(response.status).toBe(400)
})

it('requires a session, the manage feature of the document kind and a valid query', async () => {
  expect((await request({ kind: 'order' })).status).toBe(403)
  expect((await request({ quantity: '0' })).status).toBe(400)
  expect((await request({ customerId: 'acme' })).status).toBe(400)
  jest.mocked(getAuthFromRequest).mockResolvedValue(null)
  expect((await request()).status).toBe(401)
})
