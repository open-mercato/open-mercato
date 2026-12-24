import { createHash, randomBytes } from 'node:crypto'
import { Client } from 'pg'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { getSslConfig } from '@open-mercato/shared/lib/db/ssl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError, withTelemetryTracingSuppressed } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmConfig } from './config'
import { sanitizeApmError } from './redact'
import { destroyPgClientQuietly } from './storage/guard'

const logger = createLogger('apm').child({ component: 'rl-hash-key' })

const RL_HASH_KEY_MODULE_ID = 'apm'
const RL_HASH_KEY_NAME = 'rl_hash_key_v1'
const DEFAULT_RESOLVE_TIMEOUT_MS = 2_000
const MIN_KEY_LENGTH = 16
const RECOMMENDED_KEY_LENGTH = 32

export type ResolvedRateLimitHashKey = {
  readonly secret: Uint8Array
  readonly sipHashSubkey: Uint8Array
  readonly source: 'env' | 'main_db'
}

export type ResolveRateLimitHashKeyOptions = {
  config: Pick<ApmConfig, 'rlHashKey'>
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
}

export function deriveSipHashSubkey(secret: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(secret).digest().subarray(0, 16))
}

export function buildResolvedRateLimitHashKey(
  rawSecret: string,
  source: 'env' | 'main_db',
): ResolvedRateLimitHashKey {
  const secret = new Uint8Array(Buffer.from(rawSecret, 'utf8'))
  return {
    secret,
    sipHashSubkey: deriveSipHashSubkey(secret),
    source,
  }
}

function parseModuleConfigKeyValue(rawValue: unknown): string | null {
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim()
    if (trimmed.length === 0) return null
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (typeof parsed === 'string') {
          return parseModuleConfigKeyValue(parsed)
        }
      } catch {
        // Treat raw string as-is below.
      }
    }
    if (trimmed.startsWith('v1:')) {
      return null
    }
    return trimmed.length >= MIN_KEY_LENGTH ? trimmed : null
  }
  return null
}

/**
 * Resolves the installation-wide HMAC/HLL key for rate-limit offender hashing.
 *
 * Precedence (Option D — key never lives in external APM DB, never cached in Redis,
 * never static, never reuses `OM_RATE_LIMIT_DIGEST_KEY`):
 * 1. Explicit `OM_APM_RL_HASH_KEY` (validated `>= 16` chars; warns `< 32` chars) —
 *    zero main-DB queries at startup or runtime.
 * 2. One-time auto-generated 256-bit key in main app DB `module_configs`
 *    (`module_id='apm'`, `name='rl_hash_key_v1'`, `tenant_id IS NULL`) via a
 *    short-lived raw `pg.Client` bypassing `ModuleConfigService`/Redis.
 *
 * Returns `null` fail-open when unavailable (never throws fatal, never invents
 * a per-pod temporary key).
 */
export async function resolveRateLimitHashKey(
  options: ResolveRateLimitHashKeyOptions,
): Promise<ResolvedRateLimitHashKey | null> {
  const env = options.env ?? process.env
  const envKey = options.config.rlHashKey?.trim() ?? ''

  if (envKey.length > 0) {
    if (envKey.length < MIN_KEY_LENGTH) {
      logger.warn('OM_APM_RL_HASH_KEY is shorter than 16 characters; ignoring weak key and skipping offender hashing')
      return null
    }
    if (envKey.length < RECOMMENDED_KEY_LENGTH) {
      logger.warn('OM_APM_RL_HASH_KEY is shorter than 32 characters; configure at least 32 characters for stronger protection')
    }
    return buildResolvedRateLimitHashKey(envKey, 'env')
  }

  if (options.signal?.aborted) {
    return null
  }

  const mainUrl = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : ''
  if (!mainUrl) {
    logger.warn('DATABASE_URL is unset and OM_APM_RL_HASH_KEY is not configured; skipping rate-limit offender hashing until resolved')
    return null
  }

  const timeoutMs = Math.min(DEFAULT_RESOLVE_TIMEOUT_MS, Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS)))
  const statementTimeoutMs = Math.max(50, timeoutMs - 200)

  const client = new Client({
    connectionString: mainUrl,
    ssl: getSslConfig(mainUrl),
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    ...getPgSessionConfig(env),
  })
  client.on('error', () => undefined)

  let timedOut = false
  let aborted = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const onAbort = () => {
    aborted = true
    destroyPgClientQuietly(client)
  }

  if (options.signal) {
    if (options.signal.aborted) {
      return null
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
  }

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      destroyPgClientQuietly(client)
      reject(new Error(`APM rate-limit hash key resolution timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
  })

  const runSql = async (): Promise<ResolvedRateLimitHashKey | null> => {
    return withTelemetryTracingSuppressed(async () => {
      await client.connect()
      if (aborted || timedOut) return null
      const generatedHex = randomBytes(32).toString('hex')
      await client.query('BEGIN')
      try {
        await client.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`)
        await client.query(
          `INSERT INTO module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3::jsonb, NULL, NULL, now(), now())
           ON CONFLICT (module_id, name) WHERE tenant_id IS NULL DO NOTHING`,
          [RL_HASH_KEY_MODULE_ID, RL_HASH_KEY_NAME, JSON.stringify(generatedHex)],
        )
        const res = (await client.query(
          `SELECT value_json
           FROM module_configs
           WHERE module_id = $1 AND name = $2 AND tenant_id IS NULL
           LIMIT 1`,
          [RL_HASH_KEY_MODULE_ID, RL_HASH_KEY_NAME],
        )) as { rows?: Array<{ value_json?: unknown }> }
        await client.query('COMMIT')
        const value = parseModuleConfigKeyValue(res.rows?.[0]?.value_json)
        if (!value) {
          logger.warn('Main-DB APM rate-limit hash key row missing or malformed; skipping offender hashing')
          return null
        }
        return buildResolvedRateLimitHashKey(value, 'main_db')
      } catch (innerError) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw innerError
      }
    })
  }

  try {
    const workPromise = runSql()
    workPromise.catch(() => undefined)
    return await Promise.race([workPromise, timeoutPromise])
  } catch (error) {
    if (!aborted) {
      const pgCode = (error as { code?: unknown } | null)?.code
      const sanitized = sanitizeApmError(error, 'apm_rl_hash_key_resolve_failed')
      logger.warn('Failed to resolve APM rate-limit hash key from main DB; buckets continue without offenders/HLL until retry succeeds', {
        pgCode: typeof pgCode === 'string' ? pgCode : undefined,
        err: sanitized,
      })
      try {
        reportTelemetryError(sanitized, {
          module: 'apm',
          code: 'apm.rl_hash_key_resolve_failed',
        })
      } catch {
        // Telemetry reporter failure must never break fail-open hash key resolution.
      }
    }
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort)
    }
    if (!timedOut && !aborted) {
      await client.end().catch(() => undefined)
    } else {
      destroyPgClientQuietly(client)
    }
  }
}
