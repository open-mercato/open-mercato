import { z } from 'zod'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveContactsAccess, resolveContactsImportEnabled } from '../../../lib/contacts-access'
import { findLatestContactImportForUser } from '../../../lib/contact-import-store'
import { contactsStatusQuerySchema } from '../../../data/validators'
import {
  CHANNEL_MS365_CONFIGURE_FEATURE,
  CONTACTS_IMPORT_FEATURE,
  CUSTOMERS_COMPANIES_MANAGE_FEATURE,
  CUSTOMERS_COMPANIES_VIEW_FEATURE,
  CUSTOMERS_PEOPLE_MANAGE_FEATURE,
  CUSTOMERS_PEOPLE_VIEW_FEATURE,
  PROGRESS_VIEW_FEATURE,
  callerHasFeatures,
  contactsAccessDeps,
  contactsAccessScope,
  contactsStatusGate,
  handleContactsRouteError,
  jsonNoStore,
  resolveContactMatchService,
  resolveContactsRouteContext,
  resolveCredentialsService,
  resolveImportEffectiveStatus,
  resolveProgressService,
  validationErrorResponse,
  type ContactsRouteContext,
  type ContactsRouteHandlerContext,
} from '../../../lib/contacts-route-support'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [CONTACTS_IMPORT_FEATURE] },
}

async function readSummary(ctx: ContactsRouteContext): Promise<Response> {
  const [contactsImportEnabled, canConfigure] = await Promise.all([
    resolveContactsImportEnabled(
      { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
      resolveCredentialsService(ctx.container),
    ),
    callerHasFeatures(ctx, [CHANNEL_MS365_CONFIGURE_FEATURE]),
  ])
  return jsonNoStore({ contactsImportEnabled, canConfigure })
}

async function readLatestImport(ctx: ContactsRouteContext) {
  const latest = await findLatestContactImportForUser(ctx.em.fork(), {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
  })
  if (!latest) return null
  const effectiveStatus = await resolveImportEffectiveStatus(resolveProgressService(ctx.container), ctx, latest)
  return {
    id: latest.id,
    progressJobId: latest.progressJobId ?? null,
    effectiveStatus,
    updatedAt: latest.updatedAt.toISOString(),
  }
}

export async function GET(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  try {
    const ctx = await resolveContactsRouteContext(req, context)
    if (ctx instanceof Response) return ctx

    const query = contactsStatusQuerySchema.safeParse(buildQueryParams(new URL(req.url).searchParams))
    if (!query.success) return validationErrorResponse(ctx.translate, query.error)
    if (query.data.summary === '1') return readSummary(ctx)

    const crmAvailable = resolveContactMatchService(ctx.container) !== null
    const [canViewCrm, canImport, canCreateCompanies, canViewProgress, canConfigure] = await Promise.all([
      callerHasFeatures(ctx, [CUSTOMERS_PEOPLE_VIEW_FEATURE, CUSTOMERS_COMPANIES_VIEW_FEATURE]),
      callerHasFeatures(ctx, [CUSTOMERS_PEOPLE_MANAGE_FEATURE]),
      callerHasFeatures(ctx, [CUSTOMERS_COMPANIES_MANAGE_FEATURE]),
      callerHasFeatures(ctx, [PROGRESS_VIEW_FEATURE]),
      callerHasFeatures(ctx, [CHANNEL_MS365_CONFIGURE_FEATURE]),
    ])

    const access = await resolveContactsAccess(contactsAccessScope(ctx), contactsAccessDeps(ctx))
    const latestImport = await readLatestImport(ctx)

    return jsonNoStore({
      channel: access.channel ? { id: access.channel.id, email: access.channel.email, status: access.channel.status } : null,
      contactsImportEnabled: access.contactsImportEnabled,
      scopeGranted: access.scopeGranted,
      crmAvailable,
      canViewCrm,
      canImport,
      canCreateCompanies,
      canViewProgress,
      canConfigure,
      latestImport,
      gate: contactsStatusGate({ crmAvailable, access }),
    })
  } catch (error) {
    return handleContactsRouteError(error, 'channel_ms365.contacts_status_failed')
  }
}

const importStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled'])

const gateCodeSchema = z.enum([
  'crm_unavailable',
  'contacts_import_disabled',
  'channel_not_connected',
  'channel_without_organization',
  'channel_in_other_organization',
  'reauth_required',
  'contacts_scope_missing',
])

const statusResponseSchema = z.object({
  channel: z.object({ id: z.string(), email: z.string().nullable(), status: z.string() }).nullable(),
  contactsImportEnabled: z.boolean(),
  scopeGranted: z.boolean(),
  crmAvailable: z.boolean(),
  canViewCrm: z.boolean(),
  canImport: z.boolean(),
  canCreateCompanies: z.boolean(),
  canViewProgress: z.boolean(),
  canConfigure: z.boolean(),
  latestImport: z
    .object({
      id: z.string(),
      progressJobId: z.string().nullable(),
      effectiveStatus: importStatusSchema,
      updatedAt: z.string(),
    })
    .nullable(),
  gate: z.object({ code: gateCodeSchema, organizationId: z.string().optional() }).nullable(),
})

const summaryResponseSchema = z.object({
  contactsImportEnabled: z.boolean(),
  canConfigure: z.boolean(),
})

const errorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Microsoft 365',
  summary: 'Microsoft 365 contacts import status',
  methods: {
    GET: {
      summary: 'Read the contacts import status',
      description:
        'Reports the caller\'s Microsoft 365 mailbox, the tenant opt-in flag, whether Contacts.Read was granted (advisory), whether the CRM is available, the caller\'s CRM, progress and configuration permissions, the caller\'s newest import in the selected organization (any status) and the first failing access gate. With summary=1 only contactsImportEnabled and canConfigure are returned, without reading the mailbox, credentials or imports.',
      query: contactsStatusQuerySchema,
      responses: [
        { status: 200, description: 'Contacts import status (or the summary with summary=1)', schema: z.union([statusResponseSchema, summaryResponseSchema]) },
        { status: 400, description: 'Invalid query, or no single organization selected (organization_scope_required)', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
      ],
    },
  },
}
