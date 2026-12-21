import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

const SECRET_KEYS = ['AUTH_TOKEN_SECRET', 'AUTH_SECRET', 'NEXTAUTH_SECRET'] as const
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export type ResolveMessageTokenHashOptions = {
  env?: NodeJS.ProcessEnv
  baseUrl?: string
  envFilePaths?: string[]
  ephemeralStatePaths?: string[]
}

export function parseEnvValues(content: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = line.slice(eqIndex + 1).trim()
    if (value.startsWith('"')) {
      const closing = value.indexOf('"', 1)
      value = closing >= 1 ? value.slice(1, closing) : value.slice(1)
    } else if (value.startsWith("'")) {
      const closing = value.indexOf("'", 1)
      value = closing >= 1 ? value.slice(1, closing) : value.slice(1)
    } else {
      const commentIndex = value.search(/\s+#/)
      if (commentIndex >= 0) {
        value = value.slice(0, commentIndex).trim()
      }
    }
    result[key] = value
  }
  return result
}

function readMergedEnvFiles(paths: string[]): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const envPath of paths) {
    let content: string
    try {
      content = readFileSync(envPath, 'utf8')
    } catch {
      continue
    }
    const parsed = parseEnvValues(content)
    for (const [key, value] of Object.entries(parsed)) {
      if (!Object.prototype.hasOwnProperty.call(merged, key)) {
        merged[key] = value
      }
    }
  }
  return merged
}

function normalizeOrigin(urlText: string): string | null {
  try {
    const parsed = new URL(urlText)
    const host = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
      ? '__loopback__'
      : parsed.hostname.toLowerCase()
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    return `${parsed.protocol}//${host}:${port}`
  } catch {
    return null
  }
}

function isSameTargetOrigin(left: string, right: string): boolean {
  const normalizedLeft = normalizeOrigin(left)
  const normalizedRight = normalizeOrigin(right)
  return normalizedLeft !== null && normalizedLeft === normalizedRight
}

function readMatchingEphemeralJwtSecret(paths: string[], targetBaseUrl: string): string | undefined {
  for (const statePath of paths) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as { status?: unknown; baseUrl?: unknown; jwtSecret?: unknown }
    if (record.status !== 'running') continue
    if (typeof record.baseUrl !== 'string' || !isSameTargetOrigin(targetBaseUrl, record.baseUrl)) continue
    if (typeof record.jwtSecret === 'string' && record.jwtSecret.trim().length > 0) {
      return record.jwtSecret
    }
  }
  return undefined
}

function resolveDefaultPaths(env: NodeJS.ProcessEnv): {
  envFilePaths: string[]
  ephemeralStatePaths: string[]
} {
  const appRoot = env.OM_TEST_APP_ROOT?.trim()
    ? path.resolve(env.OM_TEST_APP_ROOT.trim())
    : resolveAppRoot()
  const isStandalone = Boolean(env.OM_TEST_APP_ROOT?.trim())
  const envFilePaths = isStandalone
    ? [path.resolve(appRoot, '.env')]
    : Array.from(
        new Set([
          path.resolve(appRoot, '.env'),
          path.resolve(process.cwd(), 'apps/mercato/.env'),
          path.resolve(process.cwd(), '.env'),
        ]),
      )
  const ephemeralStatePaths = isStandalone
    ? [path.resolve(appRoot, '.ai', 'qa', 'ephemeral-env.json')]
    : Array.from(
        new Set([
          path.resolve(appRoot, '.ai', 'qa', 'ephemeral-env.json'),
          path.resolve(process.cwd(), '.ai', 'qa', 'ephemeral-env.json'),
        ]),
      )
  return { envFilePaths, ephemeralStatePaths }
}

/**
 * Resolves the HMAC secret the target app server uses in `hashAuthToken`:
 * 1. `AUTH_TOKEN_SECRET` / `AUTH_SECRET` / `NEXTAUTH_SECRET` from `process.env`
 *    (or `.env` when unset in `process.env`, matching Next.js `@next/env`).
 * 2. `JWT_SECRET` from `process.env`.
 * 3. `jwtSecret` from `.ai/qa/ephemeral-env.json` when its `baseUrl` matches
 *    the target server (the ephemeral runner overrides `.env`'s `JWT_SECRET`).
 * 4. `JWT_SECRET` from `.env` (for non-ephemeral local servers).
 */
export function resolveMessageTokenHashSecret(options?: ResolveMessageTokenHashOptions): string | undefined {
  const env = options?.env ?? process.env
  const defaults = resolveDefaultPaths(env)
  const envFilePaths = options?.envFilePaths ?? defaults.envFilePaths
  const ephemeralStatePaths = options?.ephemeralStatePaths ?? defaults.ephemeralStatePaths
  const fileEnv = readMergedEnvFiles(envFilePaths)

  for (const key of SECRET_KEYS) {
    const value = Object.prototype.hasOwnProperty.call(env, key) ? env[key] : fileEnv[key]
    if (value) return value
  }

  if (Object.prototype.hasOwnProperty.call(env, 'JWT_SECRET')) {
    if (env.JWT_SECRET) return env.JWT_SECRET
  }

  const targetBaseUrl = options?.baseUrl?.trim() || env.BASE_URL?.trim() || 'http://localhost:3000'
  const ephemeralJwtSecret = readMatchingEphemeralJwtSecret(ephemeralStatePaths, targetBaseUrl)
  if (ephemeralJwtSecret) return ephemeralJwtSecret

  if (!Object.prototype.hasOwnProperty.call(env, 'JWT_SECRET') && fileEnv.JWT_SECRET) {
    return fileEnv.JWT_SECRET
  }

  return undefined
}

export function hashMessageAccessTokenForSeed(
  rawToken: string,
  options?: ResolveMessageTokenHashOptions,
): string {
  const secret = resolveMessageTokenHashSecret(options)
  if (secret) {
    return createHmac('sha256', secret).update(rawToken).digest('hex')
  }
  return hashAuthToken(rawToken)
}
