import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { DataExitRun } from '../../data/entities'
import { dataExitCreateRunSchema, dataExitListRunsQuerySchema, resolveScopeRunMode } from '../../data/validators'
import { buildRunListFilter } from '../../lib/access'
import {
  apiError,
  authorizeScope,
  authorizeSubjectScope,
  hasScopeFeatures,
  resolveDataExitScopeAccess,
  resolveDataExitRequest,
  runDataExitGuards,
} from '../../lib/apiContext'
import { dataExitErrorSchema, dataExitRunSchema } from '../../lib/apiSchemas'
import { emitRunEvent } from '../../lib/runHooks'
import { enqueueDataExitRun } from '../../lib/runService'
import { createRunRecord } from '../../lib/runStore'
import { serializeRun } from '../../lib/serialize'
import { recordSubjectDsrAction } from '../../lib/subjectAudit'
import { maskEmail, maskGeneric } from '../../lib/subjectMasking'
import { assertKnownSubjectKinds, buildSubjectPrivacyRegistry } from '../../lib/subjectRegistry'
import { runDispatchSweep } from '../../lib/sweepService'
import { DataExitError } from '../../lib/tableJsonExporter'
import { hasDataExitScheduler } from '../../setup'

const logger = createLogger('data_exit').child({ component: 'api.runs' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_exit.view'] },
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

export async function GET(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const parsed = dataExitListRunsQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!parsed.success) return apiError('validation_failed', 400, { fieldErrors: parsed.error.flatten().fieldErrors })
  const schedulerAvailable = hasDataExitScheduler(ctx.container)
  if (!schedulerAvailable) {
    try {
      await runDispatchSweep(ctx.container)
    } catch (error) {
      logger.warn('Opportunistic data exit dispatch failed', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.dispatch_failed' })
    }
  }
  let accessFilter = buildRunListFilter(ctx.access, [])
  const tenantId = ctx.access.tenantId
  if (!ctx.access.isSuperAdmin && tenantId) {
    const { organizationIds, visibleOrganizationIds, tenantWide } = await resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.view'])
    const allowedOrganizationIds = tenantWide ? null : [...visibleOrganizationIds]
    accessFilter = buildRunListFilter({ ...ctx.access, allowedOrganizationIds }, organizationIds)
  }
  const { page, pageSize, status, kind, createdAfter } = parsed.data
  if (!accessFilter) return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 0, schedulerAvailable })

  const visibilityClauses: Record<string, unknown>[] = []
  if (!ctx.access.isSuperAdmin && tenantId) {
    const [anonAccess, delAccess, bothAccess] = await Promise.all([
      resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.subject_anonymize']),
      resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.subject_delete']),
      resolveDataExitScopeAccess(ctx, tenantId, ['data_exit.subject_delete', 'data_exit.subject_anonymize']),
    ])
    const kindOr: Record<string, unknown>[] = [{ kind: { $in: ['scope', 'subject'] } }]
    if (anonAccess.tenantWide) {
      kindOr.push({ kind: 'subject_anonymize' })
    } else if (anonAccess.visibleOrganizationIds.size > 0) {
      kindOr.push({
        kind: 'subject_anonymize',
        organizationId: { $in: [...anonAccess.visibleOrganizationIds] },
      })
    }
    if (delAccess.tenantWide) {
      kindOr.push({ kind: 'subject_delete', erasurePolicy: { $ne: 'fallback_anonymize' } })
    } else if (delAccess.visibleOrganizationIds.size > 0) {
      kindOr.push({
        kind: 'subject_delete',
        erasurePolicy: { $ne: 'fallback_anonymize' },
        organizationId: { $in: [...delAccess.visibleOrganizationIds] },
      })
    }
    if (bothAccess.tenantWide) {
      kindOr.push({ kind: 'subject_delete', erasurePolicy: 'fallback_anonymize' })
    } else if (bothAccess.visibleOrganizationIds.size > 0) {
      kindOr.push({
        kind: 'subject_delete',
        erasurePolicy: 'fallback_anonymize',
        organizationId: { $in: [...bothAccess.visibleOrganizationIds] },
      })
    }
    visibilityClauses.push({ $or: kindOr })
  }

  const listWhere = {
    ...accessFilter,
    deletedAt: null,
    ...(status ? { status } : {}),
    ...(kind ? { kind } : {}),
    ...(createdAfter ? { createdAt: { $gte: createdAfter } } : {}),
    ...(visibilityClauses.length > 0 ? { $and: visibilityClauses } : {}),
  } as Record<string, unknown>

  const [runs, total] = await findAndCountWithDecryption<DataExitRun>(
    ctx.em,
    DataExitRun,
    listWhere,
    { orderBy: { createdAt: 'desc' }, limit: pageSize, offset: (page - 1) * pageSize },
    { tenantId: ctx.access.isSuperAdmin ? undefined : (ctx.access.tenantId ?? undefined) },
  )
  const now = new Date()
  return NextResponse.json({
    items: runs.map((run) => serializeRun(run, now)),
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
    schedulerAvailable,
  })
}

export async function POST(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const parsed = dataExitCreateRunSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return apiError('validation_failed', 400, { fieldErrors: parsed.error.flatten().fieldErrors })
  const isSubjectRun = parsed.data.kind === 'subject'
  const initialProfile = isSubjectRun ? 'standard' : (parsed.data.profile ?? 'standard')
  const initialMode = resolveScopeRunMode({ kind: parsed.data.kind, profile: initialProfile, mode: parsed.data.mode })
  const authorized = isSubjectRun
    ? await authorizeSubjectScope(ctx, parsed.data)
    : await authorizeScope(ctx, { ...parsed.data, profile: initialProfile, mode: initialMode })
  if (!authorized.ok) return authorized.response
  if (isSubjectRun) {
    try {
      assertKnownSubjectKinds(buildSubjectPrivacyRegistry(), parsed.data.subjects)
    } catch (error) {
      if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
        return apiError('unknown_subject_kind', 422)
      }
      throw error
    }
  }
  const archivePassword = parsed.data.archivePassword ?? null
  if (!isSubjectRun && initialMode === 'plain' && (!archivePassword || archivePassword.trim().length === 0)) {
    const { t } = await resolveTranslations()
    return apiError('validation_failed', 400, {
      fieldErrors: {
        archivePassword: [
          t(
            'data_exit.errors.archive_password_required',
            'Archive password is required for plain (decrypted) exports.',
          ),
        ],
      },
    })
  }
  const archiveEncrypted = Boolean(archivePassword)
  const { archivePassword: _omittedArchivePassword, ...parsedWithoutPassword } = parsed.data
  void _omittedArchivePassword
  const guardPayload = isSubjectRun
    ? {
        kind: 'subject',
        tenantId: authorized.scope.tenantId,
        organizationId: authorized.scope.organizationId,
        includeFiles: parsed.data.includeFiles,
        archiveEncrypted,
        partSizeBytes: parsed.data.partSizeBytes,
        subjectCount: parsed.data.subjects?.length ?? 0,
        identifierKinds: Array.from(new Set((parsed.data.identifiers ?? []).map((entry) => entry.kind))),
      }
    : ({
        ...parsedWithoutPassword,
        profile: initialProfile,
        mode: initialMode,
        archiveEncrypted,
        ...authorized.scope,
      } as Record<string, unknown>)
  const guarded = await runDataExitGuards(ctx, req, {
    resourceId: 'new',
    operation: 'create',
    tenantId: authorized.scope.tenantId,
    organizationId: authorized.scope.organizationId,
    payload: guardPayload,
  })
  if (!guarded.ok) return guarded.response
  const { includeFiles = parsed.data.includeFiles, partSizeBytes = parsed.data.partSizeBytes } = guarded.payload
  const { archivePassword: _ignoredGuardPassword, ...sanitizedGuardPayload } = guarded.payload
  void _ignoredGuardPassword
  const guardedInput = dataExitCreateRunSchema.safeParse({
    ...parsed.data,
    ...(isSubjectRun ? { includeFiles, partSizeBytes } : sanitizedGuardPayload),
    archivePassword,
    ...authorized.scope,
  })
  if (!guardedInput.success) return apiError('validation_failed', 400, { fieldErrors: guardedInput.error.flatten().fieldErrors })
  const input = guardedInput.data
  const effectiveProfile = isSubjectRun ? 'standard' : (input.profile ?? 'standard')
  const effectiveMode = resolveScopeRunMode({ kind: input.kind, profile: effectiveProfile, mode: input.mode })
  if (
    !isSubjectRun &&
    (effectiveMode === 'plain' || effectiveProfile === 'gdpr_return') &&
    !(initialMode === 'plain' || initialProfile === 'gdpr_return') &&
    !(await hasScopeFeatures(ctx, authorized.scope, ['data_exit.export_plain']))
  ) {
    return apiError('plain_forbidden', 403)
  }
  if (!isSubjectRun && effectiveMode === 'plain' && (!archivePassword || archivePassword.trim().length === 0)) {
    const { t } = await resolveTranslations()
    return apiError('validation_failed', 400, {
      fieldErrors: {
        archivePassword: [
          t(
            'data_exit.errors.archive_password_required',
            'Archive password is required for plain (decrypted) exports.',
          ),
        ],
      },
    })
  }
  let run: DataExitRun
  try {
    run = await createRunRecord(ctx.em, {
      tenantId: authorized.scope.tenantId,
      organizationId: authorized.scope.organizationId,
      kind: isSubjectRun ? 'subject' : 'scope',
      profile: effectiveProfile,
      subjectRequest: isSubjectRun
        ? {
            subjects: (input.subjects ?? []).map((entry) => {
              if (!entry.maskedLabel) return { kind: entry.kind, id: entry.id }
              const redactedEmails = entry.maskedLabel.replace(
                /[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+/g,
                (match) => (match.includes('*') ? match : maskEmail(match)),
              )
              const safeLabel = redactedEmails.includes('*') ? redactedEmails : maskGeneric(redactedEmails)
              return { kind: entry.kind, id: entry.id, maskedLabel: safeLabel }
            }),
            ...(input.identifiers && input.identifiers.length > 0 ? { identifiers: input.identifiers } : {}),
          }
        : null,
      mode: effectiveMode,
      includeFiles: input.includeFiles,
      archivePassword,
      partSizeBytes: input.partSizeBytes,
      moduleIds: isSubjectRun ? null : (input.moduleIds ?? null),
      scheduledFor: isSubjectRun ? null : (input.scheduledFor ?? null),
      requestedByUserId: ctx.auth.isApiKey ? null : ctx.auth.sub,
    })
  } catch (error) {
    if (error instanceof DataExitError && error.code === 'run_limit') return apiError('run_limit', 409)
    throw error
  }
  if (isSubjectRun) {
    await recordSubjectDsrAction(ctx.container, {
      action: 'export',
      tenantId: authorized.scope.tenantId,
      organizationId: authorized.scope.organizationId,
      actorUserId: ctx.auth.isApiKey ? null : ctx.auth.sub,
      resourceId: run.id,
      identifierKinds: (input.identifiers ?? []).map((entry) => entry.kind),
      subjectCount: input.subjects?.length ?? 0,
      archiveEncrypted,
    })
  }
  if (run.status === 'queued') {
    await enqueueDataExitRun(run.id)
    await emitRunEvent('data_exit.run.queued', {
      runId: run.id,
      tenantId: run.tenantId,
      organizationId: run.organizationId ?? null,
      status: run.status,
      requestedByUserId: run.requestedByUserId ?? null,
    })
  }
  await guarded.afterSuccess()
  return NextResponse.json({ runId: run.id, status: run.status, progressJobId: run.progressJobId ?? null }, { status: 202 })
}

const listResponseSchema = z.object({
  items: z.array(dataExitRunSchema),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  totalPages: z.number(),
  schedulerAvailable: z.boolean(),
})

const createResponseSchema = z.object({
  runId: z.string().uuid(),
  status: z.enum(['queued', 'scheduled']),
  progressJobId: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Data exit runs',
  methods: {
    GET: {
      summary: 'List data exit runs',
      description: 'Runs visible to the caller: own tenant, and only organizations within the caller organization access. Superadmin sees every tenant.',
      query: dataExitListRunsQuerySchema,
      responses: [{ status: 200, description: 'Paged runs', schema: listResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing data_exit.view', schema: dataExitErrorSchema },
      ],
    },
    POST: {
      summary: 'Start or schedule a data exit',
      description:
        'Creates a run for one organization or a whole tenant and queues it (or stores it as scheduled when scheduledFor is in the future). Plain mode requires data_exit.export_plain. The progress job is created when the worker starts the run.',
      requestBody: { contentType: 'application/json', schema: dataExitCreateRunSchema },
      responses: [{ status: 202, description: 'Run accepted', schema: createResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid input', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing scope feature, organization access or export_plain', schema: dataExitErrorSchema },
        { status: 404, description: 'Organization not found in the tenant', schema: dataExitErrorSchema },
        { status: 409, description: 'run_limit: a run for this scope is already scheduled, queued or running', schema: dataExitErrorSchema },
      ],
    },
  },
}
