import { createHmac, randomBytes } from 'node:crypto'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isUnsafeJwtSecret } from '@open-mercato/shared/lib/auth/jwt'
import { readSecretEnv } from '@open-mercato/shared/lib/env/secretEnv'

const logger = createLogger('auth').child({ component: 'token-hash' })

const DEV_ONLY_SECRET = 'om-auth-token-dev-only-secret'
const DEV_FALLBACK_NODE_ENVS = new Set(['', 'development', 'test'])
let missingSecretWarned = false
let invalidCutoverWarned = false

function isDevFallbackAllowed(nodeEnv: string): boolean {
  if (DEV_FALLBACK_NODE_ENVS.has(nodeEnv)) return true
  return parseBooleanToken(process.env.OM_ALLOW_DEV_AUTH_SECRET) === true
}

function readConfiguredSecret(name: string): string | undefined {
  const value = readSecretEnv(name)?.trim()
  return value && value.length > 0 ? value : undefined
}

function resolveLegacyCutover(now: Date): { configured: boolean; active: boolean } {
  const raw = process.env.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT
  if (!raw || !raw.trim()) {
    return { configured: false, active: false }
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === '0' || normalized === 'false' || normalized === 'off') {
    return { configured: true, active: false }
  }
  const parsed = Date.parse(raw.trim())
  if (Number.isNaN(parsed)) {
    if (!invalidCutoverWarned) {
      invalidCutoverWarned = true
      logger.warn('AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT is not a valid ISO-8601 instant — legacy token hash verification remains disabled.')
    }
    return { configured: true, active: false }
  }
  return { configured: true, active: now.getTime() < parsed }
}

function resolveTokenSecret(): string {
  // Never fall back to JWT_SECRET for token hashing (cross-purpose key reuse).
  const secret =
    readConfiguredSecret('AUTH_TOKEN_SECRET') ||
    readConfiguredSecret('AUTH_SECRET') ||
    readConfiguredSecret('NEXTAUTH_SECRET')
  if (!secret) {
    const nodeEnv = (process.env.NODE_ENV ?? '').trim()
    if (nodeEnv === 'production') {
      throw new Error(
        '[auth.tokenHash] No AUTH_TOKEN_SECRET/AUTH_SECRET/NEXTAUTH_SECRET set. ' +
        'Refusing to start in production without a token hashing secret.',
      )
    }
    if (!isDevFallbackAllowed(nodeEnv)) {
      throw new Error(
        `[auth.tokenHash] No AUTH_TOKEN_SECRET/AUTH_SECRET/NEXTAUTH_SECRET set (NODE_ENV=${nodeEnv}). ` +
        'The insecure dev-only token hashing secret is only used when NODE_ENV is development or test. ' +
        'Set a token hashing secret, or set OM_ALLOW_DEV_AUTH_SECRET=true to opt in explicitly.',
      )
    }
    if (!missingSecretWarned) {
      missingSecretWarned = true
      logger.warn('No AUTH_TOKEN_SECRET/AUTH_SECRET/NEXTAUTH_SECRET set — using insecure dev-only default. Set a secret before deploying to production.')
    }
    return DEV_ONLY_SECRET
  }
  if ((process.env.NODE_ENV ?? '').trim() === 'production' && isUnsafeJwtSecret(secret)) {
    throw new Error(
      '[auth.tokenHash] Refusing to use a published placeholder or weak AUTH_SECRET/AUTH_TOKEN_SECRET in production. ' +
      'Generate a strong secret (>= 32 characters) with `openssl rand -hex 32`.',
    )
  }
  return secret
}

function resolveLegacyTokenSecrets(primarySecret: string, now: Date): string[] {
  const cutover = resolveLegacyCutover(now)
  const secrets: string[] = []
  const addCandidate = (candidate: string | undefined) => {
    if (!candidate || candidate === primarySecret || secrets.includes(candidate)) return
    secrets.push(candidate)
  }

  // Explicit rotation secret is accepted until removed or until the cutover deadline passes.
  const previousSecret = readConfiguredSecret('AUTH_TOKEN_SECRET_PREVIOUS')
  if (previousSecret && (!cutover.configured || cutover.active)) {
    addCandidate(previousSecret)
  }

  // Legacy AUTH_SECRET/NEXTAUTH_SECRET hashes are accepted only during an active bounded transition window.
  // JWT_SECRET is never accepted for token hashing.
  if (cutover.configured && cutover.active) {
    addCandidate(readConfiguredSecret('AUTH_SECRET'))
    addCandidate(readConfiguredSecret('NEXTAUTH_SECRET'))
  }

  return secrets
}

function computeTokenHmac(secret: string, rawToken: string): string {
  return createHmac('sha256', secret).update(rawToken).digest('hex')
}

export function generateAuthToken(): string {
  return randomBytes(32).toString('hex')
}

export function hashAuthToken(rawToken: string): string {
  return computeTokenHmac(resolveTokenSecret(), rawToken)
}

/**
 * Returns additional HMAC hashes for already-issued tokens during a bounded
 * secret transition (`AUTH_TOKEN_SECRET_PREVIOUS` or an active
 * `AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT` window). New tokens must always be
 * hashed with {@link hashAuthToken}.
 */
export function hashAuthTokenLegacyCandidates(rawToken: string, now: Date = new Date()): string[] {
  const primarySecret = resolveTokenSecret()
  const legacySecrets = resolveLegacyTokenSecrets(primarySecret, now)
  if (legacySecrets.length === 0) return []
  const primaryHash = computeTokenHmac(primarySecret, rawToken)
  const hashes: string[] = []
  for (const secret of legacySecrets) {
    const hash = computeTokenHmac(secret, rawToken)
    if (hash !== primaryHash && !hashes.includes(hash)) {
      hashes.push(hash)
    }
  }
  return hashes
}

export function getAuthTokenHashCandidates(rawToken: string, now: Date = new Date()): string[] {
  const primaryHash = hashAuthToken(rawToken)
  const legacyHashes = hashAuthTokenLegacyCandidates(rawToken, now)
  return legacyHashes.length === 0 ? [primaryHash] : [primaryHash, ...legacyHashes]
}

export function authTokenLookupFilter(rawToken: string, now: Date = new Date()): string | { $in: string[] } {
  const candidates = getAuthTokenHashCandidates(rawToken, now)
  return candidates.length === 1 ? candidates[0] : { $in: candidates }
}

