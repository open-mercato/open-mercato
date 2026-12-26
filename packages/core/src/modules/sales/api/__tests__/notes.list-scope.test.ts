import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import '../notes/route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({ makeCrudRoute: jest.fn(() => ({})) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const config = jest.mocked(makeCrudRoute).mock.calls[0][0]
const beforeList = config.hooks!.beforeList!
const buildFilters = config.list!.buildFilters!

const ORDER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function selectedOrganizationContext(grantedFeatures: string[]) {
  return {
    container: {
      resolve: () => ({
        userHasAllFeatures: async (_subject: string, required: string[]) => (
          required.every((feature) => grantedFeatures.includes(feature))
        ),
      }),
    },
    auth: { sub: 'staff', tenantId: 'tenant', orgId: 'org' },
    selectedOrganizationId: 'org',
    organizationIds: ['org'],
  } as unknown as CrudCtx
}

describe('sales notes list scope', () => {
  it('keeps the authorized document type when a full export drops the query filters', async () => {
    const ctx = selectedOrganizationContext(['sales.orders.view'])
    await beforeList({ contextType: 'order', contextId: ORDER_ID, format: 'json', exportScope: 'full' }, ctx)

    expect(await buildFilters({}, ctx)).toEqual({ context_type: { $eq: 'order' } })
  })

  it('keeps the document type that was derived from the order id', async () => {
    const ctx = selectedOrganizationContext(['sales.orders.view'])
    await beforeList({ orderId: ORDER_ID }, ctx)

    expect(await buildFilters({ orderId: ORDER_ID }, ctx)).toEqual({
      context_type: { $eq: 'order' },
      order_id: { $eq: ORDER_ID },
    })
    expect(await buildFilters({}, ctx)).toEqual({ context_type: { $eq: 'order' } })
  })

  it('refuses a document type the caller may not view', async () => {
    const ctx = selectedOrganizationContext(['sales.orders.view'])

    await expect(beforeList({ contextType: 'quote' }, ctx)).rejects.toMatchObject({ status: 403 })
    await expect(buildFilters({}, ctx)).rejects.toMatchObject({ status: 403 })
  })

  it('exports every document type for a caller who may view all of them', async () => {
    const ctx = selectedOrganizationContext([
      'sales.orders.view', 'sales.quotes.view', 'sales.invoices.manage', 'sales.credit_memos.manage',
    ])
    await beforeList({}, ctx)

    expect(await buildFilters({}, ctx)).toEqual({})
    expect(ctx.organizationIds).toEqual(['org'])
  })

  it('returns only organizations that grant the view when all organizations are selected', async () => {
    const organizations = [{ id: 'org-a', ancestorIds: [] }, { id: 'org-b', ancestorIds: [] }]
    const rbac = {
      userHasAllFeatures: async () => true,
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: (candidates: Array<{ id: string }>) => (
          candidates.filter(({ id }) => id === 'org-b').map(({ id }) => id)
        ),
      })),
    }
    const ctx = {
      auth: { sub: 'staff', tenantId: 'tenant', orgId: null },
      selectedOrganizationId: null,
      organizationIds: null,
      container: { resolve: (name: string) => name === 'rbacService' ? rbac : { find: async () => organizations } },
    } as unknown as CrudCtx

    await beforeList({ contextType: 'order' }, ctx)

    expect(ctx.organizationIds).toEqual(['org-b'])
    expect(rbac.resolveFeatureOrganizationAccess).toHaveBeenCalledWith('staff', ['sales.orders.view'], { tenantId: 'tenant' })
  })
})
