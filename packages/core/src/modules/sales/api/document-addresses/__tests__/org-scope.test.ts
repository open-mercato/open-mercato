/** @jest-environment node */
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import '../route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({ makeCrudRoute: jest.fn(() => ({})) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const config = jest.mocked(makeCrudRoute).mock.calls[0][0]
const beforeList = config.hooks!.beforeList!
const afterList = config.hooks!.afterList!
const createMapInput = config.actions!.create!.mapInput!
const updateMapInput = config.actions!.update!.mapInput!
const deleteMapInput = config.actions!.delete!.mapInput!

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_HOME = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'
const DOC_ID = '55555555-5555-4555-8555-555555555555'

describe('sales document-addresses authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(findWithDecryption).mockResolvedValue([])
  })

  it('resolves document kind and RBAC check from authorized organizationIds (org B) instead of raw home auth.orgId (org A)', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const resolveFeatureOrganizationAccess = jest.fn(async () => ({
      unrestricted: false,
      filterOrganizationIds: (candidates: { id: string }[]) =>
        candidates.filter(({ id }) => id === ORG_B).map(({ id }) => id),
    }))
    const find = jest.fn(async () => [{ id: ORG_B, ancestorIds: [] }])
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: DOC_ID } as never)

    const ctx = {
      auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_HOME },
      selectedOrganizationId: null,
      organizationIds: [ORG_B],
      organizationScope: {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
      },
      container: {
        resolve: (token: string) =>
          token === 'rbacService' ? { userHasAllFeatures, resolveFeatureOrganizationAccess } : { find },
      },
    } as unknown as CrudCtx

    await beforeList({ documentId: DOC_ID }, ctx)

    expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
    const [, , where, , decryptScope] = jest.mocked(findOneWithDecryption).mock.calls[0]
    expect(where).toEqual({ id: DOC_ID, tenantId: TENANT_ID, organizationId: ORG_B })
    expect(decryptScope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_B })
    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-1', ['sales.orders.view'], {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith('staff-1', ['sales.orders.view'], {
      tenantId: TENANT_ID,
    })
    expect(ctx.organizationIds).toEqual([ORG_B])
  })

  it('still narrows multi-org organizationIds via resolveFeatureScopedOrganizationIds even when raw auth.orgId is present', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const resolveFeatureOrganizationAccess = jest.fn(async () => ({
      unrestricted: false,
      filterOrganizationIds: (candidates: { id: string }[]) =>
        candidates.filter(({ id }) => id === ORG_B).map(({ id }) => id),
    }))
    const find = jest.fn(async () => [
      { id: ORG_B, ancestorIds: [] },
      { id: ORG_C, ancestorIds: [] },
    ])

    const ctx = {
      auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_HOME },
      selectedOrganizationId: null,
      organizationIds: [ORG_B, ORG_C],
      organizationScope: {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_B, ORG_C],
        allowedIds: [ORG_B, ORG_C],
      },
      container: {
        resolve: (token: string) =>
          token === 'rbacService' ? { userHasAllFeatures, resolveFeatureOrganizationAccess } : { find },
      },
    } as unknown as CrudCtx

    await beforeList({ documentId: DOC_ID, documentKind: 'order' }, ctx)

    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-1', ['sales.orders.view'], {
      tenantId: TENANT_ID,
      organizationId: null,
    })
    expect(ctx.organizationIds).toEqual([ORG_B])
  })

  it.each([
    ['empty organizationIds', { organizationIds: [] as string[], selectedOrganizationId: null }],
    [
      'empty organizationScope',
      {
        organizationIds: null,
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
      },
    ],
    [
      'rejected selection',
      {
        selectedOrganizationId: null,
        organizationIds: [],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [],
          allowedIds: [ORG_B],
          selectionRejected: true,
        },
      },
    ],
    [
      'unresolved tenantless organizationScope (tenantId: null) for non-superadmin',
      {
        selectedOrganizationId: null,
        organizationIds: null,
        organizationScope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
      },
    ],
    [
      'missing org scope with raw home auth.orgId',
      {
        selectedOrganizationId: null,
        organizationIds: null,
        organizationScope: null,
      },
    ],
  ])('fails closed with 403 and zero document lookups on %s', async (_label, overrides) => {
    const userHasAllFeatures = jest.fn(async () => true)
    const ctx = {
      auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_HOME },
      container: {
        resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeatures } : {}),
      },
      ...overrides,
    } as unknown as CrudCtx

    await expect(beforeList({ documentId: DOC_ID }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('skips custom value enrichment for items outside authorized organizationIds and on empty scope', async () => {
    const payload = {
      items: [
        { id: 'addr-home', organization_id: ORG_HOME },
        { id: 'addr-b', organization_id: ORG_B },
      ],
    }

    await afterList(
      payload,
      {
        query: { documentId: DOC_ID, page: 1, pageSize: 50 },
        auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_HOME },
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_B],
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
        },
        container: { resolve: () => ({}) },
      } as never,
    )

    expect(findWithDecryption).toHaveBeenCalledTimes(1)
    const [, , where, , scope] = jest.mocked(findWithDecryption).mock.calls[0]
    expect(where).toMatchObject({ id: { $in: ['addr-b'] }, tenantId: TENANT_ID, organizationId: ORG_B })
    expect(scope).toEqual({ tenantId: TENANT_ID, organizationId: ORG_B })

    jest.mocked(findWithDecryption).mockClear()
    await afterList(
      payload,
      {
        query: { documentId: DOC_ID, page: 1, pageSize: 50 },
        auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_HOME },
        selectedOrganizationId: ORG_HOME,
        organizationIds: [ORG_B],
        organizationScope: null,
        container: { resolve: () => ({}) },
      } as never,
    )
    expect(findWithDecryption).not.toHaveBeenCalled()

    jest.mocked(findWithDecryption).mockClear()
    await afterList(
      payload,
      {
        query: { documentId: DOC_ID, page: 1, pageSize: 50 },
        auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_HOME },
        selectedOrganizationId: null,
        organizationIds: [],
        organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
        container: { resolve: () => ({}) },
      } as never,
    )
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('rejects create/update/delete mapInput with 403 when organization scope is empty or rejected', async () => {
    const emptyCtx = {
      auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_HOME },
      selectedOrganizationId: null,
      organizationIds: [],
      organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
      container: { resolve: () => ({ userHasAllFeatures: jest.fn(async () => true) }) },
    } as unknown as CrudCtx

    await expect(
      createMapInput({
        raw: { documentId: DOC_ID, documentKind: 'order', addressLine1: '123 St' },
        ctx: emptyCtx,
      } as never),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      updateMapInput({
        raw: { id: '66666666-6666-4666-8666-666666666666', documentId: DOC_ID, documentKind: 'order', addressLine1: '123 St' },
        ctx: emptyCtx,
      } as never),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      deleteMapInput({
        parsed: { query: { id: '66666666-6666-4666-8666-666666666666', documentId: DOC_ID, documentKind: 'order' } },
        ctx: emptyCtx,
      } as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })
})
