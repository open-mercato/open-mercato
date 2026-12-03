import { z } from 'zod'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  cancelQueuedContactImport,
  findContactImport,
  requestContactImportCancel,
} from '../../../../lib/contact-import-store'
import { CONTACT_IMPORT_ABANDONED_CODE, reconcileContactImports } from '../../../../lib/contact-import-reconciliation'
import type { Ms365ContactImport, Ms365ContactImportResultEntry } from '../../../../data/entities'
import {
  CHANNEL_MS365_CONFIGURE_FEATURE,
  CONTACTS_IMPORT_FEATURE,
  CONTACT_IMPORT_RESOURCE_KIND,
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

type ImportAccess = { row: Ms365ContactImport; isOwner: boolean }

/** The import row when the caller owns it or holds `channel_ms365.configure`; otherwise `null` (→ 404). */
async function loadAccessibleImport(
  ctx: ContactsRouteContext,
  context: ContactsRouteHandlerContext | undefined,
): Promise<ImportAccess | null> {
  const importId = await readRouteParam(context, 'id')
  if (!isGuid(importId)) return null
  const row = await findContactImport(ctx.em.fork(), {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    importId,
  })
  if (!row) return null
  if (row.userId === ctx.userId) return { row, isOwner: true }
  return (await callerHasFeatures(ctx, [CHANNEL_MS365_CONFIGURE_FEATURE])) ? { row, isOwner: false } : null
}

function redactResultEntry(entry: Ms365ContactImportResultEntry, keepEntityIds: boolean): Ms365ContactImportResultEntry {
  const redacted: Ms365ContactImportResultEntry = { ...entry }
  delete redacted.contactId
  if (!keepEntityIds) {
    delete redacted.personEntityId
    delete redacted.companyEntityId
  }
  return redacted
}

function toIso(value: Date | null | undefined): string | null {
  return value instanceof Date ? value.toISOString() : null
}

export async function GET(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  try {
    const ctx = await resolveContactsRouteContext(req, context)
    if (ctx instanceof Response) return ctx
    const access = await loadAccessibleImport(ctx, context)
    if (!access) return notFoundResponse(ctx.translate)
    const { row, isOwner } = access

    const effectiveStatus = await resolveImportEffectiveStatus(resolveProgressService(ctx.container), ctx, row)
    const rawResults = Array.isArray(row.resultItems) ? row.resultItems : []
    const keepEntityIds = isOwner || (await callerHasFeatures(ctx, [CUSTOMERS_PEOPLE_VIEW_FEATURE]))
    const results = isOwner ? rawResults : rawResults.map((entry) => redactResultEntry(entry, keepEntityIds))

    return jsonNoStore({
      id: row.id,
      status: row.status,
      effectiveStatus,
      itemCount: row.itemCount,
      createdCount: row.createdCount,
      skippedCount: row.skippedCount,
      failedCount: row.failedCount,
      errorCode: row.errorCode ?? (effectiveStatus === 'failed' && row.status !== 'failed' ? CONTACT_IMPORT_ABANDONED_CODE : null),
      progressJobId: row.progressJobId ?? null,
      createdAt: toIso(row.createdAt),
      completedAt: toIso(row.completedAt),
      results,
    })
  } catch (error) {
    return handleContactsRouteError(error, 'channel_ms365.contacts_import_read_failed')
  }
}

async function closeQueuedJob(
  ctx: ContactsRouteContext,
  progressService: ProgressService | null,
  row: Ms365ContactImport,
  progressJobId: string | null,
): Promise<void> {
  if (!progressService || !progressJobId) return
  try {
    await progressService.markCancelled(progressJobId, progressContextFor(ctx, row.userId))
  } catch (error) {
    reportContactsRouteError(error, 'channel_ms365.contacts_progress_close_failed', { importId: row.id })
  }
}

async function cancelRunningJob(
  ctx: ContactsRouteContext,
  progressService: ProgressService | null,
  row: Ms365ContactImport,
): Promise<void> {
  if (!progressService || !row.progressJobId) return
  const progressCtx = progressContextFor(ctx, row.userId)
  try {
    const job = await progressService.getJob(row.progressJobId, progressCtx)
    if (job) await progressService.cancelJob(row.progressJobId, progressCtx)
  } catch (error) {
    reportContactsRouteError(error, 'channel_ms365.contacts_progress_cancel_failed', { importId: row.id })
  }
}

export async function DELETE(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  try {
    const ctx = await resolveContactsRouteContext(req, context, { write: true })
    if (ctx instanceof Response) return ctx
    const access = await loadAccessibleImport(ctx, context)
    if (!access) return notFoundResponse(ctx.translate)
    const importId = access.row.id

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

    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    const ref = { ...scope, importId }
    const progressService = resolveProgressService(ctx.container)
    await reconcileContactImports(ctx.em, { scope, userId: ctx.userId, progressService })

    let row = await findContactImport(ctx.em.fork(), ref)
    if (!row) return notFoundResponse(ctx.translate)

    if (row.status === 'queued') {
      const cancelled = await cancelQueuedContactImport(ctx.em, ref)
      if (cancelled.cancelled) {
        await closeQueuedJob(ctx, progressService, row, cancelled.progressJobId ?? row.progressJobId ?? null)
      }
      row = await findContactImport(ctx.em.fork(), ref)
      if (!row) return notFoundResponse(ctx.translate)
    }

    if (row.status === 'running') {
      if (await requestContactImportCancel(ctx.em, ref)) {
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
  contactId: z.string().optional(),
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
  progressJobId: z.string().nullable(),
  createdAt: z.string().nullable(),
  completedAt: z.string().nullable(),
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
        'Returns the import status, counters and per-item results (ids and codes only). Readable by the importer, or by holders of channel_ms365.configure with contact ids stripped and CRM record ids kept only with customers.people.view.',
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
        'Cancels a queued import at once, or asks a running import to stop before its next contact. Finished imports are returned unchanged. The import record is kept.',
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
