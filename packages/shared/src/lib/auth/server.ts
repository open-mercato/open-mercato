import { cookies, headers } from 'next/headers.js'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '../di/container'
import { isMfaPendingJwtPayload, verifyJwt } from './jwt'
import { isMfaPendingAccessAllowed } from './mfaPendingAccess'
import { getSharedApiKeyAuthCache } from './apiKeyAuthCache'
import { isSessionOwnerEligibleByCheckers } from './sessionOwnerEligibility'
import { ApiKeyVerificationRateLimitError } from './apiKeyVerificationRateLimit'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { isTransientDbError } from '@open-mercato/shared/lib/db/pg-errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { isKmsDriverError } from '@open-mercato/shared/lib/encryption/kms-driver'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  ALL_ORGANIZATIONS_COOKIE_VALUE,
  SELECTED_ORGANIZATION_COOKIE,
  SELECTED_TENANT_COOKIE,
  decodeScopeCookieValue,
  readScopeCookieRaw,
} from '@open-mercato/shared/lib/scope/cookies'
import {
  STAFF_AUTH_COOKIE_NAME,
  readUniqueSessionCookieFromHeader,
  readUniqueSessionCookieFromStore,
} from './cookies'
import { isSuperAdminAuth } from './superAdmin'
import { stripBasePath } from '@open-mercato/shared/lib/url/basePath'

export { isSuperAdminAuth }

function readRequestPathname(req: Request): string | null {
  try {
    return stripBasePath(new URL(req.url).pathname)
  } catch {
    return null
  }
}

const SUPERADMIN_ROLE = 'superadmin'
const regularApiKeyAuthContexts = new WeakSet<object>()

export type AuthContext = {
  sub: string
  sid?: string | null
  tenantId: string | null
  orgId: string | null
  email?: string
  roles?: string[]
  isApiKey?: boolean
  userId?: string
  keyId?: string
  keyName?: string
  [k: string]: unknown
} | null

type CookieOverride = { applied: boolean; value: string | null }
// 'error' means auth could not be determined because of a transient/unexpected
// failure (DB unavailable, connection-pool exhaustion, statement timeout, …) —
// NOT because the token is genuinely invalid. Callers MUST NOT clear the user's
// session cookies for 'error'; doing so would log everyone out at once during a
// shared infrastructure blip (issue #4176).
type AuthResolutionStatus = 'authenticated' | 'missing' | 'invalid' | 'error'
type AuthResolution = {
  auth: AuthContext
  status: AuthResolutionStatus
  retryAfterMs?: number
}

// Thrown by `resolveCanonicalInteractiveAuthContext` when the canonical auth
// lookup itself fails unexpectedly (as opposed to resolving to a genuine
// "not authorized" null). Kept distinct so resolvers can map it to the
// non-destructive 'error' status instead of the cookie-clearing 'invalid'.
export class AuthResolutionUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('Auth resolution unavailable')
    this.name = 'AuthResolutionUnavailableError'
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
  }
}

// Symbol-keyed trusted auth context. Set on synthetic Request objects by
// callers that have already authenticated (e.g. the AI in-process operation
// runner) so downstream auth resolution short-circuits without re-running
// cookie/JWT/API-key parsing. The hook is fail-open: if absent the normal
// resolution path runs unchanged.
export const TRUSTED_AUTH_CONTEXT_SYMBOL = Symbol.for('open-mercato.auth.trustedContext')

export type TrustedAuthContextEnvelope = {
  auth: AuthContext
  status?: AuthResolutionStatus
}

/**
 * Attach an already-resolved auth context to a synthetic request.
 *
 * INVARIANT callers MUST uphold: `envelope.auth` has to be the product of a gated resolution —
 * `getAuthFromRequest` / `getAuthFromCookies` (or an equivalently validated principal such as an
 * API-key record). The envelope short-circuits `resolveAuthFromRequestDetailed` ahead of both the
 * MFA-pending gate and `resolveCanonicalStaffAuthContext`, so an envelope built straight from an
 * unvalidated JWT would reinstate the MFA bypass this module closes and skip session-revocation
 * checks as well. Never populate it from raw request credentials.
 */
export function attachTrustedAuthContext(
  request: Request,
  envelope: TrustedAuthContextEnvelope
): Request {
  ;(request as unknown as Record<symbol, TrustedAuthContextEnvelope>)[TRUSTED_AUTH_CONTEXT_SYMBOL] = envelope
  return request
}

export function isDispatcherTrustedAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanWithDefault(env.OM_DISPATCHER_TRUSTED_AUTH, true)
}

/**
 * Hand the API dispatcher's auth resolution to the route handler it is about to call, so
 * `getAuthFromRequest(req)` inside the handler (CRUD factory `ensureAuth`, hand-written routes)
 * reuses it instead of building another request container and re-running the session-integrity
 * queries (#2958). Only an `authenticated` resolution is shared: `missing`/`invalid` cost no
 * session queries to recompute, and a transient `error` must stay retryable inside the handler.
 * `OM_DISPATCHER_TRUSTED_AUTH=off` restores per-call re-resolution.
 */
export function shareDispatcherAuthResolution(request: Request, resolution: AuthResolution): boolean {
  if (resolution.status !== 'authenticated' || !resolution.auth) return false
  if (!isDispatcherTrustedAuthEnabled()) return false
  if (readTrustedAuthContext(request)) return false
  attachTrustedAuthContext(request, { auth: resolution.auth, status: resolution.status })
  return true
}

function readTrustedAuthContext(request: Request): TrustedAuthContextEnvelope | null {
  const carrier = request as unknown as Record<symbol, unknown>
  const envelope = carrier[TRUSTED_AUTH_CONTEXT_SYMBOL]
  if (!envelope || typeof envelope !== 'object') return null
  const candidate = envelope as TrustedAuthContextEnvelope
  if (!('auth' in candidate)) return null
  return candidate
}

/**
 * A blank `om_selected_tenant` is "no selection", not a deliberate "no tenant".
 *
 * Unlike the organization cookie there is no all-tenants sentinel to express, and the tenant
 * selector renders with `includeEmptyOption={false}`, so no UI produces a blank value. Treating it
 * as an applied override nulled `tenantId` for the whole super-admin session, which is what turned
 * a cosmetic client bug into `tenantId ?? ''` reaching a NOT NULL uuid column. Reporting the
 * override as not applied instead keeps the tenant carried in the token and remediates an
 * already-poisoned browser on its next request, whatever wrote the cookie.
 */
function resolveTenantOverride(raw: string | undefined): CookieOverride {
  if (raw === undefined) return { applied: false, value: null }
  const decoded = decodeScopeCookieValue(raw)
  if (!decoded) return { applied: false, value: null }
  const trimmed = decoded.trim()
  if (!trimmed) return { applied: false, value: null }
  return { applied: true, value: trimmed }
}

function resolveOrganizationOverride(raw: string | undefined): CookieOverride {
  if (raw === undefined) return { applied: false, value: null }
  const decoded = decodeScopeCookieValue(raw)
  if (!decoded || decoded === ALL_ORGANIZATIONS_COOKIE_VALUE) {
    return { applied: true, value: null }
  }
  const trimmed = decoded.trim()
  if (!trimmed || trimmed === ALL_ORGANIZATIONS_COOKIE_VALUE) {
    return { applied: true, value: null }
  }
  return { applied: true, value: trimmed }
}

function applySuperAdminScope(
  auth: AuthContext,
  tenantCookie: string | undefined,
  orgCookie: string | undefined
): AuthContext {
  if (!auth || !isSuperAdminAuth(auth)) return auth

  const tenantOverride = resolveTenantOverride(tenantCookie)
  const orgOverride = resolveOrganizationOverride(orgCookie)
  if (!tenantOverride.applied && !orgOverride.applied) return auth

  type MutableAuthContext = Exclude<AuthContext, null> & {
    actorTenantId?: string | null
    actorOrgId?: string | null
  }
  const baseAuth = auth as Exclude<AuthContext, null>
  const next: MutableAuthContext = { ...baseAuth }
  if (tenantOverride.applied) {
    if (!('actorTenantId' in next)) next.actorTenantId = auth?.tenantId ?? null
    next.tenantId = tenantOverride.value
  }
  if (orgOverride.applied) {
    if (!('actorOrgId' in next)) next.actorOrgId = auth?.orgId ?? null
    next.orgId = orgOverride.value
  }
  next.isSuperAdmin = true
  const existingRoles = Array.isArray(next.roles) ? next.roles : []
  if (!existingRoles.some((role) => typeof role === 'string' && role.trim().toLowerCase() === SUPERADMIN_ROLE)) {
    next.roles = [...existingRoles, 'superadmin']
  }
  return next
}

async function resolveApiKeyAuth(secret: string, container?: AppContainer): Promise<AuthContext> {
  return runWithDatabaseExecutionContext(
    { kind: 'identity', tenantId: null, source: 'identity', operation: 'api-key-authentication' },
    () => resolveApiKeyIdentity(secret, container),
  )
}

function isKeyStoreUnavailableError(err: unknown): boolean {
  return isEncryptionUnavailableError(err) || (isKmsDriverError(err) && err.code === 'unavailable')
}

async function resolveApiKeyIdentity(secret: string, providedContainer?: AppContainer): Promise<AuthContext> {
  if (!secret) return null
  const cache = getSharedApiKeyAuthCache()
  const cached = cache.get(secret)
  if (cached === null) return null
  const verifiedSessionKeyId = cached?.sessionBound === true && typeof cached.keyId === 'string'
    ? cached.keyId
    : null
  const cachedAuth = cached && !verifiedSessionKeyId && regularApiKeyAuthContexts.has(cached)
    ? cached as Exclude<AuthContext, null>
    : null
  try {
    const container = providedContainer ?? await (await import('@open-mercato/shared/lib/di/container')).createRequestContainer()
    const em = (container.resolve('em') as EntityManager)
    const { Organization, Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
    const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
    if (cachedAuth) {
      if (cachedAuth.tenantId) {
        const tenant = await findOneWithDecryption(em, Tenant, { id: cachedAuth.tenantId, deletedAt: null, isActive: true })
        if (!tenant) {
          cache.setMiss(secret)
          return null
        }
      }
      const liveKey = cachedAuth.keyId
        ? await findOneWithDecryption(em, ApiKey, {
          id: cachedAuth.keyId,
          tenantId: cachedAuth.tenantId,
          organizationId: cachedAuth.orgId,
          deletedAt: null,
        }, { fields: ['expiresAt'], disableIdentityMap: true }, {
          tenantId: cachedAuth.tenantId,
          organizationId: cachedAuth.orgId,
        })
        : null
      if (!liveKey || (liveKey.expiresAt && liveKey.expiresAt.getTime() <= Date.now())) {
        cache.setMiss(secret)
        return null
      }
      return cachedAuth
    }
    const { findApiKeyBySecret } = await import('@open-mercato/core/modules/api_keys/services/apiKeyService')
    const { isSessionBoundApiKey, resolveApiKeyRoleIds } = await import('@open-mercato/core/modules/api_keys/services/sessionKeyRoles')
    const { Role, RoleAcl, User } = await import('@open-mercato/core/modules/auth/data/entities')

    const record = verifiedSessionKeyId
      ? await findOneWithDecryption(em, ApiKey, { id: verifiedSessionKeyId, deletedAt: null })
      : await findApiKeyBySecret(em, secret)
    if (!record || (record.expiresAt && record.expiresAt.getTime() <= Date.now())) {
      cache.setMiss(secret)
      return null
    }
    if (record.tenantId) {
      const tenant = await findOneWithDecryption(em, Tenant, { id: record.tenantId, deletedAt: null, isActive: true })
      if (!tenant) {
        cache.setMiss(secret)
        return null
      }
    }

    const isSessionBoundKey = isSessionBoundApiKey(record) || Boolean(record.sessionToken)
    const hasActingUser = record.actingUserId !== null && record.actingUserId !== undefined
    const actingUserId = typeof record.actingUserId === 'string' ? record.actingUserId.trim() : ''
    if (hasActingUser && (!actingUserId || !record.tenantId)) {
      cache.setMiss(secret)
      return null
    }
    if (isSessionBoundKey && hasActingUser && (record.sessionUserId?.trim() || '') !== actingUserId) {
      cache.setMiss(secret)
      return null
    }
    // Owner eligibility (including SSO deactivation checkers) is enforced once unconditionally
    // below for every session-bound key regardless of whether rolesJson is empty.
    const roleIds = await resolveApiKeyRoleIds(em, record, record.tenantId ?? null, { skipOwnerEligibilityCheck: true })
    const roles = roleIds.length
      ? await em.find(Role, { id: { $in: roleIds }, deletedAt: null })
      : []
    const liveRoleIds = roles.map((role) => role.id)
    const roleNames = roles.map((role) => role.name).filter((name): name is string => typeof name === 'string' && name.length > 0)

    // A role-level super-admin grant is authorization-grade only when it is genuinely
    // unrestricted: the grant itself must not be organization-scoped, it must belong to the
    // key's tenant, and the key must not be bound to a single organization. RbacService applies
    // the same intersection when projecting the scoped ACL, but generic guards
    // (tenantAccess.resolveIsSuperAdmin, the scoped-API helpers) trust this raw bit *before*
    // live RBAC runs — so an organization-restricted key must never carry it.
    let keyIsSuperAdmin = false
    const keyOrganizationId = typeof record.organizationId === 'string' && record.organizationId.trim().length > 0
      ? record.organizationId.trim()
      : null
    const keyTenantId = typeof record.tenantId === 'string' && record.tenantId.trim().length > 0
      ? record.tenantId.trim()
      : null
    if (keyTenantId && liveRoleIds.length && !keyOrganizationId && !record.sessionUserId && !hasActingUser) {
      const superAcls = await em.find(
        RoleAcl,
        {
          role: { id: { $in: liveRoleIds }, tenantId: keyTenantId, deletedAt: null },
          tenantId: keyTenantId,
          isSuperAdmin: true,
          deletedAt: null,
        },
      )
      keyIsSuperAdmin = superAcls.some((acl) => {
        const organizations = Array.isArray((acl as { organizationsJson?: string[] | null }).organizationsJson)
          ? (acl as { organizationsJson?: string[] | null }).organizationsJson as string[]
          : null
        // An empty list means "inherit the key's own binding"; with no binding that is tenant-wide.
        return !organizations || organizations.length === 0 || organizations.includes('__all__')
      })
    }

    // Ephemeral session keys are always user-bound. Regular keys retain their
    // legacy creator identity, while tenant-scoped regular keys ignore only the
    // creator's concrete organization when validating the wider key scope.
    // Keep every session marker fail-closed so a malformed session key cannot
    // fall back to the regular key path and escape its user/scope binding.
    const actualUserId = isSessionBoundKey
      ? record.sessionUserId?.trim() || null
      : record.createdBy ?? null

    if (isSessionBoundKey && !actualUserId) {
      cache.setMiss(secret)
      return null
    }

    if (actualUserId) {
      const user = await findOneWithDecryption(em, User, {
        id: actualUserId,
        deletedAt: null,
        ...(isSessionBoundKey ? {
          isConfirmed: true,
          tenantId: record.tenantId ?? null,
          organizationId: record.organizationId ?? null,
        } : {}),
      }, { refresh: true })
      if (!user) {
        cache.setMiss(secret)
        return null
      }
      if ((user.tenantId ?? null) !== (record.tenantId ?? null)) {
        cache.setMiss(secret)
        return null
      }
      const requiresExactOrganization = isSessionBoundKey || Boolean(record.organizationId)
      if (requiresExactOrganization && (user.organizationId ?? null) !== (record.organizationId ?? null)) {
        cache.setMiss(secret)
        return null
      }
      if (
        isSessionBoundKey
        && !(await isSessionOwnerEligibleByCheckers(em, {
          userId: actualUserId,
          tenantId: user.tenantId ?? null,
          organizationId: user.organizationId ?? null,
        }))
      ) {
        cache.setMiss(secret)
        return null
      }
    } else {
      if (record.organizationId) {
        const organization = await em.findOne(Organization, { id: record.organizationId, deletedAt: null, isActive: true })
        if (!organization) {
          cache.setMiss(secret)
          return null
        }
        if (record.tenantId && String(organization.tenant.id) !== record.tenantId) {
          cache.setMiss(secret)
          return null
        }
      }
    }

    if (hasActingUser && !isSessionBoundKey) {
      const actingUser = await findOneWithDecryption(em, User, {
        id: actingUserId,
        tenantId: record.tenantId,
        deletedAt: null,
      }, { refresh: true }, { tenantId: record.tenantId ?? null, organizationId: record.organizationId ?? null })
      if (!actingUser || (actingUser.tenantId ?? null) !== (record.tenantId ?? null)) {
        cache.setMiss(secret)
        return null
      }
    }

    if (cache.shouldWriteLastUsed(record.id)) {
      try {
        await em.nativeUpdate(ApiKey, {
          id: record.id,
          tenantId: record.tenantId ?? null,
          organizationId: record.organizationId ?? null,
          deletedAt: null,
        }, { lastUsedAt: new Date() })
      } catch {
        // best-effort update; ignore write failures
      }
    }

    const auth: Exclude<AuthContext, null> = {
      sub: `api_key:${record.id}`,
      tenantId: record.tenantId ?? null,
      orgId: record.organizationId ?? null,
      roles: roleNames,
      isApiKey: true,
      isSuperAdmin: keyIsSuperAdmin,
      keyId: record.id,
      keyName: record.name,
      ...(actualUserId ? { userId: actualUserId } : {}),
    }
    if (!isSessionBoundKey && !hasActingUser) {
      regularApiKeyAuthContexts.add(auth)
      cache.setSuccess(secret, auth, record.expiresAt ? record.expiresAt.getTime() : null)
    } else if (isSessionBoundKey && !verifiedSessionKeyId) {
      cache.setSuccess(secret, { keyId: record.id, sessionBound: true }, record.expiresAt ? record.expiresAt.getTime() : null)
    }
    return auth
  } catch (err) {
    if (err instanceof ApiKeyVerificationRateLimitError) throw err
    // A transient DB failure (pool exhausted, `max_connections` reached, DB
    // restarting) or an unavailable encryption key means we could not confirm the key — NOT that it is invalid.
    // Surface it so callers return a retryable 503 instead of masking it as an
    // auth miss (401). Genuine misses already returned `null` above.
    if (isTransientDbError(err) || isKeyStoreUnavailableError(err)) {
      throw new AuthResolutionUnavailableError(err)
    }
    return null
  }
}

function extractApiKey(req: Request): string | null {
  const header = (req.headers.get('x-api-key') || '').trim()
  if (header) return header
  const authHeader = (req.headers.get('authorization') || '').trim()
  if (authHeader.toLowerCase().startsWith('apikey ')) {
    return authHeader.slice(7).trim()
  }
  return null
}

async function resolveCanonicalInteractiveAuthContext(
  auth: AuthContext,
  verifiedToken: string,
  existingContainer?: AppContainer,
): Promise<AuthContext> {
  if (!auth || auth.isApiKey) return auth
  if (typeof auth.sub !== 'string' || auth.sub.trim().length === 0) return null

  const actorTenant = typeof auth.actorTenantId === 'string' ? auth.actorTenantId : auth.tenantId
  return runWithDatabaseExecutionContext(
    { kind: 'identity', tenantId: actorTenant, source: 'identity', operation: 'staff-session-authentication' },
    async () => {
      try {
        const [{ createRequestContainer }, { resolveCanonicalStaffAuthContext }] = await Promise.all([
          import('@open-mercato/shared/lib/di/container'),
          import('@open-mercato/core/modules/auth/lib/sessionIntegrity'),
        ])
        const container = existingContainer ?? await createRequestContainer()
        const em = container.resolve('em') as EntityManager
        return await resolveCanonicalStaffAuthContext(em, auth, () => container.resolve<AuthService>('authService'), verifiedToken)
      } catch (err) {
        // A thrown error here means we could not check the token against the
        // database (DB down, pool exhausted, timeout). This is NOT the same as the
        // token being invalid — surface it so callers keep the session intact and
        // fail the request transiently instead of force-logging the user out.
        throw new AuthResolutionUnavailableError(err)
      }
    },
  )
}

export async function resolveAuthFromCookiesDetailed(container?: AppContainer): Promise<AuthResolution> {
  const rawCookieHeader = (await headers()).get('cookie')
  if (readUniqueSessionCookieFromHeader(rawCookieHeader, STAFF_AUTH_COOKIE_NAME).status === 'duplicate') {
    return { auth: null, status: 'invalid' }
  }
  const cookieStore = await cookies()
  const tokenCookie = readUniqueSessionCookieFromStore(cookieStore, STAFF_AUTH_COOKIE_NAME)
  if (tokenCookie.status === 'missing') return { auth: null, status: 'missing' }
  if (tokenCookie.status === 'duplicate') return { auth: null, status: 'invalid' }
  const token = tokenCookie.value
  try {
    const payload = verifyJwt(token) as AuthContext
    if (!payload) return { auth: null, status: 'invalid' }
    if (payload.type === 'customer') return { auth: null, status: 'invalid' }
    // MFA-pending tokens are provisional: pages never complete the second factor, so they
    // must not resolve to an authenticated context anywhere in the RSC/page flow.
    if (isMfaPendingJwtPayload(payload)) return { auth: null, status: 'invalid' }
    const canonicalAuth = await resolveCanonicalInteractiveAuthContext(payload, token, container)
    if (!canonicalAuth) return { auth: null, status: 'invalid' }
    const tenantCookie = cookieStore.get(SELECTED_TENANT_COOKIE)?.value
    const orgCookie = cookieStore.get(SELECTED_ORGANIZATION_COOKIE)?.value
    return {
      auth: applySuperAdminScope(canonicalAuth, tenantCookie, orgCookie),
      status: 'authenticated',
    }
  } catch (err) {
    if (err instanceof AuthResolutionUnavailableError) return { auth: null, status: 'error' }
    return { auth: null, status: 'invalid' }
  }
}

export async function getAuthFromCookies(container?: AppContainer): Promise<AuthContext> {
  return (await resolveAuthFromCookiesDetailed(container)).auth
}

export async function resolveAuthFromRequestDetailed(req: Request, container?: AppContainer): Promise<AuthResolution> {
  // Deliberately ahead of the MFA-pending gate below: the envelope carries a context that was
  // already gated by its producer (see `attachTrustedAuthContext`), not raw request credentials.
  const trusted = readTrustedAuthContext(req)
  if (trusted) {
    return {
      auth: trusted.auth,
      status: trusted.status ?? (trusted.auth ? 'authenticated' : 'missing'),
    }
  }
  const cookieHeader = req.headers.get('cookie') || ''
  const tenantCookie = readScopeCookieRaw(cookieHeader, SELECTED_TENANT_COOKIE)
  const orgCookie = readScopeCookieRaw(cookieHeader, SELECTED_ORGANIZATION_COOKIE)
  const authHeader = (req.headers.get('authorization') || '').trim()
  let token: string | undefined
  let hadInvalidInteractiveToken = false
  let hadUnavailableResolution = false
  if (authHeader.toLowerCase().startsWith('bearer ')) token = authHeader.slice(7).trim()
  if (!token) {
    const cookieRead = readUniqueSessionCookieFromHeader(cookieHeader, STAFF_AUTH_COOKIE_NAME)
    if (cookieRead.status === 'duplicate') {
      hadInvalidInteractiveToken = true
    } else if (cookieRead.status === 'present') {
      token = cookieRead.value
    }
  }
  if (token) {
    try {
      const payload = verifyJwt(token) as AuthContext
      if (payload && payload.type === 'customer') return { auth: null, status: 'invalid' }
      if (payload && isMfaPendingJwtPayload(payload)) {
        // MFA-pending tokens authenticate only the registered challenge-completion routes;
        // everywhere else they resolve to `invalid` so the dispatcher answers 401 (clearing
        // staff auth cookies) instead of restoring the account's roles/features.
        if (!isMfaPendingAccessAllowed(req.method, readRequestPathname(req))) {
          return { auth: null, status: 'invalid' }
        }
      }
      if (payload) {
        const canonicalAuth = await resolveCanonicalInteractiveAuthContext(payload, token, container)
        if (canonicalAuth) {
          return {
            auth: applySuperAdminScope(canonicalAuth, tenantCookie, orgCookie),
            status: 'authenticated',
          }
        }
        hadInvalidInteractiveToken = true
      }
    } catch (err) {
      // Transient/unexpected canonical-resolution failures must not invalidate
      // the token — surface them so we return 'error' (retryable) rather than
      // clearing the session cookies.
      if (err instanceof AuthResolutionUnavailableError) hadUnavailableResolution = true
      else hadInvalidInteractiveToken = true
    }
  }

  const resolveUnauthenticatedStatus = (): AuthResolutionStatus =>
    hadUnavailableResolution ? 'error' : hadInvalidInteractiveToken ? 'invalid' : 'missing'

  const apiKey = extractApiKey(req)
  if (!apiKey) {
    return { auth: null, status: resolveUnauthenticatedStatus() }
  }
  let apiAuth: AuthContext
  try {
    apiAuth = await resolveApiKeyAuth(apiKey, container)
  } catch (err) {
    if (err instanceof ApiKeyVerificationRateLimitError) {
      return { auth: null, status: 'error', retryAfterMs: err.retryAfterMs }
    }
    // Only a transient canonical-resolution failure maps to 'error' (retryable
    // 503), mirroring the interactive-token path above. Anything else is an
    // unexpected bug — rethrow so it surfaces as a 500 rather than being masked
    // as an auth failure.
    if (!(err instanceof AuthResolutionUnavailableError)) {
      throw err
    }
    hadUnavailableResolution = true
    return { auth: null, status: resolveUnauthenticatedStatus() }
  }
  if (!apiAuth) {
    return { auth: null, status: resolveUnauthenticatedStatus() }
  }
  return {
    auth: applySuperAdminScope(apiAuth, tenantCookie, orgCookie),
    status: 'authenticated',
  }
}

export async function getAuthFromRequest(req: Request): Promise<AuthContext> {
  return (await resolveAuthFromRequestDetailed(req)).auth
}
