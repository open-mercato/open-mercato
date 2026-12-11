import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import {
  isLiveInstallationSuperAdmin,
  isNonInteractiveOrDelegatedPrincipal,
  resolveActorTenantId,
} from '@open-mercato/core/modules/auth/lib/installationSuperAdmin'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { getAuthFromCookies, getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('database_usage').child({ component: 'authorization' })

export const DATABASE_USAGE_VIEW_FEATURE = 'database_usage.view'
export const DATABASE_USAGE_REFRESH_FEATURE = 'database_usage.refresh'
export const DATABASE_USAGE_AUTOMATION_FEATURE = 'database_usage.automation'

export type DatabaseUsagePrincipalKind = 'interactive' | 'api_key'

export const DATABASE_USAGE_PRIVATE_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
} as const

export function isDatabaseUsageFlagEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
}

export type DatabaseUsageAuthorizationResult =
  | {
      ok: true
      auth: AuthContext
      ownerTenantId: string
      container: AppContainer
      principalKind: DatabaseUsagePrincipalKind
    }
  | {
      ok: false
      status: 401 | 403 | 404
      reason: 'disabled' | 'unauthenticated' | 'forbidden'
    }

const FORBIDDEN: DatabaseUsageAuthorizationResult = { ok: false, status: 403, reason: 'forbidden' }

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isApiKeyPrincipal(auth: Exclude<AuthContext, null>): boolean {
  return auth.isApiKey === true || Boolean(auth.keyId) || auth.sub.startsWith('api_key:')
}

function resolveApiKeyId(auth: Exclude<AuthContext, null>): string | null {
  const keyId = readTrimmedString(auth.keyId)
  if (keyId) return keyId
  return auth.sub.startsWith('api_key:') ? readTrimmedString(auth.sub.slice('api_key:'.length)) : null
}

function uniqueFeatures(features: readonly string[]): string[] {
  return Array.from(new Set(features))
}

type AccessLogWriter = {
  log(input: {
    tenantId: string
    organizationId: string | null
    actorUserId: string | null
    resourceKind: string
    resourceId: string
    accessType: string
    context: Record<string, unknown>
  }): Promise<unknown>
}

function resolveRequestPathname(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url.split('?')[0] || '/api/database_usage'
  }
}

function resolveDatabaseUsageAccessTarget(
  pathname: string,
  requiredFeatures: readonly string[],
): { resourceKind: string; resourceId: string; accessType: string } {
  if (requiredFeatures.includes(DATABASE_USAGE_REFRESH_FEATURE) || /\/refresh\/?$/i.test(pathname)) {
    return {
      resourceKind: 'database_usage.refresh',
      resourceId: 'installation',
      accessType: 'refresh',
    }
  }
  const entityMatch = /\/entities\/([^/]+)\/?$/i.exec(pathname)
  if (entityMatch) {
    const rawSegment = entityMatch[1].trim().slice(0, 120)
    return {
      resourceKind: 'database_usage.entity',
      resourceId: rawSegment.length > 0 ? rawSegment : 'installation',
      accessType: 'read:item',
    }
  }
  return {
    resourceKind: 'database_usage.overview',
    resourceId: 'installation',
    accessType: 'read:list',
  }
}

function resolveAuditActorUserId(
  auth: Exclude<AuthContext, null>,
  principalKind: DatabaseUsagePrincipalKind,
): string | null {
  if (principalKind === 'api_key') {
    return readTrimmedString(auth.userId)
  }
  return readTrimmedString(auth.sub)
}

export async function recordDatabaseUsageAccess(params: {
  container: AppContainer
  result: Extract<DatabaseUsageAuthorizationResult, { ok: true }>
  req: Request
  requiredFeatures: readonly string[]
}): Promise<void> {
  const { container, result, req, requiredFeatures } = params
  const auth = result.auth as Exclude<AuthContext, null>
  const path = resolveRequestPathname(req.url)
  const target = resolveDatabaseUsageAccessTarget(path, requiredFeatures)
  const apiKeyId = result.principalKind === 'api_key' ? resolveApiKeyId(auth) : null
  const actorUserId = resolveAuditActorUserId(auth, result.principalKind)

  let accessLogService: AccessLogWriter | undefined
  try {
    accessLogService = tryResolve<AccessLogWriter>(container, 'accessLogService')
  } catch (error) {
    logger.warn('Failed to resolve accessLogService for database usage access', {
      path,
      principalKind: result.principalKind,
      err: error,
    })
    reportTelemetryError(error, {
      module: 'database_usage',
      code: 'database_usage.access_log_resolve_failed',
      attributes: { path, principalKind: result.principalKind, resourceKind: target.resourceKind },
    })
    return
  }

  if (!accessLogService || typeof accessLogService.log !== 'function') {
    logger.warn('Database usage access log skipped: accessLogService unavailable', {
      path,
      principalKind: result.principalKind,
    })
    reportTelemetryError(new Error('Database usage access log service is unavailable'), {
      module: 'database_usage',
      code: 'database_usage.access_log_unavailable',
      attributes: { path, principalKind: result.principalKind, resourceKind: target.resourceKind },
    })
    return
  }

  try {
    await accessLogService.log({
      tenantId: result.ownerTenantId,
      organizationId: null,
      actorUserId,
      resourceKind: target.resourceKind,
      resourceId: target.resourceId,
      accessType: target.accessType,
      context: {
        principalKind: result.principalKind,
        path,
        method: req.method,
        apiKeyId,
      },
    })
  } catch (error) {
    logger.warn('Failed to write database usage access log', {
      path,
      principalKind: result.principalKind,
      resourceKind: target.resourceKind,
      err: error,
    })
    reportTelemetryError(error, {
      module: 'database_usage',
      code: 'database_usage.access_log_failed',
      attributes: { path, principalKind: result.principalKind, resourceKind: target.resourceKind },
    })
  }
}

async function authorizeBoundApiKeyPrincipal(params: {
  auth: Exclude<AuthContext, null>
  container: AppContainer
  requiredFeatures: readonly string[]
}): Promise<DatabaseUsageAuthorizationResult> {
  const { auth, container, requiredFeatures } = params
  const keyId = resolveApiKeyId(auth)
  const boundUserId = readTrimmedString(auth.userId)
  const keyTenantId = readTrimmedString(auth.tenantId)
  if (!keyId || !boundUserId || !keyTenantId) return FORBIDDEN
  if (readTrimmedString(auth.orgId)) return FORBIDDEN

  const boundUserPrincipal: Exclude<AuthContext, null> = {
    ...auth,
    sub: boundUserId,
    tenantId: keyTenantId,
    actorTenantId: keyTenantId,
    orgId: null,
    isApiKey: false,
    keyId: undefined,
    userId: undefined,
  }
  if (isNonInteractiveOrDelegatedPrincipal(boundUserPrincipal)) return FORBIDDEN

  const em = container.resolve<EntityManager>('em')
  const isSuperAdmin = await isLiveInstallationSuperAdmin(em, boundUserPrincipal)
  if (!isSuperAdmin) return FORBIDDEN

  const features = uniqueFeatures([...requiredFeatures, DATABASE_USAGE_AUTOMATION_FEATURE])
  const scope = { tenantId: keyTenantId, organizationId: null }
  const rbac = container.resolve<RbacService>('rbacService')
  const keyHasFeatures = await rbac.userHasAllFeatures(`api_key:${keyId}`, features, scope)
  if (!keyHasFeatures) return FORBIDDEN
  const userHasFeatures = await rbac.userHasAllFeatures(boundUserId, features, scope)
  if (!userHasFeatures) return FORBIDDEN

  return { ok: true, auth, ownerTenantId: keyTenantId, container, principalKind: 'api_key' }
}

async function authorizeInteractivePrincipal(params: {
  auth: Exclude<AuthContext, null>
  container: AppContainer
  requiredFeatures: readonly string[]
  requireAutomation: boolean
}): Promise<DatabaseUsageAuthorizationResult> {
  const { auth, container, requiredFeatures, requireAutomation } = params
  if (isNonInteractiveOrDelegatedPrincipal(auth)) return FORBIDDEN

  const ownerTenantId = resolveActorTenantId(auth)
  if (!ownerTenantId) return FORBIDDEN

  const em = container.resolve<EntityManager>('em')
  const isSuperAdmin = await isLiveInstallationSuperAdmin(em, auth)
  if (!isSuperAdmin) return FORBIDDEN

  const features = uniqueFeatures(
    requireAutomation ? [...requiredFeatures, DATABASE_USAGE_AUTOMATION_FEATURE] : requiredFeatures,
  )
  if (features.length > 0) {
    const rbac = container.resolve<RbacService>('rbacService')
    const hasFeatures = await rbac.userHasAllFeatures(auth.sub, features, {
      tenantId: ownerTenantId,
      organizationId: null,
    })
    if (!hasFeatures) return FORBIDDEN
  }

  return { ok: true, auth, ownerTenantId, container, principalKind: 'interactive' }
}

export async function authorizeDatabaseUsagePrincipal(params: {
  auth: AuthContext | null
  container: AppContainer
  requiredFeatures?: readonly string[]
  requireAutomation?: boolean
  env?: NodeJS.ProcessEnv
}): Promise<DatabaseUsageAuthorizationResult> {
  const {
    auth,
    container,
    requiredFeatures = [DATABASE_USAGE_VIEW_FEATURE],
    requireAutomation = false,
    env = process.env,
  } = params

  if (!isDatabaseUsageFlagEnabled(env)) {
    return { ok: false, status: 404, reason: 'disabled' }
  }

  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'unauthenticated' }
  }

  try {
    if (isApiKeyPrincipal(auth)) {
      return await authorizeBoundApiKeyPrincipal({ auth, container, requiredFeatures })
    }
    return await authorizeInteractivePrincipal({ auth, container, requiredFeatures, requireAutomation })
  } catch (error) {
    logger.error('Failed to authorize database usage access', { err: error })
    reportTelemetryError(error, { module: 'database_usage', code: 'database_usage.authorization_failed' })
    return FORBIDDEN
  }
}

export async function authorizeDatabaseUsageRequest(
  req: Request,
  requiredFeatures: readonly string[] = [DATABASE_USAGE_VIEW_FEATURE],
): Promise<DatabaseUsageAuthorizationResult> {
  if (!isDatabaseUsageFlagEnabled()) {
    return { ok: false, status: 404, reason: 'disabled' }
  }
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'unauthenticated' }
  }
  const container = await createRequestContainer()
  const result = await authorizeDatabaseUsagePrincipal({ auth, container, requiredFeatures })
  if (result.ok) {
    if (result.principalKind === 'api_key') {
      logger.info('Database usage machine access granted', {
        keyId: resolveApiKeyId(result.auth as Exclude<AuthContext, null>),
        path: resolveRequestPathname(req.url),
      })
    }
    await recordDatabaseUsageAccess({ container, result, req, requiredFeatures })
  }
  return result
}

export async function authorizeDatabaseUsageServerPage(): Promise<DatabaseUsageAuthorizationResult> {
  if (!isDatabaseUsageFlagEnabled()) {
    return { ok: false, status: 404, reason: 'disabled' }
  }
  const auth = await getAuthFromCookies()
  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'unauthenticated' }
  }
  const container = await createRequestContainer()
  return authorizeDatabaseUsagePrincipal({ auth, container, requiredFeatures: [DATABASE_USAGE_VIEW_FEATURE] })
}

export function buildDatabaseUsageJsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): NextResponse {
  return NextResponse.json(body, {
    status: init.status ?? 200,
    headers: {
      ...DATABASE_USAGE_PRIVATE_NO_STORE_HEADERS,
      ...(init.headers ?? {}),
    },
  })
}

export function buildDatabaseUsageAuthErrorResponse(
  result: Extract<DatabaseUsageAuthorizationResult, { ok: false }>,
): NextResponse {
  const message =
    result.status === 404
      ? 'Not found'
      : result.status === 401
        ? 'Unauthorized'
        : 'Forbidden'
  return buildDatabaseUsageJsonResponse({ error: message }, { status: result.status })
}
