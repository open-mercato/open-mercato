import { createHash, createHmac } from 'node:crypto'
import { z } from 'zod'
import {
  RateLimitProviderError,
  defineRateLimitProvider,
  scrubRateLimitSecrets,
  type NormalizedRateLimit,
  type RateLimitProviderDefinition,
  type RateLimitProviderEnv,
  type RateLimitProviderHostContext,
  type RateLimitStore,
  type RateLimitStoreDecision,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  gateEnterpriseRateLimitProvider,
  managedNamespaceSchema,
} from '@open-mercato/enterprise-rate-limit-kit'
import {
  CF_RL_HEADERS,
  CF_RL_MIN_SECRET_LENGTH,
  CF_RL_PROTOCOL_VERSION,
  buildCanonicalSigningPayload,
  cfRateLimitHealthResponseSchema,
  cfRateLimitOpResponseSchema,
  type CfRateLimitOpRequest,
} from './protocol'
import { CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID } from './registration'

export { CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID } from './registration'

const httpsUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((val) => {
    try {
      return new URL(val).protocol === 'https:'
    } catch {
      return false
    }
  }, 'Endpoint must use HTTPS')

export const settings = z.object({
  endpoint: httpsUrlSchema,
  namespace: managedNamespaceSchema.optional(),
  authMode: z.enum(['hmac', 'access-and-hmac']).default('hmac'),
  signingSecret: z.string().min(CF_RL_MIN_SECRET_LENGTH, `signingSecret must be at least ${CF_RL_MIN_SECRET_LENGTH} characters`),
  accessClientId: z.string().min(1).optional(),
  accessClientSecret: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(100).max(10_000).default(1_500),
}).strict().superRefine((data, ctx) => {
  if (data.authMode === 'access-and-hmac') {
    if (!data.accessClientId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accessClientId'],
        message: 'accessClientId is required when authMode is "access-and-hmac"',
      })
    }
    if (!data.accessClientSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accessClientSecret'],
        message: 'accessClientSecret is required when authMode is "access-and-hmac"',
      })
    }
  }
})

export type CloudflareDurableObjectsRateLimitSettings = z.infer<typeof settings>
export type CloudflareDurableObjectsRateLimitSettingsInput = z.input<typeof settings>

export type CloudflareFetchFn = typeof fetch

export type CloudflareDurableObjectsProviderOptions = {
  fetchFn?: CloudflareFetchFn
  now?: () => number
  env?: RateLimitProviderEnv
}

export function signCloudflareRateLimitRequest(input: {
  method: string
  pathWithQuery: string
  namespace: string
  body: string
  signingSecret: string
  timestampMs: number
}): Record<string, string> {
  const ts = String(input.timestampMs)
  const bodyHash = createHash('sha256').update(input.body, 'utf8').digest('hex')
  const payload = buildCanonicalSigningPayload({
    protocolVersion: CF_RL_PROTOCOL_VERSION,
    timestampMs: ts,
    method: input.method,
    pathWithQuery: input.pathWithQuery,
    namespace: input.namespace,
    bodySha256Hex: bodyHash,
  })
  const signature = createHmac('sha256', input.signingSecret).update(payload, 'utf8').digest('hex')
  return {
    [CF_RL_HEADERS.protocol]: CF_RL_PROTOCOL_VERSION,
    [CF_RL_HEADERS.namespace]: input.namespace,
    [CF_RL_HEADERS.timestamp]: ts,
    [CF_RL_HEADERS.signature]: signature,
  }
}

export function redactCloudflareDurableObjectsSettings(
  config: CloudflareDurableObjectsRateLimitSettings,
): Record<string, unknown> {
  return {
    endpointHost: (() => {
      try {
        return new URL(config.endpoint).host
      } catch {
        return '[redacted]'
      }
    })(),
    authMode: config.authMode,
    signingSecret: '[redacted]',
    accessClientId: config.accessClientId ? '[redacted]' : null,
    accessClientSecret: config.accessClientSecret ? '[redacted]' : null,
    timeoutMs: config.timeoutMs,
  }
}

export function createCloudflareDurableObjectsStore(
  config: CloudflareDurableObjectsRateLimitSettings,
  namespace: string,
  options: { fetchFn?: CloudflareFetchFn; now?: () => number } = {},
): RateLimitStore {
  const fetchImpl = options.fetchFn ?? fetch
  const now = options.now ?? Date.now
  let endpointEnd = config.endpoint.length
  while (endpointEnd > 0 && config.endpoint[endpointEnd - 1] === '/') {
    endpointEnd -= 1
  }
  const baseUrl = config.endpoint.slice(0, endpointEnd)

  const buildHeaders = (method: string, pathWithQuery: string, body: string): Record<string, string> => {
    const signed = signCloudflareRateLimitRequest({
      method,
      pathWithQuery,
      namespace,
      body,
      signingSecret: config.signingSecret,
      timestampMs: now(),
    })
    return {
      ...signed,
      ...(body.length > 0 ? { 'content-type': 'application/json' } : {}),
      ...(config.authMode === 'access-and-hmac' && config.accessClientId && config.accessClientSecret
        ? {
          'CF-Access-Client-Id': config.accessClientId,
          'CF-Access-Client-Secret': config.accessClientSecret,
        }
        : {}),
    }
  }

  /**
   * Single-attempt RPC with per-call AbortSignal.timeout and ZERO automatic retries.
   * Any timeout, transport failure, or non-200 HTTP response surfaces as sanitized `unavailable`.
   */
  const executeOp = async (request: CfRateLimitOpRequest) => {
    const path = '/v1/ops'
    const body = JSON.stringify(request)
    let response: Response
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST',
        headers: buildHeaders('POST', path, body),
        body,
        signal: AbortSignal.timeout(config.timeoutMs),
      })
    } catch (error) {
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID}" RPC ${request.op} failed or timed out`,
        { providerId: CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID, cause: error },
      )
    }

    if (response.status !== 200) {
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID}" returned HTTP ${response.status} for ${request.op}`,
        { providerId: CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID },
      )
    }

    let json: unknown
    try {
      json = await response.json()
    } catch (error) {
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID}" returned invalid JSON`,
        { providerId: CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID, cause: error },
      )
    }

    const parsed = cfRateLimitOpResponseSchema.safeParse(json)
    if (!parsed.success) {
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID}" returned an invalid RPC payload`,
        { providerId: CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID },
      )
    }
    return parsed.data
  }

  const toDecision = (payload: {
    allowed?: boolean
    consumedPoints?: number
    remainingPoints?: number
    msBeforeNext?: number
  }): RateLimitStoreDecision => {
    if (
      payload.allowed === undefined
      || payload.consumedPoints === undefined
      || payload.remainingPoints === undefined
      || payload.msBeforeNext === undefined
    ) {
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID}" omitted decision fields`,
        { providerId: CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID },
      )
    }
    return {
      allowed: payload.allowed,
      consumedPoints: payload.consumedPoints,
      remainingPoints: Math.max(0, payload.remainingPoints),
      msBeforeNext: payload.msBeforeNext,
    }
  }

  return {
    async consume(bucketKey: string, limit: NormalizedRateLimit, weight = 1): Promise<RateLimitStoreDecision> {
      const safeWeight = Number.isFinite(weight) && weight > 0 ? Math.floor(weight) : 1
      const res = await executeOp({ op: 'consume', bucketKey, limit, weight: safeWeight })
      return toDecision(res)
    },

    async get(bucketKey: string, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision | null> {
      const res = await executeOp({ op: 'get', bucketKey, limit })
      if (!res.found) return null
      return toDecision(res)
    },

    async delete(bucketKey: string): Promise<void> {
      await executeOp({ op: 'delete', bucketKey })
    },

    async penalty(bucketKey: string, points: number, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision> {
      const safePoints = Number.isFinite(points) && points > 0 ? Math.floor(points) : 0
      const res = await executeOp({ op: 'penalty', bucketKey, limit, points: safePoints })
      return toDecision(res)
    },

    async reward(bucketKey: string, points: number, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision> {
      const safePoints = Number.isFinite(points) && points > 0 ? Math.floor(points) : 0
      const res = await executeOp({ op: 'reward', bucketKey, limit, points: safePoints })
      return toDecision(res)
    },

    async block(bucketKey: string, durationSec: number, limit: NormalizedRateLimit): Promise<void> {
      const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? Math.floor(durationSec) : 0
      await executeOp({ op: 'block', bucketKey, limit, durationSec: safeDuration })
    },

    async healthcheck() {
      const startedAt = Date.now()
      const path = '/v1/health'
      try {
        const response = await fetchImpl(`${baseUrl}${path}`, {
          method: 'GET',
          headers: buildHeaders('GET', path, ''),
          signal: AbortSignal.timeout(config.timeoutMs),
        })
        if (response.status !== 200) {
          return { ok: false, latencyMs: Date.now() - startedAt, detail: `HTTP ${response.status}` }
        }
        const parsed = cfRateLimitHealthResponseSchema.safeParse(await response.json())
        return {
          ok: parsed.success && parsed.data.ok && parsed.data.namespaceMatch,
          latencyMs: Date.now() - startedAt,
          ...(parsed.success ? {} : { detail: 'Invalid health payload' }),
        }
      } catch (error) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          detail: scrubRateLimitSecrets(error instanceof Error ? error.message : 'Healthcheck failed'),
        }
      }
    },

    async close() {
      // Connectionless HTTPS fetch — no persistent sockets to close
    },
  }
}

export function createCloudflareDurableObjectsRateLimitProvider(
  options: CloudflareDurableObjectsProviderOptions = {},
): RateLimitProviderDefinition<CloudflareDurableObjectsRateLimitSettings> {
  const definition = defineRateLimitProvider<CloudflareDurableObjectsRateLimitSettings>({
    id: CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID,
    settings,
    capability: () => ({ placement: 'shared' }),
    create(config: CloudflareDurableObjectsRateLimitSettings, context: RateLimitProviderHostContext): RateLimitStore {
      const namespace = config.namespace ?? context.namespace
      return createCloudflareDurableObjectsStore(config, namespace, {
        fetchFn: options.fetchFn,
        now: options.now,
      })
    },
    redact: redactCloudflareDurableObjectsSettings,
  })
  return gateEnterpriseRateLimitProvider(
    CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID,
    definition,
    options.env,
  )
}
