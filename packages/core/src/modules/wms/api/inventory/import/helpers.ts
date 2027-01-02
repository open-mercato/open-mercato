import { translateMappingConflicts } from '../../../lib/mapping-errors'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { runCustomRouteAfterInterceptors } from '@open-mercato/shared/lib/crud/custom-route-interceptor'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  isMultipartUploadLimitError,
  parseMultipartFormDataWithinUploadLimit,
} from '@open-mercato/core/modules/attachments/lib/upload-limits'
import { InventoryImportMappingError, parseInventoryImportCsv } from '../../../lib/inventoryImportCsv'
import { applyInventoryImport, validateInventoryImport } from '../../../lib/inventoryImportService'
import { enqueueInventoryImport, getInventoryImportJob } from '../../../lib/inventoryImportJobs'
import {
  inventoryImportApplySchema,
  inventoryImportWriteRowSchema,
  inventoryImportValidateSchema,
} from '../../../data/validators'

const logger = createLogger('wms')

const inventoryImportApplyRequestSchema = inventoryImportApplySchema.extend({
  rows: z.array(inventoryImportWriteRowSchema).min(1).max(5000).superRefine((rows, context) => {
    const seenRowNumbers = new Set<number>()
    for (const [index, row] of rows.entries()) {
      if (seenRowNumbers.has(row.rowNumber)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'rowNumber'],
          message: 'duplicate_row_number',
        })
      }
      seenRowNumbers.add(row.rowNumber)
    }
  }),
})

type ImportRouteOptions = {
  request: Request
  routePath: string
  mode: 'validate' | 'apply'
}

/**
 * Fail-closed scope guard for inventory import payloads. Unlike the shared
 * `ensureOrganizationScope` (which short-circuits for tenant-wide admins with
 * `allowedIds === null`), this rejects payloads whose `organizationId`/`tenantId`
 * fall outside the caller's actively selected scope so cross-organization imports
 * cannot be smuggled through the request body.
 */
function assertImportScope(
  ctx: CommandRuntimeContext,
  input: { organizationId: string; tenantId: string },
  translate: (key: string, fallback?: string) => string,
): void {
  const forbidden = () =>
    new CrudHttpError(403, { error: translate('wms.errors.forbidden', 'Forbidden') })
  if (ctx.auth?.isSuperAdmin === true) return

  const actorTenantId = ctx.auth?.tenantId ?? null
  if (!actorTenantId || actorTenantId !== input.tenantId) {
    throw forbidden()
  }

  const allowedIds = ctx.organizationScope?.allowedIds ?? null
  if (Array.isArray(allowedIds)) {
    if (!allowedIds.includes(input.organizationId)) throw forbidden()
    return
  }

  const selectedOrganizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!selectedOrganizationId || selectedOrganizationId !== input.organizationId) {
    throw forbidden()
  }
}

async function buildImportContext(request: Request): Promise<CommandRuntimeContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  const { translate } = await resolveTranslations()
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
  }
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
  })
  return {
    container,
    auth,
    organizationScope,
    selectedOrganizationId: resolveSingleOrganizationIdOrDeny(organizationScope, auth) ?? null,
    organizationIds: organizationScope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
    request,
  }
}

export async function readWmsInventoryImportJob(request: Request) {
  const { translate } = await resolveTranslations()
  try {
    const progressJobId = z.string().uuid().safeParse(new URL(request.url).searchParams.get('progressJobId'))
    const ctx = await buildImportContext(request)
    const job = progressJobId.success ? await getInventoryImportJob(ctx, progressJobId.data) : null
    if (!job) return NextResponse.json({ error: translate('wms.backend.inventory.import.errors.jobNotFound', 'Import job not found.') }, { status: 404 })
    return NextResponse.json({
      progressJobId: job.id,
      status: job.status,
      processedCount: job.processedCount,
      totalCount: job.totalCount,
      result: job.resultSummary,
      error: job.errorMessage,
    }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    throw error
  }
}

async function parseValidatePayload(request: Request): Promise<z.infer<typeof inventoryImportValidateSchema>> {
  const { translate } = await resolveTranslations()
  const contentType = request.headers.get('content-type') ?? ''
  if (contentType.includes('multipart/form-data')) {
    let formData: FormData
    try {
      formData = await parseMultipartFormDataWithinUploadLimit(request)
    } catch (error) {
      if (!isMultipartUploadLimitError(error)) throw error
      throw new CrudHttpError(413, {
        error: translate('wms.backend.inventory.import.errors.csvFileTooLarge', 'CSV file exceeds the maximum upload size.'),
      })
    }
    const organizationId = String(formData.get('organizationId') ?? '').trim()
    const tenantId = String(formData.get('tenantId') ?? '').trim()
    const importBatchIdRaw = String(formData.get('importBatchId') ?? '').trim()
    const skipDuplicatesRaw = String(formData.get('skipDuplicates') ?? '').trim()
    const modeRaw = String(formData.get('mode') ?? '').trim()
    const file = formData.get('file')
    if (!(file instanceof File)) {
      throw new CrudHttpError(400, {
        error: translate('wms.backend.inventory.import.errors.csvFileRequired', 'CSV file is required.'),
      })
    }
    const csvText = await file.text()
    const rows = parseInventoryImportCsv(csvText)
    return inventoryImportValidateSchema.parse({
      organizationId,
      tenantId,
      ...(importBatchIdRaw ? { importBatchId: importBatchIdRaw } : {}),
      ...(skipDuplicatesRaw ? { skipDuplicates: skipDuplicatesRaw === 'true' } : {}),
      ...(modeRaw ? { mode: modeRaw } : {}),
      rows,
    })
  }

  const body = (await readJsonSafe<Record<string, unknown>>(request, {})) ?? {}
  if (typeof body.csv === 'string' && body.csv.trim().length > 0) {
    const rows = parseInventoryImportCsv(body.csv)
    return inventoryImportValidateSchema.parse({
      ...body,
      rows,
    })
  }
  return inventoryImportValidateSchema.parse(body)
}

export async function executeWmsInventoryImportRoute(options: ImportRouteOptions) {
  const { translate } = await resolveTranslations()
  try {
    const ctx = await buildImportContext(options.request)
    const auth = ctx.auth
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
    }

    if (options.mode === 'validate') {
      const parsed = await parseValidatePayload(options.request)
      assertImportScope(ctx, parsed, translate)
      const result = await validateInventoryImport(ctx, parsed)
      return NextResponse.json(result)
    }

    const parsed = inventoryImportApplyRequestSchema.parse(
      (await readJsonSafe<Record<string, unknown>>(options.request, {})) ?? {},
    )
    assertImportScope(ctx, parsed, translate)
    const guard = await runRouteMutationGuards({
      container: ctx.container,
      req: options.request,
      auth: { userId: auth.sub, tenantId: auth.tenantId, organizationId: ctx.selectedOrganizationId },
      legacyOperation: 'custom',
      input: {
        resourceKind: 'wms.inventory',
        resourceId: parsed.importBatchId,
        operation: 'custom',
        mutationPayload: parsed,
      },
    })
    if (!guard.ok) return guard.response
    const input = guard.modifiedPayload
      ? inventoryImportApplyRequestSchema.parse({
        ...guard.modifiedPayload,
        organizationId: parsed.organizationId,
        tenantId: parsed.tenantId,
        importBatchId: parsed.importBatchId,
      })
      : parsed
    const background = new URL(options.request.url).searchParams.get('async') === '1'
    if (background && (
      auth.isApiKey || auth.tenantId !== input.tenantId || ctx.selectedOrganizationId !== input.organizationId
    )) {
      throw new CrudHttpError(403, { error: translate('wms.errors.forbidden', 'Forbidden') })
    }

    const serverInput = { ...input, performedBy: auth.isApiKey && auth.keyId ? auth.keyId : auth.sub }
    const progressJobId = background ? await enqueueInventoryImport(ctx, serverInput) : null
    const result = progressJobId
      ? { ok: true, importBatchId: input.importBatchId, progressJobId }
      : await applyInventoryImport(ctx, serverInput)
    await guard.runAfterSuccess()

    const intercepted = await runCustomRouteAfterInterceptors({
      routePath: options.routePath,
      method: 'POST',
      request: {
        method: 'POST',
        url: options.request.url,
        body: input as Record<string, unknown>,
        headers: Object.fromEntries(options.request.headers.entries()),
      },
      response: {
        statusCode: progressJobId ? 202 : 200,
        body: result as Record<string, unknown>,
        headers: {},
      },
      context: {
        em: ctx.container.resolve('em'),
        container: ctx.container,
        userId: auth.sub,
        organizationId: ctx.selectedOrganizationId,
        tenantId: auth.tenantId,
      },
    })
    return NextResponse.json(intercepted.body, { status: intercepted.statusCode, headers: intercepted.headers })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof InventoryImportMappingError) {
      return NextResponse.json(
        {
          error: translateMappingConflicts(error.conflicts, translate),
          conflicts: error.conflicts,
        },
        { status: 400 },
      )
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          error: translate('wms.backend.inventory.import.errors.validationFailed', 'Validation failed.'),
          details: error.issues,
        },
        { status: 400 },
      )
    }
    logger.error('inventory import route failed', { routePath: options.routePath, mode: options.mode, err: error })
    return NextResponse.json(
      { error: translate('wms.errors.internalServerError', 'Internal server error') },
      { status: 500 },
    )
  }
}
