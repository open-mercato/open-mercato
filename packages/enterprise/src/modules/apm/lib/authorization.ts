import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import {
  isLiveInstallationSuperAdmin,
  isNonInteractiveOrDelegatedPrincipal,
  resolveActorTenantId,
} from '@open-mercato/core/modules/auth/lib/installationSuperAdmin'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { getAuthFromCookies, getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isApmModuleFlagEnabled } from './config'
import { sanitizeApmError } from './redact'

const logger = createLogger('apm').child({ component: 'authorization' })

export const APM_VIEW_FEATURE = 'apm.view'

export const APM_PRIVATE_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
} as const

export type ApmAuthorizationResult =
  | {
      ok: true
      auth: NonNullable<AuthContext>
      ownerTenantId: string
      container: AppContainer
    }
  | {
      ok: false
      status: 401 | 403 | 404
      reason: 'disabled' | 'unauthenticated' | 'forbidden'
    }

const FORBIDDEN: ApmAuthorizationResult = { ok: false, status: 403, reason: 'forbidden' }

function isApiKeyPrincipal(auth: NonNullable<AuthContext>): boolean {
  return auth.isApiKey === true || Boolean(auth.keyId) || auth.sub.startsWith('api_key:')
}

function safeReportAuthError(error: unknown): void {
  try {
    reportTelemetryError(sanitizeApmError(error, 'apm_auth_failed'), {
      module: 'apm',
      code: 'apm.authorization_failed',
    })
  } catch {
    // Reporter failures must never leak or override fail-closed authz.
  }
}

export async function authorizeApmPrincipal(params: {
  auth: AuthContext | null
  container: AppContainer
  env?: NodeJS.ProcessEnv
}): Promise<ApmAuthorizationResult> {
  const { auth, container, env = process.env } = params

  if (!isApmModuleFlagEnabled(env)) {
    return { ok: false, status: 404, reason: 'disabled' }
  }

  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'unauthenticated' }
  }

  // Interactive human sessions ONLY: reject API keys, portal users, and impersonated sessions
  if (isApiKeyPrincipal(auth) || isNonInteractiveOrDelegatedPrincipal(auth)) {
    return FORBIDDEN
  }

  const ownerTenantId = resolveActorTenantId(auth)
  if (!ownerTenantId) {
    return FORBIDDEN
  }

  try {
    const em = container.resolve<EntityManager>('em')
    const isSuperAdmin = await isLiveInstallationSuperAdmin(em, auth)
    if (!isSuperAdmin) {
      return FORBIDDEN
    }

    const rbac = container.resolve<RbacService>('rbacService')
    const hasFeature = await rbac.userHasAllFeatures(auth.sub, [APM_VIEW_FEATURE], {
      tenantId: ownerTenantId,
      organizationId: null,
    })
    if (!hasFeature) {
      return FORBIDDEN
    }

    return {
      ok: true,
      auth,
      ownerTenantId,
      container,
    }
  } catch (error) {
    logger.error('Failed to authorize Enterprise APM access', {
      err: sanitizeApmError(error, 'apm_auth_failed'),
    })
    safeReportAuthError(error)
    return FORBIDDEN
  }
}

export async function authorizeApmRequest(
  req: Request,
  suppliedAuth?: AuthContext | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ApmAuthorizationResult> {
  if (!isApmModuleFlagEnabled(env)) {
    return { ok: false, status: 404, reason: 'disabled' }
  }

  // Consume dispatcher-supplied ctx.auth to avoid a second getAuthFromRequest call
  const auth = suppliedAuth !== undefined ? suppliedAuth : await getAuthFromRequest(req)
  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'unauthenticated' }
  }

  // Reuse request-scope container at most once per handler
  const container = (getRequestScopeContainer() as AppContainer | null) ?? (await createRequestContainer())
  return authorizeApmPrincipal({ auth, container, env })
}

export async function authorizeApmServerPage(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ApmAuthorizationResult> {
  if (!isApmModuleFlagEnabled(env)) {
    return { ok: false, status: 404, reason: 'disabled' }
  }

  const auth = await getAuthFromCookies()
  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'unauthenticated' }
  }

  const container = (getRequestScopeContainer() as AppContainer | null) ?? (await createRequestContainer())
  return authorizeApmPrincipal({ auth, container, env })
}

export function buildApmJsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): NextResponse {
  return NextResponse.json(body, {
    status: init.status ?? 200,
    headers: {
      ...APM_PRIVATE_NO_STORE_HEADERS,
      ...(init.headers ?? {}),
    },
  })
}

export function buildApmAuthErrorResponse(
  result: Extract<ApmAuthorizationResult, { ok: false }>,
): NextResponse {
  const message =
    result.status === 404
      ? 'Not found'
      : result.status === 401
        ? 'Unauthorized'
        : 'Forbidden'
  return buildApmJsonResponse({ error: message }, { status: result.status })
}
