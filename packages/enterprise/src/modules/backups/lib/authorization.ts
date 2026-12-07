import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('backups').child({ component: 'authorization' })

export const BACKUPS_RESOURCE_KIND = 'backups.run'
export const BACKUPS_SCHEDULE_RESOURCE_KIND = 'backups.schedule'

export const BACKUPS_PRIVATE_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
} as const

type RbacServiceLike = {
  userHasAllFeatures(
    userId: string,
    requiredFeatures: readonly string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
}

export interface BackupsRequestContext {
  auth: NonNullable<AuthContext>
  container: AppContainer
  em: EntityManager
  tenantId: string | null
  organizationId: string | null
}

const ERROR_MESSAGES: Record<string, string> = {
  unauthorized: 'Sign in to continue.',
  forbidden: 'You do not have permission to access instance backups.',
  not_found: 'The backup run was not found.',
  validation_failed: 'Check the highlighted fields.',
  backup_not_configured: 'Backups are not configured in the environment yet.',
  backup_running: 'Another backup is already running.',
  cannot_delete_newest_completed: 'The newest completed backup cannot be deleted.',
  not_resumable: 'This backup run cannot be resumed.',
  workspace_unavailable: 'The local worker workspace for this backup is no longer available on this host.',
  cannot_verify: 'Only completed backups with a manifest can be verified.',
  verify_already_running: 'Verification is already running for this backup.',
  manifest_not_found: 'The backup manifest is no longer available in storage.',
  scheduler_unavailable: 'The scheduler module is not available in this installation.',
  invalid_cron: 'Invalid cron expression.',
  cron_interval_too_short: 'Scheduled backups must run at least 1 hour apart.',
}

export function backupsJsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): NextResponse {
  return NextResponse.json(body, {
    status: init.status ?? 200,
    headers: {
      ...BACKUPS_PRIVATE_NO_STORE_HEADERS,
      ...(init.headers ?? {}),
    },
  })
}

export async function backupsApiError(
  code: string,
  status: number,
  extra: Record<string, unknown> = {},
): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  const message = translate(`backups.errors.${code}`, ERROR_MESSAGES[code] ?? code)
  return backupsJsonResponse({ error: message, code, ...extra }, { status })
}

export async function authorizeBackupsRequest(
  req: Request,
  requiredFeatures: readonly string[],
): Promise<
  | { ok: true; ctx: BackupsRequestContext }
  | { ok: false; response: NextResponse }
> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return { ok: false, response: await backupsApiError('unauthorized', 401) }
  }

  try {
    const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AppContainer
    const rbac = container.resolve<RbacServiceLike>('rbacService')
    const tenantId =
      typeof auth.tenantId === 'string' && auth.tenantId.length > 0
        ? auth.tenantId
        : typeof auth.actorTenantId === 'string' && auth.actorTenantId.length > 0
          ? auth.actorTenantId
          : null
    const organizationId = typeof auth.orgId === 'string' && auth.orgId.length > 0 ? auth.orgId : null

    if (requiredFeatures.length > 0) {
      const allowed = await rbac.userHasAllFeatures(auth.sub, requiredFeatures, {
        tenantId,
        organizationId,
      })
      if (!allowed) {
        return { ok: false, response: await backupsApiError('forbidden', 403) }
      }
    }

    const em = container.resolve<EntityManager>('em')
    return {
      ok: true,
      ctx: {
        auth,
        container,
        em,
        tenantId,
        organizationId,
      },
    }
  } catch (error) {
    logger.error('Failed to authorize backups request', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'backups', code: 'backups.authorization_failed' })
    return { ok: false, response: await backupsApiError('forbidden', 403) }
  }
}

export async function runBackupsMutationGuards<T extends Record<string, unknown>>(
  ctx: BackupsRequestContext,
  req: Request,
  input: {
    resourceKind?: string
    resourceId: string
    operation: 'create' | 'update' | 'delete'
    payload: T
  },
): Promise<
  | { ok: true; payload: T; afterSuccess: () => Promise<void> }
  | { ok: false; response: Response }
> {
  if (!ctx.tenantId) {
    return {
      ok: true,
      payload: input.payload,
      afterSuccess: async () => undefined,
    }
  }
  const result = await runRouteMutationGuards({
    container: ctx.container,
    req,
    auth: {
      userId: ctx.auth.sub,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId ?? null,
    },
    input: {
      resourceKind: input.resourceKind ?? BACKUPS_RESOURCE_KIND,
      resourceId: input.resourceId,
      operation: input.operation,
      mutationPayload: input.payload,
    },
  })
  if (!result.ok) {
    return { ok: false, response: result.response }
  }
  return {
    ok: true,
    payload: { ...input.payload, ...(result.modifiedPayload ?? {}) } as T,
    afterSuccess: result.runAfterSuccess,
  }
}
