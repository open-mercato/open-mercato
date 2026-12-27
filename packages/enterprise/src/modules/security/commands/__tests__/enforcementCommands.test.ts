import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { EnforcementAudience, EnforcementScope } from '../../data/entities'
import '../createEnforcementPolicy'
import '../updateEnforcementPolicy'
import '../deleteEnforcementPolicy'

function buildContext(opts: {
  auth: Record<string, unknown>
  aclIsSuperAdmin?: boolean
  featureOrganizations?: string[] | null
  existingPolicy?: { id: string; audience?: string } | null
  createPolicy?: jest.Mock
  updatePolicy?: jest.Mock
  deletePolicy?: jest.Mock
}) {
  const organizations = opts.featureOrganizations === undefined ? null : opts.featureOrganizations
  const em = {
    find: jest.fn(async () => (organizations ?? []).map((id) => ({ id, ancestorIds: [] }))),
  }
  const resolveFeatureOrganizationAccess = jest.fn(async (_userId: string, required: readonly string[]) => (
    organizations === null
      ? {
          unrestricted: true,
          filterOrganizationIds: (candidates: readonly { id: string }[]) =>
            candidates.map((candidate) => candidate.id),
        }
      : {
          unrestricted: false,
          filterOrganizationIds: (candidates: readonly { id: string }[]) =>
            candidates
              .filter((candidate) => organizations.includes(candidate.id))
              .map((candidate) => candidate.id),
        }
  ))
  return {
    auth: opts.auth,
    resolveFeatureOrganizationAccess,
    container: {
      resolve: (name: string) => {
        if (name === 'rbacService') {
          return {
            loadAcl: async () => ({ isSuperAdmin: opts.aclIsSuperAdmin === true }),
            resolveFeatureOrganizationAccess,
          }
        }
        if (name === 'em') return em
        if (name === 'mfaEnforcementService') {
          return {
            getPolicyById: async () => opts.existingPolicy ?? null,
            ...(opts.createPolicy ? { createPolicy: opts.createPolicy } : {}),
            ...(opts.updatePolicy ? { updatePolicy: opts.updatePolicy } : {}),
            ...(opts.deletePolicy ? { deletePolicy: opts.deletePolicy } : {}),
          }
        }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    },
  } as never
}

describe('security enforcement commands', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test.each(['create', 'update', 'delete'] as const)('%s command does not elevate a raw superadmin hint when scoped RBAC denies it', async (action) => {
    const handler = commandRegistry.get(`security.enforcement.${action}`)
    const policyId = '55555555-5555-4555-8555-555555555555'
    const service = jest.fn().mockResolvedValue({ id: policyId })
    const context = buildContext({
      auth: { sub: 'restricted-admin', tenantId: 'tenant-1', orgId: null, isSuperAdmin: true },
      createPolicy: service,
      updatePolicy: service,
      deletePolicy: service,
    })
    const input = action === 'create'
      ? { scope: EnforcementScope.PLATFORM, isEnforced: true }
      : action === 'update'
        ? { id: policyId, data: { isEnforced: true } }
        : { id: policyId }

    await handler!.execute(input, context)

    expect(service).toHaveBeenCalledTimes(1)
    expect(service.mock.calls[0].at(-1)).toMatchObject({ isSuperAdmin: false })
  })

  test('create command forwards a scope built from ctx.auth to the service', async () => {
    const handler = commandRegistry.get('security.enforcement.create')
    expect(handler).toBeTruthy()

    const createPolicy = jest.fn().mockResolvedValue({ id: 'policy-1' })

    await handler!.execute(
      {
        scope: EnforcementScope.TENANT,
        tenantId: '11111111-1111-4111-8111-111111111111',
        isEnforced: true,
      },
      buildContext({
        auth: {
          sub: 'admin-1',
          tenantId: '11111111-1111-4111-8111-111111111111',
          orgId: '22222222-2222-4222-8222-222222222222',
          isSuperAdmin: false,
        },
        createPolicy,
      }),
    )

    expect(createPolicy).toHaveBeenCalledTimes(1)
    expect(createPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ scope: EnforcementScope.TENANT, tenantId: '11111111-1111-4111-8111-111111111111' }),
      'admin-1',
      {
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: null,
        isSuperAdmin: false,
        allowedOrganizationIds: null,
      },
    )
  })

  test('create command treats missing isSuperAdmin as false and missing orgId as null', async () => {
    const handler = commandRegistry.get('security.enforcement.create')
    const createPolicy = jest.fn().mockResolvedValue({ id: 'policy-2' })

    await handler!.execute(
      {
        scope: EnforcementScope.TENANT,
        tenantId: '33333333-3333-4333-8333-333333333333',
        isEnforced: true,
      },
      buildContext({
        auth: {
          sub: 'admin-2',
          tenantId: '33333333-3333-4333-8333-333333333333',
          // orgId and isSuperAdmin omitted
        },
        createPolicy,
      }),
    )

    expect(createPolicy).toHaveBeenCalledWith(
      expect.any(Object),
      'admin-2',
      { tenantId: '33333333-3333-4333-8333-333333333333', organizationId: null, isSuperAdmin: false, allowedOrganizationIds: null },
    )
  })

  test('create command builds superadmin scope when scoped RBAC grants it', async () => {
    const handler = commandRegistry.get('security.enforcement.create')
    const createPolicy = jest.fn().mockResolvedValue({ id: 'policy-3' })

    await handler!.execute(
      { scope: EnforcementScope.PLATFORM, isEnforced: true },
      buildContext({
        aclIsSuperAdmin: true,
        auth: {
          sub: 'root-1',
          tenantId: null,
          orgId: null,
          isSuperAdmin: true,
        },
        createPolicy,
      }),
    )

    expect(createPolicy).toHaveBeenCalledWith(
      expect.any(Object),
      'root-1',
      { tenantId: null, organizationId: null, isSuperAdmin: true, allowedOrganizationIds: null },
    )
  })

  test('create command maps service 403 error to CrudHttpError', async () => {
    const handler = commandRegistry.get('security.enforcement.create')
    const error = Object.assign(new Error('Insufficient scope for enforcement policy'), {
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
    })
    const createPolicy = jest.fn().mockRejectedValue(error)

    await expect(
      handler!.execute(
        {
          scope: EnforcementScope.PLATFORM,
          isEnforced: false,
        },
        buildContext({
          auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false },
          createPolicy,
        }),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Insufficient scope for enforcement policy' },
    })
  })

  test('create command rejects with 401 when ctx.auth.sub is missing', async () => {
    const handler = commandRegistry.get('security.enforcement.create')
    const createPolicy = jest.fn()

    await expect(
      handler!.execute(
        {
          scope: EnforcementScope.TENANT,
          tenantId: '44444444-4444-4444-8444-444444444444',
          isEnforced: true,
        },
        buildContext({ auth: {}, createPolicy }),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 401,
    })
    expect(createPolicy).not.toHaveBeenCalled()
  })

  const policyId = '55555555-5555-4555-8555-555555555555'

  test('update command forwards a scope built from ctx.auth to the service', async () => {
    const handler = commandRegistry.get('security.enforcement.update')
    expect(handler).toBeTruthy()

    const updatePolicy = jest.fn().mockResolvedValue({ id: policyId })

    await handler!.execute(
      {
        id: policyId,
        data: { isEnforced: false },
      },
      buildContext({
        auth: {
          sub: 'admin-1',
          tenantId: '11111111-1111-4111-8111-111111111111',
          orgId: '22222222-2222-4222-8222-222222222222',
          isSuperAdmin: false,
        },
        updatePolicy,
      }),
    )

    expect(updatePolicy).toHaveBeenCalledTimes(1)
    expect(updatePolicy).toHaveBeenCalledWith(
      policyId,
      expect.objectContaining({ isEnforced: false }),
      'admin-1',
      {
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: null,
        isSuperAdmin: false,
        allowedOrganizationIds: null,
      },
    )
  })

  test('update command treats missing isSuperAdmin as false and missing orgId as null', async () => {
    const handler = commandRegistry.get('security.enforcement.update')
    const updatePolicy = jest.fn().mockResolvedValue({ id: policyId })

    await handler!.execute(
      {
        id: policyId,
        data: { isEnforced: true },
      },
      buildContext({
        auth: {
          sub: 'admin-2',
          tenantId: '33333333-3333-4333-8333-333333333333',
          // orgId and isSuperAdmin omitted
        },
        updatePolicy,
      }),
    )

    expect(updatePolicy).toHaveBeenCalledWith(
      policyId,
      expect.any(Object),
      'admin-2',
      { tenantId: '33333333-3333-4333-8333-333333333333', organizationId: null, isSuperAdmin: false, allowedOrganizationIds: null },
    )
  })

  test('update command builds superadmin scope when scoped RBAC grants it', async () => {
    const handler = commandRegistry.get('security.enforcement.update')
    const updatePolicy = jest.fn().mockResolvedValue({ id: policyId })

    await handler!.execute(
      {
        id: policyId,
        data: { scope: EnforcementScope.PLATFORM, tenantId: null },
      },
      buildContext({
        aclIsSuperAdmin: true,
        auth: {
          sub: 'root-1',
          tenantId: null,
          orgId: null,
          isSuperAdmin: true,
        },
        updatePolicy,
      }),
    )

    expect(updatePolicy).toHaveBeenCalledWith(
      policyId,
      expect.any(Object),
      'root-1',
      { tenantId: null, organizationId: null, isSuperAdmin: true, allowedOrganizationIds: null },
    )
  })

  test('update command maps service 403 error to CrudHttpError', async () => {
    const handler = commandRegistry.get('security.enforcement.update')
    const error = Object.assign(new Error('Insufficient scope for enforcement policy'), {
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
    })
    const updatePolicy = jest.fn().mockRejectedValue(error)

    await expect(
      handler!.execute(
        { id: policyId, data: { scope: EnforcementScope.PLATFORM } },
        buildContext({
          auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false },
          updatePolicy,
        }),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Insufficient scope for enforcement policy' },
    })
  })

  test('update command rejects with 401 when ctx.auth.sub is missing', async () => {
    const handler = commandRegistry.get('security.enforcement.update')
    const updatePolicy = jest.fn()

    await expect(
      handler!.execute(
        { id: policyId, data: { isEnforced: false } },
        buildContext({ auth: {}, updatePolicy }),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 401,
    })
    expect(updatePolicy).not.toHaveBeenCalled()
  })

  test('update command rejects with 400 when input fails commandSchema validation', async () => {
    const handler = commandRegistry.get('security.enforcement.update')
    const updatePolicy = jest.fn()

    await expect(
      handler!.execute(
        { id: 'not-a-uuid', data: {} },
        buildContext({
          auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false },
          updatePolicy,
        }),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
    })
    expect(updatePolicy).not.toHaveBeenCalled()
  })

  test('delete command forwards a scope built from ctx.auth to the service', async () => {
    const handler = commandRegistry.get('security.enforcement.delete')
    expect(handler).toBeTruthy()

    const deletePolicy = jest.fn().mockResolvedValue(undefined)

    await handler!.execute(
      { id: policyId },
      buildContext({
        auth: {
          sub: 'admin-1',
          tenantId: '11111111-1111-4111-8111-111111111111',
          orgId: '22222222-2222-4222-8222-222222222222',
          isSuperAdmin: false,
        },
        deletePolicy,
      }),
    )

    expect(deletePolicy).toHaveBeenCalledTimes(1)
    expect(deletePolicy).toHaveBeenCalledWith(policyId, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: null,
      isSuperAdmin: false,
      allowedOrganizationIds: null,
    })
  })

  test('delete command treats missing isSuperAdmin as false and missing orgId as null', async () => {
    const handler = commandRegistry.get('security.enforcement.delete')
    const deletePolicy = jest.fn().mockResolvedValue(undefined)

    await handler!.execute(
      { id: policyId },
      buildContext({
        auth: {
          sub: 'admin-2',
          tenantId: '33333333-3333-4333-8333-333333333333',
        },
        deletePolicy,
      }),
    )

    expect(deletePolicy).toHaveBeenCalledWith(policyId, {
      tenantId: '33333333-3333-4333-8333-333333333333',
      organizationId: null,
      isSuperAdmin: false,
      allowedOrganizationIds: null,
    })
  })

  test('delete command builds superadmin scope when scoped RBAC grants it', async () => {
    const handler = commandRegistry.get('security.enforcement.delete')
    const deletePolicy = jest.fn().mockResolvedValue(undefined)

    await handler!.execute(
      { id: policyId },
      buildContext({
        aclIsSuperAdmin: true,
        auth: { sub: 'root-1', tenantId: null, orgId: null, isSuperAdmin: true },
        deletePolicy,
      }),
    )

    expect(deletePolicy).toHaveBeenCalledWith(policyId, {
      tenantId: null,
      organizationId: null,
      isSuperAdmin: true,
      allowedOrganizationIds: null,
    })
  })

  test('delete command maps service 403 error to CrudHttpError', async () => {
    const handler = commandRegistry.get('security.enforcement.delete')
    const error = Object.assign(new Error('Insufficient scope for enforcement policy'), {
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
    })
    const deletePolicy = jest.fn().mockRejectedValue(error)

    await expect(
      handler!.execute(
        { id: policyId },
        buildContext({
          auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false },
          deletePolicy,
        }),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Insufficient scope for enforcement policy' },
    })
  })

  test('delete command rejects with 401 when ctx.auth.sub is missing', async () => {
    const handler = commandRegistry.get('security.enforcement.delete')
    const deletePolicy = jest.fn()

    await expect(
      handler!.execute(
        { id: policyId },
        buildContext({ auth: {}, deletePolicy }),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 401,
    })
    expect(deletePolicy).not.toHaveBeenCalled()
  })

  test('delete command rejects with 400 when input fails commandSchema validation', async () => {
    const handler = commandRegistry.get('security.enforcement.delete')
    const deletePolicy = jest.fn()

    await expect(
      handler!.execute(
        { id: 'not-a-uuid' },
        buildContext({
          auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false },
          deletePolicy,
        }),
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 400,
    })
    expect(deletePolicy).not.toHaveBeenCalled()
  })

  test.each(['create', 'update', 'delete'] as const)('%s command propagates restricted allowedOrganizationIds and queries portal feature sets for portal policies', async (action) => {
    const handler = commandRegistry.get(`security.enforcement.${action}`)
    const service = jest.fn().mockResolvedValue({ id: policyId })
    const orgB = '66666666-6666-4666-8666-666666666666'
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const context = buildContext({
      auth: { sub: 'portal-admin', tenantId, orgId: orgB, isSuperAdmin: false },
      featureOrganizations: [orgB],
      existingPolicy: { id: policyId, audience: EnforcementAudience.PORTAL },
      createPolicy: service,
      updatePolicy: service,
      deletePolicy: service,
    })
    const input = action === 'create'
      ? { audience: EnforcementAudience.PORTAL, scope: EnforcementScope.ORGANISATION, tenantId, organizationId: orgB, isEnforced: false }
      : action === 'update'
        ? { id: policyId, data: { isEnforced: true } }
        : { id: policyId }

    await handler!.execute(input, context)

    expect(service).toHaveBeenCalledTimes(1)
    expect(service.mock.calls[0].at(-1)).toEqual({
      tenantId,
      organizationId: null,
      isSuperAdmin: false,
      allowedOrganizationIds: [orgB],
    })
    const resolveMock = (context as unknown as { resolveFeatureOrganizationAccess: jest.Mock }).resolveFeatureOrganizationAccess
    expect(resolveMock).toHaveBeenCalledWith('portal-admin', ['security.admin.manage'], { tenantId })
    expect(resolveMock).toHaveBeenCalledWith('portal-admin', ['security.portal_mfa.manage'], { tenantId })
  })
})
