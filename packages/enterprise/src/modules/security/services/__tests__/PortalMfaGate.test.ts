import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import type { CustomerSecondFactorGateInput } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { CUSTOMER_SECOND_FACTOR_GATE_COOKIE_PREFIX } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { EnforcementAudience, MfaChallengeFlow, MfaChallengeStep } from '../../data/constants'
import type { MfaEnforcementPolicy, UserMfaMethod } from '../../data/entities'
import {
  PORTAL_MFA_PENDING_COOKIE,
  PORTAL_MFA_PENDING_COOKIE_PATH,
  verifyPortalMfaPendingToken,
} from '../../lib/portal-mfa-pending'
import { defaultSecurityModuleConfig, type SecurityModuleConfig } from '../../lib/security-config'
import * as securityConfig from '../../lib/security-config'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { createPortalMfaFailureLimiter } from '../../lib/portal-mfa-failure-limiter'
import { PortalMfaGate, buildPortalMfaRedirect, decidePortalMfaStep } from '../PortalMfaGate'

jest.mock('@open-mercato/core/bootstrap', () => ({ getCachedRateLimiterService: jest.fn(() => null) }))

const mockRequestBypassNotification = jest
  .spyOn(securityConfig, 'requestMfaEmergencyBypassNotification')
  .mockResolvedValue(undefined)
const mockEmitBypassWarning = jest
  .spyOn(securityConfig, 'emitMfaEmergencyBypassActiveWarning')
  .mockImplementation(() => {})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const CHALLENGE_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_TENANT_ID = '55555555-5555-4555-8555-555555555555'

const DAY_MS = 24 * 60 * 60 * 1000

function buildConfig(emergencyBypass = false): SecurityModuleConfig {
  return {
    ...defaultSecurityModuleConfig,
    mfa: { ...defaultSecurityModuleConfig.mfa, emergencyBypass },
  }
}

function buildMethod(type: string, tenantId: string = TENANT_ID): UserMfaMethod {
  return { id: `method-${type}`, type, tenantId, organizationId: ORG_ID, isActive: true } as UserMfaMethod
}

function buildPolicy(overrides: Partial<MfaEnforcementPolicy> = {}): MfaEnforcementPolicy {
  return {
    id: 'policy-1',
    isEnforced: true,
    allowedMethods: null,
    enforcementDeadline: null,
    ...overrides,
  } as MfaEnforcementPolicy
}

function buildInput(overrides: Partial<CustomerSecondFactorGateInput> = {}): CustomerSecondFactorGateInput {
  return {
    user: { id: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID } as CustomerUser,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    flow: 'password',
    orgSlug: 'acme',
    request: new Request('http://localhost/api/customer_accounts/login', { method: 'POST' }),
    ...overrides,
  }
}

type Setup = {
  methods?: UserMfaMethod[]
  policy?: MfaEnforcementPolicy | null
  emergencyBypass?: boolean
  resolved?: boolean
}

function setup(options: Setup = {}) {
  const mfaService = { getUserMethods: jest.fn().mockResolvedValue(options.methods ?? []) }
  const mfaVerificationService = {
    createChallenge: jest.fn().mockResolvedValue({
      challengeId: CHALLENGE_ID,
      availableMethods: [
        { type: 'totp', label: 'Authenticator app', icon: 'smartphone', components: { challenge: 'x' } },
      ],
    }),
  }
  const mfaEnforcementService = {
    resolveEffectivePolicy: jest.fn().mockResolvedValue(options.policy ?? null),
  }
  const customerMfaPrincipalResolver = {
    resolve: jest.fn().mockResolvedValue(
      options.resolved === false
        ? null
        : { id: USER_ID, email: 'user@example.com', tenantId: TENANT_ID, organizationId: ORG_ID },
    ),
  }
  const gate = new PortalMfaGate(
    mfaService,
    mfaVerificationService,
    mfaEnforcementService,
    customerMfaPrincipalResolver,
    buildConfig(options.emergencyBypass ?? false),
  )
  return { gate, mfaService, mfaVerificationService, mfaEnforcementService, customerMfaPrincipalResolver }
}

describe('PortalMfaGate', () => {
  const originalSecret = process.env.JWT_SECRET

  beforeAll(() => {
    process.env.JWT_SECRET = 'portal-mfa-gate-test-secret-0123456789abcdef'
  })

  afterAll(() => {
    process.env.JWT_SECRET = originalSecret
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('decision table', () => {
    it('passes under emergency bypass before any MFA lookup, even when the user is enrolled', async () => {
      const { gate, mfaService, mfaVerificationService, mfaEnforcementService } = setup({
        emergencyBypass: true,
        methods: [buildMethod('totp')],
        policy: buildPolicy(),
      })

      await expect(gate.evaluate(buildInput())).resolves.toEqual({ action: 'pass' })

      expect(mockEmitBypassWarning).toHaveBeenCalledWith(
        'portal login MFA challenge bypassed',
        expect.objectContaining({ customerUserId: USER_ID, principalType: 'customer_user' }),
      )
      expect(mockRequestBypassNotification).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: ORG_ID })
      expect(mfaService.getUserMethods).not.toHaveBeenCalled()
      expect(mfaEnforcementService.resolveEffectivePolicy).not.toHaveBeenCalled()
      expect(mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    })

    it('intercepts with the challenge step when the user has an enrolled method', async () => {
      const { gate, mfaService, mfaVerificationService, mfaEnforcementService, customerMfaPrincipalResolver } = setup({
        methods: [buildMethod('totp')],
      })

      const decision = await gate.evaluate(buildInput({ flow: 'magic_link' }))

      expect(decision.action).toBe('intercept')
      expect(customerMfaPrincipalResolver.resolve).toHaveBeenCalledWith(USER_ID, { tenantId: TENANT_ID })
      expect(mfaService.getUserMethods).toHaveBeenCalledWith({ type: 'customer_user', id: USER_ID })
      expect(mfaEnforcementService.resolveEffectivePolicy).toHaveBeenCalledWith(
        TENANT_ID,
        ORG_ID,
        EnforcementAudience.PORTAL,
      )
      expect(mfaVerificationService.createChallenge).toHaveBeenCalledWith(
        { type: 'customer_user', id: USER_ID },
        {
          flow: MfaChallengeFlow.MAGIC_LINK,
          step: MfaChallengeStep.CHALLENGE,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          audience: EnforcementAudience.PORTAL,
        },
      )
      if (decision.action !== 'intercept') throw new Error('expected intercept')
      expect(decision.body.mfa_step).toBe('challenge')
    })

    it('intercepts with the challenge step regardless of enforcement when enrolled', async () => {
      const { gate } = setup({
        methods: [buildMethod('totp')],
        policy: buildPolicy({ isEnforced: false }),
      })

      const decision = await gate.evaluate(buildInput())

      expect(decision).toMatchObject({ action: 'intercept', body: { mfa_step: 'challenge' } })
    })

    it('passes when the user has no methods and there is no portal policy', async () => {
      const { gate, mfaVerificationService } = setup({ policy: null })

      await expect(gate.evaluate(buildInput())).resolves.toEqual({ action: 'pass' })
      expect(mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    })

    it('passes when the user has no methods and the portal policy is not enforced', async () => {
      const { gate, mfaVerificationService } = setup({ policy: buildPolicy({ isEnforced: false }) })

      await expect(gate.evaluate(buildInput())).resolves.toEqual({ action: 'pass' })
      expect(mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    })

    it('passes when enforced but the enrolment deadline is in the future', async () => {
      const { gate, mfaVerificationService } = setup({
        policy: buildPolicy({ enforcementDeadline: new Date(Date.now() + DAY_MS) }),
      })

      await expect(gate.evaluate(buildInput())).resolves.toEqual({ action: 'pass' })
      expect(mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    })

    it('intercepts with the enroll step when enforced without a deadline', async () => {
      const { gate, mfaVerificationService } = setup({ policy: buildPolicy({ enforcementDeadline: null }) })

      const decision = await gate.evaluate(buildInput({ flow: 'invitation' }))

      expect(decision).toMatchObject({ action: 'intercept', body: { mfa_step: 'enroll' } })
      expect(mfaVerificationService.createChallenge).toHaveBeenCalledWith(
        { type: 'customer_user', id: USER_ID },
        expect.objectContaining({ step: MfaChallengeStep.ENROLL, flow: MfaChallengeFlow.INVITATION }),
      )
    })

    it('intercepts with the enroll step when enforced and the deadline has passed', async () => {
      const { gate } = setup({ policy: buildPolicy({ enforcementDeadline: new Date(Date.now() - DAY_MS) }) })

      const decision = await gate.evaluate(buildInput())

      expect(decision).toMatchObject({
        action: 'intercept',
        body: { mfa_step: 'enroll', redirect: '/acme/portal/mfa/setup' },
      })
    })

    it('challenges an enrolled method the policy no longer allows instead of skipping to enrolment', async () => {
      const { gate, mfaVerificationService } = setup({
        methods: [buildMethod('otp_email')],
        policy: buildPolicy({ allowedMethods: ['totp'] }),
      })

      const decision = await gate.evaluate(buildInput())

      expect(decision).toMatchObject({ action: 'intercept', body: { mfa_step: 'challenge' } })
      expect(mfaVerificationService.createChallenge).toHaveBeenCalledWith(
        { type: 'customer_user', id: USER_ID },
        expect.objectContaining({ step: MfaChallengeStep.CHALLENGE }),
      )
    })

    it('challenges an enrolled method the policy no longer allows within the grace period', async () => {
      const { gate } = setup({
        methods: [buildMethod('otp_email')],
        policy: buildPolicy({ allowedMethods: ['totp'], enforcementDeadline: new Date(Date.now() + DAY_MS) }),
      })

      const decision = await gate.evaluate(buildInput())

      expect(decision).toMatchObject({ action: 'intercept', body: { mfa_step: 'challenge' } })
    })

    it('ignores methods recorded under another tenant', async () => {
      const { gate } = setup({ methods: [buildMethod('totp', OTHER_TENANT_ID)], policy: null })

      await expect(gate.evaluate(buildInput())).resolves.toEqual({ action: 'pass' })
    })

    it('still intercepts an enrolled user whose per-principal failure limiter is exhausted', async () => {
      const store = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'test', trustProxyDepth: 0 })
      const limiter = createPortalMfaFailureLimiter({
        store,
        config: { points: 1, duration: 60, blockDuration: 0, keyPrefix: 'portal-mfa' },
      })
      const limiterPrincipal = { tenantId: TENANT_ID, customerUserId: USER_ID }
      await limiter.recordFailure(limiterPrincipal)
      await expect(limiter.isExhausted(limiterPrincipal)).resolves.toBe(true)
      const { gate } = setup({ methods: [buildMethod('totp')] })

      const decision = await gate.evaluate(buildInput())

      expect(decision).toMatchObject({ action: 'intercept', body: { mfa_step: 'challenge' } })
      await store.destroy()
    })

    it('propagates service errors so the core route fails closed', async () => {
      const { gate, mfaEnforcementService } = setup()
      mfaEnforcementService.resolveEffectivePolicy.mockRejectedValueOnce(new Error('db down'))

      await expect(gate.evaluate(buildInput())).rejects.toThrow('db down')
    })

    it('fails closed when the customer principal cannot be resolved', async () => {
      const { gate } = setup({ resolved: false, methods: [buildMethod('totp')] })

      await expect(gate.evaluate(buildInput())).rejects.toThrow()
    })
  })

  describe('after a verified factor', () => {
    it('requires enrolment when only disallowed methods are enrolled and the deadline has passed', async () => {
      const { gate, mfaVerificationService } = setup({
        methods: [buildMethod('totp')],
        policy: buildPolicy({ allowedMethods: ['passkey'], enforcementDeadline: new Date(Date.now() - DAY_MS) }),
      })

      const decision = await gate.evaluate(buildInput(), { factorVerified: true })

      expect(decision).toMatchObject({ action: 'intercept', body: { mfa_step: 'enroll', redirect: '/acme/portal/mfa/setup' } })
      expect(mfaVerificationService.createChallenge).toHaveBeenCalledWith(
        { type: 'customer_user', id: USER_ID },
        expect.objectContaining({ step: MfaChallengeStep.ENROLL }),
      )
    })

    it('requires enrolment when only disallowed methods are enrolled and the policy has no deadline', async () => {
      const { gate } = setup({
        methods: [buildMethod('totp')],
        policy: buildPolicy({ allowedMethods: ['passkey'] }),
      })

      await expect(gate.evaluate(buildInput(), { factorVerified: true })).resolves.toMatchObject({
        action: 'intercept',
        body: { mfa_step: 'enroll' },
      })
    })

    it('passes during the grace period even when only disallowed methods are enrolled', async () => {
      const { gate, mfaVerificationService } = setup({
        methods: [buildMethod('totp')],
        policy: buildPolicy({ allowedMethods: ['passkey'], enforcementDeadline: new Date(Date.now() + DAY_MS) }),
      })

      await expect(gate.evaluate(buildInput(), { factorVerified: true })).resolves.toEqual({ action: 'pass' })
      expect(mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    })

    it('passes when an enrolled method is allowed by the policy', async () => {
      const { gate } = setup({
        methods: [buildMethod('totp'), buildMethod('passkey')],
        policy: buildPolicy({ allowedMethods: ['passkey'] }),
      })

      await expect(gate.evaluate(buildInput(), { factorVerified: true })).resolves.toEqual({ action: 'pass' })
    })

    it('passes when the policy is not enforced or lists no allowed methods', async () => {
      const notEnforced = setup({ methods: [buildMethod('totp')], policy: buildPolicy({ isEnforced: false, allowedMethods: ['passkey'] }) })
      const anyMethod = setup({ methods: [buildMethod('totp')], policy: buildPolicy({ allowedMethods: [] }) })

      await expect(notEnforced.gate.evaluate(buildInput(), { factorVerified: true })).resolves.toEqual({ action: 'pass' })
      await expect(anyMethod.gate.evaluate(buildInput(), { factorVerified: true })).resolves.toEqual({ action: 'pass' })
    })

    it('passes under emergency bypass without repeating the bypass notification', async () => {
      const { gate } = setup({ emergencyBypass: true, methods: [buildMethod('totp')], policy: buildPolicy({ allowedMethods: ['passkey'] }) })

      await expect(gate.evaluate(buildInput(), { factorVerified: true })).resolves.toEqual({ action: 'pass' })
      expect(mockRequestBypassNotification).not.toHaveBeenCalled()
    })
  })

  describe('decidePortalMfaStep', () => {
    const now = new Date('2026-12-02T12:00:00.000Z')
    const past = new Date(now.getTime() - DAY_MS)
    const future = new Date(now.getTime() + DAY_MS)

    it.each([
      ['no methods, no policy', [], null, false, 'pass'],
      ['no methods, enforced without deadline', [], buildPolicy(), false, 'enroll'],
      ['no methods, enforced in grace', [], buildPolicy({ enforcementDeadline: future }), false, 'pass'],
      ['allowed method', ['totp'], buildPolicy({ allowedMethods: ['totp'] }), false, 'challenge'],
      ['disallowed method, overdue', ['totp'], buildPolicy({ allowedMethods: ['passkey'], enforcementDeadline: past }), false, 'challenge'],
      ['disallowed method verified, overdue', ['totp'], buildPolicy({ allowedMethods: ['passkey'], enforcementDeadline: past }), true, 'enroll'],
      ['disallowed method verified, grace', ['totp'], buildPolicy({ allowedMethods: ['passkey'], enforcementDeadline: future }), true, 'pass'],
      ['allowed method verified, overdue', ['passkey'], buildPolicy({ allowedMethods: ['passkey'], enforcementDeadline: past }), true, 'pass'],
    ])('%s -> %s', (_label, types, policy, factorVerified, expected) => {
      const methods = (types as string[]).map((type) => buildMethod(type))
      expect(decidePortalMfaStep(methods, policy as MfaEnforcementPolicy | null, now, { factorVerified: factorVerified as boolean })).toBe(expected)
    })
  })

  describe('intercept shape', () => {
    it('returns the documented body and a signed pending cookie', async () => {
      const { gate } = setup({ methods: [buildMethod('totp')] })

      const decision = await gate.evaluate(buildInput())

      if (decision.action !== 'intercept') throw new Error('expected intercept')
      expect(decision.status).toBe(200)
      expect(decision.body).toEqual({
        ok: true,
        mfa_required: true,
        mfa_step: 'challenge',
        challenge_id: CHALLENGE_ID,
        available_methods: [{ type: 'totp', label: 'Authenticator app', icon: 'smartphone' }],
        redirect: '/acme/portal/mfa/challenge',
      })
      expect(decision.cookies).toHaveLength(1)
      const [cookie] = decision.cookies
      expect(cookie.name).toBe(PORTAL_MFA_PENDING_COOKIE)
      expect(cookie.name.startsWith(CUSTOMER_SECOND_FACTOR_GATE_COOKIE_PREFIX)).toBe(true)
      expect(cookie.path).toBe(PORTAL_MFA_PENDING_COOKIE_PATH)
      expect(cookie.maxAgeSeconds).toBe(Math.ceil(defaultSecurityModuleConfig.mfa.challengeTtlMs / 1000))
      expect(verifyPortalMfaPendingToken(cookie.value)).toEqual({
        sub: USER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_ID,
        challengeId: CHALLENGE_ID,
        step: 'challenge',
        flow: 'password',
        orgSlug: 'acme',
      })
    })

    it('builds a slugless redirect and token when the org slug is unknown', async () => {
      const { gate } = setup({ methods: [buildMethod('totp')] })

      const decision = await gate.evaluate(buildInput({ orgSlug: null, organizationId: null }))

      if (decision.action !== 'intercept') throw new Error('expected intercept')
      expect(decision.body.redirect).toBe('/portal/mfa/challenge')
      expect(verifyPortalMfaPendingToken(decision.cookies[0].value)).toMatchObject({ orgSlug: null, orgId: null })
    })
  })

  describe('buildPortalMfaRedirect', () => {
    it('maps steps to portal MFA pages with and without an org slug', () => {
      expect(buildPortalMfaRedirect('acme', 'challenge')).toBe('/acme/portal/mfa/challenge')
      expect(buildPortalMfaRedirect('acme', 'enroll')).toBe('/acme/portal/mfa/setup')
      expect(buildPortalMfaRedirect(null, 'challenge')).toBe('/portal/mfa/challenge')
      expect(buildPortalMfaRedirect(null, 'enroll')).toBe('/portal/mfa/setup')
    })
  })
})
