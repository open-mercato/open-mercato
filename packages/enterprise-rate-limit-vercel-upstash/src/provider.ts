import { z } from 'zod'
import {
  RateLimitProviderError,
  defineRateLimitProvider,
  scrubRateLimitSecrets,
  type RateLimitProviderDefinition,
  type RateLimitProviderEnv,
  type RateLimitProviderHostContext,
  type RateLimitStore,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  createLuaRateLimitStore,
  gateEnterpriseRateLimitProvider,
  isNoScriptError,
  managedNamespaceSchema,
  type RateLimitLuaScript,
} from '@open-mercato/enterprise-rate-limit-kit'
import { VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID } from './registration'

export { VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID } from './registration'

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
  }, 'Upstash REST URL must use HTTPS')

export const settings = z.object({
  url: httpsUrlSchema,
  token: z.string().trim().min(1, 'Upstash REST token is required'),
  namespace: managedNamespaceSchema.optional(),
  timeoutMs: z.number().int().min(100).max(10_000).default(1_500),
}).strict()

export type VercelUpstashRateLimitSettings = z.infer<typeof settings>
export type VercelUpstashRateLimitSettingsInput = z.input<typeof settings>

export interface UpstashRedisLikeClient {
  evalsha<TData = unknown>(sha1: string, keys: string[], args: unknown[]): Promise<TData>
  eval<TData = unknown>(script: string, keys: string[], args: unknown[]): Promise<TData>
  ping(): Promise<string>
}

export type UpstashClientFactoryOptions = {
  url: string
  token: string
  retry: false
  automaticDeserialization: false
  enableAutoPipelining: false
  signal: () => AbortSignal
}

export type UpstashClientFactory = (options: UpstashClientFactoryOptions) => Promise<UpstashRedisLikeClient> | UpstashRedisLikeClient

export type VercelUpstashRateLimitProviderOptions = {
  clientFactory?: UpstashClientFactory
  env?: RateLimitProviderEnv
}

export function buildUpstashClientOptions(config: VercelUpstashRateLimitSettings): UpstashClientFactoryOptions {
  return {
    url: config.url,
    token: config.token,
    retry: false,
    automaticDeserialization: false,
    enableAutoPipelining: false,
    signal: () => AbortSignal.timeout(config.timeoutMs),
  }
}

async function defaultUpstashClientFactory(options: UpstashClientFactoryOptions): Promise<UpstashRedisLikeClient> {
  const { Redis } = await import('@upstash/redis')
  return new Redis({
    url: options.url,
    token: options.token,
    retry: false,
    automaticDeserialization: false,
    enableAutoPipelining: false,
    signal: options.signal,
  }) as unknown as UpstashRedisLikeClient
}

export function redactVercelUpstashSettings(config: VercelUpstashRateLimitSettings): Record<string, unknown> {
  return {
    urlHost: (() => {
      try {
        return new URL(config.url).host
      } catch {
        return '[redacted]'
      }
    })(),
    token: '[redacted]',
    timeoutMs: config.timeoutMs,
  }
}

/**
 * Create a zero-retry HTTPS REST `RateLimitStore` over `@upstash/redis`.
 * Routes ALL operations — including `get()` — through the shared single-key Lua scripts
 * via `EVALSHA` (one-shot `NOSCRIPT` -> `EVAL`), enforcing primary execution and mapping
 * every non-2xx / daily-limit / plan-throttled 429 / 5xx error to sanitized `unavailable`.
 */
export async function createVercelUpstashRateLimitStore(
  config: VercelUpstashRateLimitSettings,
  namespace: string,
  options: { clientFactory?: UpstashClientFactory } = {},
): Promise<RateLimitStore> {
  const factory = options.clientFactory ?? defaultUpstashClientFactory
  const client = await factory(buildUpstashClientOptions(config))

  const evalScript = async (
    script: RateLimitLuaScript,
    key: string,
    args: ReadonlyArray<string | number>,
  ): Promise<unknown> => {
    const stringArgs = args.map((arg) => String(arg))
    try {
      return await client.evalsha(script.sha1, [key], stringArgs)
    } catch (error) {
      if (isNoScriptError(error)) {
        try {
          return await client.eval(script.source, [key], stringArgs)
        } catch (evalError) {
          throw new RateLimitProviderError(
            'unavailable',
            `Rate-limit provider "${VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID}" failed executing ${script.name} after NOSCRIPT reload`,
            { providerId: VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID, cause: evalError },
          )
        }
      }
      throw new RateLimitProviderError(
        'unavailable',
        `Rate-limit provider "${VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID}" failed executing ${script.name}`,
        { providerId: VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID, cause: error },
      )
    }
  }

  return createLuaRateLimitStore({
    providerId: VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID,
    namespace,
    evalScript,
    async healthcheck() {
      const startedAt = Date.now()
      try {
        const pong = await client.ping()
        return { ok: pong === 'PONG', latencyMs: Date.now() - startedAt }
      } catch (error) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          detail: scrubRateLimitSecrets(error instanceof Error ? error.message : 'Upstash PING failed'),
        }
      }
    },
    async close() {
      // Connectionless HTTPS REST — no sockets to close
    },
  })
}

export function createVercelUpstashRateLimitProvider(
  options: VercelUpstashRateLimitProviderOptions = {},
): RateLimitProviderDefinition<VercelUpstashRateLimitSettings> {
  const definition = defineRateLimitProvider<VercelUpstashRateLimitSettings>({
    id: VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID,
    settings,
    capability: () => ({ placement: 'shared' }),
    create(config: VercelUpstashRateLimitSettings, context: RateLimitProviderHostContext): Promise<RateLimitStore> {
      const namespace = config.namespace ?? context.namespace
      return createVercelUpstashRateLimitStore(config, namespace, {
        clientFactory: options.clientFactory,
      })
    },
    redact: redactVercelUpstashSettings,
  })
  return gateEnterpriseRateLimitProvider(
    VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID,
    definition,
    options.env,
  )
}
