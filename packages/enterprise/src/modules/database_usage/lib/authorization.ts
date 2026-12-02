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
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('database_usage').child({ component: 'authorization' })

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
    }
  | {
      ok: false
      status: 401 | 403 | 404
      reason: 'disabled' | 'unauthenticated' | 'forbidden'
    }

export async function authorizeDatabaseUsagePrincipal(params: {
  auth: AuthContext | null
  container: AppContainer
  requiredFeatures?: readonly string[]
  env?: NodeJS.ProcessEnv
}): Promise<DatabaseUsageAuthorizationResult> {
  const { auth, container, requiredFeatures = ['database_usage.view'], env = process.env } = params

  if (!isDatabaseUsageFlagEnabled(env)) {
    return { ok: false, status: 404, reason: 'disabled' }
  }

  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'unauthenticated' }
  }

  if (isNonInteractiveOrDelegatedPrincipal(auth)) {
    return { ok: false, status: 403, reason: 'forbidden' }
  }

  const ownerTenantId = resolveActorTenantId(auth)
  if (!ownerTenantId) {
    return { ok: false, status: 403, reason: 'forbidden' }
  }

  try {
    const em = container.resolve<EntityManager>('em')
    const isSuperAdmin = await isLiveInstallationSuperAdmin(em, auth)
    if (!isSuperAdmin) {
      return { ok: false, status: 403, reason: 'forbidden' }
    }

    if (requiredFeatures.length > 0) {
      const rbac = container.resolve<RbacService>('rbacService')
      const hasFeatures = await rbac.userHasAllFeatures(auth.sub, [...requiredFeatures], {
        tenantId: ownerTenantId,
        organizationId: null,
      })
      if (!hasFeatures) {
        return { ok: false, status: 403, reason: 'forbidden' }
      }
    }

    return {
      ok: true,
      auth,
      ownerTenantId,
      container,
    }
  } catch (error) {
    logger.error('Failed to authorize database usage access', { err: error })
    reportTelemetryError(error, { module: 'database_usage', code: 'database_usage.authorization_failed' })
    return { ok: false, status: 403, reason: 'forbidden' }
  }
}

export async function authorizeDatabaseUsageRequest(
  req: Request,
  requiredFeatures: readonly string[] = ['database_usage.view'],
): Promise<DatabaseUsageAuthorizationResult> {
  if (!isDatabaseUsageFlagEnabled()) {
    return { ok: false, status: 404, reason: 'disabled' }
  }
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'unauthenticated' }
  }
  const container = await createRequestContainer()
  return authorizeDatabaseUsagePrincipal({ auth, container, requiredFeatures })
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
  return authorizeDatabaseUsagePrincipal({ auth, container, requiredFeatures: ['database_usage.view'] })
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
