import { randomBytes } from 'node:crypto'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: jest.fn() }),
}))

import { verifyAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { createLoginMfaAdmissionService } from '../login-mfa-admission'
import { MFA_NO_METHODS_CONFIGURED_CODE } from '../mfa-error-codes'

const identity = {
  subject: 'user-1',
  sessionId: 'session-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  email: 'user@example.com',
  roles: ['employee'],
}

function containerWith(createChallenge: jest.Mock | null) {
  return {
    resolve(name: string) {
      if (name === 'mfaVerificationService' && createChallenge) return { createChallenge }
      throw new Error(`Unknown service: ${name}`)
    },
  }
}

describe('login MFA admission service', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      JWT_SECRET: randomBytes(32).toString('hex'),
      OM_SECURITY_MFA_EMERGENCY_BYPASS: '',
    })
  })
  afterEach(() => jest.restoreAllMocks())

  it('returns a challenge with a pending-only token for an enrolled account', async () => {
    const createChallenge = jest.fn(async () => ({
      challengeId: 'challenge-1',
      availableMethods: [{ type: 'totp', label: 'Authenticator', icon: 'Smartphone' }],
    }))
    const admission = await createLoginMfaAdmissionService(containerWith(createChallenge)).admit(identity, { source: 'sso/callback' })

    expect(admission.status).toBe('challenge')
    if (admission.status !== 'challenge') throw new Error('expected challenge')
    expect(admission.challengeId).toBe('challenge-1')
    expect(verifyAudienceJwt('staff', admission.pendingToken)).toMatchObject({
      sub: 'user-1',
      sid: 'session-1',
      mfa_pending: true,
      mfa_challenge_id: 'challenge-1',
    })
  })

  it('does not require MFA for an account without a factor', async () => {
    const createChallenge = jest.fn(async () => {
      throw Object.assign(new Error('No MFA methods configured'), { name: 'MfaVerificationServiceError', code: MFA_NO_METHODS_CONFIGURED_CODE })
    })
    await expect(createLoginMfaAdmissionService(containerWith(createChallenge)).admit(identity)).resolves.toEqual({ status: 'not_required' })
  })

  it('fails closed when the MFA service is unavailable or challenge creation fails', async () => {
    await expect(createLoginMfaAdmissionService(containerWith(null)).admit(identity)).rejects.toThrow('MFA verification service unavailable')
    const failure = new Error('database down')
    await expect(createLoginMfaAdmissionService(containerWith(jest.fn(async () => { throw failure }))).admit(identity)).rejects.toBe(failure)
  })
})
