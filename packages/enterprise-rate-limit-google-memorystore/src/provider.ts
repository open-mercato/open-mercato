import { z } from 'zod'
import {
  RateLimitProviderError,
  type RateLimitProviderDefinition,
  type RateLimitProviderEnv,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  DEFAULT_TOKEN_REFRESH_SKEW_MS,
  MANAGED_REAUTH_LIMITS,
  managedHostSchema,
  managedNamespaceSchema,
  managedPortSchema,
  managedRateLimitTuningShape,
  managedTlsWithCaSchema,
  redactManagedRateLimitTuning,
  redactManagedTls,
  toStrictTlsOptions,
  type ManagedAccessToken,
  type ManagedAccessTokenSource,
} from '@open-mercato/enterprise-rate-limit-kit'
import {
  createManagedRespRateLimitProvider,
  type ManagedRespEndpointSettings,
  type ManagedRespRateLimitClientFactory,
} from '@open-mercato/enterprise-rate-limit-kit/resp'
import { GOOGLE_MEMORYSTORE_RATE_LIMIT_PROVIDER_ID } from './registration'

export { GOOGLE_MEMORYSTORE_RATE_LIMIT_PROVIDER_ID } from './registration'

export const GOOGLE_CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
export const GOOGLE_DEFAULT_REAUTH_INTERVAL_MS = 10 * 60_000

/**
 * First release profile only: Memorystore for Valkey, cluster mode enabled, IAM/ADC auth, mandatory `tls.ca`.
 */
export const settings = z.object({
  product: z.literal('valkey'),
  topology: z.literal('cluster'),
  authMode: z.literal('iam'),
  host: managedHostSchema,
  port: managedPortSchema.default(6379),
  namespace: managedNamespaceSchema.optional(),
  /** Required instance CA PEM for Memorystore private CA TLS verification. */
  tls: managedTlsWithCaSchema,
  refreshSkewMs: z.number().int().min(30_000).max(600_000).default(DEFAULT_TOKEN_REFRESH_SKEW_MS),
  reauthIntervalMs: z.number().int().min(MANAGED_REAUTH_LIMITS.minMs).max(MANAGED_REAUTH_LIMITS.maxMs).default(GOOGLE_DEFAULT_REAUTH_INTERVAL_MS),
  ...managedRateLimitTuningShape,
}).strict()

export type GoogleMemorystoreRateLimitSettings = z.infer<typeof settings>
export type GoogleMemorystoreRateLimitSettingsInput = z.input<typeof settings>

export type GoogleAccessTokenClient = {
  getAccessToken(): Promise<string | null | undefined | { token?: string | null }>
  credentials?: { expiry_date?: number | null }
}

/**
 * Reads real `credentials.expiry_date` from `google-auth-library` (never assumes a fixed lifetime).
 */
export function createGoogleIamTokenSource(client: GoogleAccessTokenClient): ManagedAccessTokenSource {
  return async (): Promise<ManagedAccessToken> => {
    const result = await client.getAccessToken()
    const token = typeof result === 'string' ? result : result?.token
    if (!token) {
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${GOOGLE_MEMORYSTORE_RATE_LIMIT_PROVIDER_ID}" did not receive a Google access token`,
        { providerId: GOOGLE_MEMORYSTORE_RATE_LIMIT_PROVIDER_ID },
      )
    }
    const expiry = client.credentials?.expiry_date
    return {
      password: token,
      expiresAt: typeof expiry === 'number' && Number.isFinite(expiry) ? expiry : null,
    }
  }
}

async function createApplicationDefaultClient(): Promise<GoogleAccessTokenClient> {
  const { GoogleAuth } = await import('google-auth-library')
  return new GoogleAuth({ scopes: [GOOGLE_CLOUD_PLATFORM_SCOPE] }).getClient()
}

export type GoogleMemorystoreRateLimitProviderOptions = {
  credentialSource?: (config: GoogleMemorystoreRateLimitSettings) => ManagedAccessTokenSource
  clientFactory?: ManagedRespRateLimitClientFactory
  env?: RateLimitProviderEnv
}

export function toMemorystoreRespEndpoint(config: GoogleMemorystoreRateLimitSettings): ManagedRespEndpointSettings {
  return {
    mode: 'cluster',
    nodes: [{ host: config.host, port: config.port }],
    tls: toStrictTlsOptions(config.host, config.tls),
    connectTimeoutMs: config.connectTimeoutMs,
    commandTimeoutMs: config.commandTimeoutMs,
  }
}

export function redactGoogleMemorystoreRateLimitSettings(
  config: GoogleMemorystoreRateLimitSettings,
): Record<string, unknown> {
  return {
    product: config.product,
    topology: config.topology,
    authMode: config.authMode,
    reauthIntervalMs: config.reauthIntervalMs,
    refreshSkewMs: config.refreshSkewMs,
    tls: redactManagedTls(config.tls),
    ...redactManagedRateLimitTuning(config),
  }
}

export function createGoogleMemorystoreRateLimitProvider(
  options: GoogleMemorystoreRateLimitProviderOptions = {},
): RateLimitProviderDefinition<GoogleMemorystoreRateLimitSettings> {
  return createManagedRespRateLimitProvider<GoogleMemorystoreRateLimitSettings>({
    id: GOOGLE_MEMORYSTORE_RATE_LIMIT_PROVIDER_ID,
    settings,
    toRespEndpoint: toMemorystoreRespEndpoint,
    resolveNamespace: (config, context) => config.namespace ?? context.namespace,
    credentials(config) {
      let client: Promise<GoogleAccessTokenClient> | null = null
      const source: ManagedAccessTokenSource = options.credentialSource
        ? options.credentialSource(config)
        : async () => {
          client ??= createApplicationDefaultClient().catch((error: unknown) => {
            client = null
            throw error
          })
          return createGoogleIamTokenSource(await client)()
        }
      return {
        source,
        sourceLabel: 'Google Application Default Credentials (Workload Identity / ADC)',
        refreshSkewMs: config.refreshSkewMs,
        reauthIntervalMs: config.reauthIntervalMs,
      }
    },
    redact: redactGoogleMemorystoreRateLimitSettings,
    ...(options.clientFactory ? { clientFactory: options.clientFactory } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  })
}
