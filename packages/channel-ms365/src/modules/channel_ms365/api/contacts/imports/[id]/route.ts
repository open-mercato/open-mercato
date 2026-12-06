import { z } from 'zod'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  cancelQueuedContactImport,
  cancelStaleRunningContactImport,
  findContactImport,
  requestContactImportCancel,
} from '../../../../lib/contact-import-store'
import {
  resolveContactImportEffectiveErrorCode,
  resolveContactImportRecheckAfterMs,
} from '../../../../lib/contact-import-reconciliation'
import type { Ms365ContactImport, Ms365ContactImportResultEntry } from '../../../../data/entities'
import {
  CHANNEL_MS365_CONFIGURE_FEATURE,
  CONTACTS_IMPORT_FEATURE,
  CONTACT_IMPORT_RESOURCE_KIND,
  CUSTOMERS_COMPANIES_VIEW_FEATURE,
  CUSTOMERS_PEOPLE_VIEW_FEATURE,
  callerHasFeatures,
  handleContactsRouteError,
  isGuid,
  jsonNoStore,
  notFoundResponse,
  progressContextFor,
  readRouteParam,
  reportContactsRouteError,
  resolveContactsRouteContext,
  resolveImportEffectiveStatus,
  resolveProgressService,
  withNoStore,
  type ContactsRouteContext,
  type ContactsRouteHandlerContext,
} from '../../../../lib/contacts-route-support'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [CONTACTS_IMPORT_FEATURE] },
  DELETE: { requireAuth: true, requireFeatures: [CONTACTS_IMPORT_FEATURE] },
}

type ResultVisibility = { personIds: boolean; companies: boolean }

/** The import row when the caller owns it or holds `channel_ms365.configure`; otherwise `null` (→ 404). */
async function loadAccessibleImport(
  ctx: ContactsRouteContext,
  context: ContactsRouteHandlerContext | undefined,
): Promise<Ms365ContactImport | null> {
  const importId = await readRouteParam(context, 'id')
  if (!isGuid(importId)) return null
  const row = await findContactImport(ctx.em.fork(), {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    importId,
  })
  if (!row) return null
  if (row.userId === ctx.userId) return row
  return (await callerHasFeatures(ctx, [CHANNEL_MS365_CONFIGURE_FEATURE])) ? row : null
}

/** People and company data only with the matching view feature, for the owner and an administrator alike. */
async function resolveResultVisibility(ctx: ContactsRouteContext): Promise<ResultVisibility> {
  const [personIds, companies] = await Promise.all([
    callerHasFeatures(ctx, [CUSTOMERS_PEOPLE_VIEW_FEATURE]),
    callerHasFeatures(ctx, [CUSTOMERS_COMPANIES_VIEW_FEATURE]),
  ])
  return { personIds, companies }
}

/** Outcome codes and CRM ids only; a Graph contact id is never returned, even from rows written before it was dropped. */
function toResultEntry(entry: Ms365ContactImportResultEntry, visibility: ResultVisibility): Ms365ContactImportResultEntry {
  const result: Ms365ContactImportResultEntry = { index: entry.index, outcome: entry.outcome }
  if (visibility.personIds && entry.personEntityId) result.personEntityId = entry.personEntityId
  if (visibility.companies && entry.companyEntityId) result.companyEntityId = entry.companyEntityId
  if (visibility.companies && entry.companyOutcome) result.companyOutcome = entry.companyOutcome
  if (entry.code) result.code = entry.code
  if (Array.isArray(entry.notes)) result.notes = entry.notes
  return result
}

function toIso(value: Date | null | undefined): string | null {
  return value instanceof Date ? value.toISOString() : null
}

export async function GET(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  try {
    const ctx = await resolveContactsRouteContext(req, context)
    if (ctx instanceof Response) return ctx
    const row = await loadAccessibleImport(ctx, context)
    if (!row) return notFoundResponse(ctx.translate)

    const effectiveStatus = await resolveImportEffectiveStatus(resolveProgressService(ctx.container), ctx, row)
    const visibility = await resolveResultVisibility(ctx)
    const rawResults = Array.isArray(row.resultItems) ? row.resultItems : []
    const recheckAfterMs = effectiveStatus === 'queued' || effectiveStatus === 'running'
      ? resolveContactImportRecheckAfterMs(row)
      : null

    return jsonNoStore({
      id: row.id,
      status: row.status,
      effectiveStatus,
      itemCount: row.itemCount,
      createdCount: row.createdCount,
      skippedCount: row.skippedCount,
      failedCount: row.failedCount,
      errorCode: row.errorCode ?? null,
      effectiveErrorCode: resolveContactImportEffectiveErrorCode(row, effectiveStatus),
      progressJobId: row.progressJobId ?? null,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
      completedAt: toIso(row.completedAt),
      ...(recheckAfterMs !== null ? { recheckAfterMs } : {}),
      results: rawResults.map((entry) => toResultEntry(entry, visibility)),
    })
  } catch (error) {
    return handleContactsRouteError(error, 'channel_ms365.contacts_import_read_failed')
  }
}

async function closeCancelledJob(
  ctx: ContactsRouteContext,
  progressService: ProgressService | null,
  importId: string,
  progressJobId: string | null,
): Promise<void> {
  if (!progressService || !progressJobId) return
  try {
    await progressService.markCancelled(progressJobId, progressContextFor(ctx, ctx.userId))
  } catch (error) {
    reportContactsRouteError(error, 'channel_ms365.contacts_progress_close_failed', { importId })
  }
}

async function cancelRunningJob(
  ctx: ContactsRouteContext,
  progressService: ProgressService | null,
  row: Ms365ContactImport,
): Promise<void> {
  if (!progressService || !row.progressJobId) return
  const progressCtx = progressContextFor(ctx, ctx.userId)
  try {
    const job = await progressService.getJob(row.progressJobId, progressCtx)
    if (job) await progressService.cancelJob(row.progressJobId, progressCtx)
  } catch (error) {
    reportContactsRouteError(error, 'channel_ms365.contacts_progress_cancel_failed', { importId: row.id })
  }
}

/**
 * Cancel only the target row, and never abandon it: a queued row and a running
 * row without keepalive for the takeover bound are cancelled at once (each a
 * compare-and-set); a live running row gets `cancel_requested_at` and its job
 * a cancel request, so the worker stops before the next item. Progress calls
 * carry the caller, so an administrator's cancel is attributed to them.
 */
export async function DELETE(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  try {
    const ctx = await resolveContactsRouteContext(req, context, { write: true })
    if (ctx instanceof Response) return ctx
    const access = await loadAccessibleImport(ctx, context)
    if (!access) return notFoundResponse(ctx.translate)
    const importId = access.id

    const guard = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        organizationScope: ctx.organizationScope,
      },
      input: {
        resourceKind: CONTACT_IMPORT_RESOURCE_KIND,
        resourceId: importId,
        operation: 'update',
        mutationPayload: { id: importId, action: 'cancel' },
      },
    })
    if (!guard.ok) return withNoStore(guard.response)

    const ref = { tenantId: ctx.tenantId, organizationId: ctx.organizationId, importId }
    const progressService = resolveProgressService(ctx.container)
    let row: Ms365ContactImport | null = access

    if (row.status === 'queued') {
      const cancelled = await cancelQueuedContactImport(ctx.em, ref)
      if (cancelled.cancelled) {
        await closeCancelledJob(ctx, progressService, importId, cancelled.progressJobId ?? row.progressJobId ?? null)
      }
      row = await findContactImport(ctx.em.fork(), ref)
      if (!row) return notFoundResponse(ctx.translate)
    }

    if (row.status === 'running') {
      const stale = await cancelStaleRunningContactImport(ctx.em, ref)
      if (stale.cancelled) {
        await closeCancelledJob(ctx, progressService, importId, stale.progressJobId ?? row.progressJobId ?? null)
      } else if (await requestContactImportCancel(ctx.em, ref)) {
        await cancelRunningJob(ctx, progressService, row)
      }
      row = await findContactImport(ctx.em.fork(), ref)
      if (!row) return notFoundResponse(ctx.translate)
    }

    await guard.runAfterSuccess(importId)

    return jsonNoStore({
      id: row.id,
      status: row.status,
      effectiveStatus: await resolveImportEffectiveStatus(progressService, ctx, row),
    })
  } catch (error) {
    return handleContactsRouteError(error, 'channel_ms365.contacts_import_cancel_failed')
  }
}

const importStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled'])

const resultEntrySchema = z.object({
  index: z.number(),
  outcome: z.string(),
  personEntityId: z.string().optional(),
  companyEntityId: z.string().optional(),
  companyOutcome: z.string().optional(),
  code: z.string().optional(),
  notes: z.array(z.string()).optional(),
})

const importRecordSchema = z.object({
  id: z.string(),
  status: importStatusSchema,
  effectiveStatus: importStatusSchema,
  itemCount: z.number(),
  createdCount: z.number(),
  skippedCount: z.number(),
  failedCount: z.number(),
  errorCode: z.string().nullable(),
  effectiveErrorCode: z.string().nullable(),
  progressJobId: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  recheckAfterMs: z.number().optional(),
  results: z.array(resultEntrySchema),
})

const cancelResponseSchema = z.object({ id: z.string(), status: importStatusSchema, effectiveStatus: importStatusSchema })

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Microsoft 365',
  summary: 'Microsoft 365 contacts import record',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    GET: {
      summary: 'Read a contacts import',
      description:
        'Returns the import status, counters and per-item results (outcome codes and CRM ids, never Microsoft Graph contact ids). effectiveStatus and effectiveErrorCode apply the abandonment rules read-only; a queued or running import also carries recheckAfterMs, the time until its abandonment bound plus a margin. Readable by the importer, or by holders of channel_ms365.configure, who see person ids only with customers.people.view and company ids and companyOutcome only with customers.companies.view.',
      responses: [
        { status: 200, description: 'Import record', schema: importRecordSchema },
        { status: 400, description: 'No single organization selected (organization_scope_required)', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Import not found or not accessible (import_not_found)', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Cancel a contacts import',
      description:
        'Cancels a queued import, or a running import whose worker stopped responding (no keepalive for 45 seconds), at once; asks any other running import to stop before its next contact. The target always ends cancelled, never abandoned. Finished imports are returned unchanged. The import record is kept.',
      responses: [
        { status: 200, description: 'Import status after the cancel request', schema: cancelResponseSchema },
        { status: 400, description: 'No single organization selected (organization_scope_required)', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Import not found or not accessible (import_not_found)', schema: errorSchema },
        { status: 422, description: 'A mutation guard blocked the cancel (default status; a guard may answer with its own status, for example 403, 409 or 423)', schema: errorSchema },
      ],
    },
  },
}
