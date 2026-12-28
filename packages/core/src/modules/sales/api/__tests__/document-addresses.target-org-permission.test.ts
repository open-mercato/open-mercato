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
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const HOME_ORG = '88888888-8888-4888-8888-888888888888'
const ORDER_A = '44444444-4444-4444-8444-444444444444'
const ORDER_B = '55555555-5555-4555-8555-555555555555'
const ADDRESS_A = '66666666-6666-4666-8666-666666666666'
const ADDRESS_B = '77777777-7777-4777-8777-777777777777'

function buildContext(options?: {
  selectedOrganizationId?: string | null
  homeOrganizationId?: string | null
  allowedIds?: string[] | null
  permittedOrgs?: string[]
}) {
  const permittedOrgs = new Set(options?.permittedOrgs ?? [ORG_B])
  const userHasAllFeatures = jest.fn(async (_sub: string, _features: string[], scope: { organizationId: string | null }) => (
    scope.organizationId != null && permittedOrgs.has(scope.organizationId)
  ))
  const selectedOrganizationId = options?.selectedOrganizationId === undefined ? ORG_B : options.selectedOrganizationId
  const homeOrganizationId = options?.homeOrganizationId === undefined ? HOME_ORG : options.homeOrganizationId
  const ctx = {
    auth: {
      sub: 'staff-user-1',
      tenantId: TENANT_ID,
      orgId: homeOrganizationId,
    },
    selectedOrganizationId,
    organizationScope: {
      tenantId: TENANT_ID,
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

  it('checks manage permission in input.organizationId on delete', async () => {
    const { ctx, userHasAllFeatures } = buildContext({ selectedOrganizationId: ORG_A, permittedOrgs: [ORG_B] })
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
        ctx,
      } as never),
    ).rejects.toMatchObject({ status: 403, body: { error: 'Forbidden', requiredFeatures: ['sales.orders.manage'] } })

    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })
  })
})
