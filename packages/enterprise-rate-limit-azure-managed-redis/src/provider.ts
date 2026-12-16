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
  managedTlsSchema,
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
import { AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID } from './registration'

export { AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID } from './registration'

export const AZURE_REDIS_ENTRA_SCOPE = 'https://redis.azure.com/.default'
export const AZURE_MANAGED_REDIS_DEFAULT_PORT = 10_000
export const AZURE_DEFAULT_REAUTH_INTERVAL_MS = 10 * 60_000

const guidSchema = z.string().trim().regex(
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
  'Expected a GUID',
)

const entraAuthSchema = z.object({
  kind: z.literal('entra'),
  identity: z.enum(['default', 'managed-identity', 'workload-identity']).default('default'),
  clientId: guidSchema.optional(),
  objectId: guidSchema.optional(),
  refreshSkewMs: z.number().int().min(30_000).max(600_000).default(DEFAULT_TOKEN_REFRESH_SKEW_MS),
  reauthIntervalMs: z.number().int().min(MANAGED_REAUTH_LIMITS.minMs).max(MANAGED_REAUTH_LIMITS.maxMs).default(AZURE_DEFAULT_REAUTH_INTERVAL_MS),
}).strict()

/**
 * First release profile only: Non-clustered policy, Microsoft Entra ID auth, strict TLS (`port: 10000`).
 */
export const settings = z.object({
  clusteringPolicy: z.literal('non-clustered'),
  host: managedHostSchema,
  port: managedPortSchema.default(AZURE_MANAGED_REDIS_DEFAULT_PORT),
  namespace: managedNamespaceSchema.optional(),
  auth: z.discriminatedUnion('kind', [entraAuthSchema]),
  tls: managedTlsSchema.default({}),
  ...managedRateLimitTuningShape,
}).strict()

export type AzureManagedRedisRateLimitSettings = z.infer<typeof settings>
export type AzureManagedRedisRateLimitSettingsInput = z.input<typeof settings>

export type AzureAccessToken = { token: string; expiresOnTimestamp: number }
export type AzureTokenCredential = { getToken(scopes: string | string[]): Promise<AzureAccessToken | null> }

export function decodeJwtObjectId(token: string): string | null {
  const payload = token.split('.')[1]
  if (!payload) return null
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { oid?: unknown }
    return typeof claims.oid === 'string' && claims.oid.length > 0 ? claims.oid : null
  } catch {
    return null
  }
}

export function createEntraTokenSource(
  credential: AzureTokenCredential,
  auth: AzureManagedRedisRateLimitSettings['auth'],
): ManagedAccessTokenSource {
  return async (): Promise<ManagedAccessToken> => {
    const accessToken = await credential.getToken(AZURE_REDIS_ENTRA_SCOPE)
    if (!accessToken || !accessToken.token) {
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID}" did not receive a Microsoft Entra token`,
        { providerId: AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID },
      )
    }
    const username = auth.objectId ?? decodeJwtObjectId(accessToken.token)
    if (!username) {
      throw new RateLimitProviderError(
        'invalid_settings',
        `Rate-limit provider "${AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID}" could not determine the Entra object id; set auth.objectId`,
        { providerId: AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID, fieldPaths: ['auth.objectId'] },
      )
    }
    return {
      username,
      password: accessToken.token,
      expiresAt: accessToken.expiresOnTimestamp,
    }
  }
}

async function createAzureCredential(
  auth: AzureManagedRedisRateLimitSettings['auth'],
): Promise<AzureTokenCredential> {
  const identity = await import('@azure/identity')
  switch (auth.identity) {
    case 'managed-identity':
      return auth.clientId
        ? new identity.ManagedIdentityCredential({ clientId: auth.clientId })
        : new identity.ManagedIdentityCredential()
    case 'workload-identity':
      return new identity.WorkloadIdentityCredential(auth.clientId ? { clientId: auth.clientId } : {})
    case 'default':
    default:
      return new identity.DefaultAzureCredential(
        auth.clientId
          ? { managedIdentityClientId: auth.clientId, workloadIdentityClientId: auth.clientId }
          : {},
      )
  }
}

export type AzureManagedRedisRateLimitProviderOptions = {
  credentialSource?: (config: AzureManagedRedisRateLimitSettings) => ManagedAccessTokenSource
  clientFactory?: ManagedRespRateLimitClientFactory
  env?: RateLimitProviderEnv
}

export function toAzureRespEndpoint(config: AzureManagedRedisRateLimitSettings): ManagedRespEndpointSettings {
  return {
    mode: 'standalone',
    host: config.host,
    port: config.port,
    tls: toStrictTlsOptions(config.host, config.tls),
    connectTimeoutMs: config.connectTimeoutMs,
    commandTimeoutMs: config.commandTimeoutMs,
  }
}

export function redactAzureManagedRedisRateLimitSettings(
  config: AzureManagedRedisRateLimitSettings,
): Record<string, unknown> {
  return {
    clusteringPolicy: config.clusteringPolicy,
    auth: {
      kind: config.auth.kind,
      identity: config.auth.identity,
      clientId: config.auth.clientId !== undefined ? '[redacted]' : null,
      objectId: config.auth.objectId !== undefined ? '[redacted]' : 'from-token',
      reauthIntervalMs: config.auth.reauthIntervalMs,
      refreshSkewMs: config.auth.refreshSkewMs,
    },
    tls: redactManagedTls(config.tls),
    ...redactManagedRateLimitTuning(config),
  }
}

export function createAzureManagedRedisRateLimitProvider(
  options: AzureManagedRedisRateLimitProviderOptions = {},
): RateLimitProviderDefinition<AzureManagedRedisRateLimitSettings> {
  return createManagedRespRateLimitProvider<AzureManagedRedisRateLimitSettings>({
    id: AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID,
    settings,
    toRespEndpoint: toAzureRespEndpoint,
    resolveNamespace: (config, context) => config.namespace ?? context.namespace,
    credentials(config) {
      let credential: Promise<AzureTokenCredential> | null = null
      const source: ManagedAccessTokenSource = options.credentialSource
        ? options.credentialSource(config)
        : async () => {
          credential ??= createAzureCredential(config.auth).catch((error: unknown) => {
            credential = null
            throw error
          })
          return createEntraTokenSource(await credential, config.auth)()
        }
      return {
        source,
        sourceLabel: `Microsoft Entra (${config.auth.identity})`,
        refreshSkewMs: config.auth.refreshSkewMs,
        reauthIntervalMs: config.auth.reauthIntervalMs,
      }
    },
    redact: redactAzureManagedRedisRateLimitSettings,
    ...(options.clientFactory ? { clientFactory: options.clientFactory } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  })
}
