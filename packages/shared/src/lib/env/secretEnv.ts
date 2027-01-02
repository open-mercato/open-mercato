import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

type CachedSecretEntry = {
  value: string | undefined
  expiresAt: number
}

const PRELOADED_SECRET_ENV_NAMES = [
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
  'TENANT_DATA_ENCRYPTION_KEY',
  'LOOKUP_HASH_PEPPER',
  'LOOKUP_HASH_OLD_PEPPER',
  'JWT_SECRET',
  'AUTH_SECRET',
  'AUTH_TOKEN_SECRET',
  'AUTH_TOKEN_SECRET_PREVIOUS',
  'NEXTAUTH_SECRET',
  'QUEUE_PAYLOAD_ENCRYPTION_KEY',
] as const

const SECRET_FILE_CACHE_TTL_MS = 5_000
const secretFileCache = new Map<string, CachedSecretEntry>()
const inFlightRefreshes = new Map<string, Promise<void>>()

export function clearSecretEnvCacheForTests(): void {
  secretFileCache.clear()
  inFlightRefreshes.clear()
}

function normalizeSecretFileContent(raw: string): string | undefined {
  const trimmed = raw.replace(/[\r\n]+$/, '')
  return trimmed.length > 0 ? trimmed : undefined
}

function scheduleBackgroundRefresh(filePath: string): void {
  if (inFlightRefreshes.has(filePath)) return
  const task = readFile(filePath, 'utf8')
    .then((raw) => {
      secretFileCache.set(filePath, {
        value: normalizeSecretFileContent(raw),
        expiresAt: Date.now() + SECRET_FILE_CACHE_TTL_MS,
      })
    })
    .catch(() => {
      // Keep the last known good value cached briefly if a transient rotation
      // rename races with the background read; retry after the next TTL window.
      const existing = secretFileCache.get(filePath)
      if (existing) {
        secretFileCache.set(filePath, {
          value: existing.value,
          expiresAt: Date.now() + SECRET_FILE_CACHE_TTL_MS,
        })
      }
    })
    .finally(() => {
      inFlightRefreshes.delete(filePath)
    })
  inFlightRefreshes.set(filePath, task)
}

/**
 * Asynchronously preloads supported application secret files into the
 * in-memory cache during server startup so request-path callers of
 * `readSecretEnv` never perform synchronous filesystem I/O.
 */
export async function preloadSecretEnvFiles(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const entries = PRELOADED_SECRET_ENV_NAMES.flatMap((name) => {
    if (env[name]?.trim()) return []
    const filePath = env[`${name}_FILE`]?.trim()
    return filePath ? [{ key: `${name}_FILE`, filePath }] : []
  })
  await Promise.all(
    entries.map(async ({ key, filePath }) => {
      try {
        const raw = await readFile(filePath, 'utf8')
        secretFileCache.set(filePath, {
          value: normalizeSecretFileContent(raw),
          expiresAt: Date.now() + SECRET_FILE_CACHE_TTL_MS,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw new Error(`[env] Failed to read secret file configured in ${key} (${filePath}): ${message}`)
      }
    }),
  )
}

/**
 * Read a secret from `env[name]`, falling back to a file path configured in
 * `env[\`${name}_FILE\`]` (standard Docker Secrets / Kubernetes mounted secret pattern).
 *
 * When `preloadSecretEnvFiles()` has warmed the cache at startup, expired
 * entries return the last cached value immediately while refreshing
 * asynchronously in the background so HTTP request paths never block on
 * synchronous filesystem reads.
 *
 * Returns `undefined` when neither variable is set or the value is empty.
 * Throws when `${name}_FILE` is set and the initial read fails.
 */
export function readSecretEnv(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const direct = env[name]
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct
  }
  const filePath = env[`${name}_FILE`]?.trim()
  if (!filePath) return direct
  const now = Date.now()
  const cached = secretFileCache.get(filePath)
  if (cached) {
    if (cached.expiresAt <= now) {
      scheduleBackgroundRefresh(filePath)
    }
    return cached.value
  }
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`[env] Failed to read secret file configured in ${name}_FILE (${filePath}): ${message}`)
  }
  const value = normalizeSecretFileContent(raw)
  secretFileCache.set(filePath, { value, expiresAt: now + SECRET_FILE_CACHE_TTL_MS })
  return value
}
