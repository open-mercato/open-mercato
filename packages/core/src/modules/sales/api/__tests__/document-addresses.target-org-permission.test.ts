import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import '../document-addresses/route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({ makeCrudRoute: jest.fn(() => ({})) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const config = jest.mocked(makeCrudRoute).mock.calls[0][0]
const createMapInput = config.actions!.create!.mapInput!
const updateMapInput = config.actions!.update!.mapInput!
const deleteMapInput = config.actions!.delete!.mapInput!

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const HOME_ORG = '88888888-8888-4888-8888-888888888888'
const ORDER_A = '44444444-4444-4444-8444-444444444444'
const ORDER_B = '55555555-5555-4555-8555-555555555555'
const ADDRESS_A = '66666666-6666-4666-8666-666666666666'
const ADDRESS_B = '77777777-7777-4777-8777-777777777777'

function buildContext(options?: {
  tenantId?: string | null
  selectedOrganizationId?: string | null
  homeOrganizationId?: string | null
  allowedIds?: string[] | null
  isSuperAdmin?: boolean
  permittedOrgs?: string[]
}) {
  const permittedOrgs = new Set(options?.permittedOrgs ?? [ORG_B])
  const userHasAllFeatures = jest.fn(async (_sub: string, _features: string[], scope: { organizationId: string | null }) => (
    options?.isSuperAdmin === true || (scope.organizationId != null && permittedOrgs.has(scope.organizationId))
  ))
  const tenantId = options?.tenantId === undefined ? TENANT_ID : options.tenantId
  const selectedOrganizationId = options?.selectedOrganizationId === undefined ? ORG_B : options.selectedOrganizationId
  const homeOrganizationId = options?.homeOrganizationId === undefined ? HOME_ORG : options.homeOrganizationId
  const ctx = {
    auth: {
      sub: 'staff-user-1',
      tenantId,
      orgId: homeOrganizationId,
      ...(options?.isSuperAdmin ? { isSuperAdmin: true } : {}),
    },
    selectedOrganizationId,
    organizationScope: {
      tenantId,
      selectedId: selectedOrganizationId,
      allowedIds: options?.allowedIds === undefined ? [ORG_A, ORG_B] : options.allowedIds,
      filterIds: selectedOrganizationId ? [selectedOrganizationId] : [ORG_A, ORG_B],
    },
    container: {
      resolve: (name: string) => (name === 'rbacService' ? { userHasAllFeatures } : {}),
    },
  } as unknown as CrudCtx
  return { ctx, userHasAllFeatures }
}

describe('sales document-addresses target-organization permission checks (issue #14640)', () => {
  beforeEach(() => {
    jest.mocked(findOneWithDecryption).mockReset()
  })

  it('checks manage permission in input.organizationId on create, not the selected organization', async () => {
    const { ctx, userHasAllFeatures } = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })

    await expect(
      createMapInput({
        raw: {
          organizationId: ORG_A,
          documentId: ORDER_A,
          documentKind: 'order',
          addressLine1: '123 Cross Org St',
        },
        ctx,
      } as never),
    ).rejects.toMatchObject({ status: 403, body: { error: 'Forbidden', requiredFeatures: ['sales.orders.manage'] } })

    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })

    const allowedInput = await createMapInput({
      raw: {
        organizationId: ORG_B,
        documentId: ORDER_B,
        documentKind: 'quote',
        addressLine1: '456 Permitted St',
      },
      ctx,
    } as never)
    expect(allowedInput).toMatchObject({ organizationId: ORG_B, documentId: ORDER_B, documentKind: 'quote' })
    expect(userHasAllFeatures).toHaveBeenLastCalledWith('staff-user-1', ['sales.quotes.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
  })

  it('checks manage permission in input.organizationId on update, not the selected organization', async () => {
    const { ctx, userHasAllFeatures } = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: ADDRESS_A,
      documentKind: 'order',
    })

    await expect(
      updateMapInput({
        raw: {
          id: ADDRESS_A,
          organizationId: ORG_A,
          documentId: ORDER_A,
          documentKind: 'order',
          addressLine1: 'Tampered Ave',
        },
        ctx,
      } as never),
    ).rejects.toMatchObject({ status: 403, body: { error: 'Forbidden', requiredFeatures: ['sales.orders.manage'] } })

    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })

    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: ADDRESS_B,
      documentKind: 'order',
    })

    const allowedInput = await updateMapInput({
      raw: {
        id: ADDRESS_B,
        organizationId: ORG_B,
        documentId: ORDER_B,
        documentKind: 'order',
        addressLine1: 'Updated Ave',
      },
      ctx,
    } as never)
    expect(allowedInput).toMatchObject({ id: ADDRESS_B, organizationId: ORG_B, addressLine1: 'Updated Ave' })
    expect(userHasAllFeatures).toHaveBeenLastCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
  })

  it('checks both existing and target document kind manage permissions in input.organizationId on cross-kind update', async () => {
    const { ctx, userHasAllFeatures } = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: ADDRESS_A,
      documentKind: 'quote',
    })

    await expect(
      updateMapInput({
        raw: {
          id: ADDRESS_A,
          organizationId: ORG_A,
          documentId: ORDER_A,
          documentKind: 'order',
          addressLine1: 'Cross-kind Ave',
        },
        ctx,
      } as never),
    ).rejects.toMatchObject({
      status: 403,
      body: { error: 'Forbidden', requiredFeatures: ['sales.quotes.manage', 'sales.orders.manage'] },
    })

    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.quotes.manage', 'sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })
  })

  it('rejects foreign tenantId for non-superadmin and forwards target tenantId for superadmin', async () => {
    const nonSuper = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })

    await expect(
      createMapInput({
        raw: {
          tenantId: FOREIGN_TENANT_ID,
          organizationId: ORG_B,
          documentId: ORDER_B,
          documentKind: 'order',
          addressLine1: 'Foreign tenant attempt',
        },
        ctx: nonSuper.ctx,
      } as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(nonSuper.userHasAllFeatures).not.toHaveBeenCalled()

    const superAdmin = buildContext({
      selectedOrganizationId: ORG_B,
      allowedIds: null,
      isSuperAdmin: true,
    })
    const created = await createMapInput({
      raw: {
        tenantId: FOREIGN_TENANT_ID,
        organizationId: ORG_A,
        documentId: ORDER_A,
        documentKind: 'order',
        addressLine1: 'Superadmin cross-tenant',
      },
      ctx: superAdmin.ctx,
    } as never)
    expect(created).toMatchObject({ tenantId: FOREIGN_TENANT_ID, organizationId: ORG_A })
    expect(superAdmin.userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: FOREIGN_TENANT_ID,
      organizationId: ORG_A,
    })

    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: ADDRESS_A, documentKind: 'order' })
    const updated = await updateMapInput({
      raw: {
        id: ADDRESS_A,
        tenantId: FOREIGN_TENANT_ID,
        organizationId: ORG_A,
        documentId: ORDER_A,
        documentKind: 'order',
        addressLine1: 'Superadmin updated',
      },
      ctx: superAdmin.ctx,
    } as never)
    expect(updated).toMatchObject({ id: ADDRESS_A, tenantId: FOREIGN_TENANT_ID, organizationId: ORG_A })
    expect(superAdmin.userHasAllFeatures).toHaveBeenLastCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: FOREIGN_TENANT_ID,
      organizationId: ORG_A,
    })
  })

  it('checks manage permission in input.organizationId on delete (denies unpermitted org, allows permitted org)', async () => {
    const denied = buildContext({ selectedOrganizationId: ORG_A, permittedOrgs: [ORG_B] })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: ADDRESS_A,
      documentKind: 'order',
    })

    await expect(
      deleteMapInput({
        parsed: {
          query: {
            id: ADDRESS_A,
            documentId: ORDER_A,
            documentKind: 'order',
          },
        },
        ctx: denied.ctx,
      } as never),
    ).rejects.toMatchObject({ status: 403, body: { error: 'Forbidden', requiredFeatures: ['sales.orders.manage'] } })

    expect(denied.userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })

    const allowed = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: ADDRESS_B,
      documentKind: 'order',
    })

    const result = await deleteMapInput({
      parsed: {
        query: {
          id: ADDRESS_B,
          documentId: ORDER_B,
          documentKind: 'order',
        },
      },
      ctx: allowed.ctx,
    } as never)

    expect(result).toMatchObject({
      id: ADDRESS_B,
      documentId: ORDER_B,
      documentKind: 'order',
      organizationId: ORG_B,
    })
    expect(allowed.userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
  })
})
