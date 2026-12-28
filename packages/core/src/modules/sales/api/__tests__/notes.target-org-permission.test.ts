import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import '../notes/route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({ makeCrudRoute: jest.fn(() => ({})) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const config = jest.mocked(makeCrudRoute).mock.calls[0][0]
const beforeList = config.hooks!.beforeList!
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
const NOTE_A = '66666666-6666-4666-8666-666666666666'
const NOTE_B = '77777777-7777-4777-8777-777777777777'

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

describe('sales notes target-organization permission checks (issue #14640)', () => {
  beforeEach(() => {
    jest.mocked(findOneWithDecryption).mockReset()
  })

  it('checks manage permission in input.organizationId on create, not the selected organization', async () => {
    const { ctx, userHasAllFeatures } = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })

    await expect(
      createMapInput({
        raw: {
          organizationId: ORG_A,
          contextType: 'order',
          contextId: ORDER_A,
          body: 'Cross-org note',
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
        contextType: 'order',
        contextId: ORDER_B,
        body: 'Permitted org note',
      },
      ctx,
    } as never)
    expect(allowedInput).toMatchObject({ organizationId: ORG_B, contextId: ORDER_B, body: 'Permitted org note' })
    expect(userHasAllFeatures).toHaveBeenLastCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
  })

  it('checks manage permission in note.organizationId on update, not the selected organization', async () => {
    const { ctx, userHasAllFeatures } = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: NOTE_A,
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      contextType: 'order',
    })

    await expect(
      updateMapInput({
        raw: { id: NOTE_A, body: 'Tampered' },
        ctx,
      } as never),
    ).rejects.toMatchObject({ status: 403, body: { error: 'Forbidden', requiredFeatures: ['sales.orders.manage'] } })

    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })

    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: NOTE_B,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      contextType: 'quote',
    })

    const allowedInput = await updateMapInput({
      raw: { id: NOTE_B, body: 'Updated' },
      ctx,
    } as never)
    expect(allowedInput).toMatchObject({ id: NOTE_B, body: 'Updated' })
    expect(userHasAllFeatures).toHaveBeenLastCalledWith('staff-user-1', ['sales.quotes.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
  })

  it('checks manage permission in note.organizationId on delete, not the selected organization', async () => {
    const { ctx, userHasAllFeatures } = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: NOTE_A,
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      contextType: 'order',
    })

    await expect(
      deleteMapInput({
        parsed: { query: { id: NOTE_A } },
        ctx,
      } as never),
    ).rejects.toMatchObject({ status: 403, body: { error: 'Forbidden', requiredFeatures: ['sales.orders.manage'] } })

    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })

    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: NOTE_B,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      contextType: 'invoice',
    })

    const allowedInput = await deleteMapInput({
      parsed: { query: { id: NOTE_B } },
      ctx,
    } as never)
    expect(allowedInput).toEqual({ id: NOTE_B })
    expect(userHasAllFeatures).toHaveBeenLastCalledWith('staff-user-1', ['sales.invoices.manage'], {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
  })

  it('scopes note permission lookup by actor tenantId for non-superadmins', async () => {
    const { ctx, userHasAllFeatures } = buildContext({ selectedOrganizationId: ORG_B, permittedOrgs: [ORG_B] })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)

    await expect(
      updateMapInput({
        raw: { id: NOTE_A, body: 'Cross-tenant probe' },
        ctx,
      } as never),
    ).rejects.toMatchObject({ status: 404 })

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: NOTE_A, tenantId: TENANT_ID },
      { fields: ['id', 'tenantId', 'organizationId', 'contextType'] },
      expect.objectContaining({ tenantId: TENANT_ID }),
    )
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('omits tenant filter only for tenant-less superadmin lookup and scopes tenant-bound superadmin to actor tenant', async () => {
    const tenantless = buildContext({
      tenantId: null,
      selectedOrganizationId: ORG_B,
      allowedIds: null,
      isSuperAdmin: true,
    })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: NOTE_A,
      tenantId: FOREIGN_TENANT_ID,
      organizationId: ORG_A,
      contextType: 'order',
    })

    const input = await updateMapInput({
      raw: { id: NOTE_A, tenantId: FOREIGN_TENANT_ID, body: 'Superadmin edit' },
      ctx: tenantless.ctx,
    } as never)

    expect(input).toMatchObject({ id: NOTE_A, body: 'Superadmin edit' })
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: NOTE_A },
      { fields: ['id', 'tenantId', 'organizationId', 'contextType'] },
      expect.objectContaining({ tenantId: undefined }),
    )
    expect(tenantless.userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.manage'], {
      tenantId: FOREIGN_TENANT_ID,
      organizationId: ORG_A,
    })

    const tenantBound = buildContext({
      tenantId: TENANT_ID,
      selectedOrganizationId: ORG_B,
      allowedIds: null,
      isSuperAdmin: true,
    })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)

    await expect(
      updateMapInput({
        raw: { id: NOTE_A, body: 'Cross-tenant superadmin with bound tenant' },
        ctx: tenantBound.ctx,
      } as never),
    ).rejects.toMatchObject({ status: 404 })

    expect(findOneWithDecryption).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      { id: NOTE_A, tenantId: TENANT_ID },
      { fields: ['id', 'tenantId', 'organizationId', 'contextType'] },
      expect.objectContaining({ tenantId: TENANT_ID }),
    )
    expect(tenantBound.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('keeps list permission check in the selected organization (distinct from home org)', async () => {
    const { ctx, userHasAllFeatures } = buildContext({
      homeOrganizationId: HOME_ORG,
      selectedOrganizationId: ORG_B,
      permittedOrgs: [ORG_B],
    })

    await beforeList({ contextType: 'order' }, ctx)

    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['sales.orders.view'], {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
  })
})
