import { readFileSync } from 'node:fs'

/**
 * Read a secret from `env[name]`, falling back to a file path configured in
 * `env[\`${name}_FILE\`]` (standard Docker Secrets / Kubernetes mounted secret pattern).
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
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`[env] Failed to read secret file configured in ${name}_FILE (${filePath}): ${message}`)
  }
  const trimmed = raw.replace(/[\r\n]+$/, '')
  return trimmed.length > 0 ? trimmed : undefined
}
