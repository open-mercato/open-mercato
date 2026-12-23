import { timingSafeEqual } from 'node:crypto'
import { normalizeEnvString, resolveDefaultEmailFromAddress } from '@open-mercato/shared/lib/email/config'

type SystemEmailProviderConfigContext = {
  fromAddress: string
}

export const DEFAULT_SYSTEM_EMAIL_PROVIDER = 'resend'

const OPERATOR_CREDENTIAL_SECRET_KEYS = [
  'apiKey',
  'password',
  'secret',
  'token',
  'accessToken',
  'clientSecret',
  'privateKey',
] as const

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8')
  const rightBuf = Buffer.from(right, 'utf8')
  if (leftBuf.length !== rightBuf.length) return false
  return timingSafeEqual(leftBuf, rightBuf)
}

/**
 * The provider key `sendSystemEmail` resolves channels and credentials against.
 *
 * Lives here rather than in `system-email.ts` so a provider package's `setup.ts` can read it without
 * importing the send path — that module pulls the ORM and the React renderer in behind it, and a
 * preset that runs at tenant seeding has no business loading either.
 */
export function resolveSystemEmailProvider(): string {
  return normalizeEnvString(process.env.SYSTEM_EMAIL_PROVIDER) ?? DEFAULT_SYSTEM_EMAIL_PROVIDER
}

/**
 * Whether a provider package's env preset should seed anything for this instance.
 *
 * Only the selected provider seeds. Without this gate a preset fires off whatever env variables
 * happen to be present, and `AWS_REGION` in particular is a general-purpose variable this repo
 * already ships uncommented for vector search — so an instance sending through Resend would get an
 * `isEnabled: true` SES integration and a `status: 'connected'` SES channel it never configured.
 */
export function isSelectedSystemEmailProvider(providerKey: string): boolean {
  return resolveSystemEmailProvider() === providerKey
}

export type SystemEmailProviderConfigResolver = {
  providerKey: string
  isConfigured: () => boolean
  resolveCredentials: (ctx: SystemEmailProviderConfigContext) => Record<string, unknown>
  /**
   * Optional provider-specific check for whether a channel's resolved credentials
   * are the operator's instance-wide credentials (for example matching an operator
   * API key/password or using ambient instance credentials like SES IAM).
   */
  usesOperatorCredentials?: (credentials: Record<string, unknown>) => boolean
}

const SYSTEM_EMAIL_PROVIDER_CONFIG_REGISTRY = Symbol.for(
  'open-mercato.communication-channels.system-email-provider-config',
)

type RegistryGlobal = typeof globalThis & {
  [SYSTEM_EMAIL_PROVIDER_CONFIG_REGISTRY]?: Map<string, SystemEmailProviderConfigResolver>
}

function getRegistry(): Map<string, SystemEmailProviderConfigResolver> {
  const root = globalThis as RegistryGlobal
  if (!root[SYSTEM_EMAIL_PROVIDER_CONFIG_REGISTRY]) {
    root[SYSTEM_EMAIL_PROVIDER_CONFIG_REGISTRY] = new Map()
  }
  return root[SYSTEM_EMAIL_PROVIDER_CONFIG_REGISTRY]
}

export function registerSystemEmailProviderConfigResolver(resolver: SystemEmailProviderConfigResolver): void {
  getRegistry().set(resolver.providerKey, resolver)
}

export function getSystemEmailProviderConfigResolver(
  providerKey: string,
): SystemEmailProviderConfigResolver | undefined {
  return getRegistry().get(providerKey)
}

/**
 * Determine whether `credentials` for `providerKey` use the operator's shared
 * instance-wide credentials rather than tenant-supplied credentials.
 *
 * Uses the provider's registered `SystemEmailProviderConfigResolver` so the hub
 * remains provider-agnostic:
 * 1. If the resolver declares `usesOperatorCredentials`, delegate to it.
 * 2. Otherwise, when the env preset is configured, compare normalized secret
 *    fields in constant time (`apiKey`, `password`, etc.).
 * 3. For the test-seed system channel preset (`{ testSeed: true }`), match the
 *    marker so connected test channels are not misclassified.
 * 4. For ambient-auth providers whose env preset has no secret fields (such as
 *    Amazon SES via instance IAM), any channel on that configured system
 *    provider uses operator credentials.
 */
export function isOperatorEmailCredentials(
  providerKey: string,
  credentials: Record<string, unknown>,
): boolean {
  const resolver = getSystemEmailProviderConfigResolver(providerKey)
  if (!resolver) return false
  if (resolver.usesOperatorCredentials) {
    return Boolean(resolver.usesOperatorCredentials(credentials))
  }
  const hasCandidateSecret = OPERATOR_CREDENTIAL_SECRET_KEYS.some((key) => {
    const raw = credentials[key]
    return typeof raw === 'string' && Boolean(normalizeEnvString(raw))
  })
  const defaultFrom = resolveDefaultEmailFromAddress() ?? ''
  if (!resolver.isConfigured()) {
    if (!hasCandidateSecret && defaultFrom.length > 0) {
      const fallbackCredentials = resolver.resolveCredentials({ fromAddress: defaultFrom })
      if (fallbackCredentials?.testSeed === true) {
        return credentials.testSeed === true
      }
      return true
    }
    return false
  }
  const operatorCredentials = resolver.resolveCredentials({ fromAddress: defaultFrom })
  if (!operatorCredentials || typeof operatorCredentials !== 'object') return false

  const operatorSecretEntries = OPERATOR_CREDENTIAL_SECRET_KEYS.flatMap((key) => {
    const raw = operatorCredentials[key]
    if (typeof raw !== 'string') return []
    const normalized = normalizeEnvString(raw)
    return normalized ? [[key, normalized] as const] : []
  })
  if (operatorSecretEntries.length > 0) {
    return operatorSecretEntries.some(([key, expected]) => {
      const candidate =
        typeof credentials[key] === 'string'
          ? normalizeEnvString(credentials[key] as string)
          : undefined
      return Boolean(candidate && constantTimeEqual(candidate, expected))
    })
  }

  if (operatorCredentials.testSeed === true) {
    return credentials.testSeed === true
  }

  return true
}
