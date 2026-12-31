import { NextResponse } from 'next/server'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { EnforcementAudience, EnforcementScope } from '../../../data/entities'
import {
  enforcementPolicySchema,
  updateEnforcementPolicySchema,
} from '../../../data/validators'
import { GET, POST } from '../route'
import {
  assertActorOwnsEnforcementScope,
  attachPolicyScopeNames,
  resolveActorContext,
  resolveEnforcementContext,
} from '../_shared'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback: string, params?: Record<string, string>) =>
      key === 'security.api.errors.unsupportedAllowedMethodsForAudience'
        ? `Métodos no admitidos (${params?.audience}): ${params?.methods}`
        : fallback,
  }),
}))

jest.mock('../_shared', () => ({
  resolveEnforcementContext: jest.fn(),
  assertActorOwnsEnforcementScope: jest.fn(),
  resolveActorContext: jest.fn(),
  attachPolicyScopeNames: jest.fn(async () => []),
  mapEnforcementError: jest.fn((error: unknown) => {
    if (error instanceof Error && 'status' in error && 'body' in error) {
      const status = (error as Error & { status: number }).status
      const body = (error as Error & { body?: unknown }).body
      return NextResponse.json(body, { status })
    }
    return NextResponse.json({ error: 'Failed to process enforcement request.' }, { status: 500 })
  }),
}))

const mockedResolveEnforcementContext = resolveEnforcementContext as jest.MockedFunction<typeof resolveEnforcementContext>
const mockedAssertActorOwnsEnforcementScope = assertActorOwnsEnforcementScope as jest.MockedFunction<typeof assertActorOwnsEnforcementScope>
const mockedResolveActorContext = resolveActorContext as jest.MockedFunction<typeof resolveActorContext>
const mockedAttachPolicyScopeNames = attachPolicyScopeNames as jest.MockedFunction<typeof attachPolicyScopeNames>

const tenantA = '33333333-3333-4333-8333-333333333333'
const tenantB = '44444444-4444-4444-8444-444444444444'

function buildContext(options: {
  listPolicies?: jest.Mock
  commandExecute?: jest.Mock
  grantedFeatures?: string[]
  mfaProviderRegistry?: { listForAudience: jest.Mock }
} = {}) {
  const execute = options.commandExecute ?? jest.fn(async () => ({ result: { id: 'policy-1' } }))
  const grantedFeatures = options.grantedFeatures ?? ['security.admin.manage']
  const rbacService = {
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) =>
      required.every((feature) => grantedFeatures.includes(feature))),
  }
  return {
    auth: { sub: 'admin-1', tenantId: tenantA, orgId: 'org-1' },
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return rbacService
        if (name === 'mfaProviderRegistry' && options.mfaProviderRegistry) return options.mfaProviderRegistry
        return { execute }
      }),
    },
    commandContext: {} as never,
    enforcementService: { listPolicies: options.listPolicies ?? jest.fn(async () => []) } as never,
  } as never
}

describe('security enforcement list/create route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedResolveActorContext.mockResolvedValue({ tenantId: tenantA, isSuperAdmin: false })
    mockedAssertActorOwnsEnforcementScope.mockResolvedValue(undefined)
    mockedAttachPolicyScopeNames.mockResolvedValue([])
  })

  test('list passes actor context to the service for a non-superadmin', async () => {
    const listPolicies = jest.fn(async () => [])
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ listPolicies }))

    const req = new Request('https://example.test/api/security/enforcement', { method: 'GET' })
    const response = await GET(req)

    expect(response.status).toBe(200)
    expect(mockedResolveActorContext).toHaveBeenCalledWith(expect.anything(), {
      includeOrganizationScope: true,
      audience: undefined,
    })
    expect(listPolicies).toHaveBeenCalledWith(
      { scope: undefined, audience: undefined },
      { tenantId: tenantA, isSuperAdmin: false },
    )
  })

  test('list forwards the audience filter', async () => {
    const listPolicies = jest.fn(async () => [])
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ listPolicies }))

    const req = new Request('https://example.test/api/security/enforcement?audience=portal', { method: 'GET' })
    const response = await GET(req)

    expect(response.status).toBe(200)
    expect(mockedResolveActorContext).toHaveBeenCalledWith(expect.anything(), {
      includeOrganizationScope: true,
      audience: EnforcementAudience.PORTAL,
    })
    expect(listPolicies).toHaveBeenCalledWith(
      { scope: undefined, audience: 'portal' },
      { tenantId: tenantA, isSuperAdmin: false },
    )
  })

  test('list rejects an unknown audience filter', async () => {
    mockedResolveEnforcementContext.mockResolvedValue(buildContext())

    const req = new Request('https://example.test/api/security/enforcement?audience=partners', { method: 'GET' })
    const response = await GET(req)

    expect(response.status).toBe(400)
  })

  test('list narrows to portal policies for a portal-only manager', async () => {
    const listPolicies = jest.fn(async () => [])
    mockedResolveEnforcementContext.mockResolvedValue(
      buildContext({ listPolicies, grantedFeatures: ['security.portal_mfa.manage'] }),
    )

    const response = await GET(new Request('https://example.test/api/security/enforcement', { method: 'GET' }))

    expect(response.status).toBe(200)
    expect(mockedResolveActorContext).toHaveBeenCalledWith(expect.anything(), {
      includeOrganizationScope: true,
      audience: EnforcementAudience.PORTAL,
    })
    expect(listPolicies).toHaveBeenCalledWith(
      { scope: undefined, audience: 'portal' },
      { tenantId: tenantA, isSuperAdmin: false },
    )
  })

  test('list rejects the backoffice audience for a portal-only manager', async () => {
    const listPolicies = jest.fn(async () => [])
    mockedResolveEnforcementContext.mockResolvedValue(
      buildContext({ listPolicies, grantedFeatures: ['security.portal_mfa.manage'] }),
    )

    const response = await GET(
      new Request('https://example.test/api/security/enforcement?audience=backoffice', { method: 'GET' }),
    )

    expect(response.status).toBe(403)
    expect(listPolicies).not.toHaveBeenCalled()
  })

  test('list rejects a caller without either enforcement feature', async () => {
    const listPolicies = jest.fn(async () => [])
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ listPolicies, grantedFeatures: [] }))

    const response = await GET(new Request('https://example.test/api/security/enforcement', { method: 'GET' }))

    expect(response.status).toBe(403)
    expect(listPolicies).not.toHaveBeenCalled()
  })

  test('create rejects a foreign tenant scope before dispatching the command', async () => {
    const commandExecute = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute }))
    mockedAssertActorOwnsEnforcementScope.mockRejectedValueOnce(forbidden('Not authorized to target this tenant.'))

    const req = new Request('https://example.test/api/security/enforcement', {
      method: 'POST',
      body: JSON.stringify({ scope: 'tenant', tenantId: tenantB, isEnforced: true }),
    })
    const response = await POST(req)

    expect(response.status).toBe(403)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  test('create dispatches the command for an owned tenant scope', async () => {
    const commandExecute = jest.fn(async () => ({ result: { id: 'policy-1' } }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute }))

    const req = new Request('https://example.test/api/security/enforcement', {
      method: 'POST',
      body: JSON.stringify({ scope: 'tenant', tenantId: tenantA, isEnforced: true }),
    })
    const response = await POST(req)

    expect(response.status).toBe(201)
    expect(mockedAssertActorOwnsEnforcementScope).toHaveBeenCalledWith(
      expect.anything(),
      EnforcementScope.TENANT,
      tenantA,
      EnforcementAudience.BACKOFFICE,
    )
    expect(commandExecute).toHaveBeenCalled()
  })

  test('create accepts a portal-audience policy from a manager holding only security.portal_mfa.manage', async () => {
    const commandExecute = jest.fn(async () => ({ result: { id: 'policy-1' } }))
    mockedResolveEnforcementContext.mockResolvedValue(
      buildContext({ commandExecute, grantedFeatures: ['security.portal_mfa.manage'] }),
    )

    const req = new Request('https://example.test/api/security/enforcement', {
      method: 'POST',
      body: JSON.stringify({ audience: 'portal', scope: 'tenant', tenantId: tenantA, isEnforced: true }),
    })
    const response = await POST(req)

    expect(response.status).toBe(201)
    expect(mockedAssertActorOwnsEnforcementScope).toHaveBeenCalledWith(
      expect.anything(),
      EnforcementScope.TENANT,
      tenantA,
      EnforcementAudience.PORTAL,
    )
    expect(commandExecute).toHaveBeenCalledWith('security.enforcement.create', expect.objectContaining({
      input: expect.objectContaining({ audience: 'portal' }),
    }))
  })

  test('create accepts a portal-audience policy from a security admin', async () => {
    const commandExecute = jest.fn(async () => ({ result: { id: 'policy-1' } }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute }))

    const req = new Request('https://example.test/api/security/enforcement', {
      method: 'POST',
      body: JSON.stringify({ audience: 'portal', scope: 'tenant', tenantId: tenantA, isEnforced: true }),
    })
    const response = await POST(req)

    expect(response.status).toBe(201)
  })

  test('create rejects a backoffice-audience policy from a manager holding only security.portal_mfa.manage', async () => {
    const commandExecute = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(
      buildContext({ commandExecute, grantedFeatures: ['security.portal_mfa.manage'] }),
    )

    const req = new Request('https://example.test/api/security/enforcement', {
      method: 'POST',
      body: JSON.stringify({ scope: 'tenant', tenantId: tenantA, isEnforced: true }),
    })
    const response = await POST(req)

    expect(response.status).toBe(403)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  test('portal-audience create still applies the scope ownership rules', async () => {
    const commandExecute = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(
      buildContext({ commandExecute, grantedFeatures: ['security.portal_mfa.manage'] }),
    )
    mockedAssertActorOwnsEnforcementScope.mockRejectedValueOnce(forbidden('Not authorized to target this tenant.'))

    const req = new Request('https://example.test/api/security/enforcement', {
      method: 'POST',
      body: JSON.stringify({ audience: 'portal', scope: 'tenant', tenantId: tenantB, isEnforced: true }),
    })
    const response = await POST(req)

    expect(response.status).toBe(403)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  test('create accepts an explicit backoffice audience', async () => {
    const commandExecute = jest.fn(async () => ({ result: { id: 'policy-1' } }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute }))

    const req = new Request('https://example.test/api/security/enforcement', {
      method: 'POST',
      body: JSON.stringify({ audience: 'backoffice', scope: 'tenant', tenantId: tenantA, isEnforced: true }),
    })
    const response = await POST(req)

    expect(response.status).toBe(201)
    expect(commandExecute).toHaveBeenCalledWith('security.enforcement.create', expect.objectContaining({
      input: expect.objectContaining({ audience: 'backoffice' }),
    }))
  })

  describe('allowedMethods audience validation (#11728)', () => {
    test.each([
      ['otp_email'],
      ['unknown_method'],
      ['totp', 'otp_email'],
      ['totp', 'sms_otp'],
    ])('create rejects unsupported portal allowedMethods %j with 400 before dispatching command', async (...allowedMethods) => {
      const commandExecute = jest.fn()
      mockedResolveEnforcementContext.mockResolvedValue(
        buildContext({ commandExecute, grantedFeatures: ['security.portal_mfa.manage'] }),
      )

      const req = new Request('https://example.test/api/security/enforcement', {
        method: 'POST',
        body: JSON.stringify({
          audience: 'portal',
          scope: 'tenant',
          tenantId: tenantA,
          isEnforced: true,
          allowedMethods,
        }),
      })
      const response = await POST(req)

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: `Métodos no admitidos (portal): ${allowedMethods.at(-1)}`,
      })
      expect(commandExecute).not.toHaveBeenCalled()
    })

    test.each([
      [['totp'], ['totp']],
      [['passkey'], ['passkey']],
      [['totp', 'passkey'], ['totp', 'passkey']],
      [[], null],
      [null, null],
    ])('create accepts valid portal allowedMethods %j and normalizes to %j', async (allowedMethods, expected) => {
      const commandExecute = jest.fn(async () => ({ result: { id: 'policy-1' } }))
      mockedResolveEnforcementContext.mockResolvedValue(
        buildContext({ commandExecute, grantedFeatures: ['security.portal_mfa.manage'] }),
      )

      const req = new Request('https://example.test/api/security/enforcement', {
        method: 'POST',
        body: JSON.stringify({
          audience: 'portal',
          scope: 'tenant',
          tenantId: tenantA,
          isEnforced: true,
          allowedMethods,
        }),
      })
      const response = await POST(req)

      expect(response.status).toBe(201)
      expect(commandExecute).toHaveBeenCalledWith('security.enforcement.create', expect.objectContaining({
        input: expect.objectContaining({
          audience: 'portal',
          allowedMethods: expected,
        }),
      }))
    })

    test('create accepts valid backoffice methods including otp_email', async () => {
      const commandExecute = jest.fn(async () => ({ result: { id: 'policy-1' } }))
      mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute }))

      const req = new Request('https://example.test/api/security/enforcement', {
        method: 'POST',
        body: JSON.stringify({
          audience: 'backoffice',
          scope: 'tenant',
          tenantId: tenantA,
          isEnforced: true,
          allowedMethods: ['totp', 'passkey', 'otp_email'],
        }),
      })
      const response = await POST(req)

      expect(response.status).toBe(201)
      expect(commandExecute).toHaveBeenCalledWith('security.enforcement.create', expect.objectContaining({
        input: expect.objectContaining({
          audience: 'backoffice',
          allowedMethods: ['totp', 'passkey', 'otp_email'],
        }),
      }))
    })

    test('create rejects unknown methods for backoffice audience with 400', async () => {
      const commandExecute = jest.fn()
      mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute }))

      const req = new Request('https://example.test/api/security/enforcement', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'tenant',
          tenantId: tenantA,
          isEnforced: true,
          allowedMethods: ['sms_otp'],
        }),
      })
      const response = await POST(req)

      expect(response.status).toBe(400)
      expect(commandExecute).not.toHaveBeenCalled()
    })

    test('create validates against the DI-registered mfaProviderRegistry when available', async () => {
      const commandExecute = jest.fn(async () => ({ result: { id: 'policy-1' } }))
      const mfaProviderRegistry = {
        listForAudience: jest.fn((audience: string) =>
          audience === 'portal' ? [{ type: 'totp' }] : [{ type: 'totp' }, { type: 'custom_hw' }]),
      }
      mockedResolveEnforcementContext.mockResolvedValue(
        buildContext({ commandExecute, mfaProviderRegistry }),
      )

      const rejected = await POST(new Request('https://example.test/api/security/enforcement', {
        method: 'POST',
        body: JSON.stringify({
          audience: 'portal',
          scope: 'tenant',
          tenantId: tenantA,
          isEnforced: true,
          allowedMethods: ['passkey'],
        }),
      }))
      expect(rejected.status).toBe(400)
      expect(commandExecute).not.toHaveBeenCalled()

      const accepted = await POST(new Request('https://example.test/api/security/enforcement', {
        method: 'POST',
        body: JSON.stringify({
          audience: 'backoffice',
          scope: 'tenant',
          tenantId: tenantA,
          isEnforced: true,
          allowedMethods: ['custom_hw'],
        }),
      }))
      expect(accepted.status).toBe(201)
      expect(mfaProviderRegistry.listForAudience).toHaveBeenCalledWith('portal')
      expect(mfaProviderRegistry.listForAudience).toHaveBeenCalledWith('backoffice')
    })
  })
})

describe('enforcement policy audience validation', () => {
  test('create and update schemas accept backoffice, portal or no audience and reject unknown audiences', () => {
    const base = { scope: EnforcementScope.TENANT, tenantId: tenantA }

    expect(enforcementPolicySchema.safeParse({ ...base, audience: 'portal' }).success).toBe(true)
    expect(updateEnforcementPolicySchema.safeParse({ audience: 'portal' }).success).toBe(true)
    expect(enforcementPolicySchema.safeParse({ ...base, audience: 'unknown' }).success).toBe(false)

    expect(enforcementPolicySchema.safeParse({ ...base, audience: 'backoffice' }).success).toBe(true)
    expect(enforcementPolicySchema.safeParse(base).success).toBe(true)
    expect(updateEnforcementPolicySchema.safeParse({ audience: 'backoffice' }).success).toBe(true)
  })
})
