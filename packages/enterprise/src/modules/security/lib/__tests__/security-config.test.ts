const mockEmitSecurityEvent = jest.fn().mockResolvedValue(undefined)
jest.mock('../../events', () => ({ emitSecurityEvent: mockEmitSecurityEvent }))
const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const mockLoggerWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    warn: mockLoggerWarn,
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    child: () => ({
      warn: mockLoggerWarn,
      error: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
    }),
  }),
}))

import {
  defaultSecurityModuleConfig,
  emitMfaEmergencyBypassActiveWarning,
  emitMfaEmergencyBypassStartupWarningIfNeeded,
  readSecurityModuleConfig,
  requestMfaEmergencyBypassNotification,
  readSecuritySetupTokenSecret,
  resetMfaEmergencyBypassStartupWarningForTests,
  resolvePortalSecurityModuleConfigForRequest,
  resolveSecurityModuleConfigForRequest,
} from '../security-config'

describe('security-config', () => {
  test('reads security env overrides and derives WebAuthn defaults from APP_URL', () => {
    const config = readSecurityModuleConfig({
      APP_URL: 'https://mercato.example.com/app',
      OM_SECURITY_TOTP_ISSUER: 'Acme Mercato',
      OM_SECURITY_TOTP_WINDOW: '2',
      OM_SECURITY_OTP_EXPIRY_SECONDS: '120',
      OM_SECURITY_OTP_MAX_ATTEMPTS: '7',
      OM_SECURITY_SUDO_DEFAULT_TTL: '900',
      OM_SECURITY_SUDO_MAX_TTL: '1200',
      OM_SECURITY_RECOVERY_CODE_COUNT: '12',
      OM_SECURITY_MFA_EMERGENCY_BYPASS: 'true',
    })

    expect(config.totp.issuer).toBe('Acme Mercato')
    expect(config.totp.window).toBe(2)
    expect(config.otpEmail.expirySeconds).toBe(120)
    expect(config.otpEmail.challengeTtlMs).toBe(120_000)
    expect(config.mfa.maxAttempts).toBe(7)
    expect(config.mfa.emergencyBypass).toBe(true)
    expect(config.sudo.defaultTtlSeconds).toBe(900)
    expect(config.sudo.maxTtlSeconds).toBe(1200)
    expect(config.recoveryCodes.count).toBe(12)
    expect(config.webauthn.rpId).toBe('mercato.example.com')
    expect(config.webauthn.expectedOrigins).toEqual(['https://mercato.example.com/app'])
  })

  test('supports the legacy recovery code env alias and clamps sudo default ttl to max', () => {
    const config = readSecurityModuleConfig({
      OM_SECURITY_RECOVERY_CODES_COUNT: '4',
      OM_SECURITY_SUDO_DEFAULT_TTL: '2400',
      OM_SECURITY_SUDO_MAX_TTL: '600',
    })

    expect(config.recoveryCodes.count).toBe(4)
    expect(config.sudo.defaultTtlSeconds).toBe(600)
  })

  test('uses the incoming request host for WebAuthn when no explicit RP ID override is configured', () => {
    const resolved = resolveSecurityModuleConfigForRequest(
      defaultSecurityModuleConfig,
      new Request('https://preview-ephemeralenvom-preview-0kyxui-wmfj8i.openmercato.com/api/security/mfa/prepare'),
      {},
    )

    expect(resolved.webauthn.rpId).toBe('preview-ephemeralenvom-preview-0kyxui-wmfj8i.openmercato.com')
    expect(resolved.webauthn.expectedOrigins).toEqual([
      'https://preview-ephemeralenvom-preview-0kyxui-wmfj8i.openmercato.com',
    ])
  })

  test('keeps explicit WebAuthn RP ID and origin overrides ahead of request host', () => {
    const resolved = resolveSecurityModuleConfigForRequest(
      defaultSecurityModuleConfig,
      new Request('https://preview-ephemeralenvom-preview-0kyxui-wmfj8i.openmercato.com/api/security/mfa/prepare'),
      {
        OM_SECURITY_WEBAUTHN_RP_ID: 'login.example.com',
        OM_SECURITY_WEBAUTHN_ORIGIN: 'https://login.example.com',
      },
    )

    expect(resolved.webauthn.rpId).toBe('login.example.com')
    expect(resolved.webauthn.expectedOrigins).toEqual(['https://login.example.com'])
  })

  describe('portal WebAuthn relying party resolution', () => {
    const portalEnv = {
      APP_URL: 'https://app.example.com',
      OM_SECURITY_WEBAUTHN_RP_ID: 'login.example.com',
      OM_SECURITY_WEBAUTHN_ORIGIN: 'https://login.example.com',
    }
    const portalRequest = (host: string) => new Request(`https://${host}/api/security/portal/mfa/prepare`)
    const activeMappings = (hostnames: string[]) => jest.fn(async (hostname: string) => hostnames.includes(hostname))

    test('uses the request host when it is the app host', async () => {
      const resolved = await resolvePortalSecurityModuleConfigForRequest(
        defaultSecurityModuleConfig,
        portalRequest('app.example.com'),
        null,
        portalEnv,
      )

      expect(resolved.webauthn.rpId).toBe('app.example.com')
      expect(resolved.webauthn.expectedOrigins).toEqual(['https://app.example.com'])
    })

    test('uses the request host when it is an active domain mapping of the tenant', async () => {
      const isTenantPortalHost = activeMappings(['shop.customer.com'])
      const resolved = await resolvePortalSecurityModuleConfigForRequest(
        defaultSecurityModuleConfig,
        portalRequest('shop.customer.com'),
        isTenantPortalHost,
        portalEnv,
      )

      expect(isTenantPortalHost).toHaveBeenCalledWith('shop.customer.com')
      expect(resolved.webauthn.rpId).toBe('shop.customer.com')
      expect(resolved.webauthn.expectedOrigins).toEqual(['https://shop.customer.com'])
    })

    test('falls back to the explicit env RP ID for an inactive or unknown host', async () => {
      const resolved = await resolvePortalSecurityModuleConfigForRequest(
        defaultSecurityModuleConfig,
        portalRequest('unknown.customer.com'),
        activeMappings([]),
        portalEnv,
      )

      expect(resolved.webauthn.rpId).toBe('login.example.com')
      expect(resolved.webauthn.expectedOrigins).toEqual(['https://login.example.com'])
    })

    test('falls back to the env RP ID when the domain lookup fails', async () => {
      const resolved = await resolvePortalSecurityModuleConfigForRequest(
        defaultSecurityModuleConfig,
        portalRequest('shop.customer.com'),
        jest.fn(async () => {
          throw new Error('lookup failed')
        }),
        portalEnv,
      )

      expect(resolved.webauthn.rpId).toBe('login.example.com')
    })

    test('falls back to the request host when no env RP ID is configured', async () => {
      const resolved = await resolvePortalSecurityModuleConfigForRequest(
        defaultSecurityModuleConfig,
        portalRequest('unknown.customer.com'),
        activeMappings([]),
        { APP_URL: 'https://app.example.com' },
      )

      expect(resolved.webauthn.rpId).toBe('unknown.customer.com')
    })

    test('leaves backoffice resolution unchanged for the same request', () => {
      const resolved = resolveSecurityModuleConfigForRequest(
        defaultSecurityModuleConfig,
        portalRequest('app.example.com'),
        portalEnv,
      )

      expect(resolved.webauthn.rpId).toBe('login.example.com')
      expect(resolved.webauthn.expectedOrigins).toEqual(['https://login.example.com'])
    })
  })

  test('falls back to defaults for invalid values', () => {
    const config = readSecurityModuleConfig({
      OM_SECURITY_TOTP_WINDOW: '-1',
      OM_SECURITY_OTP_EXPIRY_SECONDS: 'nope',
      OM_SECURITY_OTP_MAX_ATTEMPTS: '0',
      OM_SECURITY_MFA_EMERGENCY_BYPASS: 'maybe',
    })

    expect(config.totp.window).toBe(defaultSecurityModuleConfig.totp.window)
    expect(config.otpEmail.expirySeconds).toBe(defaultSecurityModuleConfig.otpEmail.expirySeconds)
    expect(config.mfa.maxAttempts).toBe(defaultSecurityModuleConfig.mfa.maxAttempts)
    expect(config.mfa.emergencyBypass).toBe(defaultSecurityModuleConfig.mfa.emergencyBypass)
  })

  test('reads the MFA setup token secret from the dedicated env or JWT fallbacks', () => {
    expect(readSecuritySetupTokenSecret({
      OM_SECURITY_MFA_SETUP_SECRET: 'security-secret',
      JWT_SECRET: 'jwt-secret',
    })).toBe('security-secret')

    expect(readSecuritySetupTokenSecret({
      AUTH_JWT_SECRET: 'auth-jwt-secret',
    })).toBe('auth-jwt-secret')

    expect(readSecuritySetupTokenSecret({
      AUTH_SECRET: 'auth-secret',
    })).toBe('auth-secret')

    expect(readSecuritySetupTokenSecret({
      JWT_SECRET: 'jwt-secret',
    })).toBe('jwt-secret')
  })

  test('throws when no MFA setup token signing secret is configured', () => {
    expect(() => readSecuritySetupTokenSecret({})).toThrow(
      'Security MFA setup tokens require OM_SECURITY_MFA_SETUP_SECRET, AUTH_JWT_SECRET, AUTH_SECRET, or JWT_SECRET.',
    )
  })

  describe('mfa emergency bypass warnings', () => {
    beforeEach(() => {
      mockLoggerWarn.mockClear()
      resetMfaEmergencyBypassStartupWarningForTests()
    })

    test('emits stable message with structured context and does not interpolate context into message', () => {
      emitMfaEmergencyBypassActiveWarning('mfa-enrollment-redirect bypassed', {
        userId: 'user-1',
        pathname: '/backend/customers',
      })

      expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
      const [message, fields] = mockLoggerWarn.mock.calls[0] as [string, Record<string, unknown>]
      expect(message).toBe('MFA emergency bypass is active')
      expect(fields).toMatchObject({
        emergencyBypass: true,
        context: 'mfa-enrollment-redirect bypassed',
        userId: 'user-1',
        pathname: '/backend/customers',
      })
    })

    test('startup warning emits once when bypass is active and is silent when inactive', () => {
      emitMfaEmergencyBypassStartupWarningIfNeeded({ OM_SECURITY_MFA_EMERGENCY_BYPASS: 'false' })
      expect(mockLoggerWarn).not.toHaveBeenCalled()

      emitMfaEmergencyBypassStartupWarningIfNeeded({ OM_SECURITY_MFA_EMERGENCY_BYPASS: 'true' })
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
      expect(mockLoggerWarn.mock.calls[0][1]).toMatchObject({
        context: 'startup',
        startup: true,
        emergencyBypass: true,
      })

      mockLoggerWarn.mockClear()
      emitMfaEmergencyBypassStartupWarningIfNeeded({ OM_SECURITY_MFA_EMERGENCY_BYPASS: 'true' })
      expect(mockLoggerWarn).not.toHaveBeenCalled()
    })

    test('startup warning can be reset for tests and re-emits', () => {
      emitMfaEmergencyBypassStartupWarningIfNeeded({ OM_SECURITY_MFA_EMERGENCY_BYPASS: 'true' })
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
      mockLoggerWarn.mockClear()
      resetMfaEmergencyBypassStartupWarningForTests()
      emitMfaEmergencyBypassStartupWarningIfNeeded({ OM_SECURITY_MFA_EMERGENCY_BYPASS: 'true' })
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
    })
  })
})


describe('MFA bypass notification requests', () => {
  beforeEach(() => {
    mockEmitSecurityEvent.mockClear()
    mockReportError.mockClear()
  })

  afterEach(() => { jest.useRealTimers() })

  test('queues persistent notification with explicit trusted scope', async () => {
    jest.useFakeTimers()
    await requestMfaEmergencyBypassNotification({ tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(mockEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.emergency_bypass_detected', {
      tenantId: 'tenant-1', organizationId: 'org-1', observedAt: expect.any(String),
    }, { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(jest.getTimerCount()).toBe(0)
  })

  test.each([{}, { tenantId: 'tenant-1' }, { organizationId: 'org-1' }])('does not broadcast without concrete scope: %p', async (scope) => {
    await requestMfaEmergencyBypassNotification(scope)
    expect(mockEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('keeps emergency access available if enqueueing fails', async () => {
    mockEmitSecurityEvent.mockRejectedValueOnce(new Error('queue unavailable'))
    await expect(requestMfaEmergencyBypassNotification({ tenantId: 'tenant-1', organizationId: 'org-1' })).resolves.toBeUndefined()
  })

  test('releases emergency access within two seconds when enqueueing never settles', async () => {
    jest.useFakeTimers()
    mockEmitSecurityEvent.mockImplementationOnce(() => new Promise<void>(() => {}))
    let settled = false
    const request = requestMfaEmergencyBypassNotification({ tenantId: 'tenant-1', organizationId: 'org-1' })
      .then(() => { settled = true })

    await jest.advanceTimersByTimeAsync(2000)
    expect(settled).toBe(true)
    await request
    expect(mockReportError).toHaveBeenCalledWith(expect.objectContaining({
      message: '[internal] MFA bypass notification enqueue timed out',
    }), expect.objectContaining({ code: 'security.mfa_bypass_notification_failed' }))
    expect(jest.getTimerCount()).toBe(0)
  })

  test('observes a late enqueue rejection after emergency access has resumed', async () => {
    jest.useFakeTimers()
    let rejectEnqueue: ((error: Error) => void) | undefined
    mockEmitSecurityEvent.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectEnqueue = reject
    }))
    let settled = false
    const request = requestMfaEmergencyBypassNotification({ tenantId: 'tenant-1', organizationId: 'org-1' })
      .then(() => { settled = true })

    await jest.advanceTimersByTimeAsync(2000)
    expect(settled).toBe(true)
    await request
    expect(rejectEnqueue).toBeDefined()
    rejectEnqueue?.(new Error('late queue failure'))
    await jest.advanceTimersByTimeAsync(0)
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })

  test('keeps emergency access available if error reporting also fails', async () => {
    mockEmitSecurityEvent.mockRejectedValueOnce(new Error('queue unavailable'))
    mockReportError.mockImplementationOnce(() => { throw new Error('telemetry unavailable') })
    await expect(requestMfaEmergencyBypassNotification({ tenantId: 'tenant-1', organizationId: 'org-1' })).resolves.toBeUndefined()
  })
})
