import { NextResponse } from 'next/server'
import { MfaProviderRegistry } from '../../../lib/mfa-provider-registry'
import { createMfaProviderSetup } from '../../../lib/mfa-provider-interface'
import { TotpProvider } from '../../../lib/providers/TotpProvider'
import { OtpEmailProvider } from '../../../lib/providers/OtpEmailProvider'
import { defaultSecurityModuleConfig } from '../../../lib/security-config'
import { GET } from '../methods/route'
import { resolveEnforcementContext } from '../_shared'

jest.mock('../../i18n', () => ({
  securityApiError: jest.fn((status: number, message: string) => NextResponse.json({ error: message }, { status })),
}))

jest.mock('../_shared', () => ({
  resolveEnforcementContext: jest.fn(),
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

function buildContext(grantedFeatures: string[]) {
  const registry = new MfaProviderRegistry()
  registry.register(new TotpProvider(defaultSecurityModuleConfig, 'test-mfa-setup-secret'))
  registry.register({ ...createMfaProviderSetup(new OtpEmailProvider()), audiences: ['backoffice'] })
  const rbacService = {
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) =>
      required.every((feature) => grantedFeatures.includes(feature))),
  }
  return {
    auth: { sub: 'admin-1', tenantId: 'tenant-1', orgId: 'org-1' },
    container: {
      resolve: jest.fn((name: string) => (name === 'rbacService' ? rbacService : registry)),
    },
    commandContext: {} as never,
    enforcementService: {} as never,
  } as never
}

describe('security enforcement methods route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('lists only providers declaring the portal audience for audience=portal', async () => {
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(['security.portal_mfa.manage']))

    const response = await GET(new Request('https://example.test/api/security/enforcement/methods?audience=portal'))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.audience).toBe('portal')
    expect(body.methods.map((method: { type: string }) => method.type)).toEqual(['totp'])
    expect(body.methods[0].audiences).toEqual(['backoffice', 'portal'])
  })

  test('lists every backoffice provider by default for a security admin', async () => {
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(['security.admin.manage']))

    const response = await GET(new Request('https://example.test/api/security/enforcement/methods'))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.methods.map((method: { type: string }) => method.type).sort()).toEqual(['otp_email', 'totp'])
  })

  test('rejects backoffice options for a portal-only manager', async () => {
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(['security.portal_mfa.manage']))

    const response = await GET(new Request('https://example.test/api/security/enforcement/methods?audience=backoffice'))

    expect(response.status).toBe(403)
  })
})
