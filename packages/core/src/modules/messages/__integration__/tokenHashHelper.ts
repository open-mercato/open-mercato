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
    const line = trimmed.replace(/^export\s+/, '')
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = line.slice(eqIndex + 1).trim()
    if (value.startsWith('"')) {
      let unescaped = ''
      let i = 1
      while (i < value.length && value[i] !== '"') {
        if (value[i] === '\\' && i + 1 < value.length && (value[i + 1] === '"' || value[i + 1] === '\\')) {
          unescaped += value[i + 1]
          i += 2
          continue
        }
        unescaped += value[i]
        i += 1
      }
      value = unescaped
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
      if (merged[key] === undefined) {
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readMatchingEphemeralAuthTokenSecret(paths: string[], targetBaseUrl: string): string | undefined {
  for (const statePath of paths) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as { status?: unknown; baseUrl?: unknown; authTokenSecret?: unknown; ownerPid?: unknown }
    if (record.status !== 'running') continue
    if (typeof record.ownerPid === 'number' && Number.isInteger(record.ownerPid) && record.ownerPid > 0) {
      if (!isPidAlive(record.ownerPid)) continue
    }
    if (typeof record.baseUrl !== 'string' || !isSameTargetOrigin(targetBaseUrl, record.baseUrl)) continue
    if (typeof record.authTokenSecret === 'string' && record.authTokenSecret.trim().length > 0) {
      return record.authTokenSecret
    }
  }
  return undefined
}

function resolveDefaultPaths(env: NodeJS.ProcessEnv, hasExplicitEnv: boolean): {
  envFilePaths: string[]
  ephemeralStatePaths: string[]
} {
  const explicitAppRoot = env.OM_TEST_APP_ROOT?.trim()
  const appRoot = hasExplicitEnv
    ? (explicitAppRoot ? path.resolve(explicitAppRoot) : path.resolve(process.cwd(), 'apps/mercato'))
    : resolveAppRoot(explicitAppRoot || undefined)
  const isStandalone = Boolean(explicitAppRoot)
  // Next.js (@next/env) loads .env.<mode>.local > .env.local > .env.<mode> > .env
  // from the app root (never from the monorepo root). Ephemeral runs boot under
  // NODE_ENV=production; honor development files only when explicitly targeting dev.
  const mode = env.NODE_ENV === 'development' ? 'development' : 'production'
  const envFilePaths = [
    path.resolve(appRoot, `.env.${mode}.local`),
    path.resolve(appRoot, '.env.local'),
    path.resolve(appRoot, `.env.${mode}`),
    path.resolve(appRoot, '.env'),
  ]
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
 * 1. `AUTH_TOKEN_SECRET` / `AUTH_SECRET` / `NEXTAUTH_SECRET` from `process.env`.
 * 2. `authTokenSecret` from a live matching `.ai/qa/ephemeral-env.json` (the
 *    ephemeral runner generates a dedicated per-run `AUTH_TOKEN_SECRET` and
 *    blanks unsafe `.env` placeholders).
 * 3. `AUTH_TOKEN_SECRET` / `AUTH_SECRET` / `NEXTAUTH_SECRET` from the app's
 *    Next.js `.env*` files when unset in `process.env`.
 *
 * `JWT_SECRET` is never used for token hashing.
 */
export function resolveMessageTokenHashSecret(options?: ResolveMessageTokenHashOptions): string | undefined {
  const hasExplicitEnv = options?.env !== undefined
  const env = options?.env ?? process.env
  const defaults = resolveDefaultPaths(env, hasExplicitEnv)
  const envFilePaths = options?.envFilePaths ?? defaults.envFilePaths
  const ephemeralStatePaths = options?.ephemeralStatePaths ?? defaults.ephemeralStatePaths
  const fileEnv = readMergedEnvFiles(envFilePaths)

  for (const key of SECRET_KEYS) {
    const value = env[key]
    if (value) return value
  }

  const targetBaseUrl = options?.baseUrl?.trim() || env.BASE_URL?.trim() || 'http://localhost:3000'
  const ephemeralAuthTokenSecret = readMatchingEphemeralAuthTokenSecret(ephemeralStatePaths, targetBaseUrl)
  if (ephemeralAuthTokenSecret) return ephemeralAuthTokenSecret

  for (const key of SECRET_KEYS) {
    if (env[key] === undefined && fileEnv[key]) {
      return fileEnv[key]
    }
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
