import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { requireSudo, SudoRequiredError } from '../../../../lib/sudo-middleware'
import { GET as getStatus, metadata as statusMetadata } from '../[id]/mfa/status/route'
import { POST as resetMfa, metadata as resetMetadata } from '../[id]/mfa/reset/route'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('../../../../lib/sudo-middleware', () => {
  class MockSudoRequiredError extends Error {
    statusCode = 403
    body = { error: 'sudo_required', message: 'Sudo authentication required' }
    constructor(target: string) {
      super(target)
      this.name = 'SudoRequiredError'
    }
  }
  return {
    requireSudo: jest.fn(),
    SudoRequiredError: MockSudoRequiredError,
    isSudoRequiredError: (error: unknown) => error instanceof MockSudoRequiredError,
  }
})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444'
const CUSTOMER_ID = '55555555-5555-4555-8555-555555555555'

type CustomerUserRecord = {
  id: string
  tenantId: string
  organizationId: string
}

type HarnessOptions = {
  customerAccountsAvailable?: boolean
  customerUser?: CustomerUserRecord | null
  aclOrganizations?: string[] | null
}

const mockedCreateRequestContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>
const mockedGetAuthFromRequest = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const mockedRequireSudo = requireSudo as jest.MockedFunction<typeof requireSudo>

function setupHarness(options: HarnessOptions = {}) {
  const customerUser = options.customerUser === undefined
    ? { id: CUSTOMER_ID, tenantId: TENANT_ID, organizationId: ORG_ID }
    : options.customerUser
  const resolver = {
    isAvailable: jest.fn(() => options.customerAccountsAvailable !== false),
    findTenantUser: jest.fn(async (id: string, tenantId: string) => {
      if (!customerUser || customerUser.id !== id || customerUser.tenantId !== tenantId) return null
      return customerUser
    }),
  }
  const mfaService = {
    getUserMethods: jest.fn(async () => [
      {
        id: 'method-1',
        type: 'totp',
        label: 'Phone',
        tenantId: TENANT_ID,
        lastUsedAt: new Date('2026-11-01T10:00:00.000Z'),
      },
      {
        id: 'method-2',
        type: 'passkey',
        label: null,
        tenantId: OTHER_TENANT_ID,
        lastUsedAt: null,
      },
    ]),
    countRemainingRecoveryCodes: jest.fn(async () => 7),
  }
  const mfaEnforcementService = {
    checkPrincipalCompliance: jest.fn(async () => ({ enforced: true, compliant: true })),
  }
  const rbacService = {
    loadAcl: jest.fn(async () => ({
      organizations: null,
    })),
    resolveFeatureOrganizationAccess: jest.fn(async () => {
      const organizations = options.aclOrganizations === undefined ? null : options.aclOrganizations
      if (organizations === null || organizations.includes('__all__')) {
        return {
          unrestricted: true,
          filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((candidate) => candidate.id),
        }
      }
      return {
        unrestricted: false,
        filterOrganizationIds: (candidates: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          candidates
            .filter((candidate) => [candidate.id, ...(candidate.ancestorIds ?? [])].some((id) => organizations.includes(id)))
            .map((candidate) => candidate.id),
      }
    }),
  }
  const em = {
    find: jest.fn(async (_entity: unknown, where: { id?: { $in?: string[] }; tenant?: string }) => {
      if (where.tenant && where.tenant !== TENANT_ID) return []
      const ids = where.id?.$in ?? [ORG_ID, OTHER_ORG_ID]
      return ids.map((id) => ({ id, ancestorIds: [], descendantIds: [] }))
    }),
    findOne: jest.fn(async (_entity: unknown, where: { id?: string; tenant?: string }) => {
      if (where.tenant && where.tenant !== TENANT_ID) return null
      if (!where.id) return null
      return { id: where.id, ancestorIds: [] }
    }),
  }
  const commandBus = {
    execute: jest.fn(async () => ({ result: { ok: true } })),
  }
  const services: Record<string, unknown> = {
    customerMfaPrincipalResolver: resolver,
    mfaService,
    mfaEnforcementService,
    rbacService,
    em,
    commandBus,
    mfaAdminService: {},
  }
  mockedCreateRequestContainer.mockResolvedValue({
    resolve: (name: string) => {
      if (name in services) return services[name]
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  } as never)
  mockedGetAuthFromRequest.mockResolvedValue({ sub: 'admin-1', tenantId: TENANT_ID, orgId: ORG_ID } as never)
  return { resolver, mfaService, mfaEnforcementService, commandBus, rbacService }
}

function statusRequest(id: string = CUSTOMER_ID) {
  return getStatus(
    new Request(`https://example.test/api/security/portal/users/${id}/mfa/status`),
    { params: Promise.resolve({ id }) },
  )
}

function resetRequest(body: unknown, id: string = CUSTOMER_ID) {
  const req = new Request(`https://example.test/api/security/portal/users/${id}/mfa/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sudo-token': 'sudo-token' },
    body: JSON.stringify(body),
  })
  return { req, response: resetMfa(req, { params: Promise.resolve({ id }) }) }
}

describe('admin portal user MFA routes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedRequireSudo.mockResolvedValue(undefined as never)
  })

  test('both routes require the security.portal_mfa.reset feature', () => {
    expect(statusMetadata.GET).toEqual({ requireAuth: true, requireFeatures: ['security.portal_mfa.reset'] })
    expect(resetMetadata.POST).toEqual({ requireAuth: true, requireFeatures: ['security.portal_mfa.reset'] })
  })

  test('status returns enrolment, methods, recovery codes and portal compliance', async () => {
    const harness = setupHarness()

    const response = await statusRequest()

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      enrolled: true,
      methods: [{ type: 'totp', label: 'Phone', lastUsedAt: '2026-11-01T10:00:00.000Z' }],
      recoveryCodesRemaining: 7,
      enforced: true,
      compliant: true,
      deadline: null,
    })
    expect(harness.mfaService.getUserMethods).toHaveBeenCalledWith({ type: 'customer_user', id: CUSTOMER_ID })
    expect(harness.mfaService.countRemainingRecoveryCodes).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      TENANT_ID,
    )
    expect(harness.mfaEnforcementService.checkPrincipalCompliance).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  test('status returns 404 for a customer user of another tenant', async () => {
    setupHarness({ customerUser: { id: CUSTOMER_ID, tenantId: OTHER_TENANT_ID, organizationId: ORG_ID } })

    const response = await statusRequest()

    expect(response.status).toBe(404)
  })

  test('status returns 404 for a customer user outside the actor feature-organization scope even if combined ACL is unrestricted', async () => {
    const harness = setupHarness({
      customerUser: { id: CUSTOMER_ID, tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
      aclOrganizations: [ORG_ID],
    })

    const response = await statusRequest()

    expect(response.status).toBe(404)
    expect(harness.rbacService.resolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      'admin-1',
      ['security.portal_mfa.reset'],
      { tenantId: TENANT_ID },
    )
    expect(harness.mfaService.getUserMethods).not.toHaveBeenCalled()
  })

  test('status returns 404 when customer accounts are unavailable', async () => {
    setupHarness({ customerAccountsAvailable: false })

    const response = await statusRequest()

    expect(response.status).toBe(404)
  })

  test('status returns 401 without backoffice auth', async () => {
    setupHarness()
    mockedGetAuthFromRequest.mockResolvedValueOnce(null as never)

    const response = await statusRequest()

    expect(response.status).toBe(401)
  })

  test('reset requires a sudo token for the portal reset target before executing the command', async () => {
    const harness = setupHarness()

    const { req, response } = resetRequest({ reason: 'Lost device' })
    const result = await response

    expect(result.status).toBe(200)
    await expect(result.json()).resolves.toEqual({ ok: true })
    expect(mockedRequireSudo).toHaveBeenCalledWith(req, 'security.admin.portal_mfa.reset')
    expect(harness.commandBus.execute).toHaveBeenCalledWith('security.admin.portal_mfa.reset', {
      input: { customerUserId: CUSTOMER_ID, reason: 'Lost device' },
      ctx: expect.objectContaining({ auth: expect.objectContaining({ sub: 'admin-1' }) }),
    })
  })

  test('reset is blocked without sudo', async () => {
    const harness = setupHarness()
    mockedRequireSudo.mockRejectedValueOnce(new SudoRequiredError('security.admin.portal_mfa.reset') as never)

    const result = await resetRequest({ reason: 'Lost device' }).response

    expect(result.status).toBe(403)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  test('reset requires a non-empty reason', async () => {
    const harness = setupHarness()

    const result = await resetRequest({ reason: '   ' }).response

    expect(result.status).toBe(400)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  test('reset challenges sudo before looking up the customer user', async () => {
    const harness = setupHarness({ customerUser: null })
    mockedRequireSudo.mockRejectedValueOnce(new SudoRequiredError('security.admin.portal_mfa.reset') as never)

    const result = await resetRequest({ reason: 'Lost device' }).response

    expect(result.status).toBe(403)
    expect(harness.resolver.findTenantUser).not.toHaveBeenCalled()
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  test('reset leaves tenant and organization scoping of the target to the command', async () => {
    const harness = setupHarness({ customerUser: null })

    const result = await resetRequest({ reason: 'Lost device' }).response

    expect(result.status).toBe(200)
    expect(harness.resolver.findTenantUser).not.toHaveBeenCalled()
    expect(harness.commandBus.execute).toHaveBeenCalledWith('security.admin.portal_mfa.reset', expect.objectContaining({
      input: { customerUserId: CUSTOMER_ID, reason: 'Lost device' },
    }))
  })

  test('fails closed with 403 on direct calls when mixed-role caller selects an organization lacking security.portal_mfa.reset', async () => {
    const harness = setupHarness({
      customerUser: { id: CUSTOMER_ID, tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
      aclOrganizations: [OTHER_ORG_ID],
    })
    const statusRes = await getStatus(
      new Request(`https://example.test/api/security/portal/users/${CUSTOMER_ID}/mfa/status`, {
        headers: { cookie: `om_selected_org=${ORG_ID}` },
      }),
      { params: Promise.resolve({ id: CUSTOMER_ID }) },
    )
    expect(statusRes.status).toBe(403)
    expect(harness.mfaService.getUserMethods).not.toHaveBeenCalled()

    const resetRes = await resetMfa(
      new Request(`https://example.test/api/security/portal/users/${CUSTOMER_ID}/mfa/reset`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sudo-token': 'sudo-token',
          cookie: `om_selected_org=${ORG_ID}`,
        },
        body: JSON.stringify({ reason: 'unauthorized org selection' }),
      }),
      { params: Promise.resolve({ id: CUSTOMER_ID }) },
    )
    expect(resetRes.status).toBe(403)
    expect(mockedRequireSudo).not.toHaveBeenCalled()
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })
})
