import type { EntityManager } from '@mikro-orm/postgresql'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { LoginToken, type User } from '@open-mercato/core/modules/auth/data/entities'
import { generateAuthToken, hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

export const LOGIN_TOKEN_DEFAULT_TTL_SECONDS = 60
export const LOGIN_TOKEN_MAX_TTL_SECONDS = 600
export const LOGIN_TOKEN_MIN_TTL_SECONDS = 5
export const LOGIN_TOKEN_SESSION_MAX_SECONDS = 60 * 60 * 8
export const LOGIN_TOKEN_SESSION_MIN_SECONDS = 60
export const LOGIN_TOKEN_EXCHANGE_PATH = '/api/auth/login-tokens/exchange'
export const LOGIN_TOKEN_DEFAULT_REDIRECT = '/backend'
export const LOGIN_TOKEN_SWITCH_ACCOUNT_PATH = '/login/switch-account'
const LOGIN_TOKEN_STALE_ROW_GRACE_MS = 60 * 60 * 1000
const RAW_LOGIN_TOKEN_PATTERN = /^[0-9a-f]{64}$/

type EnvLike = Record<string, string | undefined>

export function isLoginTokenFeatureEnabled(env: EnvLike = process.env): boolean {
  return parseBooleanToken(env.OM_LOGIN_TOKENS_ENABLED) === true
}

function readPositiveInteger(raw: string | undefined): number | null {
  if (!raw) return null
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

export function resolveLoginTokenMaxTtlSeconds(env: EnvLike = process.env): number {
  const configured = readPositiveInteger(env.OM_LOGIN_TOKEN_MAX_TTL_SECONDS)
  return clamp(configured ?? LOGIN_TOKEN_MAX_TTL_SECONDS, LOGIN_TOKEN_MIN_TTL_SECONDS, LOGIN_TOKEN_MAX_TTL_SECONDS)
}

export function resolveLoginTokenTtlSeconds(requested: number | null | undefined, env: EnvLike = process.env): number {
  const maxTtl = resolveLoginTokenMaxTtlSeconds(env)
  const configuredDefault = readPositiveInteger(env.OM_LOGIN_TOKEN_TTL_SECONDS) ?? LOGIN_TOKEN_DEFAULT_TTL_SECONDS
  const ttl = typeof requested === 'number' && Number.isFinite(requested) ? requested : configuredDefault
  return clamp(Math.floor(ttl), LOGIN_TOKEN_MIN_TTL_SECONDS, maxTtl)
}

export function resolveLoginTokenSessionExpiresAt(
  requestedSeconds: number | null | undefined,
  now: Date,
): Date | null {
  if (typeof requestedSeconds !== 'number' || !Number.isFinite(requestedSeconds)) return null
  const seconds = clamp(Math.floor(requestedSeconds), LOGIN_TOKEN_SESSION_MIN_SECONDS, LOGIN_TOKEN_SESSION_MAX_SECONDS)
  return new Date(now.getTime() + seconds * 1000)
}

export function resolveExchangedSessionExpiresAt(boundAt: Date | null | undefined, now: Date): Date {
  const defaultExpiry = new Date(now.getTime() + LOGIN_TOKEN_SESSION_MAX_SECONDS * 1000)
  if (!boundAt) return defaultExpiry
  return boundAt.getTime() < defaultExpiry.getTime() ? boundAt : defaultExpiry
}

export function isWellFormedLoginToken(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && RAW_LOGIN_TOKEN_PATTERN.test(raw)
}

export function buildLoginTokenExchangePath(rawToken: string): string {
  return `${LOGIN_TOKEN_EXCHANGE_PATH}?token=${encodeURIComponent(rawToken)}`
}

/**
 * Builds the account-switch page URL. The token travels in the fragment so it never
 * reaches server logs, proxies or a Referer header on the way to the page.
 */
export function buildLoginTokenSwitchAccountPath(
  rawToken: string,
  options: { redirect?: string | null; confirm?: boolean } = {},
): string {
  const fragment = new URLSearchParams({ token: rawToken })
  if (options.redirect) fragment.set('redirect', options.redirect)
  if (options.confirm) fragment.set('confirm', '1')
  return `${LOGIN_TOKEN_SWITCH_ACCOUNT_PATH}#${fragment.toString()}`
}

export type IssueLoginTokenInput = {
  user: User
  ttlSeconds: number
  sessionExpiresAt: Date | null
  embedded: boolean
  redirectPath: string | null
  issuedBy: string | null
  now?: Date
}

export type IssuedLoginToken = {
  token: string
  record: LoginToken
}

export async function issueLoginToken(em: EntityManager, input: IssueLoginTokenInput): Promise<IssuedLoginToken> {
  const now = input.now ?? new Date()
  const tenantId = input.user.tenantId ? String(input.user.tenantId) : null
  if (!tenantId) throw new Error('[internal] Login tokens require a tenant-scoped user')
  const rawToken = generateAuthToken()
  const record = em.create(LoginToken, {
    user: input.user,
    tenantId,
    organizationId: input.user.organizationId ? String(input.user.organizationId) : null,
    token: hashAuthToken(rawToken),
    expiresAt: new Date(now.getTime() + input.ttlSeconds * 1000),
    usedAt: null,
    sessionExpiresAt: input.sessionExpiresAt,
    embedded: input.embedded,
    redirectPath: input.redirectPath,
    issuedBy: input.issuedBy,
    createdAt: now,
  })
  await em.persist(record).flush()
  await em.nativeDelete(LoginToken, {
    tenantId,
    expiresAt: { $lt: new Date(now.getTime() - LOGIN_TOKEN_STALE_ROW_GRACE_MS) },
  })
  return { token: rawToken, record }
}

/** Reads a usable (unused, unexpired) token without consuming it. */
export async function peekLoginToken(
  em: EntityManager,
  rawToken: string,
  now: Date = new Date(),
): Promise<LoginToken | null> {
  if (!isWellFormedLoginToken(rawToken)) return null
  return em.findOne(LoginToken, { token: hashAuthToken(rawToken), usedAt: null, expiresAt: { $gt: now } })
}

/**
 * Atomically marks the token as used. Only one concurrent caller can win the
 * conditional UPDATE, so a token can never mint more than one session.
 */
export async function consumeLoginToken(
  em: EntityManager,
  rawToken: string,
  now: Date = new Date(),
): Promise<LoginToken | null> {
  if (!isWellFormedLoginToken(rawToken)) return null
  const tokenHash = hashAuthToken(rawToken)
  const affected = await em.nativeUpdate(
    LoginToken,
    { token: tokenHash, usedAt: null, expiresAt: { $gt: now } },
    { usedAt: now },
  )
  if (affected !== 1) return null
  return em.findOne(LoginToken, { token: tokenHash }, { refresh: true })
}
