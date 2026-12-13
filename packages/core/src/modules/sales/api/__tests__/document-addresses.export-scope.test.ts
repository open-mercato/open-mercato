import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import '../document-addresses/route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({ makeCrudRoute: jest.fn(() => ({})) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const config = jest.mocked(makeCrudRoute).mock.calls[0][0]
const beforeList = config.hooks!.beforeList!
const buildFilters = config.list!.buildFilters!

function requestContext() {
  const canView = jest.fn(async () => true)
  const ctx = {
    container: { resolve: (name: string) => name === 'rbacService' ? { userHasAllFeatures: canView } : {} },
    auth: { sub: 'staff', tenantId: 'tenant', orgId: 'org' },
    selectedOrganizationId: 'org',
  } as unknown as CrudCtx
  return { ctx, canView }
}

it('retains the authorized document when a full export discards UI filters', async () => {
  const quote = requestContext()
  const order = requestContext()
  const quoteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const orderId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: quoteId })
  await beforeList({ documentId: quoteId, format: 'json', exportScope: 'full' }, quote.ctx)
  await beforeList({ documentId: orderId, documentKind: 'order' }, order.ctx)

  expect(quote.canView).toHaveBeenCalledWith('staff', ['sales.quotes.view'], { tenantId: 'tenant', organizationId: 'org' })
  expect(order.canView).toHaveBeenCalledWith('staff', ['sales.orders.view'], { tenantId: 'tenant', organizationId: 'org' })
  expect(await buildFilters({}, quote.ctx)).toEqual({ document_id: { $eq: quoteId }, document_kind: { $eq: 'quote' } })
  expect(await buildFilters({}, order.ctx)).toEqual({ document_id: { $eq: orderId }, document_kind: { $eq: 'order' } })
  expect(findOneWithDecryption).toHaveBeenCalledTimes(2)
})

it.each([
  ['order', ['order-org']],
  ['quote', ['quote-org']],
  [undefined, []],
] as const)('restricts list and full-export rows to the organizations granting the %s view', async (kind, expectedOrganizations) => {
  const documentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const organizations = [
    { id: 'order-org', ancestorIds: [], feature: 'sales.orders.view' },
    { id: 'quote-org', ancestorIds: [], feature: 'sales.quotes.view' },
  ]
  const visibleIds = organizations.map((organization) => organization.id)
  const find = jest.fn(async () => organizations)
  const rbac = {
    userHasAllFeatures: jest.fn(async () => true),
    resolveFeatureOrganizationAccess: jest.fn(async (_subject: string, required: string[]) => ({
      unrestricted: false,
      filterOrganizationIds: (candidates: { id: string }[]) => candidates.filter(({ id }) =>
        required.every((feature) => organizations.some((entry) => entry.id === id && entry.feature === feature)),
      ).map(({ id }) => id),
    })),
  }
  const ctx = {
    auth: { sub: 'staff', tenantId: 'tenant', orgId: null },
    selectedOrganizationId: null,
    organizationIds: visibleIds,
    container: { resolve: (name: string) => name === 'rbacService' ? rbac : { find } },
  } as unknown as CrudCtx
  const query = { documentId, documentKind: kind }
  await beforeList(query, ctx)
  const filters = { document_id: { $eq: documentId }, ...(kind ? { document_kind: { $eq: kind } } : {}) }
  expect(await buildFilters(query, ctx)).toEqual(filters)
  expect(await buildFilters({}, ctx)).toEqual(filters)
  expect(ctx.organizationIds).toEqual(expectedOrganizations)
  expect(rbac.resolveFeatureOrganizationAccess).toHaveBeenCalledWith(
    'staff', kind ? [`sales.${kind}s.view`] : ['sales.orders.view', 'sales.quotes.view'], { tenantId: 'tenant' },
  )
  expect(find).toHaveBeenCalledWith(expect.anything(), { tenant: 'tenant', deletedAt: null, id: { $in: visibleIds } }, { fields: ['id', 'ancestorIds'] })
})

it('denies a filter build without an authorized request context', async () => {
  await expect(buildFilters({}, requestContext().ctx)).rejects.toMatchObject({ status: 403, body: { error: 'Forbidden' } })
})

it('retains the directory visibility bound for an unrestricted view grant', async () => {
  const ctx = {
    auth: { sub: 'staff', tenantId: 'tenant', orgId: null },
    selectedOrganizationId: null,
    organizationIds: ['visible-org'],
    container: { resolve: () => ({
      userHasAllFeatures: async () => true,
      resolveFeatureOrganizationAccess: async () => ({ unrestricted: true }),
    }) },
  } as unknown as CrudCtx
  await beforeList({ documentId: 'document', documentKind: 'quote' }, ctx)
  expect(ctx.organizationIds).toEqual(['visible-org'])
})
