import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  isLiveInstallationSuperAdmin,
  isNonInteractiveOrDelegatedPrincipal,
  resolveActorTenantId,
} from '@open-mercato/core/modules/auth/lib/installationSuperAdmin'
import { getAuthFromCookies, getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('backups').child({ component: 'authorization' })

export const BACKUPS_RESOURCE_KIND = 'backups.run'
export { BACKUPS_SCHEDULE_RESOURCE_KIND } from '../data/validators'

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

export interface BackupsPermissions {
  canManage: boolean
  canSchedule: boolean
}

export interface BackupsRequestContext {
  auth: NonNullable<AuthContext>
  container: AppContainer
  em: EntityManager
  tenantId: string
  organizationId: string | null
  principalKind: 'interactive' | 'api_key'
  permissions: BackupsPermissions
}

const ERROR_MESSAGES: Record<string, string> = {
  unauthorized: 'Sign in to continue.',
  forbidden: 'You do not have permission to access instance backups.',
  not_found: 'The backup run was not found.',
  validation_failed: 'Check the highlighted fields.',
  backup_not_configured: 'Backups are not configured in the environment yet.',
  backup_running: 'Another backup is already running.',
  cannot_delete_newest_completed: 'The newest completed backup cannot be deleted.',
  artifact_delete_failed: 'Failed to delete the backup artifact from storage.',
  not_resumable: 'This backup run cannot be resumed.',
  workspace_unavailable: 'The local worker workspace for this backup is no longer available on this host.',
  cannot_verify: 'Only completed backups with a manifest can be verified.',
  verify_already_running: 'Verification is already running for this backup.',
  manifest_not_found: 'The backup manifest is no longer available in storage.',
  manifest_read_failed: 'Failed to read the backup manifest from storage.',
  scheduler_unavailable: 'The scheduler module is not available in this installation.',
  invalid_cron: 'Invalid cron expression.',
  cron_interval_too_short: 'Scheduled backups must run at least 1 hour apart.',
  invalid_schedule_id: 'Schedule identifier does not belong to the backups module.',
  duplicate_schedule_id: 'Duplicate schedule identifier in request.',
  enqueue_failed: 'Failed to enqueue the backup job.',
  unknown_destination: 'The selected backup destination is not declared in the environment.',
  target_unavailable: 'The backup destination target for this archive is not currently configured.',
  destination_not_configured: 'The selected backup destination is not fully configured.',
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isApiKeyPrincipal(auth: NonNullable<AuthContext>): boolean {
  return auth.isApiKey === true || Boolean(auth.keyId) || auth.sub.startsWith('api_key:')
}

function resolveApiKeyId(auth: NonNullable<AuthContext>): string | null {
  const keyId = readTrimmedString(auth.keyId)
  if (keyId) return keyId
  return auth.sub.startsWith('api_key:') ? readTrimmedString(auth.sub.slice('api_key:'.length)) : null
}

export function isBackupsFlagEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false) &&
    parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS, false)
  )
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

async function resolvePrincipalPermissions(
  rbac: RbacServiceLike,
  principalId: string,
  scope: { tenantId: string; organizationId: null },
  boundUserId?: string,
): Promise<BackupsPermissions> {
  const check = async (feature: string): Promise<boolean> => {
    const primary = await rbac.userHasAllFeatures(principalId, [feature], scope)
    if (!primary) return false
    if (boundUserId) {
      return rbac.userHasAllFeatures(boundUserId, [feature], scope)
    }
    return true
  }
  const [canManage, canSchedule] = await Promise.all([
    check('backups.manage'),
    check('backups.schedule'),
  ])
  return { canManage, canSchedule }
}

async function authorizeBackupsPrincipal(params: {
  auth: NonNullable<AuthContext>
  container: AppContainer
  requiredFeatures: readonly string[]
}): Promise<
  | { ok: true; ctx: BackupsRequestContext }
  | { ok: false; status: 403 }
> {
  const { auth, container, requiredFeatures } = params
  const em = container.resolve<EntityManager>('em')
  const rbac = container.resolve<RbacServiceLike>('rbacService')

  if (isApiKeyPrincipal(auth)) {
    const keyId = resolveApiKeyId(auth)
    const boundUserId = readTrimmedString(auth.userId)
    const keyTenantId = readTrimmedString(auth.tenantId)
    if (!keyId || !boundUserId || !keyTenantId) return { ok: false, status: 403 }
    if (readTrimmedString(auth.orgId)) return { ok: false, status: 403 }

    const boundUserPrincipal: NonNullable<AuthContext> = {
      ...auth,
      sub: boundUserId,
      tenantId: keyTenantId,
      actorTenantId: keyTenantId,
      orgId: null,
      isApiKey: false,
      keyId: undefined,
      userId: undefined,
    }
    if (isNonInteractiveOrDelegatedPrincipal(boundUserPrincipal)) {
      return { ok: false, status: 403 }
    }
    const isSuperAdmin = await isLiveInstallationSuperAdmin(em, boundUserPrincipal)
    if (!isSuperAdmin) return { ok: false, status: 403 }

    const scope = { tenantId: keyTenantId, organizationId: null }
    if (requiredFeatures.length > 0) {
      const keyAllowed = await rbac.userHasAllFeatures(`api_key:${keyId}`, requiredFeatures, scope)
      if (!keyAllowed) return { ok: false, status: 403 }
      const userAllowed = await rbac.userHasAllFeatures(boundUserId, requiredFeatures, scope)
      if (!userAllowed) return { ok: false, status: 403 }
    }
    const permissions = await resolvePrincipalPermissions(rbac, `api_key:${keyId}`, scope, boundUserId)
    return {
      ok: true,
      ctx: {
        auth,
        container,
        em,
        tenantId: keyTenantId,
        organizationId: null,
        principalKind: 'api_key',
        permissions,
      },
    }
  }

  if (isNonInteractiveOrDelegatedPrincipal(auth)) {
    return { ok: false, status: 403 }
  }
  const ownerTenantId = resolveActorTenantId(auth)
  if (!ownerTenantId) {
    return { ok: false, status: 403 }
  }

  const isSuperAdmin = await isLiveInstallationSuperAdmin(em, auth)
  if (!isSuperAdmin) {
    return { ok: false, status: 403 }
  }

  const scope = { tenantId: ownerTenantId, organizationId: null }
  if (requiredFeatures.length > 0) {
    const allowed = await rbac.userHasAllFeatures(auth.sub, requiredFeatures, scope)
    if (!allowed) return { ok: false, status: 403 }
  }

  const permissions = await resolvePrincipalPermissions(rbac, auth.sub, scope)
  const organizationId = readTrimmedString(auth.orgId)
  return {
    ok: true,
    ctx: {
      auth,
      container,
      em,
      tenantId: ownerTenantId,
      organizationId,
      principalKind: 'interactive',
      permissions,
    },
  }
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
    const result = await authorizeBackupsPrincipal({ auth, container, requiredFeatures })
    if (!result.ok) {
      return { ok: false, response: await backupsApiError('forbidden', 403) }
    }
    return { ok: true, ctx: result.ctx }
  } catch (error) {
    logger.error('Failed to authorize backups request', { err: error })
    reportTelemetryError(error, { module: 'backups', code: 'backups.authorization_failed' })
    return { ok: false, response: await backupsApiError('forbidden', 403) }
  }
}

export async function authorizeBackupsServerPage(): Promise<
  | { ok: true; permissions: BackupsPermissions }
  | { ok: false; reason: 'disabled' | 'unauthenticated' | 'forbidden' }
> {
  if (!isBackupsFlagEnabled()) {
    return { ok: false, reason: 'disabled' }
  }
  const auth = await getAuthFromCookies()
  if (!auth?.sub) {
    return { ok: false, reason: 'unauthenticated' }
  }
  try {
    const container = await createRequestContainer()
    const result = await authorizeBackupsPrincipal({
      auth,
      container,
      requiredFeatures: ['backups.view'],
    })
    if (!result.ok) {
      return { ok: false, reason: 'forbidden' }
    }
    return { ok: true, permissions: result.ctx.permissions }
  } catch (error) {
    logger.error('Failed to authorize backups server page', { err: error })
    reportTelemetryError(error, { module: 'backups', code: 'backups.authorization_failed' })
    return { ok: false, reason: 'forbidden' }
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
    const headers = new Headers(result.response.headers)
    headers.set('Cache-Control', BACKUPS_PRIVATE_NO_STORE_HEADERS['Cache-Control'])
    return {
      ok: false,
      response: new Response(result.response.body, {
        status: result.response.status,
        statusText: result.response.statusText,
        headers,
      }),
    }
  }
  return {
    ok: true,
    payload: { ...input.payload, ...(result.modifiedPayload ?? {}) } as T,
    afterSuccess: result.runAfterSuccess,
  }
}
