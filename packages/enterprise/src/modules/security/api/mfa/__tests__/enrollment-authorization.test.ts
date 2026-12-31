const mockLoggerError = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    child: () => ({ error: mockLoggerError }),
  }),
}))

jest.mock('../../i18n', () => ({
  localizeSecurityApiBody: async (body: Record<string, unknown>) => body,
  securityApiError: async (status: number, message: string) => Response.json({ error: message }, { status }),
}))

import type { MfaRequestContext } from '../_shared'
import { authorizeMfaEnrollmentMutation } from '../_shared'

type AuthorizationContext = Pick<MfaRequestContext, 'auth' | 'container' | 'organizationId'>

function buildContext(options: {
  compliance?: { compliant: boolean; enforced: boolean } | Error
  hasManageFeature?: boolean
  tenantId?: string | null
  organizationId?: string | null
  authOrgId?: string | null
  userHasAllFeatures?: jest.Mock
} = {}): AuthorizationContext {
  const rbacService = {
    userHasAllFeatures: options.userHasAllFeatures ?? (async () => options.hasManageFeature ?? false),
  }
  const enforcementService = {
    checkUserCompliance: async () => {
      if (options.compliance instanceof Error) throw options.compliance
      return options.compliance ?? { compliant: true, enforced: false }
    },
  }
  const container = {
    resolve<T>(name: string): T {
      if (name === 'rbacService') return rbacService as T
      if (name === 'mfaEnforcementService') return enforcementService as T
      throw new Error(`[internal] Unexpected test service: ${name}`)
    },
  } as unknown as MfaRequestContext['container']

  return {
    auth: {
      sub: 'user-1',
      tenantId: options.tenantId === undefined ? 'tenant-1' : options.tenantId,
      orgId: options.authOrgId === undefined ? 'org-1' : options.authOrgId,
      roles: ['employee'],
    },
    organizationId: options.organizationId === undefined ? 'org-1' : options.organizationId,
    container,
  }
}

describe('authorizeMfaEnrollmentMutation', () => {
  beforeEach(() => {
    mockLoggerError.mockClear()
  })

  test('allows callers granted security.mfa.manage in the resolved authorized organization rather than home auth.orgId', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    await expect(authorizeMfaEnrollmentMutation(buildContext({
      authOrgId: 'home-org-a',
      organizationId: 'selected-org-b',
      userHasAllFeatures,
    }))).resolves.toBeNull()
    expect(userHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['security.mfa.manage'],
      { tenantId: 'tenant-1', organizationId: 'selected-org-b' },
    )
  })

  test('allows callers granted security.mfa.manage', async () => {
    await expect(authorizeMfaEnrollmentMutation(buildContext({ hasManageFeature: true })))
      .resolves.toBeNull()
  })

  test('allows a tenant user compelled to enroll by an active policy', async () => {
    await expect(authorizeMfaEnrollmentMutation(buildContext({
      compliance: { compliant: false, enforced: true },
    }))).resolves.toBeNull()
  })

  test('denies a caller without the feature when enrollment is not compelled', async () => {
    const response = await authorizeMfaEnrollmentMutation(buildContext())
    expect(response?.status).toBe(403)
  })

  test('keeps the compelled enrollment recovery path open when enforcement verification fails', async () => {
    await expect(authorizeMfaEnrollmentMutation(buildContext({
      compliance: new Error('unavailable'),
    }))).resolves.toBeNull()
    expect(mockLoggerError).toHaveBeenCalledWith(
      'Unable to verify compelled MFA enrollment authorization; allowing enrollment recovery path',
      { err: expect.any(Error) },
    )
  })

  test.each([null, ''] as const)(
    'does not grant the enforcement exemption to tenant-less context %p',
    async (tenantId) => {
      const response = await authorizeMfaEnrollmentMutation(buildContext({
        compliance: { compliant: false, enforced: true },
        tenantId,
      }))
      expect(response?.status).toBe(403)
    },
  )
})
