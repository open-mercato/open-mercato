import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitSecurityEvent } from '../events'

const TOTP_PERIOD_SECONDS = 30
const TOTP_DIGITS = 6
const DEFAULT_SETUP_TTL_MS = 10 * 60 * 1000
const DEFAULT_WEBAUTHN_CHALLENGE_TTL_MS = 5 * 60 * 1000
const DEFAULT_SUDO_PENDING_CHALLENGE_TTL_MS = 10 * 60 * 1000
const MIN_SUDO_TTL_SECONDS = 30
const MFA_BYPASS_NOTIFICATION_ENQUEUE_TIMEOUT_MS = 2_000

const securityBypassLogger = createLogger('security').child({ component: 'mfa-emergency-bypass' })
let startupBypassWarningEmitted = false

export type SecurityModuleConfig = {
  totp: {
    issuer: string
    window: number
    digits: number
    periodSeconds: number
    setupTtlMs: number
  }
  otpEmail: {
    expirySeconds: number
    maxAttempts: number
    setupTtlMs: number
    challengeTtlMs: number
    subject: string
  }
  mfa: {
    challengeTtlMs: number
    maxAttempts: number
    emergencyBypass: boolean
  }
  sudo: {
    minTtlSeconds: number
    defaultTtlSeconds: number
    maxTtlSeconds: number
    pendingChallengeTtlMs: number
  }
  webauthn: {
    rpName: string
    rpId: string
    expectedOrigins: string[]
    setupTtlMs: number
    challengeTtlMs: number
  }
  recoveryCodes: {
    count: number
    bcryptCost: number
  }
}

export const defaultSecurityModuleConfig: SecurityModuleConfig = {
  totp: {
    issuer: 'Open Mercato',
    window: 1,
    digits: TOTP_DIGITS,
    periodSeconds: TOTP_PERIOD_SECONDS,
    setupTtlMs: DEFAULT_SETUP_TTL_MS,
  },
  otpEmail: {
    expirySeconds: 600,
    maxAttempts: 5,
    setupTtlMs: DEFAULT_SETUP_TTL_MS,
    challengeTtlMs: 600 * 1000,
    subject: 'Your Open Mercato verification code',
  },
  mfa: {
    challengeTtlMs: 600 * 1000,
    maxAttempts: 5,
    emergencyBypass: false,
  },
  sudo: {
    minTtlSeconds: MIN_SUDO_TTL_SECONDS,
    defaultTtlSeconds: 300,
    maxTtlSeconds: 1800,
    pendingChallengeTtlMs: DEFAULT_SUDO_PENDING_CHALLENGE_TTL_MS,
  },
  webauthn: {
    rpName: 'Open Mercato',
    rpId: 'localhost',
    expectedOrigins: ['http://localhost:3000'],
    setupTtlMs: DEFAULT_SETUP_TTL_MS,
    challengeTtlMs: DEFAULT_WEBAUTHN_CHALLENGE_TTL_MS,
  },
  recoveryCodes: {
    count: 10,
    bcryptCost: 10,
  },
}

export function readSecurityModuleConfig(
  env: NodeJS.ProcessEnv = process.env,
): SecurityModuleConfig {
  const otpExpirySeconds = parsePositiveInteger(env.OM_SECURITY_OTP_EXPIRY_SECONDS)
    ?? defaultSecurityModuleConfig.otpEmail.expirySeconds
  const otpMaxAttempts = parsePositiveInteger(env.OM_SECURITY_OTP_MAX_ATTEMPTS)
    ?? defaultSecurityModuleConfig.otpEmail.maxAttempts
  const sudoMaxTtlSeconds = Math.max(
    parsePositiveInteger(env.OM_SECURITY_SUDO_MAX_TTL) ?? defaultSecurityModuleConfig.sudo.maxTtlSeconds,
    defaultSecurityModuleConfig.sudo.minTtlSeconds,
  )
  const sudoDefaultTtlSeconds = clamp(
    parsePositiveInteger(env.OM_SECURITY_SUDO_DEFAULT_TTL) ?? defaultSecurityModuleConfig.sudo.defaultTtlSeconds,
    defaultSecurityModuleConfig.sudo.minTtlSeconds,
    sudoMaxTtlSeconds,
  )
  const webauthnRpId = readText(env.OM_SECURITY_WEBAUTHN_RP_ID)
    ?? readHostname(env.APP_URL)
    ?? readHostname(env.NEXT_PUBLIC_APP_URL)
    ?? defaultSecurityModuleConfig.webauthn.rpId

  return {
    totp: {
      ...defaultSecurityModuleConfig.totp,
      issuer: readText(env.OM_SECURITY_TOTP_ISSUER) ?? defaultSecurityModuleConfig.totp.issuer,
      window: parseNonNegativeInteger(env.OM_SECURITY_TOTP_WINDOW) ?? defaultSecurityModuleConfig.totp.window,
    },
    otpEmail: {
      ...defaultSecurityModuleConfig.otpEmail,
      expirySeconds: otpExpirySeconds,
      maxAttempts: otpMaxAttempts,
      challengeTtlMs: otpExpirySeconds * 1000,
    },
    mfa: {
      challengeTtlMs: otpExpirySeconds * 1000,
      maxAttempts: otpMaxAttempts,
      emergencyBypass: parseBooleanWithDefault(
        env.OM_SECURITY_MFA_EMERGENCY_BYPASS,
        defaultSecurityModuleConfig.mfa.emergencyBypass,
      ),
    },
    sudo: {
      ...defaultSecurityModuleConfig.sudo,
      defaultTtlSeconds: sudoDefaultTtlSeconds,
      maxTtlSeconds: sudoMaxTtlSeconds,
    },
    webauthn: {
      ...defaultSecurityModuleConfig.webauthn,
      rpName: readText(env.OM_SECURITY_WEBAUTHN_RP_NAME) ?? defaultSecurityModuleConfig.webauthn.rpName,
      rpId: webauthnRpId,
      expectedOrigins: readWebAuthnOrigins(env, webauthnRpId),
    },
    recoveryCodes: {
      ...defaultSecurityModuleConfig.recoveryCodes,
      count: parsePositiveInteger(env.OM_SECURITY_RECOVERY_CODE_COUNT)
        ?? parsePositiveInteger(env.OM_SECURITY_RECOVERY_CODES_COUNT)
        ?? defaultSecurityModuleConfig.recoveryCodes.count,
    },
  }
}

export function resolveSecurityModuleConfigForRequest(
  baseConfig: SecurityModuleConfig,
  request?: Request,
  env: NodeJS.ProcessEnv = process.env,
): SecurityModuleConfig {
  const explicitRpId = readText(env.OM_SECURITY_WEBAUTHN_RP_ID)
  const requestRpId = readRequestHostname(request)
  const rpId = explicitRpId ?? requestRpId ?? baseConfig.webauthn.rpId
  const expectedOrigins = readWebAuthnOrigins(env, rpId, request, baseConfig.webauthn.expectedOrigins)

  if (rpId === baseConfig.webauthn.rpId && areOriginsEqual(expectedOrigins, baseConfig.webauthn.expectedOrigins)) {
    return baseConfig
  }

  return {
    ...baseConfig,
    webauthn: {
      ...baseConfig.webauthn,
      rpId,
      expectedOrigins,
    },
  }
}

export type WebAuthnRelyingPartyOverride = {
  rpId: string
  expectedOrigins: string[]
}

export type PortalWebAuthnHostCheck = (hostname: string) => Promise<boolean>

export function applyWebAuthnRelyingPartyOverride(
  baseConfig: SecurityModuleConfig,
  override: WebAuthnRelyingPartyOverride,
): SecurityModuleConfig {
  return {
    ...baseConfig,
    webauthn: {
      ...baseConfig.webauthn,
      rpId: override.rpId,
      expectedOrigins: [...override.expectedOrigins],
    },
  }
}

export async function resolvePortalWebAuthnRelyingParty(
  request: Request | undefined,
  isTenantPortalHost: PortalWebAuthnHostCheck | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WebAuthnRelyingPartyOverride | null> {
  const url = readRequestUrl(request)
  const hostname = url ? readText(url.hostname.toLowerCase()) : undefined
  if (!url || !hostname) return null

  const appHostnames = [readHostname(env.APP_URL), readHostname(env.NEXT_PUBLIC_APP_URL)]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase())
  if (appHostnames.includes(hostname) || await isActiveTenantPortalHost(isTenantPortalHost, hostname)) {
    return { rpId: hostname, expectedOrigins: [url.origin] }
  }
  return null
}

export async function resolvePortalSecurityModuleConfigForRequest(
  baseConfig: SecurityModuleConfig,
  request: Request | undefined,
  isTenantPortalHost: PortalWebAuthnHostCheck | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SecurityModuleConfig> {
  const override = await resolvePortalWebAuthnRelyingParty(request, isTenantPortalHost, env)
  return override
    ? applyWebAuthnRelyingPartyOverride(baseConfig, override)
    : resolveSecurityModuleConfigForRequest(baseConfig, request, env)
}

async function isActiveTenantPortalHost(
  isTenantPortalHost: PortalWebAuthnHostCheck | null,
  hostname: string,
): Promise<boolean> {
  if (!isTenantPortalHost) return false
  try {
    return await isTenantPortalHost(hostname)
  } catch {
    return false
  }
}

export function emitMfaEmergencyBypassActiveWarning(context: string, extra?: Record<string, unknown>): void {
  securityBypassLogger.warn('MFA emergency bypass is active', {
    emergencyBypass: true,
    context,
    ...extra,
  })
}

export async function requestMfaEmergencyBypassNotification(scope: {
  tenantId?: string | null
  organizationId?: string | null
}): Promise<void> {
  if (!scope.tenantId || !scope.organizationId) return
  const { tenantId, organizationId } = scope
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      emitSecurityEvent('security.mfa.emergency_bypass_detected', {
        tenantId,
        organizationId,
        observedAt: new Date().toISOString(),
      }, { persistent: true, tenantId, organizationId }),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('[internal] MFA bypass notification enqueue timed out')), MFA_BYPASS_NOTIFICATION_ENQUEUE_TIMEOUT_MS)
      }),
    ])
  } catch (error) {
    try {
      securityBypassLogger.error('Unable to enqueue MFA emergency bypass notification', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'security', code: 'security.mfa_bypass_notification_failed' })
    } catch {}
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

export function emitMfaEmergencyBypassStartupWarningIfNeeded(env: NodeJS.ProcessEnv = process.env): void {
  if (startupBypassWarningEmitted) return
  const bypass = parseBooleanWithDefault(
    env.OM_SECURITY_MFA_EMERGENCY_BYPASS,
    defaultSecurityModuleConfig.mfa.emergencyBypass,
  )
  if (!bypass) return
  startupBypassWarningEmitted = true
  emitMfaEmergencyBypassActiveWarning('startup', { startup: true })
}

export function resetMfaEmergencyBypassStartupWarningForTests(): void {
  startupBypassWarningEmitted = false
}

emitMfaEmergencyBypassStartupWarningIfNeeded()

export function readSecuritySetupTokenSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = readText(env.OM_SECURITY_MFA_SETUP_SECRET)
    ?? readText(env.AUTH_JWT_SECRET)
    ?? readText(env.AUTH_SECRET)
    ?? readText(env.JWT_SECRET)

  if (secret) {
    return secret
  }

  throw new Error(
    'Security MFA setup tokens require OM_SECURITY_MFA_SETUP_SECRET, AUTH_JWT_SECRET, AUTH_SECRET, or JWT_SECRET.',
  )
}

function readWebAuthnOrigins(
  env: NodeJS.ProcessEnv,
  rpId: string,
  request?: Request,
  fallbackOrigins?: string[],
): string[] {
  const fromList = (env.OM_SECURITY_WEBAUTHN_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
  const explicitOrigin = readText(env.OM_SECURITY_WEBAUTHN_ORIGIN)

  if (fromList.length > 0 || explicitOrigin) {
    return [...new Set([...fromList, ...(explicitOrigin ? [explicitOrigin] : [])])]
  }

  const requestOrigin = readRequestOrigin(request)
  const singletons = [
    requestOrigin,
    env.APP_URL,
    env.NEXT_PUBLIC_APP_URL,
  ]
    .map((value) => readText(value))
    .filter((value): value is string => typeof value === 'string')

  const origins = [...new Set([...fromList, ...singletons])]
  if (origins.length > 0) {
    return origins
  }

  if (fallbackOrigins && fallbackOrigins.length > 0) {
    return [...fallbackOrigins]
  }

  if (rpId === 'localhost') {
    return [...defaultSecurityModuleConfig.webauthn.expectedOrigins]
  }

  return [`https://${rpId}`]
}

function readText(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function readHostname(value: string | undefined): string | undefined {
  const trimmed = readText(value)
  if (!trimmed) return undefined

  try {
    const url = new URL(trimmed)
    return readText(url.hostname)
  } catch {
    return undefined
  }
}

function readRequestHostname(request: Request | undefined): string | undefined {
  const url = readRequestUrl(request)
  return url ? readText(url.hostname) : undefined
}

function readRequestOrigin(request: Request | undefined): string | undefined {
  const url = readRequestUrl(request)
  return url ? readText(url.origin) : undefined
}

function readRequestUrl(request: Request | undefined): URL | null {
  if (!request) return null

  const forwardedHost = readForwardedHeader(request.headers.get('x-forwarded-host'))
  const forwardedProto = readForwardedHeader(request.headers.get('x-forwarded-proto'))
  if (forwardedHost) {
    const protocol = forwardedProto ?? 'https'
    try {
      return new URL(`${protocol}://${forwardedHost}`)
    } catch {
      return null
    }
  }

  try {
    return new URL(request.url)
  } catch {
    return null
  }
}

function readForwardedHeader(value: string | null): string | undefined {
  const trimmed = readText(value ?? undefined)
  if (!trimmed) return undefined
  const [first] = trimmed.split(',')
  return readText(first)
}

function areOriginsEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return Math.trunc(parsed)
}

function parseNonNegativeInteger(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return undefined
  return Math.trunc(parsed)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}
