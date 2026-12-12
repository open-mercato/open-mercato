import { createHash, createHmac, type Hash, type Hmac } from 'node:crypto'
import { z } from 'zod'
import type { RateLimitProviderDefinition, RateLimitProviderEnv } from '@open-mercato/shared/lib/ratelimit/provider'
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
import { AWS_ELASTICACHE_RATE_LIMIT_PROVIDER_ID } from './registration'

export { AWS_ELASTICACHE_RATE_LIMIT_PROVIDER_ID } from './registration'

export const ELASTICACHE_SIGNING_SERVICE = 'elasticache'
export const ELASTICACHE_IAM_TOKEN_TTL_SECONDS = 900
export const AWS_DEFAULT_REAUTH_INTERVAL_MS = 10 * 60_000
export const AWS_MAX_REAUTH_INTERVAL_MS = 10 * 60_000

const iamUserIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'Expected a lowercase ElastiCache IAM user id')
const cacheNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'Expected a lowercase ElastiCache replication group id')
const regionSchema = z.string().regex(/^[a-z]{2}(-gov)?-[a-z]+-\d$/, 'Expected an AWS region such as eu-west-1')

/**
 * First release profile only: Node-based Valkey, cluster mode disabled, IAM SigV4 auth, strict TLS.
 * Cluster-mode, Serverless, Redis OSS, and ACL profiles are intentionally rejected until live-qualified.
 */
export const settings = z.object({
  engine: z.literal('valkey'),
  deploymentMode: z.literal('node-standalone'),
  authMode: z.literal('iam'),
  host: managedHostSchema,
  port: managedPortSchema.default(6379),
  region: regionSchema,
  cacheName: cacheNameSchema,
  userId: iamUserIdSchema,
  namespace: managedNamespaceSchema.optional(),
  tls: managedTlsSchema.default({}),
  refreshSkewMs: z.number().int().min(30_000).max(600_000).default(DEFAULT_TOKEN_REFRESH_SKEW_MS),
  reauthIntervalMs: z.number().int().min(MANAGED_REAUTH_LIMITS.minMs).max(AWS_MAX_REAUTH_INTERVAL_MS).default(AWS_DEFAULT_REAUTH_INTERVAL_MS),
  ...managedRateLimitTuningShape,
}).strict()

export type AwsElastiCacheRateLimitSettings = z.infer<typeof settings>
export type AwsElastiCacheRateLimitSettingsInput = z.input<typeof settings>

export type AwsCredentialIdentity = {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}
export type AwsCredentialProvider = () => Promise<AwsCredentialIdentity>

type BinaryLike = string | ArrayBuffer | ArrayBufferView

function toBuffer(data: BinaryLike): Buffer {
  if (typeof data === 'string') return Buffer.from(data, 'utf8')
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return Buffer.from(data)
}

export class NodeSha256 {
  private readonly secret: Buffer | null
  private hash: Hash | Hmac

  constructor(secret?: BinaryLike) {
    this.secret = secret !== undefined ? toBuffer(secret) : null
    this.hash = this.fresh()
  }

  private fresh(): Hash | Hmac {
    return this.secret ? createHmac('sha256', this.secret) : createHash('sha256')
  }

  update(data: BinaryLike): void {
    this.hash.update(toBuffer(data))
  }

  async digest(): Promise<Uint8Array> {
    return new Uint8Array(this.hash.digest())
  }

  reset(): void {
    this.hash = this.fresh()
  }
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

export type ElastiCacheIamTokenInput = {
  userId: string
  cacheName: string
  region: string
  credentials: AwsCredentialIdentity | AwsCredentialProvider
  signingDate?: Date
}

export async function createElastiCacheIamToken(input: ElastiCacheIamTokenInput): Promise<string> {
  const { SignatureV4 } = await import('@smithy/signature-v4')
  const signer = new SignatureV4({
    service: ELASTICACHE_SIGNING_SERVICE,
    region: input.region,
    credentials: input.credentials,
    sha256: NodeSha256,
    applyChecksum: false,
  })
  const presigned = await signer.presign(
    {
      method: 'GET',
      protocol: 'http:',
      hostname: input.cacheName,
      path: '/',
      query: { Action: 'connect', User: input.userId },
      headers: { host: input.cacheName },
    },
    {
      expiresIn: ELASTICACHE_IAM_TOKEN_TTL_SECONDS,
      ...(input.signingDate ? { signingDate: input.signingDate } : {}),
    },
  )
  const query = Object.entries(presigned.query ?? {})
    .flatMap(([key, value]) =>
      Array.isArray(value)
        ? value.map((item) => [key, item] as const)
        : value === null || value === undefined
          ? []
          : [[key, value] as const],
    )
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${rfc3986(key)}=${rfc3986(String(value))}`)
    .join('&')
  return `${input.cacheName}/?${query}`
}

export function createElastiCacheIamTokenSource(
  config: Pick<AwsElastiCacheRateLimitSettings, 'userId' | 'cacheName' | 'region'>,
  credentials: AwsCredentialProvider,
  now: () => number = Date.now,
): ManagedAccessTokenSource {
  return async (): Promise<ManagedAccessToken> => {
    const issuedAt = now()
    const token = await createElastiCacheIamToken({
      userId: config.userId,
      cacheName: config.cacheName,
      region: config.region,
      credentials,
      signingDate: new Date(issuedAt),
    })
    return {
      username: config.userId,
      password: token,
      expiresAt: issuedAt + ELASTICACHE_IAM_TOKEN_TTL_SECONDS * 1000,
    }
  }
}

async function defaultCredentialChain(): Promise<AwsCredentialProvider> {
  const { defaultProvider } = await import('@aws-sdk/credential-provider-node')
  return defaultProvider()
}

export type AwsElastiCacheRateLimitProviderOptions = {
  credentialSource?: (config: AwsElastiCacheRateLimitSettings) => ManagedAccessTokenSource
  clientFactory?: ManagedRespRateLimitClientFactory
  env?: RateLimitProviderEnv
}

export function toElastiCacheRespEndpoint(config: AwsElastiCacheRateLimitSettings): ManagedRespEndpointSettings {
  return {
    mode: 'standalone',
    host: config.host,
    port: config.port,
    tls: toStrictTlsOptions(config.host, config.tls),
    connectTimeoutMs: config.connectTimeoutMs,
    commandTimeoutMs: config.commandTimeoutMs,
  }
}

export function redactAwsElastiCacheRateLimitSettings(config: AwsElastiCacheRateLimitSettings): Record<string, unknown> {
  return {
    engine: config.engine,
    deploymentMode: config.deploymentMode,
    authMode: config.authMode,
    region: config.region,
    userId: '[redacted]',
    reauthIntervalMs: config.reauthIntervalMs,
    refreshSkewMs: config.refreshSkewMs,
    tls: redactManagedTls(config.tls),
    ...redactManagedRateLimitTuning(config),
  }
}

export function createAwsElastiCacheRateLimitProvider(
  options: AwsElastiCacheRateLimitProviderOptions = {},
): RateLimitProviderDefinition<AwsElastiCacheRateLimitSettings> {
  return createManagedRespRateLimitProvider<AwsElastiCacheRateLimitSettings>({
    id: AWS_ELASTICACHE_RATE_LIMIT_PROVIDER_ID,
    settings,
    toRespEndpoint: toElastiCacheRespEndpoint,
    resolveNamespace: (config, context) => config.namespace ?? context.namespace,
    credentials(config) {
      let chain: Promise<AwsCredentialProvider> | null = null
      const source: ManagedAccessTokenSource = options.credentialSource
        ? options.credentialSource(config)
        : async () => {
          chain ??= defaultCredentialChain().catch((error: unknown) => {
            chain = null
            throw error
          })
          return createElastiCacheIamTokenSource(config, await chain)()
        }
      return {
        source,
        sourceLabel: 'AWS IAM (default credential chain)',
        refreshSkewMs: config.refreshSkewMs,
        reauthIntervalMs: Math.min(AWS_MAX_REAUTH_INTERVAL_MS, config.reauthIntervalMs),
      }
    },
    redact: redactAwsElastiCacheRateLimitSettings,
    ...(options.clientFactory ? { clientFactory: options.clientFactory } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  })
}
