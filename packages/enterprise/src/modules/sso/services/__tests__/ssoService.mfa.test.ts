import { randomBytes } from 'node:crypto'

const findOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: jest.fn(),
}))
jest.mock('../../lib/state-cookie', () => ({
  decryptStateCookie: jest.fn(() => ({ state: 'flow-state', nonce: 'nonce', codeVerifier: 'verifier', configId: 'config-1', returnUrl: '/backend/orders' })),
  encryptStateCookie: jest.fn(),
  createFlowState: jest.fn(),
}))
jest.mock('../../events', () => ({ emitSsoEvent: jest.fn(async () => undefined) }))

import { SsoService, type SsoLoginMfaAdmissionPort } from '../ssoService'

type IdpClaims = { acr?: string; amr?: string[] }

function buildService(options: { idpClaims?: IdpClaims; acr?: string[]; amr?: string[] } = {}) {
  const config = {
    id: 'config-1', protocol: 'oidc', tenantId: 'tenant-1', organizationId: 'org-1', clientSecretEnc: null,
    updatedAt: new Date('2026-11-15T00:00:00.000Z'),
    mfaAssuranceAcrValues: options.acr ?? [],
    mfaAssuranceAmrValues: options.amr ?? [],
  }
  findOneWithDecryption.mockResolvedValue(config)
  const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', email: 'user@example.com' }
  const authService = {
    getUserRoles: jest.fn(async () => ['employee']),
    updateLastLoginAt: jest.fn(),
    createSession: jest.fn(async () => ({ session: { id: 'session-1' }, token: 'refresh-token' })),
    deleteSessionById: jest.fn(async () => undefined),
  }
  const provider = {
    handleCallback: jest.fn(async () => ({ subject: 'subject-1', email: user.email, emailVerified: true, ...(options.idpClaims ?? {}) })),
  }
  const service = new SsoService(
    {} as never,
    { resolve: () => provider } as never,
    { resolveUser: jest.fn(async () => ({ user, identity: { id: 'identity-1' } })) } as never,
    {} as never,
    authService as never,
    { invalidateUserCache: jest.fn() } as never,
  )
  return { service, authService }
}

function challengeAdmission(): SsoLoginMfaAdmissionPort & { admit: jest.Mock } {
  return {
    admit: jest.fn(async () => ({ status: 'challenge' as const, challengeId: 'challenge-1', pendingToken: 'pending-token' })),
  }
}

const previousOwnershipCompat = process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
beforeAll(() => {
  process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = 'true'
})
afterAll(() => {
  if (previousOwnershipCompat === undefined) delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
  else process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = previousOwnershipCompat
})

describe('SsoService local MFA admission (#7530)', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, JWT_SECRET: randomBytes(32).toString('hex') })
  })
  afterEach(() => jest.restoreAllMocks())

  it('issues only a pending credential and no refresh token for an enrolled account', async () => {
    const { service } = buildService()
    const mfaAdmission = challengeAdmission()

    const login = await service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback', { mfaAdmission })

    expect(login.mfaChallenge).toEqual({ challengeId: 'challenge-1' })
    expect(login.token).toBe('pending-token')
    expect(login.sessionToken).toBe('')
    expect(mfaAdmission.admit).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'user-1', sessionId: 'session-1', tenantId: 'tenant-1', organizationId: 'org-1' }),
      { source: 'sso/callback' },
    )
  })

  it('completes the session when the account has no local factor', async () => {
    const { service } = buildService()
    const mfaAdmission = { admit: jest.fn(async () => ({ status: 'not_required' as const })) }

    const login = await service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback', { mfaAdmission })

    expect(login.mfaChallenge).toBeUndefined()
    expect(login.sessionToken).toBe('refresh-token')
  })

  it('accepts IdP MFA assurance only when the configured ACR and AMR are satisfied', async () => {
    const accepted = buildService({ acr: ['urn:mfa'], amr: ['mfa'], idpClaims: { acr: 'urn:mfa', amr: ['pwd', 'mfa'] } })
    const acceptedAdmission = challengeAdmission()
    const acceptedLogin = await accepted.service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback', { mfaAdmission: acceptedAdmission })
    expect(acceptedLogin.mfaChallenge).toBeUndefined()
    expect(acceptedAdmission.admit).not.toHaveBeenCalled()

    const unmet = buildService({ acr: ['urn:mfa'], amr: ['mfa'], idpClaims: { acr: 'urn:mfa', amr: ['pwd'] } })
    const unmetAdmission = challengeAdmission()
    const unmetLogin = await unmet.service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback', { mfaAdmission: unmetAdmission })
    expect(unmetLogin.mfaChallenge).toEqual({ challengeId: 'challenge-1' })
  })

  it('never treats IdP claims as assurance when the configuration lists none', async () => {
    const { service } = buildService({ idpClaims: { acr: 'urn:mfa', amr: ['mfa'] } })
    const mfaAdmission = challengeAdmission()

    const login = await service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback', { mfaAdmission })

    expect(login.mfaChallenge).toEqual({ challengeId: 'challenge-1' })
  })

  it('revokes the provisional session and fails closed when admission fails', async () => {
    const { service, authService } = buildService()
    const failure = new Error('MFA service unavailable')
    const mfaAdmission = { admit: jest.fn(async () => { throw failure }) }

    await expect(service.handleOidcCallback({ state: 'flow-state' }, 'cookie', 'https://app/callback', { mfaAdmission })).rejects.toBe(failure)
    expect(authService.deleteSessionById).toHaveBeenCalledWith('session-1')
  })
})
