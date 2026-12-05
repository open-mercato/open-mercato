import { z } from 'zod'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveContactsAccess } from '../../../lib/contacts-access'
import {
  createContactImport,
  failQueuedContactImport,
  findActiveContactImportForUser,
  setContactImportProgressJob,
} from '../../../lib/contact-import-store'
import { reconcileContactImports } from '../../../lib/contact-import-reconciliation'
import { CONTACTS_IMPORT_JOB_TYPE, enqueueContactsImportJob } from '../../../lib/contacts-import-queue'
import { ensureContactsImportRetentionSchedule } from '../../../lib/contacts-import-retention-schedule'
import { contactImportRequestSchema, type ContactImportItem } from '../../../data/validators'
import {
  CONTACTS_IMPORT_FEATURE,
  CONTACTS_IMPORT_RATE_LIMIT,
  CONTACT_IMPORT_RESOURCE_KIND,
  CUSTOMERS_COMPANIES_MANAGE_FEATURE,
  CUSTOMERS_PEOPLE_MANAGE_FEATURE,
  accessGateResponse,
  callerHasFeatures,
  contactsAccessDeps,
  contactsAccessScope,
  contactsErrorResponse,
  enforceContactsRateLimit,
  handleContactsRouteError,
  jsonNoStore,
  progressContextFor,
  reportContactsRouteError,
  resolveContactMatchService,
  resolveContactsRouteContext,
  resolveProgressService,
  validationErrorResponse,
  withNoStore,
  type ContactsRouteContext,
  type ContactsRouteHandlerContext,
} from '../../../lib/contacts-route-support'
import { contactsImportErrorFallback } from '../../../lib/contacts-import-messages'

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: [CONTACTS_IMPORT_FEATURE, CUSTOMERS_PEOPLE_MANAGE_FEATURE],
  },
}

function companyLinkErrors(items: ContactImportItem[], liveCompanyIds: Set<string>): Record<string, string> {
  const fieldErrors: Record<string, string> = {}
  items.forEach((item, index) => {
    if (item.company.action === 'link' && !liveCompanyIds.has(item.company.companyEntityId)) {
      fieldErrors[`items.${index}.company`] = 'company_not_found'
    }
  })
  return fieldErrors
}

async function compensateFailedStart(
  ctx: ContactsRouteContext,
  input: {
    importId: string
    errorCode: 'progress_unavailable' | 'enqueue_failed'
    progressJobId: string | null
    progressService: ProgressService | null
  },
): Promise<'failed' | 'taken_by_worker'> {
  try {
    const failed = await failQueuedContactImport(ctx.em, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      importId: input.importId,
      errorCode: input.errorCode,
    })
    if (!failed) return 'taken_by_worker'
  } catch (error) {
    reportContactsRouteError(error, 'channel_ms365.contacts_import_compensation_failed', { importId: input.importId })
  }
  if (!input.progressService || !input.progressJobId) return 'failed'
  try {
    await input.progressService.failJob(
      input.progressJobId,
      { errorMessage: ctx.translate(`channel_ms365.contactsImport.errors.${input.errorCode}`, contactsImportErrorFallback(input.errorCode)) },
      progressContextFor(ctx, ctx.userId),
    )
  } catch (error) {
    reportContactsRouteError(error, 'channel_ms365.contacts_progress_close_failed', { importId: input.importId })
  }
  return 'failed'
}

export async function POST(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  try {
    const ctx = await resolveContactsRouteContext(req, context, { write: true })
    if (ctx instanceof Response) return ctx

    const throttled = await enforceContactsRateLimit(ctx, CONTACTS_IMPORT_RATE_LIMIT)
    if (throttled) return throttled

    const parsed = contactImportRequestSchema.safeParse(await readJsonSafe(req, {}))
    if (!parsed.success) return validationErrorResponse(ctx.translate, parsed.error)

    const matchService = resolveContactMatchService(ctx.container)
    if (!matchService) return contactsErrorResponse(ctx.translate, 409, 'crm_unavailable')

    const access = await resolveContactsAccess(contactsAccessScope(ctx), contactsAccessDeps(ctx))
    if (!access.ok) return accessGateResponse(ctx.translate, access)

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
        resourceId: null,
        operation: 'create',
        mutationPayload: { items: parsed.data.items },
      },
    })
    if (!guard.ok) return withNoStore(guard.response)
    let items = parsed.data.items
    if (guard.modifiedPayload) {
      const merged = contactImportRequestSchema.safeParse({ items: guard.modifiedPayload.items ?? items })
      if (!merged.success) return validationErrorResponse(ctx.translate, merged.error)
      items = merged.data.items
    }

    if (
      items.some((item) => item.company.action === 'create') &&
      !(await callerHasFeatures(ctx, [CUSTOMERS_COMPANIES_MANAGE_FEATURE]))
    ) {
      return contactsErrorResponse(ctx.translate, 403, 'forbidden')
    }

    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    const linkedCompanyIds = Array.from(
      new Set(
        items.flatMap((item) => (item.company.action === 'link' ? [item.company.companyEntityId] : [])),
      ),
    )
    if (linkedCompanyIds.length > 0) {
      const live = new Set(await matchService.filterLiveCompanyIds(linkedCompanyIds, scope))
      const fieldErrors = companyLinkErrors(items, live)
      if (Object.keys(fieldErrors).length > 0) {
        return contactsErrorResponse(ctx.translate, 400, 'company_not_found', { fieldErrors })
      }
    }

    const progressService = resolveProgressService(ctx.container)
    await reconcileContactImports(ctx.em, { scope, userId: ctx.userId, progressService })
    const active = await findActiveContactImportForUser(ctx.em.fork(), { ...scope, userId: ctx.userId })
    if (active) return contactsErrorResponse(ctx.translate, 409, 'import_in_progress')

    const created = await createContactImport(ctx.em, {
      ...scope,
      userId: ctx.userId,
      channelId: access.channel.id,
      items,
    })
    if (!created.ok) return contactsErrorResponse(ctx.translate, 409, 'import_in_progress')
    const importId = created.record.id
    const progressCtx = progressContextFor(ctx, ctx.userId)

    let progressJobId: string | null = null
    try {
      if (!progressService) throw new Error('[internal] progressService is not registered')
      const job = await progressService.createJob(
        {
          jobType: CONTACTS_IMPORT_JOB_TYPE,
          name: ctx.translate('channel_ms365.contactsImport.jobName', 'Microsoft 365 contacts import'),
          totalCount: items.length,
          cancellable: true,
          meta: { phase: 'queued', importId },
        },
        progressCtx,
      )
      progressJobId = job.id
      const attached = await setContactImportProgressJob(ctx.em, { ...scope, importId, progressJobId })
      if (!attached) {
        try {
          await progressService.markCancelled(progressJobId, progressCtx)
        } catch (cancelError) {
          reportContactsRouteError(cancelError, 'channel_ms365.contacts_progress_close_failed', { importId })
        }
        await guard.runAfterSuccess(importId)
        return jsonNoStore({ importId, progressJobId }, 202)
      }
    } catch (error) {
      reportContactsRouteError(error, 'channel_ms365.contacts_progress_unavailable', { importId })
      await compensateFailedStart(ctx, { importId, errorCode: 'progress_unavailable', progressJobId, progressService })
      return contactsErrorResponse(ctx.translate, 503, 'progress_unavailable')
    }

    try {
      await enqueueContactsImportJob({ importId, scope: { ...scope, userId: ctx.userId } })
    } catch (error) {
      reportContactsRouteError(error, 'channel_ms365.contacts_enqueue_failed', { importId })
      const outcome = await compensateFailedStart(ctx, { importId, errorCode: 'enqueue_failed', progressJobId, progressService })
      if (outcome === 'failed') return contactsErrorResponse(ctx.translate, 503, 'enqueue_failed')
    }

    await guard.runAfterSuccess(importId)
    await ensureContactsImportRetentionSchedule(ctx.container, scope)

    return jsonNoStore({ importId, progressJobId }, 202)
  } catch (error) {
    return handleContactsRouteError(error, 'channel_ms365.contacts_import_failed')
  }
}

const startResponseSchema = z.object({ importId: z.string(), progressJobId: z.string() })

const errorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  organizationId: z.string().nullable().optional(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Microsoft 365',
  summary: 'Microsoft 365 contacts import',
  methods: {
    POST: {
      summary: 'Start a contacts import',
      description:
        'Queues an import of up to 500 Outlook contacts into the CRM with a company decision per contact (link an existing company, create one, or none). One active import per user; progress is tracked as a ProgressJob from the start.',
      requestBody: { contentType: 'application/json', schema: contactImportRequestSchema },
      responses: [
        { status: 202, description: 'Import queued', schema: startResponseSchema },
        { status: 400, description: 'Validation failed, a linked company was not found (company_not_found), or no single organization selected', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Company creation requested without customers.companies.manage (forbidden), or a mutation guard rejected the import with 403', schema: errorSchema },
        { status: 409, description: 'An import is already in progress (import_in_progress) or an access gate failed (crm_unavailable, contacts_import_disabled, channel_not_connected, channel_without_organization, channel_in_other_organization with organizationId, reauth_required, contacts_scope_missing)', schema: errorSchema },
        { status: 422, description: 'A mutation guard blocked the import (default status; a guard may answer with its own status, for example 403, 409 or 423)', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        { status: 503, description: 'Progress tracking or the queue is unavailable (progress_unavailable, enqueue_failed)', schema: errorSchema },
      ],
    },
  },
}
