import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  buildCrudErrorResponse,
  resolveAuthorizedAuditReplayScope,
} from '@open-mercato/core/modules/audit_logs/lib/authorizedOrgScope'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import type { CommandRuntimeContext, CommandLogMetadata } from '@open-mercato/shared/lib/commands'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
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

const logger = createLogger('audit_logs').child({ component: 'redo' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['audit_logs.redo_self'] },
}

type RedoRequestBody = {
  logId?: string
}

const redoRequestSchema = z.object({
  logId: z.string().min(1).describe('Identifier of the previously undone action log'),
})

const redoResponseSchema = z.object({
  ok: z.literal(true),
  logId: z.string().nullable().describe('Identifier of the new redo log entry, if available'),
  undoToken: z.string().nullable().describe('New undo token associated with the redone action'),
})

const errorSchema = z.object({
  error: z.string(),
})

const coded409ErrorSchema = errorSchema.extend({
  code: z.string().optional(),
})

function isGenericOrInternalForbiddenMessage(message: unknown): boolean {
  if (typeof message !== 'string') return true
  const trimmed = message.trim()
  return trimmed.length === 0 || trimmed.toLowerCase() === 'forbidden' || trimmed.startsWith('[internal]')
}

async function formatRedoCrudErrorBody(
  status: number,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { translate } = await resolveTranslations()
  const translated = translateCrudErrorBody(body, translate)
  if (status === 403 && isGenericOrInternalForbiddenMessage(translated.error)) {
    return {
      ...translated,
      error: translate(
        'audit_logs.error.redo_forbidden',
        "You don't have permission to redo this change.",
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

  const body = (await req.json().catch(() => null)) as RedoRequestBody | null
  const logId = typeof body?.logId === 'string' ? body.logId.trim() : ''
  if (!logId) return NextResponse.json({ error: 'Invalid log id' }, { status: 400 })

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

  const canRedoTenant = rbac
    ? await rbac.userHasAllFeatures(scopedAuth.sub, ['audit_logs.redo_tenant'], {
        tenantId: actorTenantId,
        organizationId,
      })
    : false

  const scopedOrgId = canRedoTenant
    ? selectedOrganizationId
    : (allOrganizationsSelected ? null : singleOrganizationId)
  const log = await logs.findById(logId)

  if (!log || log.executionState !== 'undone') {
    return NextResponse.json({ error: 'Redo target not available' }, { status: 400 })
  }
  const logActorSubject = resolveActionLogActorSubject(log)
  const isLegacyApiKeyOwner = log.actorUserId === authSubject.storageId
    && authSubject.kind === 'api_key'
    && log.contextJson?.actorSubject === undefined
  if (log.actorUserId && !logActorSubject && !isLegacyApiKeyOwner) {
    return NextResponse.json({ error: 'Redo target not available' }, { status: 400 })
  }
  if (log.actorUserId && !actionLogBelongsToAuth(log, scopedAuth) && !canRedoTenant) {
    return NextResponse.json({ error: 'Redo target not available' }, { status: 400 })
  }
  // Fail closed on tenant scope: `audit_logs.redo_tenant` only widens scope WITHIN a
  // tenant, never across tenants, so a tenant-scoped target always requires a caller
  // bound to that same tenant. A caller whose tenantId is null (tenant-less global
  // account or unscoped API key) must never redo a tenant-scoped row. Mirrors the
  // hardened undo route (issue #2685, ported in #2931).
  if (log.tenantId && log.tenantId !== actorTenantId) {
    return NextResponse.json({ error: 'Redo target not available' }, { status: 400 })
  }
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
      commandId: log.commandId,
      operation: 'redo',
      ctx: preflightCtx,
      logEntry: log,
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
            log,
            scope,
            organizationId: scopedOrgId,
            allOrganizationsSelected,
            canReplayTenant: canRedoTenant,
            selfFeature: 'audit_logs.redo_self',
            tenantFeature: 'audit_logs.redo_tenant',
            targetTenantId: resolvedScope.tenantId,
            targetOrganizationId: resolvedScope.organizationId,
            isTenantWide: resolvedScope.isTenantWide,
            personalNullOrgSelfReplay: resolvedScope.personalNullOrgSelfReplay,
            includeDeletedOrganization: resolvedScope.includeDeletedOrganization,
            recordedParentOrganizationId: resolvedScope.recordedParentOrganizationId,
            useEntityManager: false,
          })
        : false
      const logTenantId = typeof log.tenantId === 'string' && log.tenantId.trim().length > 0
        ? log.tenantId.trim()
        : null
      if (!scopeAllowed && rbac && resolvedScope.tenantId === null && logTenantId !== null && logTenantId === actorTenantId) {
        sameTenantGlobalTargetDenied = true
      }
    }
  } catch (err) {
    if (isCrudHttpError(err)) {
      logger.warn('Redo preflight rejected', { err, logId: log.id })
      return buildCrudErrorResponse(err, { body: await formatRedoCrudErrorBody(err.status, err.body) })
    }
    logger.warn('Redo preflight scope resolution failed', {
      err,
      logId: log.id,
      commandId: log.commandId,
    })
    reportTelemetryError(err, {
      module: 'audit_logs',
      code: 'audit_logs.redo_preflight_scope_failed',
      attributes: { commandId: log.commandId },
    })
    scopeAllowed = false
    sameTenantGlobalTargetDenied = false
  }
  if (!scopeAllowed) {
    if (sameTenantGlobalTargetDenied) {
      return NextResponse.json(await formatRedoCrudErrorBody(403, { error: 'Forbidden' }), { status: 403 })
    }
    return NextResponse.json({ error: 'Redo target not available' }, { status: 400 })
  }

  if (log.strippedAt) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        code: 'audit_logs.history_stripped',
        error: translate('audit_logs.error.history_stripped', 'Undo history has been removed for this action.'),
      },
      { status: 410 },
    )
  }

  const lookupActorId = canRedoTenant
    ? (logActorSubject ?? (isLegacyApiKeyOwner ? authSubject.subject : scopedAuth.sub))
    : authSubject.subject
  const latestUndoneTenantId = log.tenantId ?? null
  const latestUndoneOrganizationId = log.organizationId ?? null
  const latestUndone = await logs.latestUndoneForActor(lookupActorId, {
    tenantId: latestUndoneTenantId,
    organizationId: latestUndoneOrganizationId,
  })
  if (!latestUndone || latestUndone.id !== log.id) {
    return NextResponse.json({ error: 'Redo target not available' }, { status: 400 })
  }
  if (!rbac) return NextResponse.json({ error: 'Redo target not available' }, { status: 400 })
  const replayRbac = rbac

  try {
    const ctx = { ...preflightCtx }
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
        selfFeature: 'audit_logs.redo_self',
        tenantFeature: 'audit_logs.redo_tenant',
        unavailableMessage: 'Redo target not available',
        targetTenantId: txScope.tenantId,
        targetOrganizationId: txScope.organizationId,
        isTenantWide: txScope.isTenantWide,
        personalNullOrgSelfReplay: txScope.personalNullOrgSelfReplay,
        includeDeletedOrganization: txScope.includeDeletedOrganization,
        recordedParentOrganizationId: txScope.recordedParentOrganizationId,
      })
      return { resolvedScope: txScope }
    }
    const contextRecord = log.contextJson && typeof log.contextJson === 'object' ? (log.contextJson as Record<string, unknown>) : null
    const cacheAliasesRaw = Array.isArray(contextRecord?.cacheAliases as unknown[])
      ? (contextRecord!.cacheAliases as unknown[])
      : []
    const cacheAliases = cacheAliasesRaw
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map((value) => value.trim())
    const metadataContext: Record<string, unknown> = {
      historyAction: 'redo',
      sourceLogId: log.id,
      sourceCommandId: log.commandId,
    }
    if (cacheAliases.length) metadataContext.cacheAliases = cacheAliases
    const metadata: CommandLogMetadata = {
      tenantId: log.tenantId,
      organizationId: log.organizationId,
      actorUserId: scopedAuth.sub,
      actionLabel: log.actionLabel,
      resourceKind: log.resourceKind,
      resourceId: log.resourceId,
      context: metadataContext,
    }
    const resolvedInput = resolveRedoInput(log.commandPayload, log)
    if (!resolvedInput) {
      return NextResponse.json({ error: 'Redo data unavailable for this action' }, { status: 400 })
    }
    const commandInput = resolvedInput
    const { logEntry, replaySourceFinalized } = await commandBus.execute(log.commandId, {
      input: commandInput,
      ctx,
      metadata,
      redoLogEntry: log,
    })
    if (replaySourceFinalized !== true) await logs.markRedone(log.id)
    const actionLog = asActionLog(logEntry)
    const response = NextResponse.json({
      ok: true,
      logId: actionLog?.id ?? null,
      undoToken: actionLog?.undoToken ?? null,
    })
    if (actionLog?.undoToken && actionLog.id) {
      const createdAt = actionLog.createdAt instanceof Date
        ? actionLog.createdAt.toISOString()
        : (typeof actionLog.createdAt === 'string' ? actionLog.createdAt : new Date().toISOString())
      response.headers.set('x-om-operation', serializeOperationMetadata({
        id: actionLog.id,
        undoToken: actionLog.undoToken,
        commandId: actionLog.commandId ?? log.commandId,
        actionLabel: actionLog.actionLabel ?? log.actionLabel ?? null,
        resourceKind: typeof actionLog.resourceKind === 'string' ? actionLog.resourceKind : log.resourceKind ?? null,
        resourceId: typeof actionLog.resourceId === 'string' ? actionLog.resourceId : log.resourceId ?? null,
        executedAt: createdAt,
      }))
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      logger.warn('Redo rejected', { err })
      return buildCrudErrorResponse(err, { body: await formatRedoCrudErrorBody(err.status, err.body) })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('Redo failed', { err })
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('audit_logs.error.redo_failed', 'Redo failed') }, { status: 400 })
  }
}


function asActionLog(entry: unknown): ActionLog | null {
  if (!entry || typeof entry !== 'object') return null
  if (typeof (entry as { id?: unknown }).id !== 'string') return null
  return entry as ActionLog
}

function resolveRedoInput(payload: unknown, log: ActionLog): unknown | null {
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && '__redoInput' in payload) {
    const envelope = payload as { __redoInput?: unknown }
    return envelope.__redoInput ?? {}
  }
  const updateFallback = deriveUpdateInput(log)
  if (updateFallback) return updateFallback
  return null
}

function deriveUpdateInput(log: ActionLog): Record<string, unknown> | null {
  if (!log.commandId.endsWith('.update')) return null
  if (!log.resourceId) return null
  const changes = log.changesJson
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return { id: log.resourceId }
  const payload: Record<string, unknown> = { id: log.resourceId }
  for (const [key, value] of Object.entries(changes)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && 'to' in value) {
      payload[key] = (value as Record<string, unknown>).to
    } else {
      payload[key] = value
    }
  }
  return payload
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Redo a previously undone action',
  description: 'Replays the command associated with a recently undone action, reapplying the change and issuing a fresh undo token.',
  methods: {
    POST: {
      summary: 'Redo by action log id',
      description:
        'Redoes the latest undone command owned by the caller. Requires the action to still be eligible for redo within tenant and organization scope.',
      requestBody: {
        contentType: 'application/json',
        schema: redoRequestSchema,
      },
      responses: [
        { status: 200, description: 'Redo executed successfully', schema: redoResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Log not eligible for redo', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Forbidden — caller lacks required command replay permissions, superadmin privileges, or organization/tenant scope', schema: errorSchema },
        {
          status: 404,
          description: 'The record the action targets no longer exists. The body carries a translated message.',
          schema: errorSchema,
        },
        {
          status: 409,
          description:
            'The command refuses the action in the record\'s current state, for example an invoice line replacement while a payment is allocated to the invoice. The body carries a translated message and may carry a `code`.',
          schema: coded409ErrorSchema,
        },
        { status: 410, description: 'Undo/redo history was stripped', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
