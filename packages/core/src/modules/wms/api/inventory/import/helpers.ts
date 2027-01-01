import { translateMappingConflicts } from '../../../lib/mapping-errors'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { runCustomRouteAfterInterceptors } from '@open-mercato/shared/lib/crud/custom-route-interceptor'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { InventoryImportMappingError, parseInventoryImportCsv } from '../../../lib/inventoryImportCsv'
import { applyInventoryImport, validateInventoryImport } from '../../../lib/inventoryImportService'
import { enqueueInventoryImport, getInventoryImportJob } from '../../../lib/inventoryImportJobs'
import {
  WMS_UUID_PATTERN,
  assertExplicitBodyTenantId,
  buildWmsCrudErrorResponse,
  isOrganizationAllowedByScope,
  normalizeScopeId,
  parseExplicitBodyOrganizationId,
  readJsonObjectBody,
  resolveAuthorizedWmsSingleOrgScope,
  type WmsScopeTranslateFn,
} from '../../../lib/authorizedOrgScope'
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

type ResolvedImportContext = {
  ctx: CommandRuntimeContext
  tenantId: string
  organizationId: string
}

/**
 * Fail-closed scope guard for inventory import payloads. Rejects any payload
 * whose `organizationId` or `tenantId` does not match the caller's authorized
 * single-organization scope so cross-organization or cross-tenant imports
 * cannot be smuggled through the request body.
 */
function assertImportScope(
  resolved: ResolvedImportContext,
  input: { organizationId: string; tenantId: string },
  translate: WmsScopeTranslateFn,
): void {
  const deny = () => forbidden(translate('wms.errors.forbidden', 'Forbidden'))
  if (input.tenantId !== resolved.tenantId) {
    throw deny()
  }
  if (
    input.organizationId !== resolved.organizationId
    || !isOrganizationAllowedByScope(resolved.ctx.organizationScope, input.organizationId)
  ) {
    throw deny()
  }
}

function assertRawImportBodyScope(
  body: Record<string, unknown>,
  resolved: ResolvedImportContext,
  translate: WmsScopeTranslateFn,
): void {
  assertExplicitBodyTenantId(body, resolved.tenantId, translate)
  const bodyOrganizationId = parseExplicitBodyOrganizationId(body, translate)
  if (bodyOrganizationId && WMS_UUID_PATTERN.test(bodyOrganizationId)) {
    if (
      bodyOrganizationId !== resolved.organizationId
      || !isOrganizationAllowedByScope(resolved.ctx.organizationScope, bodyOrganizationId)
    ) {
      throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
    }
  }
}

async function buildImportContext(
  request: Request,
  translate: WmsScopeTranslateFn,
): Promise<ResolvedImportContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  if (!auth || !normalizeScopeId(auth.sub) || !normalizeScopeId(auth.tenantId)) {
    throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
  }
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
  })
  const authorized = await resolveAuthorizedWmsSingleOrgScope({
    container,
    auth,
    organizationScope,
    request,
    translate,
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: authorized.scopedAuth,
    organizationScope: authorized.organizationScope,
    selectedOrganizationId: authorized.organizationId,
    organizationIds: authorized.organizationIds,
    request,
  }
  return {
    ctx,
    tenantId: authorized.tenantId,
    organizationId: authorized.organizationId,
  }
}

export async function readWmsInventoryImportJob(request: Request) {
  const { translate } = await resolveTranslations()
  try {
    const progressJobId = z.string().uuid().safeParse(new URL(request.url).searchParams.get('progressJobId'))
    const resolved = await buildImportContext(request, translate)
    const job = progressJobId.success ? await getInventoryImportJob(resolved.ctx, progressJobId.data) : null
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
    if (isCrudHttpError(error)) return buildWmsCrudErrorResponse(error)
    throw error
  }
}

async function parseValidatePayload(
  request: Request,
  resolved: ResolvedImportContext,
  translate: WmsScopeTranslateFn,
): Promise<z.infer<typeof inventoryImportValidateSchema>> {
  const contentType = request.headers.get('content-type') ?? ''
  if (contentType.includes('multipart/form-data')) {
    const formData = await request.formData()
    const rawOrganizationId = formData.get('organizationId')
    const rawTenantId = formData.get('tenantId')
    const organizationId = typeof rawOrganizationId === 'string' ? rawOrganizationId.trim() : ''
    const tenantId = typeof rawTenantId === 'string' ? rawTenantId.trim() : ''
    if (tenantId && WMS_UUID_PATTERN.test(tenantId) && tenantId !== resolved.tenantId) {
      throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
    }
    if (
      organizationId
      && WMS_UUID_PATTERN.test(organizationId)
      && (
        organizationId !== resolved.organizationId
        || !isOrganizationAllowedByScope(resolved.ctx.organizationScope, organizationId)
      )
    ) {
      throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
    }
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

  const body = readJsonObjectBody(await readJsonSafe<unknown>(request, {}))
  assertRawImportBodyScope(body, resolved, translate)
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
    const resolved = await buildImportContext(options.request, translate)
    const { ctx } = resolved
    const auth = ctx.auth
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
    }

    if (options.mode === 'validate') {
      const parsed = await parseValidatePayload(options.request, resolved, translate)
      assertImportScope(resolved, parsed, translate)
      const result = await validateInventoryImport(ctx, parsed)
      return NextResponse.json(result)
    }

    const rawBody = readJsonObjectBody(await readJsonSafe<unknown>(options.request, {}))
    assertRawImportBodyScope(rawBody, resolved, translate)
    const parsed = inventoryImportApplyRequestSchema.parse(rawBody)
    assertImportScope(resolved, parsed, translate)
    const guard = await runRouteMutationGuards({
      container: ctx.container,
      req: options.request,
      auth: { userId: auth.sub, tenantId: resolved.tenantId, organizationId: resolved.organizationId },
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
      auth.isApiKey || resolved.tenantId !== input.tenantId || resolved.organizationId !== input.organizationId
    )) {
      throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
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
        organizationId: resolved.organizationId,
        tenantId: resolved.tenantId,
      },
    })
    return NextResponse.json(intercepted.body, { status: intercepted.statusCode, headers: intercepted.headers })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return buildWmsCrudErrorResponse(error)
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
