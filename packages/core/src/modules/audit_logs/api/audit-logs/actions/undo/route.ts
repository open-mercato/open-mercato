import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  buildCrudErrorResponse,
  resolveAuthorizedAuditReplayScope,
} from '@open-mercato/core/modules/audit_logs/lib/authorizedOrgScope'
import {
  authorizeAuditReplayWithEntityManager,
  isAuditReplayScopeAuthorized,
  resolveAuditReplayTargetScope,
} from '@open-mercato/core/modules/audit_logs/lib/replayAuthorization'
import {
  actionLogBelongsToAuth,
  resolveCanonicalAuthSubject,
  resolveActionLogActorSubject,
} from '@open-mercato/shared/lib/commands/actor-subject'

const logger = createLogger('audit_logs').child({ component: 'undo' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['audit_logs.undo_self'] },
}

type UndoRequestBody = {
  undoToken?: string
}

const undoRequestSchema = z.object({
  undoToken: z.string().min(1).describe('Undo token issued by the action log entry'),
})

const undoResponseSchema = z.object({
  ok: z.literal(true),
  logId: z.string().describe('Identifier of the action log that was undone'),
})

const errorSchema = z.object({
  error: z.string(),
})

const coded409ErrorSchema = errorSchema.extend({
  code: z.string().optional(),
})
async function translateUndoError(key: string, fallback: string): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(key, fallback)
  } catch (error) {
    reportTelemetryError(error, { module: 'audit_logs', code: 'audit_logs.undo_error_translation_failed' })
    return fallback
  }
}

function isGenericOrInternalForbiddenMessage(message: unknown): boolean {
  if (typeof message !== 'string') return true
  const trimmed = message.trim()
  return trimmed.length === 0 || trimmed.toLowerCase() === 'forbidden' || trimmed.startsWith('[internal]')
}

async function formatUndoCrudErrorBody(
  status: number,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { translate } = await resolveTranslations()
  const translated = translateCrudErrorBody(body, translate)
  if (status === 403 && isGenericOrInternalForbiddenMessage(translated.error)) {
    return {
      ...translated,
      error: translate(
        'audit_logs.error.undo_forbidden',
        "You don't have permission to undo this change.",
      ),
    }
  }
  return translated
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const authSubject = resolveCanonicalAuthSubject(auth)
  if (!authSubject) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = (await req.json().catch(() => null)) as UndoRequestBody | null
  const undoToken = body?.undoToken?.trim()
  if (!undoToken) {
    return NextResponse.json(
      { error: await translateUndoError('audit_logs.error.invalid_undo_token', 'Invalid undo token') },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const commandBus = (container.resolve('commandBus') as CommandBus)
  const logs = (container.resolve('actionLogService') as ActionLogService)
  let rbac: RbacService | null = null
  try {
    rbac = (container.resolve('rbacService') as RbacService)
  } catch {
    rbac = null
  }
  let em: EntityManager | null = null
  try {
    em = (container.resolve('em') as EntityManager | null | undefined) ?? null
  } catch {
    em = null
  }

  const { organizationId: featureOrgId, scope: rawScope } = await resolveFeatureCheckContext({ container, auth, request: req })
  let replayScope: ReturnType<typeof resolveAuthorizedAuditReplayScope>
  try {
    replayScope = resolveAuthorizedAuditReplayScope({
      auth,
      scope: rawScope,
      organizationId: featureOrgId,
      request: req,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      const { translate } = await resolveTranslations()
      return buildCrudErrorResponse(err, { translate })
    }
    throw err
  }

  const {
    tenantId: actorTenantId,
    featureOrganizationId: organizationId,
    selectedOrganizationId,
    allOrganizationsSelected,
    singleOrganizationId,
    organizationIds,
    scopedAuth,
    organizationScope: scope,
  } = replayScope

  const canUndoTenant = rbac
    ? await rbac.userHasAllFeatures(scopedAuth.sub, ['audit_logs.undo_tenant'], {
        tenantId: actorTenantId,
        organizationId,
      })
    : false

  const undoTokenUnavailableResponse = async () =>
    NextResponse.json(
      { error: await translateUndoError('audit_logs.error.undo_token_unavailable', 'Undo token not available') },
      { status: 400 },
    )

  const target = await logs.findByUndoToken(undoToken)
  if (!target || target.executionState !== 'done') {
    return undoTokenUnavailableResponse()
  }
  const targetActorSubject = resolveActionLogActorSubject(target)
  const isLegacyApiKeyOwner = target.actorUserId === authSubject.storageId
    && authSubject.kind === 'api_key'
    && target.contextJson?.actorSubject === undefined
  if (target.actorUserId && !targetActorSubject && !isLegacyApiKeyOwner) {
    return undoTokenUnavailableResponse()
  }
  if (target.actorUserId && !actionLogBelongsToAuth(target, scopedAuth) && !canUndoTenant) {
    return undoTokenUnavailableResponse()
  }
  // Fail closed on tenant scope: `audit_logs.undo_tenant` only widens scope WITHIN a
  // tenant, never across tenants, so a tenant-scoped target always requires a caller
  // bound to that same tenant. A caller whose tenantId is null (tenant-less global
  // account or unscoped API key) must never undo a tenant-scoped row (issue #2685).
  if (target.tenantId && target.tenantId !== actorTenantId) {
    return undoTokenUnavailableResponse()
  }
  const scopedOrgId = canUndoTenant
    ? selectedOrganizationId
    : (allOrganizationsSelected ? null : singleOrganizationId)
  const preflightCtx: CommandRuntimeContext = {
    container,
    auth: scopedAuth,
    organizationScope: scope,
    selectedOrganizationId,
    organizationIds,
    request: req,
  }
  let scopeAllowed = false
  let sameTenantGlobalTargetDenied = false
  try {
    const { resolvedScope } = await resolveAuditReplayTargetScope({
      commandId: target.commandId,
      operation: 'undo',
      ctx: preflightCtx,
      logEntry: target,
      em,
    })
    if (resolvedScope.tenantId !== null && resolvedScope.tenantId !== actorTenantId) {
      scopeAllowed = false
    } else {
      scopeAllowed = rbac
        ? await isAuditReplayScopeAuthorized({
            em,
            rbac,
            auth: scopedAuth,
            log: target,
            scope,
            organizationId: scopedOrgId,
            allOrganizationsSelected,
            canReplayTenant: canUndoTenant,
            selfFeature: 'audit_logs.undo_self',
            tenantFeature: 'audit_logs.undo_tenant',
            targetTenantId: resolvedScope.tenantId,
            targetOrganizationId: resolvedScope.organizationId,
            isTenantWide: resolvedScope.isTenantWide,
            personalNullOrgSelfReplay: resolvedScope.personalNullOrgSelfReplay,
            includeDeletedOrganization: resolvedScope.includeDeletedOrganization,
            recordedParentOrganizationId: resolvedScope.recordedParentOrganizationId,
            useEntityManager: false,
          })
        : false
      const targetLogTenantId = typeof target.tenantId === 'string' && target.tenantId.trim().length > 0
        ? target.tenantId.trim()
        : null
      if (!scopeAllowed && rbac && resolvedScope.tenantId === null && targetLogTenantId !== null && targetLogTenantId === actorTenantId) {
        sameTenantGlobalTargetDenied = true
      }
    }
  } catch (err) {
    if (isCrudHttpError(err)) {
      logger.warn('Undo preflight rejected', { err, logId: target.id })
      return buildCrudErrorResponse(err, { body: await formatUndoCrudErrorBody(err.status, err.body) })
    }
    logger.warn('Undo preflight scope resolution failed', {
      err,
      logId: target.id,
      commandId: target.commandId,
    })
    reportTelemetryError(err, {
      module: 'audit_logs',
      code: 'audit_logs.undo_preflight_scope_failed',
      attributes: { commandId: target.commandId },
    })
    scopeAllowed = false
    sameTenantGlobalTargetDenied = false
  }
  if (!scopeAllowed) {
    if (sameTenantGlobalTargetDenied) {
      return NextResponse.json(await formatUndoCrudErrorBody(403, { error: 'Forbidden' }), { status: 403 })
    }
    return undoTokenUnavailableResponse()
  }

  const lookupActorId = canUndoTenant
    ? (targetActorSubject ?? (isLegacyApiKeyOwner ? authSubject.subject : scopedAuth.sub))
    : authSubject.subject
  // Scope the latest-undoable re-lookup to the target row's own organization, not
  // the caller's currently-resolved org. The actor/tenant/org guards above already
  // authorized the caller for this row; reusing the caller's scope here breaks undo
  // for tenant-level rows (organization create/update/delete/reparent log with a
  // null organization_id) whenever the caller resolves to a concrete home org, so
  // the lookup never matches and returns "Undo token not available" (issue #2398).
  const lookupTenantId = target.tenantId ?? null
  const lookupOrgId = target.organizationId ?? null
  let latest = null
  if (target.resourceKind || target.resourceId) {
    latest = await logs.latestUndoableForResource({
      actorUserId: lookupActorId,
      tenantId: lookupTenantId,
      organizationId: lookupOrgId,
      resourceKind: target.resourceKind ?? undefined,
      resourceId: target.resourceId ?? undefined,
    })
  }
  if (!latest) {
    latest = await logs.latestUndoableForActor(lookupActorId, {
      tenantId: lookupTenantId,
      organizationId: lookupOrgId,
    })
  }
  if (!latest || latest.id !== target.id) {
    return undoTokenUnavailableResponse()
  }
  if (!rbac) return undoTokenUnavailableResponse()
  const replayRbac = rbac

  try {
    const ctx = { ...preflightCtx }
    const unavailableMessage = await translateUndoError(
      'audit_logs.error.undo_token_unavailable',
      'Undo token not available',
    )
    ctx.replayTransactionGuard = async ({ operation, logEntry, transactionalEm }) => {
      const { resolvedScope: txScope } = await resolveAuditReplayTargetScope({
        commandId: logEntry.commandId,
        operation,
        ctx,
        logEntry,
        em: transactionalEm,
      })
      await authorizeAuditReplayWithEntityManager(transactionalEm, replayRbac, logEntry, {
        auth: scopedAuth,
        organizationId,
        selectedOrganizationId,
        allOrganizationsSelected,
        selfFeature: 'audit_logs.undo_self',
        tenantFeature: 'audit_logs.undo_tenant',
        unavailableMessage,
        targetTenantId: txScope.tenantId,
        targetOrganizationId: txScope.organizationId,
        isTenantWide: txScope.isTenantWide,
        personalNullOrgSelfReplay: txScope.personalNullOrgSelfReplay,
        includeDeletedOrganization: txScope.includeDeletedOrganization,
        recordedParentOrganizationId: txScope.recordedParentOrganizationId,
      })
      return { resolvedScope: txScope }
    }
    await commandBus.undo(undoToken, ctx)
    return NextResponse.json({ ok: true, logId: target.id })
  } catch (err) {
    if (isCrudHttpError(err)) {
      logger.warn('Undo rejected', { err, logId: target.id })
      return buildCrudErrorResponse(err, { body: await formatUndoCrudErrorBody(err.status, err.body) })
    }
    // A beforeUndo interceptor that blocked with an explicit status is a deliberate business
    // rejection, not an undo failure — surface its status and message (issue #5045).
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('Undo failed', { err })
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('audit_logs.error.undo_failed', 'Undo failed') }, { status: 400 })
  }
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Undo a recent action',
  description: 'Executes the undo operation for the most recent undoable action belonging to the caller.',
  methods: {
    POST: {
      summary: 'Undo action by token',
      description:
        'Replays the undo handler registered for a command. The provided undo token must match the latest undoable log entry accessible to the caller.',
      requestBody: {
        contentType: 'application/json',
        schema: undoRequestSchema,
      },
      responses: [
        { status: 200, description: 'Undo applied successfully', schema: undoResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid or unavailable undo token', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Forbidden — caller lacks required command replay permissions, superadmin privileges, or organization/tenant scope', schema: errorSchema },
        {
          status: 409,
          description:
            'The record changed after the action being undone, so undo would overwrite newer data, or the command refuses the undo in the record\'s current state (for example restoring invoice lines while a payment is allocated to the invoice). The body carries a translated message and may carry a `code`.',
          schema: coded409ErrorSchema,
        },
        {
          status: 422,
          description:
            'Selected organization is no longer available (`organization_selection_invalid`), or undo was deliberately blocked by a beforeUndo command interceptor.',
          schema: errorSchema,
        },
      ],
    },
  },
}
