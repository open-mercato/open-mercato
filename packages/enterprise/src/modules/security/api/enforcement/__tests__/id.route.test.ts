import { NextResponse } from 'next/server'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { EnforcementScope } from '../../../data/entities'
import { DELETE, PUT } from '../[id]/route'
import { assertActorOwnsEnforcementScope, resolveEnforcementContext } from '../_shared'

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

const tenantA = '33333333-3333-4333-8333-333333333333'
const tenantB = '44444444-4444-4444-8444-444444444444'
const policyId = '55555555-5555-4555-8555-555555555555'

function buildContext(options: {
  getPolicyById?: jest.Mock
  commandExecute?: jest.Mock
  grantedFeatures?: string[]
  mfaProviderRegistry?: { listForAudience: jest.Mock }
} = {}) {
  const execute = options.commandExecute ?? jest.fn(async () => ({ result: { ok: true } }))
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
    enforcementService: {
      getPolicyById:
        options.getPolicyById ??
        jest.fn(async () => ({
          id: policyId,
          scope: EnforcementScope.TENANT,
          tenantId: tenantB,
          organizationId: null,
        })),
    } as never,
  } as never
}

function params() {
  return { params: Promise.resolve({ id: policyId }) }
}

describe('security enforcement [id] route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedAssertActorOwnsEnforcementScope.mockResolvedValue(undefined)
  })

  test('update rejects when actor does not own the current policy scope', async () => {
    const commandExecute = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute }))
    mockedAssertActorOwnsEnforcementScope.mockRejectedValueOnce(forbidden('Not authorized to target this tenant.'))

    const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, {
      method: 'PUT',
      body: JSON.stringify({ isEnforced: false }),
    })
    const response = await PUT(req, params())

    expect(response.status).toBe(403)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  test('delete rejects when actor does not own the policy scope', async () => {
    const commandExecute = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute }))
    mockedAssertActorOwnsEnforcementScope.mockRejectedValueOnce(forbidden('Not authorized to target this tenant.'))

    const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, { method: 'DELETE' })
    const response = await DELETE(req, params())

    expect(response.status).toBe(403)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  test('delete dispatches the command for an owned policy scope', async () => {
    const commandExecute = jest.fn(async () => ({ result: { ok: true } }))
    const getPolicyById = jest.fn(async () => ({
      id: policyId,
      scope: EnforcementScope.TENANT,
      tenantId: tenantA,
      organizationId: null,
    }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute, getPolicyById }))

    const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, { method: 'DELETE' })
    const response = await DELETE(req, params())

    expect(response.status).toBe(200)
    expect(commandExecute).toHaveBeenCalled()
  })

  test('delete returns 404 when the policy does not exist', async () => {
    const commandExecute = jest.fn()
    const getPolicyById = jest.fn(async () => null)
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({ commandExecute, getPolicyById }))

    const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, { method: 'DELETE' })
    const response = await DELETE(req, params())

    expect(response.status).toBe(404)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  function ownedPolicy(audience: 'backoffice' | 'portal') {
    return jest.fn(async () => ({
      id: policyId,
      audience,
      scope: EnforcementScope.TENANT,
      tenantId: tenantA,
      organizationId: null,
    }))
  }

  test('update allows a portal policy for a manager holding only security.portal_mfa.manage', async () => {
    const commandExecute = jest.fn(async () => ({ result: { ok: true } }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({
      commandExecute,
      getPolicyById: ownedPolicy('portal'),
      grantedFeatures: ['security.portal_mfa.manage'],
    }))

    const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, {
      method: 'PUT',
      body: JSON.stringify({ audience: 'portal', isEnforced: false }),
    })
    const response = await PUT(req, params())

    expect(response.status).toBe(200)
    expect(commandExecute).toHaveBeenCalled()
  })

  test('update rejects a backoffice policy for a manager holding only security.portal_mfa.manage', async () => {
    const commandExecute = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({
      commandExecute,
      getPolicyById: ownedPolicy('backoffice'),
      grantedFeatures: ['security.portal_mfa.manage'],
    }))

    const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, {
      method: 'PUT',
      body: JSON.stringify({ isEnforced: false }),
    })
    const response = await PUT(req, params())

    expect(response.status).toBe(403)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  test('update rejects changing the audience of an existing policy', async () => {
    const commandExecute = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({
      commandExecute,
      getPolicyById: ownedPolicy('backoffice'),
    }))

    const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, {
      method: 'PUT',
      body: JSON.stringify({ audience: 'portal' }),
    })
    const response = await PUT(req, params())

    expect(response.status).toBe(400)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  test('delete allows a portal policy for a manager holding only security.portal_mfa.manage', async () => {
    const commandExecute = jest.fn(async () => ({ result: { ok: true } }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({
      commandExecute,
      getPolicyById: ownedPolicy('portal'),
      grantedFeatures: ['security.portal_mfa.manage'],
    }))

    const response = await DELETE(
      new Request(`https://example.test/api/security/enforcement/${policyId}`, { method: 'DELETE' }),
      params(),
    )

    expect(response.status).toBe(200)
    expect(commandExecute).toHaveBeenCalled()
  })

  test('delete rejects a backoffice policy for a manager holding only security.portal_mfa.manage', async () => {
    const commandExecute = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext({
      commandExecute,
      getPolicyById: ownedPolicy('backoffice'),
      grantedFeatures: ['security.portal_mfa.manage'],
    }))

    const response = await DELETE(
      new Request(`https://example.test/api/security/enforcement/${policyId}`, { method: 'DELETE' }),
      params(),
    )

    expect(response.status).toBe(403)
    expect(commandExecute).not.toHaveBeenCalled()
  })

  test.each(['PUT', 'DELETE'] as const)('%s returns 403 before loading the policy for users without any enforcement feature (no UUID oracle)', async (method) => {
    const existingLookup = jest.fn(async () => ({
      id: policyId,
      audience: 'portal',
      scope: EnforcementScope.TENANT,
      tenantId: tenantA,
      organizationId: null,
    }))
    const missingLookup = jest.fn(async () => null)

    mockedResolveEnforcementContext.mockResolvedValueOnce(buildContext({
      getPolicyById: existingLookup,
      grantedFeatures: [],
    }))
    const existingRes = method === 'PUT'
      ? await PUT(new Request(`https://example.test/api/security/enforcement/${policyId}`, { method, body: JSON.stringify({ isEnforced: false }) }), params())
      : await DELETE(new Request(`https://example.test/api/security/enforcement/${policyId}`, { method }), params())

    mockedResolveEnforcementContext.mockResolvedValueOnce(buildContext({
      getPolicyById: missingLookup,
      grantedFeatures: [],
    }))
    const missingRes = method === 'PUT'
      ? await PUT(new Request(`https://example.test/api/security/enforcement/${policyId}`, { method, body: JSON.stringify({ isEnforced: false }) }), params())
      : await DELETE(new Request(`https://example.test/api/security/enforcement/${policyId}`, { method }), params())

    expect(existingRes.status).toBe(403)
    expect(missingRes.status).toBe(403)
    expect(existingLookup).not.toHaveBeenCalled()
    expect(missingLookup).not.toHaveBeenCalled()
  })

  describe('allowedMethods audience validation on PUT (#11728)', () => {
    test.each([
      ['otp_email'],
      ['unknown_method'],
      ['passkey', 'otp_email'],
    ])('update rejects unsupported allowedMethods %j against an existing portal policy with 400', async (...allowedMethods) => {
      const commandExecute = jest.fn()
      mockedResolveEnforcementContext.mockResolvedValue(buildContext({
        commandExecute,
        getPolicyById: ownedPolicy('portal'),
        grantedFeatures: ['security.portal_mfa.manage'],
      }))

      // Notice audience is omitted from body — PUT must validate against the existing policy's audience.
      const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, {
        method: 'PUT',
        body: JSON.stringify({ allowedMethods }),
      })
      const response = await PUT(req, params())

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
    ])('update accepts valid portal allowedMethods %j and normalizes to %j', async (allowedMethods, expected) => {
      const commandExecute = jest.fn(async () => ({ result: { ok: true } }))
      mockedResolveEnforcementContext.mockResolvedValue(buildContext({
        commandExecute,
        getPolicyById: ownedPolicy('portal'),
        grantedFeatures: ['security.portal_mfa.manage'],
      }))

      const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, {
        method: 'PUT',
        body: JSON.stringify({ allowedMethods }),
      })
      const response = await PUT(req, params())

      expect(response.status).toBe(200)
      expect(commandExecute).toHaveBeenCalledWith('security.enforcement.update', expect.objectContaining({
        input: expect.objectContaining({
          id: policyId,
          data: expect.objectContaining({ allowedMethods: expected }),
        }),
      }))
    })

    test('update accepts valid backoffice methods including otp_email', async () => {
      const commandExecute = jest.fn(async () => ({ result: { ok: true } }))
      mockedResolveEnforcementContext.mockResolvedValue(buildContext({
        commandExecute,
        getPolicyById: ownedPolicy('backoffice'),
      }))

      const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, {
        method: 'PUT',
        body: JSON.stringify({ allowedMethods: ['otp_email', 'totp'] }),
      })
      const response = await PUT(req, params())

      expect(response.status).toBe(200)
      expect(commandExecute).toHaveBeenCalledWith('security.enforcement.update', expect.objectContaining({
        input: expect.objectContaining({
          id: policyId,
          data: expect.objectContaining({ allowedMethods: ['otp_email', 'totp'] }),
        }),
      }))
    })

    test('update rejects unknown methods against an existing backoffice policy with 400', async () => {
      const commandExecute = jest.fn()
      mockedResolveEnforcementContext.mockResolvedValue(buildContext({
        commandExecute,
        getPolicyById: ownedPolicy('backoffice'),
      }))

      const req = new Request(`https://example.test/api/security/enforcement/${policyId}`, {
        method: 'PUT',
        body: JSON.stringify({ allowedMethods: ['nonexistent_provider'] }),
      })
      const response = await PUT(req, params())

      expect(response.status).toBe(400)
      expect(commandExecute).not.toHaveBeenCalled()
    })
  })
})
