import { readFileSync } from 'node:fs'

type CachedSecretEntry = {
  value: string | undefined
  expiresAt: number
}

const SECRET_FILE_CACHE_TTL_MS = 5_000
const secretFileCache = new Map<string, CachedSecretEntry>()

export function clearSecretEnvCacheForTests(): void {
  secretFileCache.clear()
}

/**
 * Read a secret from `env[name]`, falling back to a file path configured in
 * `env[\`${name}_FILE\`]` (standard Docker Secrets / Kubernetes mounted secret pattern).
 *
 * File reads are short-TTL cached in memory so request-path callers (JWT verification,
 * token hashing, KMS fallback) do not block the event loop with `readFileSync` on
 * every HTTP request while still picking up mounted secret rotations within seconds.
 *
 * Returns `undefined` when neither variable is set or the value is empty.
 * Throws when `${name}_FILE` is set but the file cannot be read.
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
  if (cached && cached.expiresAt > now) {
    return cached.value
  }
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`[env] Failed to read secret file configured in ${name}_FILE (${filePath}): ${message}`)
  }
  const trimmed = raw.replace(/[\r\n]+$/, '')
  const value = trimmed.length > 0 ? trimmed : undefined
  secretFileCache.set(filePath, { value, expiresAt: now + SECRET_FILE_CACHE_TTL_MS })
  return value
}
